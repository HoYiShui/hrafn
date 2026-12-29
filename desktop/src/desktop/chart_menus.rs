use super::*;
use crate::desktop::tooltip::{Tooltip, TooltipExt};

struct ParameterEditor {
    fields: [Entity<TextInput>; 9],
    error: &'static str,
}

impl ParameterEditor {
    fn render(
        &self,
        editor: Entity<Option<Self>>,
        chart: Entity<Chart>,
        p: &'static Palette,
    ) -> Div {
        let mut form = div()
            .w(px(320.))
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(heading(p, "自定义指标 · 多个周期用 / 分隔"));
        for (index, label) in [
            "EMA 四线",
            "EMA 单线",
            "VWAP 日/周/月或根数",
            "SMA / BOLL 周期",
            "BOLL 标准差倍数",
            "VOL 均量周期",
            "RSI 周期",
            "MACD 快/慢/信号",
            "ATR 周期",
        ]
        .into_iter()
        .enumerate()
        {
            form = form.child(
                row()
                    .child(div().w(px(148.)).text_size(px(14.)).child(label))
                    .child(
                        window_button_probe!(div(), format!("indicator-field-{index}"))
                            .flex_1()
                            .min_w_0()
                            .bg(rgb(p.subtle))
                            .rounded(px(8.))
                            .px(px(8.))
                            .py(px(4.))
                            .child(self.fields[index].clone()),
                    ),
            );
        }
        let cancel = editor.clone();
        form.child(heading(
            p,
            if self.error.is_empty() {
                "连续数据不足时显示 —"
            } else {
                self.error
            },
        ))
        .child(
            row()
                .gap(px(8.))
                .child(button(p, "indicator-cancel", false).child("取消").on_click(
                    move |_, _, cx| {
                        cancel.update(cx, |state, cx| {
                            *state = None;
                            cx.notify();
                        });
                    },
                ))
                .child(button(p, "indicator-apply", true).child("应用").on_click(
                    move |_, _, cx| {
                        editor.update(cx, |state, cx| {
                            let Some(draft) = state else { return };
                            let fields = draft
                                .fields
                                .each_ref()
                                .map(|f| f.read(cx).committed().to_string());
                            match chart.read(cx).indicators.edited(fields) {
                                Ok(settings) => {
                                    chart.update(cx, |c, cx| {
                                        c.indicators = settings;
                                        cx.notify();
                                    });
                                    *state = None;
                                }
                                Err(error) => draft.error = error,
                            }
                            cx.notify();
                        });
                    },
                )),
        )
    }
}

fn heading(p: &'static Palette, text: &'static str) -> Div {
    div()
        .h(px(24.))
        .text_size(px(14.))
        .text_color(rgb(p.muted))
        .child(text)
}

pub(in crate::desktop) fn intervals(
    slot: Option<usize>,
    current: Interval,
    occupied: Option<Interval>,
    cx: &Context<Desktop>,
    select: impl Fn(&mut Desktop, Interval, &mut Context<Desktop>) + 'static,
) -> Popover {
    let p = Palette::get(cx);
    let desktop = cx.weak_entity();
    let prefix = slot.map_or_else(
        || "chart-interval".into(),
        |slot| format!("chart-pair-{slot}"),
    );
    let trigger = button(p, format!("{prefix}-trigger"), false)
        .h(px(30.))
        .px(px(7.))
        .rounded(px(5.))
        .text_color(rgb(p.text))
        .aria_label(format!("图表周期 {}", current.chart_label()))
        .child(current.chart_label())
        .child(glyph(CHEVRON, 14., p.muted));
    Popover::with_opener(
        ("chart-intervals", slot.unwrap_or(2)),
        move |toggle| trigger.on_click(move |_, window, cx| toggle(window, cx)),
        move |close, _, cx| {
            let p = Palette::get(cx);
            let select = std::rc::Rc::new(select);
            let mut content = div().w(px(208.)).flex().flex_col().gap(px(5.)).child(
                heading(p, "图表周期")
                    .text_color(rgb(p.text))
                    .font_weight(FontWeight::SEMIBOLD),
            );
            for (label, intervals) in [
                ("分钟", &Interval::ALL[..1]),
                ("小时", &Interval::ALL[1..3]),
                ("日", &Interval::ALL[3..]),
            ] {
                let mut choices = row().gap(px(6.));
                for &interval in intervals {
                    let active = interval == current;
                    let disabled = occupied == Some(interval);
                    let desktop = desktop.clone();
                    let close = close.clone();
                    let select = select.clone();
                    let choice = button(p, format!("{prefix}-{}", interval.label()), false)
                        .w(px(62.))
                        .h(px(28.))
                        .rounded(px(6.))
                        .border_1()
                        .border_color(rgb(if active { p.chart.tag } else { p.border }))
                        .text_color(rgb(if active { p.chart.tag_text } else { p.text }))
                        .when(active, |b| b.bg(rgb(p.chart.tag)))
                        .child(interval.chart_label());
                    choices = choices.child(if disabled {
                        choice
                            .opacity(0.38)
                            .tab_stop(false)
                            .cursor_default()
                            .desktop_tip(Tooltip::text("已在另一图使用"))
                    } else {
                        choice.on_click(move |_, window, cx| {
                            close(window, cx);
                            let _ = desktop.update(cx, |app, cx| select(app, interval, cx));
                        })
                    });
                }
                content = content
                    .child(heading(p, label).h(px(18.)).text_size(px(11.)).mt(px(3.)))
                    .child(choices);
            }
            content
        },
    )
}

