use super::{Desktop, OrderPane, OrderRefs, Query, Snapshot, button, mask_button, row, time};
use crate::{
    api::decision_review::{ApprovalEvidence, Execution, OrderPlan, OrderReview, PositionBasis},
    desktop::Palette,
};
use gpui::{
    Context, Div, FontWeight, ParentElement, StatefulInteractiveElement, Styled, div,
    prelude::FluentBuilder, px, rgb,
};

pub(super) fn render_orders(
    page: &Snapshot,
    query: Query,
    selected: Option<OrderRefs>,
    cx: &Context<Desktop>,
) -> Div {
    let p = Palette::get(cx);
    let Some(orders) = page.order_reviews.as_ref() else {
        return div().child("当前 Core 未提供订单对照。");
    };
    let orders: Vec<_> = orders
        .iter()
        .filter(|order| is_legacy_order(page, order))
        .collect();
    let Some(order) = orders
        .iter()
        .find(|order| Some(order.refs) == selected)
        .copied()
        .or_else(|| orders.first().copied())
    else {
        return div().child("此截面没有可见的订单对照。");
    };
    let choices = row()
        .gap(px(8.))
        .flex_wrap()
        .children(orders.iter().enumerate().map(|(i, choice)| {
            let id = choice.refs;
            button(p, format!("review-order-{i}"), id == order.refs)
                .child(format!("{} · 第 {} 项", choice.plan.market, i + 1))
                .on_click(cx.listener(move |app, _, _, cx| {
                    app.select_order_pane(OrderPane::Legacy(Some(id)), cx);
                }))
        }));
    div()
        .flex()
        .flex_col()
        .gap(px(12.))
        .child(choices)
        .child(render_order(page, query, order, cx))
}

pub(super) fn is_legacy_order(page: &Snapshot, order: &OrderReview) -> bool {
    !page
        .order_item_reviews
        .iter()
        .flatten()
        .any(|item| item.refs.approval() == Some(order.refs))
}

pub(super) fn plan_heading(plan: &OrderPlan, mode: &str) -> String {
    let mode = match mode {
        "simulated" => "模拟",
        "mainnet" => "主网记录",
        _ => "来源待核实",
    };
    let side = match plan.side.as_str() {
        "buy" => "买入",
        "sell" => "卖出",
        _ => "方向未知",
    };
    let effect = match plan.position_effect.as_str() {
        "reduce" => "减仓",
        "increase" => "增仓",
        _ => "持仓影响未知",
    };
    format!("{} · {effect} · {side} · {mode}", plan.market)
}

