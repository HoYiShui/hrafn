use super::*;
use crate::annotation::{Direction, Instrument, Tool};
use crate::desktop::tooltip::{Tooltip, TooltipExt};
#[path = "chart_footer.rs"]
mod chart_footer;
#[path = "chart_menus.rs"]
pub(in crate::desktop) mod chart_menus;
use crate::api::Interval;
use crate::chart::TimeRange;

impl Desktop {
    pub(in crate::desktop) fn replay_indicators(chart: &Entity<Chart>, cx: &App) -> Popover {
        chart_menus::indicators(chart, chart.read(cx), cx)
    }
}

macro_rules! symbol {
    ($path:literal) => {
        concat!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"><path d=""#,$path,r#""/></svg>"#).as_bytes()
    };
}
const CHEVRON: &[u8] = symbol!("M7 10l5 5 5-5");
const STEP: &[u8] = symbol!("M5 4l12 8-12 8ZM20 4v16");
const CROSS: &[u8] = symbol!("M12 2v7m0 6v7M2 12h7m6 0h7");
const LEVEL: &[u8] = symbol!("M2 12h8m4 0h8M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z");
const TREND: &[u8] =
    symbol!("M6 18 18 6M6 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM22 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z");
const ZONE: &[u8] =
    symbol!("M6 5h12M6 19h12M4 7v10M20 7v10M2 3h4v4H2ZM18 3h4v4h-4ZM2 17h4v4H2ZM18 17h4v4h-4Z");
const LONG: &[u8] = symbol!("M4 3h16M4 16h16M4 21h16M12 13V6M9 9l3-3 3 3M6 7v5m12-5v5");
const SHORT: &[u8] = symbol!("M4 3h16M4 8h16M4 21h16M12 11v7M9 15l3 3 3-3M6 12v5m12-5v5");
const MEASURE: &[u8] = symbol!("M2 16 16 2l6 6L8 22Zm5-5 3 3m0-6 2 2m1-5 3 3");
const MAGNET: &[u8] = symbol!("M4 4h5v10a3 3 0 1 0 6 0V4h5v10a8 8 0 0 1-16 0ZM4 9h5m6 0h5");
const UNDO: &[u8] = symbol!("M3 11h12a5 5 0 0 1 0 10h-4M8 6l-5 5 5 5");
const REDO: &[u8] = symbol!("M21 11H9a5 5 0 0 0 0 10h4M16 6l5 5-5 5");
const LATEST: &[u8] = symbol!("m4 7 5 5-5 5m7-10 5 5-5 5M20 5v14");
const TEXT: &[u8] = symbol!("M5 5h14M12 5v14m-4 0h8");
const FIBONACCI: &[u8] = symbol!("M3 4h18M3 9h18M3 15h18M3 20h18M5 20 18 4");
const CHANNEL: &[u8] = symbol!("M3 14 18 3M6 21 21 10");
const LAYERS: &[u8] = symbol!("m3 8 9-5 9 5-9 5-9-5Zm0 5 9 5 9-5M3 18l9 5 9-5");
const INDICATORS: &[u8] = symbol!("M3 11 8 6l4 3 8-6M4 21v-6h4v6m2 0v-5h4v5m2 0V11h4v10M3 21h18");

fn action(
    p: &'static Palette,
    chart: &Entity<Chart>,
    name: &'static str,
    data: &'static [u8],
    active: bool,
    enabled: bool,
    change: impl Fn(&mut Chart) + 'static,
) -> Stateful<Div> {
    let target = chart.clone();
    let b = button(p, name, active)
        .role(Role::Button)
        .aria_label(name)
        .desktop_tip(Tooltip::text(name))
        .size(px(34.))
        .rounded(px(5.))
        .px_0()
        .child(glyph(data, 22., if active { p.accent } else { p.text }));
    if !enabled {
        return b.tab_stop(false).cursor_default().opacity(0.35);
    }
    b.on_click(move |_, window, cx| {
        target.update(cx, |c, cx| {
            cx.emit(crate::chart::ChartActivated);
            change(c);
            // Keep the next keyboard command on the chart the toolbar just edited.
            c.focus_drawing_controls(window, cx);
            cx.notify();
        })
    })
}

