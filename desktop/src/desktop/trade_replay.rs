use super::{
    layout::{button, row},
    *,
};
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use ely_core::primitives::FocusScope;
use ely_finance::Candle;
use gpui::prelude::FluentBuilder;
use jiff::Timestamp;
use std::time::Duration;

const STEP_INTERVAL: Duration = Duration::from_millis(850);

struct ReplayClock {
    bars: Vec<Candle>,
    interval_ms: i64,
    cursor_ms: i64,
}

impl ReplayClock {
    fn new(
        bars: &[Candle],
        interval_ms: i64,
        visible_start_ms: i64,
        fill_ms: Option<i64>,
    ) -> Option<Self> {
        let first = match fill_ms {
            Some(fill_ms) => Self::get_fill_bar(bars, interval_ms, fill_ms),
            None => bars
                .iter()
                .find(|bar| bar.time.as_millisecond() >= visible_start_ms)
                .or_else(|| bars.last()),
        }?;
        Some(Self {
            bars: bars.to_vec(),
            interval_ms,
            cursor_ms: first.time.as_millisecond() + interval_ms,
        })
    }

    fn get_fill_bar(bars: &[Candle], interval_ms: i64, fill_ms: i64) -> Option<&Candle> {
        let open = fill_ms.div_euclid(interval_ms) * interval_ms;
        let index = bars
            .binary_search_by_key(&open, |bar| bar.time.as_millisecond())
            .ok()?;
        bars.get(index)
    }

    fn visible_bars(&self) -> &[Candle] {
        &self.bars[..self
            .bars
            .partition_point(|bar| bar.time.as_millisecond() + self.interval_ms <= self.cursor_ms)]
    }

    fn next_close(&self) -> Option<i64> {
        self.bars
            .get(self.visible_bars().len())
            .map(|bar| bar.time.as_millisecond() + self.interval_ms)
    }

    fn step(&mut self) -> bool {
        let Some(next) = self.next_close() else {
            return false;
        };
        self.cursor_ms = next;
        true
    }
}

struct ReplayCompanion {
    key: ChartKey,
    source: Option<Vec<Candle>>,
    preferences: Option<crate::chart::ChartPreferences>,
    entity: Option<Entity<Chart>>,
    second: bool,
}

impl ReplayCompanion {
    fn update_at_cutoff(
        &mut self,
        cutoff: i64,
        located_time_ms: Option<i64>,
        cx: &mut Context<Desktop>,
    ) {
        let Some(source) = &self.source else { return };
        let closed = source
            .partition_point(|bar| bar.time.as_millisecond() + self.key.interval.ms() <= cutoff);
        if let Some(entity) = &self.entity {
            entity.update(cx, |chart, cx| {
                chart
                    .bars
                    .extend_from_slice(&source[chart.bars.len()..closed]);
                chart.follow_replay_cursor(cutoff);
                cx.notify();
            });
        } else if closed > 0 {
            let mut chart = Chart::new_market_chart(self.key, source[..closed].to_vec(), cutoff);
            if let Some(preferences) = self.preferences {
                chart.restore_preferences(preferences);
            }
            chart.reset();
            chart.can_edit_drawings = false;
            chart.replaying = true;
            if let Some(time_ms) = located_time_ms {
                chart.locate_linked_time(time_ms);
            }
            self.entity = Some(Desktop::create_chart(chart, None, cx));
        }
    }
}

pub(super) struct TradeReplay {
    clock: ReplayClock,
    pub(super) chart: Entity<Chart>,
    companion: Option<ReplayCompanion>,
    playback: Option<Task<()>>,
    previous_focus: Option<FocusHandle>,
}

impl TradeReplay {
    pub(super) fn has_companion(&self) -> bool {
        self.companion.is_some()
    }

    pub(super) fn companion_entity(&self) -> Option<&Entity<Chart>> {
        self.companion.as_ref()?.entity.as_ref()
    }
}