fn render_order(page: &Snapshot, query: Query, order: &OrderReview, cx: &Context<Desktop>) -> Div {
    let p = Palette::get(cx);
    let market = order.plan.market.as_str();
    let objective = order
        .plan
        .decision_plan
        .as_ref()
        .map_or(order.plan.account_impact.as_str(), |plan| &plan.objective);
    let approved = order.approved_at_ms;
    let approved_at = row()
        .flex_wrap()
        .gap(px(8.))
        .child(div().text_color(rgb(p.muted)).child(format!(
            "展示 v{} · 批准于 {} UTC",
            order.view_revision,
            time(approved)
        )))
        .child(mask_button(
            page,
            query,
            approved,
            "review-order-mask-approval".into(),
            cx,
        ));
    let comparison = order.execution_comparison.as_ref();
    let summary = row()
        .flex_wrap()
        .gap_x(px(20.))
        .gap_y(px(6.))
        .child(metric(
            p,
            "批准目标",
            order.target_base_quantity.as_deref(),
            market,
        ))
        .child(metric(
            p,
            "可见累计",
            order.visible_base_quantity.as_deref(),
            market,
        ))
        .child(metric(
            p,
            if order.cancellation.is_some() {
                "未成交（已撤）"
            } else {
                "按可见量未成交"
            },
            comparison.and_then(|c| c.unfilled_base_quantity.as_deref()),
            market,
        ));

    div()
        .flex()
        .flex_col()
        .gap(px(8.))
        .border_t_1()
        .border_color(rgb(p.border))
        .pt(px(12.))
        .child(heading(plan_heading(&order.plan, &order.mode)))
        .child(div().child(objective.to_owned()))
        .child(approved_at)
        .child(render_prices(order, cx))
        .child(summary)
        .when_some(order.cancellation.as_ref(), |d, report| {
            let status = if report.fills_match_report {
                "逐笔与撤单回报已对齐"
            } else {
                "逐笔与回报未对齐 · 整单均价不可判定"
            };
            d.child(
                div()
                    .rounded_md()
                    .border_1()
                    .border_color(rgb(p.border))
                    .px(px(10.))
                    .py(px(6.))
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(8.))
                            .child(heading("撤单回报"))
                            .child(
                                div()
                                    .text_color(rgb(if report.fills_match_report {
                                        p.muted
                                    } else {
                                        p.accent
                                    }))
                                    .child(status),
                            )
                            .child(mask_button(
                                page,
                                query,
                                report.known_at_ms,
                                "review-order-mask-cancel".into(),
                                cx,
                            )),
                    )
                    .child(
                        row()
                            .flex_wrap()
                            .gap_x(px(20.))
                            .gap_y(px(6.))
                            .child(metric(
                                p,
                                "实际提交",
                                Some(&report.submitted_base_quantity),
                                market,
                            ))
                            .child(metric(
                                p,
                                "回报累计",
                                Some(&report.reported_filled_base_quantity),
                                market,
                            ))
                            .child(metric(
                                p,
                                "撤销量",
                                Some(&report.cancelled_base_quantity),
                                market,
                            )),
                    )
                    .child(evidence_time(
                        p,
                        report.observed_at_ms,
                        report.known_at_ms,
                        "观测于",
                    )),
            )
        })
        .child(
            row()
                .flex_wrap()
                .gap(px(8.))
                .child(heading(format!("可见逐笔 · {} 笔", order.executions.len())))
                .when(
                    order.cancellation.is_none()
                        && order
                            .unknown
                            .iter()
                            .any(|item| item == "execution_coverage"),
                    |d| d.child(div().text_color(rgb(p.muted)).child("成交覆盖待核实")),
                ),
        )
        .when(order.executions.is_empty(), |d| {
            d.child(div().text_color(rgb(p.muted)).child("此截面尚无可见成交。"))
        })
        .children(
            order
                .executions
                .iter()
                .enumerate()
                .map(|(i, fill)| render_fill(page, query, market, i, fill, cx)),
        )
        .child(render_approval_evidence(order, cx))
        .when(!order.unknown.is_empty(), |d| {
            let labels = order
                .unknown
                .iter()
                .map(|item| match item.as_str() {
                    "final_position" => "最终持仓",
                    "slippage" => "滑点",
                    "execution_coverage" => "成交覆盖",
                    "position_basis" => "持仓依据",
                    "target_base_quantity" => "批准目标数量",
                    "execution" => "成交证据",
                    "episode_attribution" => "轮次归属",
                    "original_input" => "原始输入",
                    "system_version" => "系统版本",
                    "invalidation_outcome" => "失效条件结果",
                    "actual_protection" => "实际保护",
                    other => other,
                })
                .collect::<Vec<_>>()
                .join("、");
            d.child(
                div()
                    .text_color(rgb(p.muted))
                    .child(format!("待核实 · {labels}")),
            )
        })
}

pub(super) fn render_fill(
    page: &Snapshot,
    query: Query,
    market: &str,
    i: usize,
    fill: &Execution,
    cx: &Context<Desktop>,
) -> Div {
    let p = Palette::get(cx);
    div()
        .border_t_1()
        .border_color(rgb(p.border))
        .pt(px(6.))
        .child(
            row()
                .flex_wrap()
                .gap_x(px(20.))
                .gap_y(px(6.))
                .child(heading(format!("第 {} 笔", i + 1)))
                .child(metric(p, "成交量", Some(&fill.quantity), market))
                .child(metric(p, "成交价", Some(&fill.price), ""))
                .child(metric(
                    p,
                    "可见累计",
                    fill.visible_base_quantity.as_deref(),
                    market,
                ))
                .child(metric(
                    p,
                    "计划差额",
                    fill.quantity_delta.as_deref(),
                    market,
                )),
        )
        .child(
            row()
                .flex_wrap()
                .gap(px(8.))
                .child(evidence_time(p, fill.at_ms, fill.known_at_ms, "成交于"))
                .child(mask_button(
                    page,
                    query,
                    fill.known_at_ms,
                    format!("review-order-mask-fill-{i}"),
                    cx,
                )),
        )
}

pub(super) fn render_prices(order: &OrderReview, cx: &Context<Desktop>) -> Div {
    let p = Palette::get(cx);
    let comparison = order.execution_comparison.as_ref();
    let limit = comparison.and_then(|c| c.planned_limit.as_deref());
    let average = comparison.and_then(|c| c.visible_average.as_deref());
    let deviation = comparison
        .and_then(|c| c.adverse_delta.as_deref())
        .map(|value| {
            if value == "0" {
                "与限价相同".to_owned()
            } else if let Some(amount) = value.strip_prefix('-') {
                format!("有利 {amount}")
            } else {
                format!("不利 {value}")
            }
        });
    row()
        .flex_wrap()
        .gap_x(px(20.))
        .gap_y(px(6.))
        .child(metric(p, "计划限价", limit, ""))
        .child(render_visible_average(p, average))
        .child(metric(p, "每单位偏差", deviation.as_deref(), ""))
        .child(div().text_color(rgb(p.muted)).child("未计手续费"))
}

