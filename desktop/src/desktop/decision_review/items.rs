use super::{
    Desktop, OrderPane, Query, Snapshot, Target, Uuid, button, mask_button, orders, row, time,
};
use crate::{api::decision_review::OrderItemReview, desktop::Palette};
use gpui::{
    Context, Div, ParentElement, StatefulInteractiveElement, Styled, div, prelude::FluentBuilder,
    px, rgb,
};
use orders::{evidence_time, heading, metric, plan_heading};

const QUANTITY_NOTE: &str =
    "数量以各标的为单位，差额为成交量减计划量。— 表示未知，已核对的零显示为 0。";

pub(super) fn render_orders(
    page: &Snapshot,
    query: Query,
    masked: bool,
    pane: OrderPane,
    cx: &Context<Desktop>,
) -> Div {
    let Some(items) = page.order_item_reviews.as_deref() else {
        let selected = match pane {
            OrderPane::Legacy(selected) => selected,
            _ => None,
        };
        return orders::render_orders(page, query, selected, cx);
    };
    match pane {
        OrderPane::Groups(selected) => render_groups(page, items, selected, cx),
        OrderPane::Item(refs) => items
            .iter()
            .find(|item| item.refs.item_key() == refs.item_key())
            .map_or_else(
                || div().child("此截面没有该提案项的可见记录。"),
                |item| render_item(page, query, masked, item, cx),
            ),
        OrderPane::Legacy(selected) => orders::render_orders(page, query, selected, cx),
    }
}

fn render_groups(
    page: &Snapshot,
    items: &[OrderItemReview],
    selected: Option<(Uuid, Uuid)>,
    cx: &Context<Desktop>,
) -> Div {
    let p = Palette::get(cx);
    let mut groups = Vec::new();
    for item in items.iter().rev() {
        let key = item.refs.group_key();
        if !groups.contains(&key) {
            groups.push(key);
        }
    }
    let legacy = page
        .order_reviews
        .iter()
        .flatten()
        .any(|order| orders::is_legacy_order(page, order));
    let mut body = div().flex().flex_col().gap(px(8.)).when(legacy, |d| {
        d.child(
            row().child(
                button(p, "review-legacy-orders", false)
                    .child("其他批准记录")
                    .on_click(cx.listener(|app, _, _, cx| {
                        app.select_order_pane(OrderPane::Legacy(None), cx)
                    })),
            ),
        )
    });
    let index = selected
        .and_then(|key| groups.iter().position(|group| *group == key))
        .unwrap_or(0);
    let Some(&group) = groups.get(index) else {
        return body.child("此截面没有可见的逐项复盘。");
    };
    let members: Vec<_> = items
        .iter()
        .filter(|item| item.refs.group_key() == group)
        .collect();
    let group_title = if groups.len() == 1 {
        format!("提案展示 v{}", members[0].view_revision)
    } else {
        format!(
            "提案 {}/{} · 展示 v{}",
            index + 1,
            groups.len(),
            members[0].view_revision
        )
    };
    let navigation = row()
        .flex_wrap()
        .gap(px(8.))
        .child(heading(group_title))
        .children(
            [
                (
                    "review-group-prev",
                    "上一组",
                    index.checked_sub(1).and_then(|i| groups.get(i)),
                ),
                ("review-group-next", "下一组", groups.get(index + 1)),
            ]
            .into_iter()
            .filter_map(|(id, label, group)| {
                let key = *group?;
                Some(button(p, id, false).child(label).on_click(cx.listener(
                    move |app, _, _, cx| {
                        app.select_order_pane(OrderPane::Groups(Some(key)), cx);
                    },
                )))
            }),
        );
    body = body
        .child(navigation)
        .child(div().text_color(rgb(p.muted)).child(QUANTITY_NOTE));
    body.children(members.into_iter().enumerate().map(|(i, item)| {
        let refs = item.refs;
        item_card(p, item).child(
            row().child(
                button(p, format!("review-item-{i}"), false)
                    .child("查看详情")
                    .on_click(cx.listener(move |app, _, _, cx| {
                        app.select_order_pane(OrderPane::Item(refs), cx)
                    })),
            ),
        )
    }))
}

fn item_card(p: &Palette, item: &OrderItemReview) -> Div {
    let metrics = [
        ("计划量", item.target_base_quantity.as_deref()),
        ("提交量", item.submission.submitted_base_quantity.as_deref()),
        ("可见成交", item.visible_base_quantity.as_deref()),
        ("可见差额", item.quantity_delta.as_deref()),
        ("最终成交", item.actual_base_quantity.as_deref()),
        ("最终差额", item.actual_quantity_delta.as_deref()),
    ];
    div()
        .min_w_0()
        .pt(px(12.))
        .flex()
        .flex_col()
        .gap(px(8.))
        .child(heading(plan_heading(&item.plan, &item.mode)).text_size(px(16.)))
        .child(heading(
            [
                Some(decision_label(item)),
                Some(submission_label(item)),
                execution_label(item),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" · "),
        ))
        .child(
            row()
                .min_w_0()
                .flex_wrap()
                .gap_x(px(20.))
                .gap_y(px(4.))
                .children(metrics.map(|(label, value)| metric(p, label, value.or(Some("—")), ""))),
        )
}