pub(super) fn instruments(current: Instrument, compact: bool, cx: &Context<Desktop>) -> Popover {
    let p = Palette::get(cx);
    let desktop = cx.weak_entity();
    let trigger = button(p, "chart-instrument", false)
        .role(Role::Button)
        .aria_label("切换交易对")
        .desktop_tip(Tooltip::text("切换交易对"))
        .tab_index(0)
        .focus_ring(cx)
        .w(px(if compact { 62. } else { 76. }))
        .h(px(28.))
        .rounded(px(15.))
        .bg(rgb(p.subtle))
        .px_0()
        .gap(px(4.))
        .text_color(rgb(p.text))
        .font_weight(FontWeight::BOLD)
        .child(current.label())
        .child(glyph(CHEVRON, 16., p.muted));
    Popover::with_opener(
        "chart-markets",
        move |toggle| trigger.on_click(move |_, window, cx| toggle(window, cx)),
        move |close, _, cx| {
            let p = Palette::get(cx);
            let mut content = div()
                .w(px(168.))
                .flex()
                .flex_col()
                .gap(px(4.))
                .child(heading(p, "永续合约"));
            for instrument in Instrument::ALL {
                let desktop = desktop.clone();
                let close = close.clone();
                let active = instrument == current;
                let name = match instrument {
                    Instrument::Btc => "Bitcoin",
                    Instrument::Eth => "Ethereum",
                    Instrument::Sol => "Solana",
                };
                content = content.child(
                    button(p, instrument.label(), active)
                        .w_full()
                        .h(px(32.))
                        .justify_start()
                        .gap(px(8.))
                        .child(
                            div()
                                .w(px(34.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(instrument.label()),
                        )
                        .child(div().text_size(px(14.)).child(name))
                        .when(active, |b| b.child(div().flex_1()).child("✓"))
                        .on_click(move |_, window, cx| {
                            close(window, cx);
                            let _ =
                                desktop.update(cx, |app, cx| app.switch_instrument(instrument, cx));
                        }),
                );
            }
            content
        },
    )
}

pub(super) fn indicators(entity: &Entity<Chart>, c: &Chart, compact: bool, cx: &App) -> Popover {
    let p = Palette::get(cx);
    let chart = entity.clone();
    let opening = entity.clone();
    let trigger = button(
        p,
        "indicator-trigger",
        c.indicators.active() || c.show_ema || c.show_volume,
    )
    .role(Role::Button)
    .aria_label("技术指标")
    .tab_index(0)
    .focus_ring(cx)
    .px(px(if compact { 4. } else { 8. }))
    .child(glyph(INDICATORS, 21., p.text))
    .when(!compact, |b| b.child("指标"))
    .child(glyph(CHEVRON, 14., p.muted))
    .desktop_tip(Tooltip::text("技术指标 · 按已收盘 K 线计算"));
    Popover::with_opener(
        ("chart-indicators", entity.entity_id()),
        move |toggle| {
            trigger.on_click(move |_, window, cx| {
                opening.update(cx, |chart, cx| {
                    cx.emit(crate::chart::ChartActivated);
                    chart.cancel();
                    cx.notify();
                });
                toggle(window, cx);
            })
        },
        move |_, window, cx| {
            let p = Palette::get(cx);
            let editor =
                window.use_keyed_state(("indicator-editor", chart.entity_id()), cx, |_, _| {
                    None::<ParameterEditor>
                });
            if let Some(draft) = editor.read(cx) {
                return draft.render(editor.clone(), chart, p);
            }
            let option = |id: &'static str, title: &'static str, on, set: fn(&mut Chart, bool)| {
                let target = chart.clone();
                button(p, id, on)
                    .flex_1()
                    .h(px(32.))
                    .justify_start()
                    .gap(px(8.))
                    .child(div().w(px(14.)).child(if on { "✓" } else { "" }))
                    .child(title)
                    .on_click(move |_, _, cx| {
                        target.update(cx, |c, cx| {
                            set(c, !on);
                            cx.notify();
                        });
                    })
            };
            let preset =
                |id: &'static str, value: String, hint: &'static str, next: fn(&mut Chart)| {
                    let target = chart.clone();
                    button(p, id, false)
                        .h(px(28.))
                        .px(px(4.))
                        .text_size(px(14.))
                        .bg(rgb(p.subtle))
                        .desktop_tip(Tooltip::text(hint))
                        .child(format!("{value}  ›"))
                        .on_click(move |_, _, cx| {
                            target.update(cx, |c, cx| {
                                next(c);
                                cx.notify();
                            });
                        })
                };
            let c = chart.read(cx);
            let i = c.indicators;
            let [fast, slow, signal] = i.macd_lengths();
            let length = |id: &'static str| {
                preset(
                    id,
                    i.length().to_string(),
                    "均线与布林中轨共用周期 · 20 / 10 / 50",
                    |c| c.indicators.average_period.next(),
                )
            };
            div()
                .w(px(280.))
                .flex()
                .flex_col()
                .gap(px(4.))
                .child(heading(p, "主图 · 已收盘 K 线"))
                .child(
                    option("study-ema", "EMA  均线组", c.show_ema, |c, v| {
                        c.show_ema = v
                    })
                    .child(div().flex_1())
                    .child(
                        div()
                            .text_size(px(14.))
                            .child(i.group().map(|n| n.to_string()).join(" / ")),
                    ),
                )
                .child(
                    row()
                        .gap(px(4.))
                        .child(option("study-ema-single", "EMA  单线", i.ema, |c, v| {
                            c.indicators.ema = v
                        }))
                        .child(preset(
                            "ema-length",
                            i.ema_length().to_string(),
                            "指数均线周期 · 20 / 9 / 50",
                            |c| c.indicators.ema_period.next(),
                        )),
                )
                .child(
                    row()
                        .gap(px(4.))
                        .child(option(
                            "study-vwap",
                            "VWAP  成交量加权均价",
                            i.vwap,
                            |c, v| c.indicators.vwap = v,
                        ))
                        .child(preset(
                            "vwap-anchor",
                            i.anchor_label(),
                            "按 UTC 日 / 周一 / 月初重算 · 缺口后重新累计",
                            |c| c.indicators.vwap_anchor.next(),
                        )),
                )
                .child(
                    row()
                        .gap(px(4.))
                        .child(option("study-sma", "SMA  简单均线", i.sma, |c, v| {
                            c.indicators.sma = v
                        }))
                        .child(length("sma-length")),
                )
                .child(
                    row()
                        .gap(px(4.))
                        .child(option("study-boll", "BOLL  布林带", i.boll, |c, v| {
                            c.indicators.boll = v
                        }))
                        .child(length("boll-length"))
                        .child(preset(
                            "boll-range",
                            format!("{}σ", i.deviations()),
                            "标准差倍数 · 2 / 1.5 / 2.5",
                            |c| c.indicators.band_width.next(),
                        )),
                )
                .child(
                    row()
                        .gap(px(4.))
                        .child(option(
                            "study-vol",
                            "VOL  成交量",
                            c.show_volume,
                            |c, v| c.show_volume = v,
                        ))
                        .child(preset(
                            "vol-length",
                            format!("MA {}", i.volume_length()),
                            "平均成交量周期 · 20 / 5 / 10",
                            |c| c.indicators.volume_period.next(),
                        )),
                )
                .child(div().h(px(1.)).bg(rgb(p.border)).my(px(4.)))
                .child(heading(p, "副图 · 共用时间轴"))
                .child(
                    row()
                        .gap(px(4.))
                        .child(option("study-rsi", "RSI  相对强弱", i.rsi, |c, v| {
                            c.indicators.rsi = v
                        }))
                        .child(preset(
                            "rsi-length",
                            i.rsi_length().to_string(),
                            "RSI 周期 · 14 / 7 / 21",
                            |c| c.indicators.rsi_period.next(),
                        )),
                )
                .child(
                    row()
                        .gap(px(4.))
                        .child(option("study-macd", "MACD", i.macd, |c, v| {
                            c.indicators.macd = v
                        }))
                        .child(preset(
                            "macd-length",
                            format!("{fast} / {slow} / {signal}"),
                            "快线 / 慢线 / 信号线 · 点击切换预设",
                            |c| c.indicators.macd_periods.next(),
                        )),
                )
                .child(
                    row()
                        .gap(px(4.))
                        .child(option(
                            "study-atr",
                            "ATR  平均真实波幅",
                            i.atr,
                            |c, v| c.indicators.atr = v,
                        ))
                        .child(preset(
                            "atr-length",
                            i.atr_length().to_string(),
                            "Wilder 平滑周期 · 14 / 7 / 21",
                            |c| c.indicators.atr_period.next(),
                        )),
                )
                .child(
                    button(p, "indicator-edit", false)
                        .child("自定义参数…")
                        .on_click(move |_, window, cx| {
                            let fields = i.fields().map(|text| {
                                cx.new(|cx| {
                                    let mut input = TextInput::new(window, cx);
                                    input.set_text(&text, cx);
                                    input
                                })
                            });
                            editor.update(cx, |state, cx| {
                                *state = Some(ParameterEditor { fields, error: "" });
                                cx.notify();
                            });
                        }),
                )
        },
    )
}