fn render_approval_evidence(order: &OrderReview, cx: &Context<Desktop>) -> Div {
    let p = Palette::get(cx);
    div()
        .flex()
        .flex_col()
        .gap(px(6.))
        .border_t_1()
        .border_color(rgb(p.border))
        .pt(px(8.))
        .child(heading("批准时已知的依据"))
        .when_some(order.position_basis.as_ref(), |d, basis| {
            d.child(render_position_basis(p, &order.plan.market, basis))
        })
        .children(
            order
                .known_at_approval
                .iter()
                .map(|evidence| render_evidence(p, evidence)),
        )
}

pub(super) fn render_position_basis(p: &Palette, market: &str, basis: &PositionBasis) -> Div {
    row()
        .flex_wrap()
        .gap_x(px(16.))
        .gap_y(px(6.))
        .child(heading("持仓观测"))
        .children(basis.positions.iter().map(|position| {
            let label = if position.side == "short" {
                "空头"
            } else {
                "多头"
            };
            metric(p, label, Some(&position.quantity), market)
        }))
        .child(evidence_time(
            p,
            basis.observed_at_ms,
            basis.known_at_ms,
            "观测于",
        ))
}

pub(super) fn render_evidence(p: &Palette, evidence: &ApprovalEvidence) -> Div {
    let kind = match evidence.kind.as_str() {
        "discussion" => "原始讨论".into(),
        "system_version" => evidence
            .revision
            .map_or("系统版本".into(), |v| format!("系统 v{v}")),
        "proposal" => "批准展示".into(),
        "decision" => "批准决定".into(),
        _ => "依据".into(),
    };
    let relation = match evidence.relation.as_deref() {
        Some("supports") => "支持",
        Some("contradicts") => "反证",
        Some("depends_on") => "依赖依据",
        Some(other) => other,
        None => "",
    };
    let verification = match evidence.verification.as_deref() {
        Some("verified") => "已核实",
        Some("unverified" | "unknown") => "未核实",
        Some("contradicted") => "已被反证",
        Some(other) => other,
        None => "",
    };
    div()
        .child(
            row()
                .flex_wrap()
                .gap(px(8.))
                .child(heading(kind))
                .when(!relation.is_empty(), |d| d.child(relation.to_owned()))
                .when(!verification.is_empty(), |d| {
                    d.child(verification.to_owned())
                })
                .child(evidence_time(
                    p,
                    evidence.at_ms,
                    evidence.known_at_ms,
                    "发生于",
                )),
        )
        .child(div().child(evidence.original.as_ref().unwrap_or(&evidence.text).clone()))
}

pub(super) fn heading(text: impl Into<gpui::SharedString>) -> Div {
    div().font_weight(FontWeight::SEMIBOLD).child(text.into())
}

fn format_visible_average(value: &str) -> String {
    let Some((whole, fraction)) = value.split_once('.') else {
        return value.to_owned();
    };
    if fraction.len() <= 6 || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
        return value.to_owned();
    }
    let mut display = format!("{whole}.");
    for (i, digit) in fraction.chars().enumerate() {
        if i > 0 && i % 3 == 0 {
            display.push('\u{202f}');
        }
        display.push(digit);
    }
    display
}

fn render_visible_average(p: &'static Palette, value: Option<&str>) -> Div {
    let label = "可见成交加权均价";
    let Some(raw) = value.filter(|value| !value.is_empty()) else {
        return metric(p, label, None, "");
    };
    let exact = raw.to_owned();
    metric(p, label, Some(&format_visible_average(raw)), "").child(
        button(p, "review-copy-average", false)
            .h(px(24.))
            .text_size(px(12.))
            .child("复制均价")
            .on_click(move |_, _, cx| {
                super::super::conversation_actions::copy_text(cx, exact.clone())
            }),
    )
}

pub(super) fn metric(p: &Palette, label: &str, value: Option<&str>, unit: &str) -> Div {
    let quantity = match value.filter(|v| !v.is_empty()) {
        Some(value) if !unit.is_empty() => format!("{value} {unit}"),
        Some(value) => value.to_owned(),
        None => "不可判定".into(),
    };
    row()
        .min_w_0()
        .flex_wrap()
        .gap_x(px(6.))
        .child(div().text_color(rgb(p.muted)).child(label.to_owned()))
        .child(heading(quantity).min_w_0())
}

pub(super) fn evidence_time(p: &Palette, observed: i64, known: i64, label: &str) -> Div {
    row()
        .min_w_0()
        .flex_wrap()
        .gap_x(px(12.))
        .text_color(rgb(p.muted))
        .child(format!("{label} {} UTC", time(observed)))
        .child(format!("可知于 {} UTC", time(known)))
}