fn separator(p: &'static Palette) -> Div {
    div()
        .w(px(32.))
        .h(px(1.))
        .my(px(3.))
        .bg(rgb(p.chart.axis))
        .flex_shrink_0()
}

fn tools(p: &'static Palette, entity: &Entity<Chart>, c: &Chart, narrow: bool) -> Stateful<Div> {
    let mut rail = div()
        .id("drawing-tools")
        .w(px(46.))
        .flex_shrink_0()
        .h_full()
        .flex()
        .flex_col()
        .items_center()
        .gap(px(4.))
        .py(px(4.))
        .bg(rgb(p.chart.background))
        .border_r_1()
        .border_color(rgb(p.chart.axis))
        .overflow_y_scroll();
    for (title, data, tool) in [
        ("十字光标 · 选择与移动", CROSS, None),
        ("趋势线 · 拖动两个端点", TREND, Some(Tool::Trend)),
        ("水平线 · 单击标出支撑或阻力", LEVEL, Some(Tool::Horizontal)),
        (
            "斐波那契回撤 · 点选两个锚点 · F",
            FIBONACCI,
            Some(Tool::Fibonacci),
        ),
        (
            "平行通道 · 拖出基准边后单击另一侧 · P",
            CHANNEL,
            Some(Tool::Channel),
        ),
        (
            "多头风险收益 · 从入场向上拖到目标",
            LONG,
            Some(Tool::Position(Direction::Long)),
        ),
        (
            "空头风险收益 · 从入场向下拖到目标",
            SHORT,
            Some(Tool::Position(Direction::Short)),
        ),
        ("矩形 · 拖动标记区间", ZONE, Some(Tool::Rectangle)),
        ("文字标注 · T", TEXT, Some(Tool::Text)),
        ("测量 · 拖动查看幅度与跨度", MEASURE, Some(Tool::Measure)),
    ] {
        if tool == Some(Tool::Measure) {
            rail = rail.child(separator(p));
        }
        rail = rail.child(action(
            p,
            entity,
            title,
            data,
            c.tool == tool,
            true,
            move |c| {
                c.select_tool(if c.tool == tool { None } else { tool });
            },
        ));
    }
    rail.child(action(
        p,
        entity,
        "磁吸对齐",
        MAGNET,
        c.settings.magnet,
        true,
        |c| {
            let mut s = c.settings;
            s.magnet = !s.magnet;
            c.apply_settings(s)
        },
    ))
    .when(narrow, |rail| {
        rail.child(separator(p))
            .child(action(
                p,
                entity,
                "撤销",
                UNDO,
                false,
                c.can_undo(),
                Chart::undo,
            ))
            .child(action(
                p,
                entity,
                "重做",
                REDO,
                false,
                c.can_redo(),
                Chart::redo,
            ))
    })
}

fn toolbar_divider(p: &Palette) -> Div {
    div()
        .w(px(1.))
        .h(px(22.))
        .flex_shrink_0()
        .bg(rgb(p.chart.axis))
}

fn time_ranges(p: &'static Palette, entity: &Entity<Chart>, chart: &Chart) -> Div {
    row()
        .gap(px(1.))
        .children(TimeRange::CHOICES.into_iter().filter_map(|(label, range)| {
            chart.get_time_range(range)?;
            let chart = entity.clone();
            Some(
                button(p, format!("chart-range-{label}"), false)
                    .h(px(26.))
                    .px(px(5.))
                    .text_size(px(13.))
                    .text_color(rgb(p.text))
                    .when(label == "All", |b| {
                        b.desktop_tip(Tooltip::text("显示全部已加载 K 线"))
                    })
                    .child(label)
                    .on_click(move |_, _, cx| {
                        chart.update(cx, |chart, cx| {
                            chart.show_time_range(range);
                            cx.notify();
                        });
                    }),
            )
        }))
}

fn candle_warning(c: &Chart, close: i64, window_cutoff_ms: i64) -> Option<&'static str> {
    if close < window_cutoff_ms - window_cutoff_ms % c.interval_ms {
        return Some("行情滞后");
    }
    if c.bars
        .windows(2)
        .any(|p| p[1].time.as_millisecond() - p[0].time.as_millisecond() != c.interval_ms)
    {
        return Some("行情有缺口 · 需连续 K 线的指标重新预热");
    }
    (c.bars.len() < 100).then_some("历史行情不足")
}

