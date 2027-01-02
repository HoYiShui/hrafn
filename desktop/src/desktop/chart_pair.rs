use super::{
    layout::studio::chart_menus,
    layout::{button, row},
    *,
};
use crate::api::Interval;
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use ely_core::{
    primitives::{Icon, IconName},
    theme::IconSize,
};
use gpui::prelude::FluentBuilder;

// A 24px retry button plus 4px padding on either side. Reserve the same row in both plots.
pub(super) const WARMUP_ROW_HEIGHT: f32 = 32.;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(try_from = "[i64; 2]", into = "[i64; 2]")]
pub(super) struct ChartPair([Interval; 2]);

impl TryFrom<[i64; 2]> for ChartPair {
    type Error = &'static str;

    fn try_from([first, second]: [i64; 2]) -> Result<Self, Self::Error> {
        let first = Interval::from_ms(first).ok_or("invalid interval")?;
        let second = Interval::from_ms(second).ok_or("invalid interval")?;
        if first == second {
            return Err("duplicate interval");
        }
        Ok(Self([first, second]))
    }
}

impl From<ChartPair> for [i64; 2] {
    fn from(pair: ChartPair) -> Self {
        pair.0.map(Interval::ms)
    }
}

impl ChartPair {
    fn new(active: Interval) -> Self {
        Self([
            active,
            if active == Interval::H4 {
                Interval::H1
            } else {
                Interval::H4
            },
        ])
    }

    pub(super) fn other(self, active: Interval) -> Option<Interval> {
        self.0.into_iter().find(|&interval| interval == active)?;
        self.0.into_iter().find(|&interval| interval != active)
    }

    pub(super) fn replace(&mut self, previous: Interval, next: Interval) {
        if !self.0.contains(&next)
            && let Some(slot) = self.0.iter_mut().find(|slot| **slot == previous)
        {
            *slot = next;
        }
    }

    pub(super) fn is_second(self, interval: Interval) -> bool {
        self.0[1] == interval
    }
}

impl Session {
    pub(super) fn pair_key(&self, cx: &App) -> Option<ChartKey> {
        let key = self.chart.as_ref()?.read(cx).market_key()?;
        Some(ChartKey::new(
            key.instrument,
            self.market.pair?.other(key.interval)?,
        ))
    }

    pub(super) fn companion_chart(&self, cx: &App) -> Option<&Entity<Chart>> {
        self.market.cached_chart(self.pair_key(cx)?)
    }

    pub(super) fn draft_chart(&self, cx: &App) -> Option<&Entity<Chart>> {
        self.chart
            .as_ref()
            .filter(|chart| !chart.read(cx).drawings.attached.is_empty())
            .or_else(|| self.market.attached_chart(cx))
    }
}

impl Desktop {
    pub(super) fn set_chart_pair(&mut self, enabled: bool, cx: &mut Context<Self>) {
        let index = self.current;
        let session = &self.sessions[index];
        if session.history_chart.is_some()
            || !session.continuity.can_edit()
            || session.market.pair.is_some() == enabled
        {
            return;
        }
        let Some(key) = session
            .chart
            .as_ref()
            .and_then(|chart| chart.read(cx).market_key())
        else {
            return;
        };
        self.take_over_workspace(cx);
        self.clear_pair_pointer(cx);
        let session = &mut self.sessions[index];
        session.market.pair = enabled.then(|| ChartPair::new(key.interval));
        session.market.invalidate_reads();
        self.sync_workspace(cx);
        self.sync_draft(index, cx);
        self.load_companion_chart(index, cx);
        cx.notify();
    }

    fn switch_pair_interval(&mut self, previous: Interval, next: Interval, cx: &mut Context<Self>) {
        self.take_over_workspace(cx);
        let index = self.current;
        let session = &self.sessions[index];
        let Some(active) = session
            .chart
            .as_ref()
            .and_then(|chart| chart.read(cx).market_key())
        else {
            return;
        };
        let Some(other) = session
            .market
            .pair
            .and_then(|pair| pair.other(active.interval))
        else {
            return;
        };
        if previous == active.interval {
            if next != other {
                self.switch_interval(next, cx);
            }
        } else if previous == other && next != active.interval && next != other {
            self.clear_pair_pointer(cx);
            let session = &mut self.sessions[index];
            if session.market_loading && session.selected_interval() == next {
                session.cancel_market_requests(cx);
            } else {
                session.market.invalidate_reads();
            }
            session
                .market
                .pair
                .as_mut()
                .unwrap()
                .replace(previous, next);
            self.sync_draft(index, cx);
            self.load_companion_chart(index, cx);
            cx.notify();
        }
    }