fn decision_label(item: &OrderItemReview) -> &'static str {
    match item.decision_state.as_str() {
        "proposed" => "待决定",
        "approved" => "已批准",
        "withdrawn" => "批准后撤回",
        "rejected" => "已拒绝",
        "deferred" => "已暂缓",
        "superseded" => "已被新展示替换",
        _ => "决定状态未知",
    }
}

fn submission_label(item: &OrderItemReview) -> &'static str {
    match item.submission.state.as_str() {
        "not_sent"
            if item.decision_state == "approved" && item.submission.refs.job_ref.is_some() =>
        {
            "待发送"
        }
        "not_sent" => "未发送",
        "stopped_before_send" => "发送前已停止",
        "send_started" => "已开始发送，受理待确认",
        "accepted" if item.mode == "simulated" => "模拟器已受理",
        "accepted" => "已核实受理",
        "unavailable" if item.account_access.as_deref() == Some("revoked") => "读取授权已撤销",
        "unavailable" => "无账户读取授权",
        "rejected" => "模拟器拒单",
        _ => "提交状态未知",
    }
}

fn execution_label(item: &OrderItemReview) -> Option<&'static str> {
    Some(match item.execution_state.as_str() {
        "confirmed"
            if item
                .terminal_order
                .as_ref()
                .is_some_and(|report| report.status == "cancelled") =>
        {
            "已撤余量，最终成交已核对"
        }
        "confirmed" => "最终成交已核对",
        "observed" => "已有可见成交，最终待确认",
        "unknown" => "未见可核对成交",
        "not_sent" | "unavailable" => return None,
        _ => "成交状态未知",
    })
}