pub(in crate::desktop) fn get_visible_ema_warmup(chart: &Chart) -> Option<(usize, usize)> {
    let group = chart.show_ema.then(|| chart.indicators.group());
    let single = chart.indicators.ema.then(|| chart.indicators.ema_length());
    let period = group.into_iter().flatten().chain(single).max()?;
    let count = chart.visible_warmup_count();
    (count < period).then_some((count, period))
}

impl Desktop {
    pub(in crate::desktop) fn candle_warmup_notice(
        &self,
        entity: &Entity<Chart>,
        cx: &Context<Self>,
    ) -> Option<Div> {
        let chart = entity.read(cx);
        let retry = chart.warmup.and_then(|warmup| warmup.retry);
        let p = Palette::get(cx);
        let message = if chart.warmup_loading {
            "正在补载指标预热…".to_owned()
        } else if let Some((count, period)) = get_visible_ema_warmup(chart) {
            let reason = if retry.is_some() {
                " · 历史行情读取失败"
            } else {
                ""
            };
            format!("EMA 预热不足 · 可视区前连续 {count}/{period} 根{reason}")
        } else if retry.is_some() {
            "更早行情读取失败".to_owned()
        } else {
            return None;
        };
        let mut notice = row()
            .min_h(px(super::super::chart_pair::WARMUP_ROW_HEIGHT))
            .flex_shrink_0()
            .gap(px(8.))
            .px(px(8.))
            .py(px(4.))
            .bg(rgb(p.warning_fill))
            .text_size(px(14.))
            .text_color(rgb(p.warning))
            .child(div().min_w_0().flex_1().child(message));
        if retry.is_some() && !chart.warmup_loading {
            let interval = chart.market_key()?.interval;
            let entity = entity.clone();
            notice = notice.child(
                button(p, format!("retry-warmup-{}", interval.label()), true)
                    .flex_shrink_0()
                    .h(px(24.))
                    .px(px(8.))
                    .child("重试预热")
                    .on_click(
                        cx.listener(move |app, _, _, cx| app.retry_candle_warmup(&entity, cx)),
                    ),
            );
        }
        Some(notice)
    }