    pub(super) fn activate_pair_chart(&mut self, chart: &Entity<Chart>, cx: &mut Context<Self>) {
        self.take_over_workspace(cx);
        let index = self.current;
        let session = &self.sessions[index];
        if self.trade_replay.is_some()
            || !session.ready
            || session.history_chart.is_some()
            || session.companion_chart(cx) != Some(chart)
        {
            return;
        }
        if let Some(previous) = &session.chart {
            previous.update(cx, |chart, cx| {
                chart.cancel();
                cx.notify();
            });
        }
        let key = chart.read(cx).market_key().expect("companion market");
        self.load_market_chart(index, key, cx);
    }

    fn chart_pair_entities(&self, cx: &App) -> Option<(Entity<Chart>, Option<Entity<Chart>>)> {
        if let Some(replay) = &self.trade_replay {
            return replay
                .has_companion()
                .then(|| (replay.chart.clone(), replay.companion_entity().cloned()));
        }
        let session = &self.sessions[self.current];
        if !session.ready || session.history_chart.is_some() {
            return None;
        }
        session.pair_key(cx)?;
        Some((session.chart.clone()?, session.companion_chart(cx).cloned()))
    }

    pub(super) fn sync_pair_pointer(
        &mut self,
        source: &Entity<Chart>,
        time: Option<i64>,
        cx: &mut Context<Self>,
    ) {
        let Some((first, Some(second))) = self.chart_pair_entities(cx) else {
            return;
        };
        let target = if *source == first {
            second
        } else if *source == second {
            first
        } else {
            return;
        };
        target.update(cx, |chart, cx| {
            let id = source.entity_id();
            if chart.located_time_ms.is_some()
                || (time.is_none() && !chart.linked_cursor.is_some_and(|(source, _)| source == id))
            {
                return;
            }
            let cursor = time.map(|time| (id, time));
            if chart.linked_cursor != cursor {
                chart.linked_cursor = cursor;
                cx.notify();
            }
        });
    }

    pub(super) fn clear_pair_pointer(&self, cx: &mut Context<Self>) {
        if let Some((first, second)) = self.chart_pair_entities(cx) {
            for chart in std::iter::once(first).chain(second) {
                chart.update(cx, |chart, cx| {
                    let hovered = chart.linked_cursor.take();
                    let located = chart.located_time_ms.take();
                    if hovered.is_some() || located.is_some() {
                        cx.notify();
                    }
                });
            }
        }
    }

    pub(super) fn locate_chart_pair_if_present(&self, time_ms: i64, cx: &mut Context<Self>) {
        if let Some((first, second)) = self.chart_pair_entities(cx) {
            for entity in std::iter::once(first).chain(second) {
                entity.update(cx, |chart, cx| {
                    chart.locate_linked_time(time_ms);
                    cx.notify();
                });
            }
        }
    }

    pub(super) fn capture_pair_location(&self, entity: &Entity<Chart>, cx: &Context<Self>) -> Div {
        let entity = entity.clone();
        div().capture_any_mouse_down(cx.listener(move |app, event: &MouseDownEvent, _, cx| {
            if event.button == MouseButton::Left
                && event.modifiers.shift
                && let Some(time) = entity.read(cx).get_locate_time_at(event.position)
            {
                app.locate_chart_pair_if_present(time, cx);
                cx.stop_propagation();
            }
        }))
    }

    pub(super) fn pair_location_control(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let (active, _) = self.chart_pair_entities(cx)?;
        let p = Palette::get(cx);
        active.read(cx).located_time_ms.is_some().then(|| {
            button(p, "clear-pair-location", true)
                .w(px(32.))
                .px_0()
                .aria_label("清除双图定位")
                .desktop_tip(Tooltip::text("清除双图定位"))
                .child(
                    Icon::new(IconName::X)
                        .size(IconSize::Sm)
                        .color(rgb(p.accent)),
                )
                .on_click(cx.listener(|app, _, _, cx| app.clear_pair_pointer(cx)))
                .into_any_element()
        })
    }