impl Desktop {
    pub(super) fn can_replay_episode_fill(&self, fill_ref: Uuid, timestamp: i64, cx: &App) -> bool {
        let session = &self.sessions[self.current];
        if !session.can_start_trade_replay() {
            return false;
        }
        session.chart.as_ref().is_some_and(|chart| {
            let chart = chart.read(cx);
            chart
                .fills
                .page
                .fills
                .iter()
                .any(|fill| fill.fill_ref == fill_ref && fill.executed_at_ms == timestamp)
                && ReplayClock::get_fill_bar(&chart.bars, chart.interval_ms, timestamp).is_some()
        })
    }

    pub(super) fn start_trade_replay(
        &mut self,
        fill_ms: Option<i64>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let session = &mut self.sessions[self.current];
        if !session.can_start_trade_replay() {
            return;
        }
        let live = session.chart.as_ref().unwrap().read(cx);
        let Some(key) = live.market_key() else { return };
        let Some(clock) = ReplayClock::new(
            &live.bars,
            live.interval_ms,
            live.visible_range_ms().0,
            fill_ms,
        ) else {
            return;
        };
        let mut chart =
            Chart::new_market_chart(key, clock.visible_bars().to_vec(), clock.cursor_ms);
        chart.restore_preferences(live.preferences());
        chart.reset();
        chart.can_edit_drawings = false;
        chart.replaying = true;
        let companion = session.pair_key(cx).map(|key| {
            let mut companion = ReplayCompanion {
                key,
                source: None,
                preferences: None,
                entity: None,
                second: session
                    .market
                    .pair
                    .is_some_and(|pair| pair.is_second(key.interval)),
            };
            if let Some(live) = session.companion_chart(cx) {
                let live = live.read(cx);
                companion.source = Some(live.bars.clone());
                companion.preferences = Some(live.preferences());
            }
            companion.update_at_cutoff(clock.cursor_ms, None, cx);
            companion
        });
        self.clear_pair_pointer(cx);
        self.trade_replay = Some(TradeReplay {
            clock,
            chart: Self::create_chart(chart, None, cx),
            companion,
            playback: None,
            previous_focus: window.focused(cx),
        });
        window.focus(&self.focus, cx);
        cx.notify();
    }

    pub(super) fn refresh_replay_companion(&mut self, index: usize, cx: &mut Context<Self>) {
        if self.current != index {
            return;
        }
        let Some(replay) = &mut self.trade_replay else {
            return;
        };
        let Some(companion) = &mut replay.companion else {
            return;
        };
        if companion.source.is_some() {
            return;
        }
        if let Some(chart) = self.sessions[index].companion_chart(cx)
            && chart.read(cx).market_key() == Some(companion.key)
        {
            let chart = chart.read(cx);
            companion.source = Some(chart.bars.clone());
            companion.preferences = Some(chart.preferences());
            companion.update_at_cutoff(
                replay.clock.cursor_ms,
                replay.chart.read(cx).located_time_ms,
                cx,
            );
        }
    }

    fn step_trade_replay(&mut self, cx: &mut Context<Self>) {
        let Some(replay) = &mut self.trade_replay else {
            return;
        };
        if replay.clock.step() {
            let bars = replay.clock.visible_bars();
            replay.chart.update(cx, |chart, cx| {
                chart.bars.extend_from_slice(&bars[chart.bars.len()..]);
                chart.follow_replay_cursor(replay.clock.cursor_ms);
                cx.notify();
            });
            if let Some(companion) = &mut replay.companion {
                companion.update_at_cutoff(
                    replay.clock.cursor_ms,
                    replay.chart.read(cx).located_time_ms,
                    cx,
                );
            }
            self.refresh_chart_fills(cx);
        }
        if let Some(replay) = &mut self.trade_replay
            && replay.clock.next_close().is_none()
        {
            replay.playback = None;
        }
        cx.notify();
    }