    pub(super) fn chart_studio(&self, width: Pixels, cx: &Context<Self>) -> AnyElement {
        let p = Palette::get(cx);
        let s = &self.sessions[self.current];
        if let Some(view) = s
            .history_chart
            .as_ref()
            .and_then(|snapshot| snapshot.watch_close.as_ref())
        {
            return self
                .render_watch_close_charts(view, width, cx)
                .into_any_element();
        }
        let Some(entity) = s.visible_chart() else {
            let mut panel = row()
                .flex_1()
                .min_w_0()
                .flex_col()
                .justify_center()
                .gap(px(16.))
                .text_center()
                .text_color(rgb(p.muted));
            if let Some(snapshot) = &s.history_chart {
                panel = panel
                    .child("历史快照")
                    .child(cutoff_label(snapshot.as_of_ms))
                    .children(snapshot.mark.map(|mark| levels(p, mark)))
                    .child(
                        snapshot
                            .error
                            .clone()
                            .unwrap_or_else(|| "正在读取历史行情".into()),
                    )
                    .when(snapshot.retry.is_some(), |panel| {
                        let request = snapshot.request;
                        panel.child(
                            button(p, "retry-snapshot", false)
                                .child("重试读取原图")
                                .on_click(cx.listener(move |app, _, _, cx| {
                                    app.retry_snapshot(request, cx);
                                })),
                        )
                    })
                    .child(restore_button(cx));
            } else if !s.ready && s.history_error.is_none() {
                // The first history page selects the chart. No price request has failed yet.
                panel = panel.child(loading_label("market-session", "正在读取会话", p));
            } else if !s.ready {
                panel = panel.child("会话连接恢复后将加载行情");
            } else {
                panel = panel
                    .when(s.market_loading, |r| {
                        r.child(loading_label("market-loading", "正在读取行情", p))
                    })
                    .when(!s.market_loading, |r| {
                        r.child(
                            div()
                                .id("market-error")
                                .role(Role::Alert)
                                .text_color(rgb(p.negative))
                                .child(
                                    s.market_error
                                        .clone()
                                        .unwrap_or_else(|| "行情暂不可用".into()),
                                ),
                        )
                    })
                    .when(!s.market_loading, |r| {
                        let current = s.selected_instrument();
                        r.child(
                            row()
                                .gap(px(8.))
                                .child(button(p, "retry-market", true).child("重试").on_click(
                                    cx.listener(|d, _, _, cx| d.load_market(d.current, cx)),
                                ))
                                .children(
                                    Instrument::ALL.into_iter().filter(|i| *i != current).map(
                                        |instrument| {
                                            button(p, instrument.label(), false)
                                                .child(format!("切换到 {}", instrument.label()))
                                                .on_click(cx.listener(move |d, _, _, cx| {
                                                    d.switch_instrument(instrument, cx)
                                                }))
                                        },
                                    ),
                                ),
                        )
                    });
            }
            return panel.into_any_element();
        };
        let c = entity.read(cx);
        let online = s.remote.is_some();
        let history = s.history_chart.is_some();
        let editable = !history && s.continuity.can_edit();
        let paired = !history && s.market.pair.is_some() && s.chart.is_some();
        let compact = width < px(600.);
        let tight = width < px(544.);
        let close = c.last_closed_ms();
        let (live, older) = s.market_chart_labels(c);
        let interval = Interval::from_ms(c.interval_ms).expect("known chart interval");
        let source = if online {
            "Hyperliquid 永续"
        } else {
            "模拟行情"
        };
        let warning = if online {
            let window_cutoff = s
                .history_chart
                .as_ref()
                .map_or(c.as_of_ms, |snapshot| snapshot.window_cutoff_ms);
            candle_warning(c, close, window_cutoff).or_else(|| s.live_price_warning(c))
        } else {
            None
        };
        let issue = if let Some(snapshot) = &s.history_chart {
            snapshot.error.as_deref()
        } else if c.drawings.attached.len() > MAX_ATTACHED {
            Some(ATTACHMENT_LIMIT)
        } else {
            s.market_error.as_deref()
        };
        let mut head = row()
            .h(px(40.))
            .px(px(6.))
            .flex_shrink_0()
            .gap(px(if tight { 2. } else { 5. }))
            .border_b_1()
            .border_color(rgb(p.chart.axis))
            .bg(rgb(p.chart.background))
            .whitespace_nowrap();
        if history {
            head = head.child(
                div()
                    .px(px(6.))
                    .font_weight(FontWeight::BOLD)
                    .child(c.instrument.label()),
            );
        } else {
            head = head.child(chart_menus::instruments(c.instrument, compact, cx));
        }
        if !history && !paired {
            head = head.child(toolbar_divider(p)).child(chart_menus::intervals(
                None,
                interval,
                None,
                cx,
                move |app, next, cx| {
                    app.take_over_workspace(cx);
                    // Reselecting the visible interval supersedes an in-flight read.
                    if next != interval || app.sessions[app.current].market_loading {
                        app.switch_interval(next, cx);
                    }
                },
            ));
        } else if history {
            head = head.child(div().text_size(px(14.)).child(interval.chart_label()));
        }
        head = head
            .child(toolbar_divider(p))
            .child(chart_menus::indicators(entity, c, cx));
        if history {
            head = head.child(div().flex_1()).child(
                button(p, "restore", true)
                    .w(px(34.))
                    .px_0()
                    .aria_label("返回当前图表")
                    .desktop_tip(Tooltip::text("返回当前图表"))
                    .child(glyph(LATEST, 22., p.accent))
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_click(cx.listener(|app, _, _, cx| app.restore_chart(cx))),
            );
        } else {
            head = head
                .when(editable && width >= px(470.), |head| {
                    head.child(toolbar_divider(p))
                        .child(action(
                            p,
                            entity,
                            "撤销",
                            UNDO,
                            false,
                            c.can_undo(),
                            Chart::undo,
                        ))
                        .child(action(
                            p,
                            entity,
                            "重做",
                            REDO,
                            false,
                            c.can_redo(),
                            Chart::redo,
                        ))
                })
                .child(div().min_w_0().flex_1())
                .when(editable && paired, |head| {
                    head.children(self.pair_location_control(cx))
                })
                .when(editable, |head| {
                    head.child(action(
                        p,
                        entity,
                        "图形管理 · L",
                        LAYERS,
                        c.is_drawing_layers_open(),
                        true,
                        Chart::toggle_drawing_layers,
                    ))
                })
                .child(action(
                    p,
                    entity,
                    "重置视图",
                    LATEST,
                    false,
                    true,
                    Chart::reset,
                ))
                .child(chart_settings(
                    entity,
                    (editable && s.chart.is_some()).then_some(paired),
                    cx,
                ));
        }
        let plot = self.render_chart_pair(entity, width, cx).map_or_else(
            || {
                entity
                    .clone()
                    .cached(StyleRefinement::default().size_full())
                    .into_any_element()
            },
            IntoElement::into_any_element,
        );
        let area = div()
            .flex_1()
            .min_w_0()
            .h_full()
            .relative()
            .overflow_hidden()
            .child(plot)
            .when(!history, |area| area.children(self.drawing_versions(cx)));
        let d = &c.drawings;
        let mut foot = row()
            .min_h(px(34.))
            .bg(rgb(p.chart.background))
            .gap(px(6.))
            .pl(px(8.))
            // Keep the full auto button clear of AppKit's bottom-right resize corner.
            .pr(px(18.))
            .flex_shrink_0()
            .border_t_1()
            .border_color(rgb(p.chart.axis))
            .text_size(px(14.))
            .text_color(rgb(p.muted));
        let chosen = c.history.or_else(|| c.selected_preview(cx));
        if history {
            foot = foot
                .child("历史快照")
                .when(s.can_start_trade_replay(), |r| {
                    r.child(
                        self.trade_replay_button(cx).size(px(32.)).px_0().child(
                            row()
                                .size(px(24.))
                                .justify_center()
                                .child(glyph(STEP, 18., p.muted)),
                        ),
                    )
                })
                .child(div().flex_1().min_w_0().child(cutoff_label(c.as_of_ms)))
                .child(chart_footer::time_zone_menu(
                    entity,
                    p,
                    cutoff_label(c.as_of_ms),
                ));
            if let Some(mark) = chosen {
                if mark.start_ms() < c.bars[0].time.as_millisecond() || mark.end_ms() > close {
                    foot = foot.child("超出 K 线范围");
                }
                if !compact {
                    foot = foot.child(levels(p, mark));
                }
            }
        } else {
            let label = match c.tool {
                Some(Tool::Horizontal) => "单击放置水平线",
                Some(Tool::Trend) => "拖出趋势线",
                Some(Tool::Rectangle) => "拖出价格区间",
                Some(Tool::Fibonacci) if c.has_fibonacci_start() => "点击第二个锚点（0%）",
                Some(Tool::Fibonacci) => "点击第一个锚点（100%）",
                Some(Tool::Channel) if c.has_channel_baseline() => "单击另一侧确定通道宽度",
                Some(Tool::Channel) => "拖出平行通道的基准边",
                Some(Tool::Text) => "单击放置文字",
                Some(Tool::Position(Direction::Long)) => "多头 · 从入场向上拖到目标",
                Some(Tool::Position(Direction::Short)) => "空头 · 从入场向下拖到目标",
                Some(Tool::Measure) => "拖动测量 · 不附到对话",
                None => "",
            };
            let status = if s.market_loading {
                Some(div().child(format!(
                    "正在加载 {} {}…",
                    s.selected_instrument().label(),
                    s.selected_interval().label()
                )))
            } else if let Some(error) = c.drawing_error {
                Some(div().text_color(rgb(p.negative)).child(error))
            } else if c.drawings.attachments_blocked && paired {
                Some(div().child("图形留在本图 · 草稿附件属于另一周期"))
            } else if !label.is_empty() {
                Some(div().text_color(rgb(p.accent)).child(label))
            } else if d.selected.is_some_and(|i| d.is_text(i)) {
                Some(div().child("图上文字"))
            } else if let Some(mark) = chosen {
                Some(levels(p, mark))
            } else {
                older.map(|message| div().child(message))
            };
            foot = foot.child(div().flex_1().min_w_0().overflow_hidden().child(
                status.map_or_else(
                    || time_ranges(p, entity, c),
                    |status| status.whitespace_nowrap(),
                ),
            ));
            if s.can_start_trade_replay() {
                foot = foot.child(
                    self.trade_replay_button(cx).size(px(32.)).px_0().child(
                        row()
                            .size(px(24.))
                            .justify_center()
                            .child(glyph(STEP, 18., p.muted)),
                    ),
                );
            }
            let closed = jiff::Timestamp::from_millisecond(close).unwrap();
            let detail = live.unwrap_or(if online {
                "已收盘快照"
            } else {
                "模拟行情"
            });
            foot = foot.child(chart_footer::controls(
                entity,
                c,
                p,
                format!(
                    "{source} · {detail} · {} · 收盘 {} UTC",
                    cutoff_label(c.as_of_ms),
                    closed.strftime("%Y-%m-%d %H:%M"),
                ),
            ));
            if let Some(draft) = s.draft_discussion(cx) {
                let count = draft.annotations.len();
                let interval = draft.supported_key().map_or("", |key| key.interval.label());
                foot = foot.child(
                    button(p, "discuss-drawings", true)
                        .child(if tight && paired {
                            format!("回对话 · {interval} · {count}")
                        } else if tight {
                            format!("回对话 · {count}")
                        } else if paired {
                            format!("回对话 · {interval} · {count} 个标注")
                        } else {
                            format!("回对话 · {count} 个标注")
                        })
                        .desktop_tip(Tooltip::text("回到输入框核对草稿，不会自动发送"))
                        .on_click(cx.listener(|app, _, window, cx| app.return_to_chat(window, cx))),
                );
            }
        }
        div()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .flex()
            .flex_col()
            .child(head)
            .child(
                row()
                    .flex_1()
                    .min_h_0()
                    .when(c.agent_marks.iter().any(|mark| mark.selected), |r| {
                        r.on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|app, _, _, cx| {
                                app.sessions[app.current].agent_layer.clear_source();
                                cx.notify();
                            }),
                        )
                    })
                    .when(editable, |r| r.child(tools(p, entity, c, width < px(470.))))
                    .child(area),
            )
            .when(history, |pane| pane.children(self.drawing_versions(cx)))
            // A late market warning must not move the drawing tools under the pointer.
            .when(warning.is_some() || issue.is_some(), |container| {
                container.child(
                    row()
                        .flex_shrink_0()
                        .gap(px(8.))
                        .px(px(8.))
                        .py(px(4.))
                        .bg(rgb(if issue.is_some() {
                            p.error_fill
                        } else {
                            p.warning_fill
                        }))
                        .text_size(px(14.))
                        .text_color(rgb(if issue.is_some() {
                            p.negative
                        } else {
                            p.warning
                        }))
                        .children(warning.map(|s| div().flex_shrink_0().child(s)))
                        .children(issue.map(|s| div().min_w_0().child(s.to_owned()))),
                )
            })
            .when(!paired, |container| {
                container.children(self.candle_warmup_notice(entity, cx))
            })
            .child(foot)
            .child(self.fill_review(entity, false, cx))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{Chart, candle_warning};
    #[test]
    fn detects_holes_before_the_first_page_and_late_candles() {
        let mut chart = Chart::example();
        let last = chart.as_of_ms;
        assert_eq!(candle_warning(&chart, last, last), None);
        assert_eq!(candle_warning(&chart, last, last - chart.interval_ms), None);
        chart.bars.remove(chart.bars.len() - 130);
        assert_eq!(
            candle_warning(&chart, last, last),
            Some("行情有缺口 · 需连续 K 线的指标重新预热")
        );
        assert_eq!(
            candle_warning(&chart, last - chart.interval_ms, last),
            Some("行情滞后")
        );
        chart.bars.drain(..chart.bars.len() - 80);
        assert_eq!(candle_warning(&chart, last, last), Some("历史行情不足"));
    }
}