fn render_item(
    page: &Snapshot,
    query: Query,
    masked: bool,
    item: &OrderItemReview,
    cx: &Context<Desktop>,
) -> Div {
    let p = Palette::get(cx);
    let market = &item.plan.market;
    let refs = item.refs;
    let legacy = refs.approval().and_then(|approval| {
        page.order_reviews
            .iter()
            .flatten()
            .find(|order| order.refs == approval)
    });
    let source = refs.source_event_ref.or_else(|| {
        page.timeline
            .iter()
            .find(|entry| {
                entry.kind == "proposal"
                    && entry.refs.item_ref == Some(refs.item_ref)
                    && entry.refs.view_ref == Some(refs.view_ref)
            })?
            .refs
            .source_event_ref
    });
    div()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(px(12.))
        .child(item_card(p, item))
        .child(div().text_color(rgb(p.muted)).child(QUANTITY_NOTE))
        .child(
            section(p, "计划与归因")
                .when_some(item.plan.decision_plan.as_ref(), |d, plan| {
                    d.child(plan.objective.clone())
                })
                .child(item.plan.account_impact.clone())
                .child(reference(p, "提案", Some(refs.proposal_ref)))
                .child(reference(
                    p,
                    &format!("展示 v{}", item.view_revision),
                    Some(refs.view_ref),
                ))
                .child(reference(p, "提案项", Some(refs.item_ref)))
                .when_some(refs.replacement_view_ref, |d, id| {
                    d.child(reference(p, "后续展示", Some(id)))
                })
                .when_some(item.plan.system_version_ref, |d, id| {
                    d.child(reference(p, "系统版本", Some(id)))
                })
                .child(reference(p, "轮次", item.episode_ref))
                .child(
                    row()
                        .flex_wrap()
                        .gap(px(8.))
                        .child(reference(p, "来源消息", source))
                        .when_some(source, |d, id| {
                            d.child(
                                button(p, "review-item-source", false)
                                    .child("查看原消息")
                                    .on_click(cx.listener(move |app, _, _, cx| {
                                        app.load_review(query, masked, Target::Source(id), cx)
                                    })),
                            )
                        }),
                )
                .when_some(item.position_basis.as_ref(), |d, basis| {
                    d.child(orders::render_position_basis(p, market, basis))
                        .child(reference(
                            p,
                            &basis.revision.map_or_else(
                                || "持仓观测记录".into(),
                                |v| format!("持仓观测 v{v}"),
                            ),
                            basis.record_ref,
                        ))
                }),
        )
        .child(
            section(p, "逐项决定")
                .when(item.decisions.is_empty(), |d| {
                    d.child("此截面没有已受理的选择。")
                })
                .children(item.decisions.iter().enumerate().map(|(i, decision)| {
                    let action = match decision.action.as_str() {
                        "approve" => "批准",
                        "defer" => "暂缓",
                        "reject" => "拒绝",
                        _ => "未知选择",
                    };
                    div()
                        .child(
                            row()
                                .flex_wrap()
                                .gap(px(8.))
                                .child(heading(action))
                                .child(evidence_time(
                                    p,
                                    decision.at_ms,
                                    decision.known_at_ms,
                                    "发生于",
                                ))
                                .child(mask_button(
                                    page,
                                    query,
                                    decision.known_at_ms,
                                    format!("review-item-mask-decision-{i}"),
                                    cx,
                                )),
                        )
                        .child(reference(p, "决定", Some(decision.refs.decision_ref)))
                        .when(decision.refs.view_ref != refs.view_ref, |d| {
                            d.child(reference(p, "决定所用展示", Some(decision.refs.view_ref)))
                        })
                })),
        )
        .when_some(legacy, |d, order| {
            d.child(
                section(p, "批准时已知的依据").children(
                    order
                        .known_at_approval
                        .iter()
                        .filter(|evidence| {
                            !matches!(evidence.kind.as_str(), "proposal" | "decision")
                        })
                        .map(|evidence| orders::render_evidence(p, evidence)),
                ),
            )
        })
        .child(
            section(p, "提交记录")
                .child(submission_label(item))
                .when_some(item.submission.sent_at_ms, |d, sent| {
                    d.child(format!("开始发送于 {} UTC", time(sent)))
                })
                .children(
                    [
                        ("发送任务", item.submission.refs.job_ref),
                        ("提交尝试", item.submission.refs.attempt_ref),
                        ("计算依据", item.submission.refs.calculation_ref),
                        ("提交回执", item.submission.refs.receipt_ref),
                    ]
                    .into_iter()
                    .filter_map(|(label, id)| id.map(|id| reference(p, label, Some(id)))),
                ),
        )
        .when_some(legacy, |d, order| d.child(orders::render_prices(order, cx)))
        .when_some(item.terminal_order.as_ref(), |d, report| {
            let status = match report.status.as_str() {
                "filled" => "已成交完毕",
                "cancelled" => "已撤单",
                _ => "终态未知",
            };
            let alignment = if report.fills_match_report {
                "回报累计与逐笔已核对"
            } else {
                "回报累计与逐笔尚未核对，最终数量待确认"
            };
            d.child(
                section(p, "模拟终态回报")
                    .child(format!("{status} · {alignment}"))
                    .child(metric(
                        p,
                        "回报累计",
                        Some(&report.reported_filled_base_quantity),
                        market,
                    ))
                    .when_some(
                        legacy.and_then(|order| order.cancellation.as_ref()).filter(
                            |cancellation| {
                                cancellation.known_at_ms == report.known_at_ms
                                    && cancellation.observed_at_ms == report.observed_at_ms
                            },
                        ),
                        |d, cancellation| {
                            d.child(metric(
                                p,
                                "撤销量",
                                Some(&cancellation.cancelled_base_quantity),
                                market,
                            ))
                        },
                    )
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(8.))
                            .child(evidence_time(
                                p,
                                report.observed_at_ms,
                                report.known_at_ms,
                                "观测于",
                            ))
                            .child(mask_button(
                                page,
                                query,
                                report.known_at_ms,
                                "review-item-mask-terminal".into(),
                                cx,
                            )),
                    )
                    .child(reference(p, "终态观测", Some(report.refs.record_ref)))
                    .child(reference(p, "订单", Some(report.refs.order_ref))),
            )
        })
        .child(
            section(p, "可见逐笔")
                .when(item.executions.is_empty(), |d| {
                    d.child("此截面没有可核对的逐笔成交。")
                })
                .children(item.executions.iter().enumerate().map(|(i, fill)| {
                    orders::render_fill(page, query, market, i, fill, cx)
                        .child(reference(p, "成交", Some(fill.refs.fill_ref)))
                        .when_some(fill.source.as_ref(), |d, source| d.child(source.clone()))
                        .when_some(fill.refs.record_ref, |d, id| {
                            d.child(reference(p, "成交观测", Some(id)))
                        })
                        .when_some(fill.refs.order_ref, |d, id| {
                            d.child(reference(p, "成交所属订单", Some(id)))
                        })
                        .when_some(fill.episode_ref, |d, id| {
                            d.child(reference(p, "成交归属轮次", Some(id)))
                        })
                        .when_some(fill.refs.attribution_record_ref, |d, id| {
                            d.child(reference(p, "成交归因记录", Some(id)))
                        })
                })),
        )
}

fn section(p: &Palette, title: &'static str) -> Div {
    div()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(px(8.))
        .pt(px(12.))
        .child(heading(title).text_size(px(16.)).text_color(rgb(p.text)))
}

fn reference(p: &Palette, label: &str, id: Option<Uuid>) -> Div {
    row()
        .min_w_0()
        .flex_wrap()
        .gap_x(px(8.))
        .text_color(rgb(p.muted))
        .child(label.to_owned())
        .child(
            div()
                .min_w_0()
                .child(id.map_or_else(|| "未关联".into(), |id| id.to_string())),
        )
}