    fn toggle_trade_replay(&mut self, cx: &mut Context<Self>) {
        let Some(replay) = &mut self.trade_replay else {
            return;
        };
        if replay.playback.is_some() {
            replay.playback = None;
        } else if replay.clock.next_close().is_some() {
            replay.playback = Some(cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(STEP_INTERVAL).await;
                    if this.update(cx, Self::step_trade_replay).is_err() {
                        break;
                    }
                }
            }));
        }
        cx.notify();
    }

    pub(super) fn exit_trade_replay(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(replay) = self.trade_replay.take() {
            window.focus(
                &replay.previous_focus.unwrap_or_else(|| self.focus.clone()),
                cx,
            );
            cx.notify();
        }
    }

    pub(super) fn trade_replay_button(&self, cx: &Context<Self>) -> Stateful<Div> {
        let p = Palette::get(cx);
        button(p, "trade-replay", false)
            .aria_label("逐根回放")
            .desktop_tip(Tooltip::text(
                "逐根回放 · 从当前视口左侧第一根已收盘 K 线开始",
            ))
            .on_click(cx.listener(|app, _, window, cx| app.start_trade_replay(None, window, cx)))
    }

    pub(in crate::desktop) fn render_trade_replay(
        &self,
        replay: &TradeReplay,
        width: Pixels,
        cx: &Context<Self>,
    ) -> AnyElement {
        let p = Palette::get(cx);
        let chart = replay.chart.read(cx);
        let clock = Timestamp::from_millisecond(replay.clock.cursor_ms).expect("candle timestamp");
        let can_step = replay.clock.next_close().is_some();
        let playing = replay.playback.is_some();
        let (left, right) = chart.visible_range_ms();
        let gap = chart.bars.windows(2).any(|bars| {
            let first = bars[0].time.as_millisecond();
            let second = bars[1].time.as_millisecond();
            first <= right && second >= left && second - first != chart.interval_ms
        });
        let play =
            button(p, "replay-play", playing).child(if playing { "暂停" } else { "播放" });
        let step = button(p, "replay-step", false).child("下一根");
        let (play, step) = if can_step {
            (
                play.on_click(cx.listener(|app, _, _, cx| app.toggle_trade_replay(cx))),
                step.on_click(cx.listener(|app, _, _, cx| app.step_trade_replay(cx))),
            )
        } else {
            (
                play.opacity(0.4).cursor_default(),
                step.opacity(0.4).cursor_default(),
            )
        };
        div()
            .size_full()
            .on_action(
                cx.listener(|app, _: &appearance::OpenAppearance, _, cx| app.open_appearance(cx)),
            )
            .on_key_down(cx.listener(|app, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" && !app.is_settings_open() {
                    app.exit_trade_replay(window, cx);
                    cx.stop_propagation();
                }
            }))
            .child(
                FocusScope::new(&self.focus).root().size_full().child(
                    div()
                        .size_full()
                        .flex()
                        .flex_col()
                        .bg(rgb(p.background))
                        .font_family("Geist")
                        .text_color(rgb(p.text))
                        .child(
                            row()
                                .h(px(56.))
                                .flex_shrink_0()
                                .px(px(16.))
                                .pl(px(92.))
                                .gap(px(12.))
                                .child(
                                    div()
                                        .text_size(px(18.))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child("交易复盘"),
                                )
                                .child(
                                    div()
                                        .min_w_0()
                                        .flex_1()
                                        .truncate()
                                        .text_color(rgb(p.muted))
                                        .text_sm()
                                        .child(self.navigation_title(self.current).to_owned()),
                                )
                                .child(Self::replay_indicators(&replay.chart, cx))
                                .child(button(p, "replay-exit", false).child("退出回放").on_click(
                                    cx.listener(|app, _, window, cx| {
                                        app.exit_trade_replay(window, cx)
                                    }),
                                )),
                        )
                        .child(
                            row()
                                .min_h(px(44.))
                                .py(px(4.))
                                .flex_wrap()
                                .flex_shrink_0()
                                .px(px(16.))
                                .gap(px(8.))
                                .border_b_1()
                                .border_color(rgb(p.border))
                                .child(
                                    div()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child(chart.instrument.label()),
                                )
                                .child(
                                    div().text_sm().text_color(rgb(p.muted)).child(
                                        Interval::from_ms(chart.interval_ms).unwrap().label(),
                                    ),
                                )
                                .child(play)
                                .child(step)
                                .child(
                                    div()
                                        .text_sm()
                                        .text_color(rgb(p.accent))
                                        .child(format!("{} UTC", clock.strftime("%Y-%m-%d %H:%M"))),
                                )
                                .children(self.pair_location_control(cx))
                                .when(!can_step, |r| {
                                    r.child(
                                        div()
                                            .text_sm()
                                            .text_color(rgb(p.muted))
                                            .child("已到最后一根"),
                                    )
                                })
                                .when(gap, |r| {
                                    r.child(
                                        div()
                                            .text_sm()
                                            .text_color(rgb(p.warning))
                                            .child("行情有缺口"),
                                    )
                                }),
                        )
                        .child(self.render_replay_charts(replay, width, cx))
                        .child(self.fill_review(&replay.chart, true, cx))
                        .children(self.settings_dialog(cx)),
                ),
            )
            .into_any_element()
    }

    fn render_replay_charts(&self, replay: &TradeReplay, width: Pixels, cx: &Context<Self>) -> Div {
        let Some(companion) = &replay.companion else {
            return div()
                .flex_1()
                .min_h_0()
                .overflow_hidden()
                .child(replay.chart.clone());
        };
        let p = Palette::get(cx);
        let primary = replay.chart.read(cx).market_key().unwrap().interval;
        let panel = |interval: Interval, entity: Option<&Entity<Chart>>, clock: bool| {
            let mut panel = div()
                .flex()
                .flex_col()
                .flex_1()
                .min_h_0()
                .min_w_0()
                .overflow_hidden()
                .border_1()
                .border_color(rgb(if clock { p.accent } else { p.border }))
                .child(
                    row()
                        .px(px(8.))
                        .min_h(px(32.))
                        .flex_wrap()
                        .flex_shrink_0()
                        .gap(px(8.))
                        .child(interval.label())
                        .when(clock, |header| header.child("步进周期"))
                        .children(
                            entity
                                .and_then(|chart| chart.read(cx).linked_time_notice())
                                .map(|notice| {
                                    div()
                                        .text_size(px(14.))
                                        .text_color(rgb(p.muted))
                                        .child(notice)
                                }),
                        ),
                );
            if let Some(entity) = entity {
                panel = panel.child(
                    self.capture_pair_location(entity, cx)
                        .flex_1()
                        .min_h_0()
                        .overflow_hidden()
                        .child(entity.clone()),
                );
            } else {
                let status = if companion.source.is_some() {
                    "截止前无已收盘 K 线"
                } else {
                    "该周期行情暂未就绪"
                };
                panel = panel.child(
                    div()
                        .flex_1()
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_color(rgb(p.muted))
                        .child(status),
                );
            }
            panel
        };
        let primary = panel(primary, Some(&replay.chart), true);
        let secondary = panel(companion.key.interval, companion.entity.as_ref(), false);
        let ordered = if companion.second {
            [primary, secondary]
        } else {
            [secondary, primary]
        };
        row()
            .flex_1()
            .min_h_0()
            .items_stretch()
            .gap(px(4.))
            .when(width < px(850.), |row| row.flex_col())
            .children(ordered)
    }

    pub(in crate::desktop) fn fill_review(
        &self,
        entity: &Entity<Chart>,
        replay: bool,
        cx: &Context<Self>,
    ) -> Div {
        let p = Palette::get(cx);
        let chart = entity.read(cx);
        let fills = &chart.fills;
        let session = &self.sessions[self.current];
        if session.navigation_activity.dialogue_only
            || (fills.page.fills.is_empty() && !fills.unavailable && !replay)
        {
            return div();
        }
        let mut panel = row()
            .flex_shrink_0()
            .min_h(px(40.))
            .py(px(4.))
            .flex_wrap()
            .gap_x(px(8.))
            .px(px(8.))
            .border_t_1()
            .border_color(rgb(p.border))
            .text_sm()
            .text_color(rgb(p.muted));
        if fills.unavailable {
            return panel.child("成交暂不可读");
        }
        if fills.page.fills.is_empty() {
            return panel.child("当前范围暂无可读成交");
        }
        let previous = entity.clone();
        let next = entity.clone();
        panel = panel
            .child(
                button(p, "fill-previous", false)
                    .child("‹")
                    .aria_label("上一笔成交")
                    .on_click(move |_, _, cx| {
                        previous.update(cx, |chart, cx| {
                            chart.fills.select_relative(false);
                            cx.notify();
                        })
                    }),
            )
            .child(div().child(format!(
                "成交 {}{}",
                fills.page.fills.len(),
                if fills.page.truncated { "+" } else { "" }
            )))
            .child(
                button(p, "fill-next", false)
                    .child("›")
                    .aria_label("下一笔成交")
                    .on_click(move |_, _, cx| {
                        next.update(cx, |chart, cx| {
                            chart.fills.select_relative(true);
                            cx.notify();
                        })
                    }),
            );
        if let Some(fill) = fills.selected() {
            let time = Timestamp::from_millisecond(fill.executed_at_ms).expect("fill timestamp");
            let source = format!(
                "观测 {} · v{}",
                fill.source.record_ref, fill.source.revision
            );
            let side = fill.side.label();
            let color = if matches!(fill.side, crate::api::fills::FillSide::Buy) {
                p.positive
            } else {
                p.negative
            };
            panel = panel
                .child(
                    div()
                        .text_color(rgb(color))
                        .font_weight(FontWeight::MEDIUM)
                        .child(side),
                )
                .child(div().child(format!("{} UTC", time.strftime("%m/%d %H:%M:%S%.3f"))))
                .child(div().child(format!("价格 {}", fill.price)))
                .child(div().child(format!("数量 {}", fill.quantity)))
                .child(div().child(format!("手续费 {} {}", fill.fee, fill.fee_asset)))
                .child(
                    button(p, "fill-source", false)
                        .child("来源")
                        .desktop_tip(Tooltip::text(source)),
                );
            let start = fill.executed_at_ms;
            if !replay
                && start < chart.last_closed_ms()
                && self.sessions[self.current].can_start_trade_replay()
            {
                let available =
                    ReplayClock::get_fill_bar(&chart.bars, chart.interval_ms, start).is_some();
                let button = button(p, "replay-from-fill", false).child("从此处回放");
                panel = if available {
                    panel.child(button.on_click(cx.listener(move |app, _, window, cx| {
                        app.start_trade_replay(Some(start), window, cx)
                    })))
                } else {
                    panel
                        .child(button.tab_stop(false).opacity(0.4).cursor_default())
                        .child("该成交所在时段缺少 K 线")
                };
            }
        }
        panel
    }
}

