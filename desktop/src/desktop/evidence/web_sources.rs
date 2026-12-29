use super::*;
use crate::api::web_sources::{BodyCoverage, WebItem, WebObservation, WebSourceReceipt};
use crate::desktop::tooltip::{Tooltip, TooltipExt};

impl Desktop {
    pub(in crate::desktop) fn render_web_sources(
        &self,
        index: usize,
        message: &Message,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<Div> {
        let calls = message.web_sources();
        let first = calls.first()?;
        let preferred = calls
            .iter()
            .find(|call| matches!(call.receipt, WebSourceReceipt::Fetch { .. }))
            .unwrap_or(first);
        let event = message.id();
        let open = message.web_source_open;
        let toggle = web_source_button(
            (index, event),
            SourceControl::Toggle(open.unwrap_or(preferred.tool.tool_call_ref)),
            format!("reply-sources-{event}"),
            format!(
                "{} 来源 · {} 次调用",
                if open.is_some() { "▾" } else { "▸" },
                calls.len()
            )
            .into(),
            open.is_some(),
            desktop.clone(),
            p,
        );
        let mut control = div().min_w_0().child(row().child(toggle));
        if message.reveal_web_source && open.is_some() {
            // The reply can exceed the viewport. Reveal just the receipt once,
            // after wrapping and list remeasurement, without anchoring the row top.
            let target = desktop.downgrade();
            control = control.on_children_prepainted(move |children, _, cx| {
                let [header, panel] = children.as_slice() else {
                    return;
                };
                let (top, bottom) = (header.top(), panel.bottom());
                let target = target.clone();
                cx.defer(move |cx| {
                    let _ = target.update(cx, |app, cx| {
                        if app.current != index {
                            return;
                        }
                        let conversation = &mut app.sessions[index].conversation;
                        let Some(message) =
                            conversation.messages.iter_mut().find(|m| m.id() == event)
                        else {
                            return;
                        };
                        if message.web_source_open != open
                            || !std::mem::take(&mut message.reveal_web_source)
                        {
                            return;
                        }
                        let scroll = &conversation.scroll;
                        let view = scroll.viewport_bounds();
                        let delta = (bottom - view.bottom() + px(8.))
                            .max(px(0.))
                            .min(top - view.top());
                        if delta != px(0.) {
                            scroll.scroll_by(delta);
                            app.invalidate_timeline(index, cx);
                        }
                    });
                });
            });
        }
        let Some(selected) = calls
            .iter()
            .find(|call| Some(call.tool.tool_call_ref) == open)
        else {
            return Some(control);
        };
        let tabs = row()
            .min_w_0()
            .flex_wrap()
            .gap(px(4.))
            .children(calls.iter().enumerate().map(|(i, call)| {
                let name = match &call.receipt {
                    WebSourceReceipt::Search { .. } => "检索",
                    WebSourceReceipt::Fetch {
                        coverage: Some(page),
                        ..
                    } if page.start > 0 => "续读",
                    WebSourceReceipt::Fetch { .. } => "原文",
                    WebSourceReceipt::Failed { .. } => "未取得",
                };
                let id = call.tool.tool_call_ref;
                web_source_button(
                    (index, event),
                    SourceControl::Tab(id),
                    format!("source-tab-{id}"),
                    format!("{} {}", i + 1, name).into(),
                    Some(id) == open,
                    desktop.clone(),
                    p,
                )
            }));
        Some(
            control.child(
                div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .p(px(12.))
                    .rounded(px(8.))
                    .bg(rgb(p.surface))
                    .border_1()
                    .border_color(rgb(p.border))
                    .child(tabs)
                    .child(
                        div()
                            .id(format!("source-receipt-{}", selected.tool.tool_call_ref))
                            .max_h(px(300.))
                            .overflow_y_scroll()
                            .child(render_web_receipt(
                                desktop,
                                p,
                                selected.tool.tool_call_ref,
                                &selected.receipt,
                            )),
                    ),
            ),
        )
    }
}

#[derive(Clone, Copy)]
pub(in crate::desktop) enum SourceControl {
    Toggle(Uuid),
    Tab(Uuid),
}

pub(in crate::desktop) fn web_source_button(
    (index, event): (usize, Uuid),
    control: SourceControl,
    id: String,
    label: SharedString,
    open: bool,
    desktop: Entity<Desktop>,
    p: &'static Palette,
) -> impl IntoElement + use<> {
    let selected = match control {
        SourceControl::Toggle(id) | SourceControl::Tab(id) => Some(id),
    };
    button(p, id, open)
        .h(px(28.))
        .text_size(px(14.))
        .text_color(rgb(p.accent))
        .map(|button| match control {
            SourceControl::Tab(_) => button.aria_selected(open),
            SourceControl::Toggle(_) => button.aria_expanded(open),
        })
        .child(label)
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .on_click(move |_, _, cx| {
            desktop.update(cx, |app, cx| {
                if app.current != index {
                    return;
                }
                let conversation = &mut app.sessions[index].conversation;
                let Some((row, message)) =
                    conversation
                        .messages
                        .iter_mut()
                        .enumerate()
                        .find(|(_, message)| {
                            message.id() == event
                                && message
                                    .web_sources()
                                    .iter()
                                    .any(|call| Some(call.tool.tool_call_ref) == selected)
                        })
                else {
                    return;
                };
                if message.web_source_open == selected && matches!(control, SourceControl::Tab(_)) {
                    return;
                }
                message.select_web_source(selected.filter(|_| message.web_source_open != selected));
                conversation.scroll.remeasure_items(row..row + 1);
                app.take_over_workspace(cx);
                app.invalidate_timeline(index, cx);
            });
        })
}

fn render_web_receipt(
    desktop: &Entity<Desktop>,
    p: &'static Palette,
    call: Uuid,
    receipt: &WebSourceReceipt,
) -> Div {
    let panel = div().w_full().min_w_0().flex().flex_col().gap(px(4.));
    match receipt {
        WebSourceReceipt::Failed {
            error,
            attempted_at_ms,
        } => {
            let reason = match error.as_str() {
                "unsupported_url" => "链接超出当前工具支持范围",
                "item_unavailable" => "当前公开来源未返回该条目",
                _ => "当前公开来源不可用",
            };
            panel
                .child(evidence_meta(
                    p,
                    format!("尝试取得 {} · {reason}", utc(*attempted_at_ms)),
                ))
                .child(evidence_meta(p, "无可核对的网页正文"))
        }
        WebSourceReceipt::Search {
            observation,
            items,
            truncated,
        } => {
            let coverage = if *truncated {
                " · 结果已截断"
            } else {
                ""
            };
            panel
                .child(render_observation(p, observation))
                .child(evidence_meta(
                    p,
                    format!(
                        "检索范围仅限此来源的公开 Feed · {} 条匹配{coverage} · 未读正文",
                        items.len()
                    ),
                ))
                .child(render_web_link(
                    desktop,
                    p,
                    call,
                    format!("source-feed-{call}"),
                    &observation.feed_url,
                ))
                .children(
                    items
                        .iter()
                        .enumerate()
                        .map(|(i, item)| render_web_item(desktop, p, call, i, item)),
                )
        }
        WebSourceReceipt::Fetch {
            observation,
            item,
            characters_read,
            coverage,
        } => {
            let body = coverage
                .as_ref()
                .filter(|value| value.unit == "utf16_code_units");
            panel
                .child(render_observation(p, observation))
                .child(render_web_item(desktop, p, call, 0, item))
                .child(render_body_coverage(p, *characters_read, body))
        }
    }
}

fn render_observation(p: &'static Palette, observation: &WebObservation) -> Div {
    let publisher = match observation.source.as_str() {
        "ecb" => "欧洲央行 ECB",
        "boc" => "加拿大央行 Bank of Canada",
        "bea" => "美国经济分析局 BEA",
        "fed" => "美联储 Federal Reserve",
        "kraken" => "Kraken",
        "coinbase" => "Coinbase",
        name => name,
    };
    let cutoff = observation.known_at_ms.map_or_else(
        || "未指定截止".into(),
        |ms| {
            let timing = if observation.observed_after_cutoff {
                "截止后取得"
            } else {
                "截止前或当时取得"
            };
            format!("截止 {} · {timing}", utc(ms))
        },
    );
    evidence_meta(
        p,
        format!(
            "{publisher} · 取得 {} · {cutoff}",
            utc(observation.retrieved_at_ms)
        ),
    )
}

fn render_web_item(
    desktop: &Entity<Desktop>,
    p: &'static Palette,
    call: Uuid,
    i: usize,
    item: &WebItem,
) -> Div {
    let freshness = item.freshness.as_ref();
    let claims = freshness
        .map(|facts| {
            facts
                .publication_claims
                .iter()
                .filter_map(|claim| {
                    let origin = match claim.field.as_str() {
                        "fed_rss_pub_date" | "ecb_rss_pub_date" | "boc_rss_dc_date"
                        | "bea_rss_pub_date" => "Feed",
                        "bea_release_embargo" => "原文预定发布",
                        "fed_release_header"
                        | "ecb_page_publication_date"
                        | "boc_page_publication_date" => "原文",
                        "kraken_incident_created_at" | "coinbase_incident_created_at" => "事件列表",
                        "coinbase_incident_detail_created_at" => "事件详情",
                        _ => "来源记录",
                    };
                    let date = claim
                        .at_ms
                        .map(utc)
                        .or_else(|| claim.on.as_ref().map(|day| format!("{day}（仅日期）")))?;
                    Some(format!("{origin} {date}"))
                })
                .collect::<Vec<_>>()
                .join(" · ")
        })
        .filter(|value| !value.is_empty());
    let publication = item
        .published_at_ms
        .map(utc)
        .or(claims)
        .unwrap_or_else(|| "未知".into());
    let availability = match freshness.map(|facts| facts.availability.as_str()) {
        Some("observed_by_cutoff") => " · 截止前或当时已观察",
        Some("publication_after_cutoff") if item.publication == "after_cutoff" => "",
        Some("publication_after_cutoff") => " · 发布晚于截止",
        Some("no_cutoff") => "",
        _ if item.publication == "no_cutoff" => "",
        _ => " · 截止时可见性未验证",
    };
    div()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(px(4.))
        .border_t_1()
        .border_color(rgb(p.border))
        .pt(px(4.))
        .child(evidence_text(p, item.title.clone()))
        .child(render_web_link(
            desktop,
            p,
            call,
            format!("source-copy-{call}-{i}"),
            &item.url,
        ))
        .when_some(
            freshness.and_then(|facts| facts.event_at_ms),
            |panel, start| panel.child(evidence_meta(p, format!("事件开始 {}", utc(start)))),
        )
        .child(evidence_meta(
            p,
            format!(
                "发布 {publication} · {}{availability}",
                cutoff_timing(&item.publication)
            ),
        ))
        .when_some(
            item.updated_at_ms.map(utc).or_else(|| {
                freshness.and_then(|facts| {
                    facts
                        .updated_on
                        .as_ref()
                        .map(|date| format!("{date}（仅日期）"))
                })
            }),
            |panel, update| {
                panel.child(evidence_meta(
                    p,
                    format!("更新 {update} · {}", cutoff_timing(&item.latest_update)),
                ))
            },
        )
        .when(
            freshness.is_some_and(|facts| facts.publication_conflict),
            |panel| panel.child(evidence_meta(p, "来源的发布时间记录有冲突")),
        )
        .when(
            freshness.is_some_and(|facts| facts.update_conflict),
            |panel| panel.child(evidence_meta(p, "来源的更新时间记录有冲突")),
        )
}

fn shows_web_source(app: &Desktop, call: Uuid, url: &str) -> bool {
    if app.is_navigation_revoked(app.current) {
        return false;
    }
    app.sessions[app.current]
        .conversation
        .messages
        .iter()
        .filter(|message| message.web_source_open == Some(call))
        .flat_map(Message::web_sources)
        .any(|source| {
            source.tool.tool_call_ref == call
                && match &source.receipt {
                    WebSourceReceipt::Search {
                        observation, items, ..
                    } => observation.feed_url == url || items.iter().any(|item| item.url == url),
                    WebSourceReceipt::Fetch { item, .. } => item.url == url,
                    WebSourceReceipt::Failed { .. } => false,
                }
        })
}

fn render_web_link(
    desktop: &Entity<Desktop>,
    p: &'static Palette,
    call: Uuid,
    id: String,
    url: &str,
) -> Div {
    let value = url.to_owned();
    let source = value.clone();
    let owner = desktop.downgrade();
    let copy_owner = owner.clone();
    row()
        .w_full()
        .min_w_0()
        .gap(px(4.))
        .child(
            evidence_meta(p, value.clone())
                .flex_1()
                .truncate()
                .text_color(rgb(p.accent)),
        )
        .child(
            button(p, format!("open-{id}"), false)
                .h(px(28.))
                .child("打开原文")
                .on_click(move |_, window, cx| {
                    let _ = owner.update(cx, |app, cx| {
                        if !shows_web_source(app, call, &source) {
                            return;
                        }
                        app.open_dock(dock::Tab::Browser, window, cx);
                        app.open_browser_url(source.clone(), window, cx);
                    });
                }),
        )
        .child(
            button(p, id, false)
                .h(px(28.))
                .text_size(px(14.))
                .child("复制链接")
                .desktop_tip(Tooltip::text(value.clone()))
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(move |_, _, cx| {
                    let _ = copy_owner.update(cx, |app, cx| {
                        if shows_web_source(app, call, &value) {
                            super::super::conversation_actions::copy_text(cx, value.clone());
                        }
                    });
                }),
        )
}

fn render_body_coverage(
    p: &'static Palette,
    characters_read: usize,
    coverage: Option<&BodyCoverage>,
) -> Div {
    let Some(coverage) = coverage else {
        return evidence_meta(
            p,
            format!("旧版回执 · 此次返回 {characters_read} UTF-16 单元 · 正文完整性未知"),
        );
    };
    let ranges = coverage
        .ranges
        .iter()
        .map(|(start, end)| format!("[{start}, {end})"))
        .collect::<Vec<_>>()
        .join("、");
    let status = if coverage.complete {
        "已完整覆盖取得的正文"
    } else {
        "正文读取不完整"
    };
    div()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(px(4.))
        .child(evidence_meta(
            p,
            format!("{status} · 总计 {} UTF-16 单元", coverage.total),
        ))
        .child(evidence_meta(
            p,
            format!(
                "回复前已读 {ranges} · 本次 [{}, {})",
                coverage.start, coverage.end
            ),
        ))
}

fn utc(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms)
        .map(|time| format!("{} UTC", time.strftime("%Y-%m-%d %H:%M:%S%.3f")))
        .unwrap_or_else(|_| "未知".into())
}

fn cutoff_timing(timing: &str) -> &'static str {
    match timing {
        "after_cutoff" => "晚于截止",
        "by_cutoff" => "截至指定时间",
        "no_cutoff" => "无截止比较",
        _ => "与截止的关系未知",
    }
}