    pub(super) fn render_chart_pair(
        &self,
        active: &Entity<Chart>,
        width: Pixels,
        cx: &Context<Self>,
    ) -> Option<Div> {
        let session = &self.sessions[self.current];
        let pair = session
            .market
            .pair
            .filter(|_| session.history_chart.is_none())?;
        let active_interval = active.read(cx).market_key()?.interval;
        let other = pair.other(active_interval)?;
        let companion = session.companion_chart(cx);
        let has_warmup_notice = std::iter::once(active).chain(companion).any(|entity| {
            let chart = entity.read(cx);
            chart.warmup_loading
                || chart.warmup.is_some_and(|warmup| warmup.retry.is_some())
                || layout::studio::get_visible_ema_warmup(chart).is_some()
        });
        let p = Palette::get(cx);
        let mut plots = row().size_full().items_stretch().gap(px(4.));
        if width < px(850.) {
            plots = plots.flex_col();
        }
        for (slot, interval) in pair.0.into_iter().enumerate() {
            let operating = interval == active_interval;
            let entity = if operating { Some(active) } else { companion };
            let mut head = row().h(px(30.)).px(px(4.)).gap(px(4.)).flex_shrink_0();
            let label = if operating {
                "当前操作图表"
            } else {
                "激活此图表"
            };
            let focus_chart = button(p, format!("chart-pair-focus-{slot}"), operating)
                .size(px(24.))
                .px_0()
                .aria_label(label)
                .aria_selected(operating)
                .desktop_tip(Tooltip::text(label))
                .child(
                    Icon::new(IconName::Target)
                        .size(IconSize::Sm)
                        .color(rgb(if operating { p.accent } else { p.muted })),
                );
            head = head.child(match entity.cloned() {
                Some(entity) => focus_chart.on_click(
                    cx.listener(move |app, _, _, cx| app.activate_pair_chart(&entity, cx)),
                ),
                None => focus_chart.tab_stop(false).cursor_default(),
            });
            head = head.child(chart_menus::intervals(
                Some(slot),
                interval,
                Some(if operating { other } else { active_interval }),
                cx,
                move |app, next, cx| app.switch_pair_interval(interval, next, cx),
            ));
            if let Some(entity) = entity {
                let chart = entity.read(cx);
                let (live, older) = session.market_chart_labels(chart);
                let gap = chart.bars.windows(2).any(|bars| {
                    bars[1].time.as_millisecond() - bars[0].time.as_millisecond() != interval.ms()
                });
                let status = chart
                    .linked_time_notice()
                    .or(older)
                    .or(gap.then_some("行情有缺口"))
                    .or(live);
                head = head.child(div().flex_1()).children(status.map(|text| {
                    div()
                        .truncate()
                        .min_w_0()
                        .text_size(px(14.))
                        .text_color(rgb(p.muted))
                        .child(text)
                }));
            }
            let mut panel = div()
                .flex()
                .flex_col()
                .flex_1()
                .min_w_0()
                .min_h_0()
                .overflow_hidden()
                .border_1()
                .border_color(rgb(if operating { p.accent } else { p.border }))
                .child(head);
            if let Some(entity) = entity {
                panel = panel
                    .child(
                        self.capture_pair_location(entity, cx)
                            .relative()
                            .flex_1()
                            .min_h_0()
                            .overflow_hidden()
                            .child(
                                entity
                                    .clone()
                                    .cached(StyleRefinement::default().size_full()),
                            ),
                    )
                    .children(has_warmup_notice.then(|| {
                        self.candle_warmup_notice(entity, cx)
                            .unwrap_or_else(|| div().h(px(WARMUP_ROW_HEIGHT)).flex_shrink_0())
                    }));
            } else {
                let status = session
                    .market
                    .companion_error(ChartKey::new(active.read(cx).instrument, interval))
                    .unwrap_or("正在读取行情…");
                panel = panel.child(
                    div()
                        .flex_1()
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_color(rgb(p.muted))
                        .child(status.to_owned())
                        .when(
                            session
                                .market
                                .companion_error(ChartKey::new(
                                    active.read(cx).instrument,
                                    interval,
                                ))
                                .is_some(),
                            |panel| {
                                panel.child(
                                    button(p, "chart-pair-retry", false).child("重试").on_click(
                                        cx.listener(|app, _, _, cx| {
                                            app.load_companion_chart(app.current, cx)
                                        }),
                                    ),
                                )
                            },
                        ),
                );
            }
            plots = plots.child(panel);
        }
        Some(plots)
    }
}