impl Session {
    pub(super) fn can_start_trade_replay(&self) -> bool {
        self.remote.is_some()
            && self.ready
            && self.chart.is_some()
            && self.history_chart.is_none()
            && !self.market_loading
    }
}

#[cfg(test)]
mod tests {
    use super::{Candle, Interval, ReplayClock, Timestamp};

    #[test]
    fn replay_uses_closes_as_the_cutoff_and_steps_over_missing_bars() {
        let interval_ms = Interval::H1.ms();
        let bars = [0, 1, 3]
            .map(|n| {
                Candle::new(
                    Timestamp::from_millisecond(n * interval_ms).unwrap(),
                    (100., 100., 100., 100.),
                    1.,
                )
            })
            .to_vec();
        let mut clock =
            ReplayClock::new(&bars, interval_ms, interval_ms, Some(interval_ms + 1)).unwrap();
        assert_eq!(clock.cursor_ms, 2 * interval_ms);
        assert_eq!(clock.visible_bars().len(), 2);
        assert!(clock.step());
        assert_eq!(clock.cursor_ms, 4 * interval_ms);
        assert_eq!(clock.visible_bars().len(), 3);
        assert!(!clock.step());
    }

    #[test]
    fn fill_replay_requires_the_candle_containing_the_execution_time() {
        let hour = Interval::H1.ms();
        let bars = [0, 1, 3].map(|n| {
            Candle::new(
                Timestamp::from_millisecond(n * hour).unwrap(),
                (100., 100., 100., 100.),
                1.,
            )
        });
        for time in [-1, 2 * hour, 2 * hour + hour / 4, 3 * hour - 1, 4 * hour] {
            assert!(ReplayClock::new(&bars, hour, 0, Some(time)).is_none());
        }
        let clock = ReplayClock::new(&bars, hour, 0, Some(3 * hour)).unwrap();
        assert_eq!(clock.cursor_ms, 4 * hour);
        let viewport_replay = ReplayClock::new(&bars, hour, 2 * hour, None).unwrap();
        assert_eq!(viewport_replay.cursor_ms, 4 * hour);
    }
}
