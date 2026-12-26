use gpui::{Div, FontWeight, ParentElement, Styled, div, prelude::FluentBuilder, px, rgb};

use crate::{api::watch::ExecutionNotification, palette::Palette};

use super::{format_ms, metadata, record_heading, row};

pub(super) fn render_notification(
    p: &'static Palette,
    notice: &ExecutionNotification,
    first: bool,
) -> Div {
    let source = match notice.network.as_deref() {
        None => "Backpack · 模拟执行",
        Some("TESTNET") => "Hyperliquid TESTNET · 模拟环境",
        Some(_) => "Core 执行通知",
    };
    let order = order_status(notice);
    let (status, warning) = notification_status(notice, order);
    let time = format_ms(notice.created_at_ms);
    let filled = notice.filled_quantity.as_deref().unwrap_or("—");
    let remaining = notice.remaining_quantity.as_deref().unwrap_or("—");
    let show_text = !notice.text.trim().is_empty()
        && !(notice.network.is_none() && notice.kind == "order_update" && order.is_some());

    div()
        .w_full()
        .px(px(16.))
        .pt(px(if first { 10. } else { 8. }))
        .pb(px(8.))
        .border_b_1()
        .border_color(rgb(p.border))
        .flex()
        .flex_col()
        .gap(px(2.))
        .when(first, |entry| {
            entry.child(
                metadata(p, "执行进度")
                    .font_weight(FontWeight::SEMIBOLD)
                    .mb(px(3.)),
            )
        })
        .child(record_heading(p, source.into(), status, warning))
        .child(metadata(p, format!("提案项 {}", notice.item_ref)))
        .child(
            row()
                .flex_wrap()
                .gap_x(px(12.))
                .child(metadata(p, format!("累计成交 {filled}")))
                .child(metadata(p, format!("剩余 {remaining}"))),
        )
        .when_some(order.filter(|order| *order != status), |entry, order| {
            entry.child(metadata(p, format!("订单状态 · {order}")))
        })
        .when(show_text, |entry| {
            entry.child(metadata(p, notice.text.clone()).text_color(rgb(p.text)))
        })
        .child(metadata(p, format!("通知时间 {time}")))
}

fn order_status(notice: &ExecutionNotification) -> Option<&'static str> {
    match notice.order_status.as_deref() {
        Some("open") => Some("挂单中"),
        Some("partially_filled") => Some("部分成交"),
        Some("filled") => Some("全部成交"),
        Some("cancelled") => Some("订单已取消"),
        _ => None,
    }
}

fn notification_status(
    notice: &ExecutionNotification,
    order: Option<&'static str>,
) -> (&'static str, bool) {
    if notice.protection.as_deref() == Some("failed") {
        return ("保护不足", true);
    }
    match notice.kind.as_str() {
        "waiting" => ("等待发送", false),
        "blocked" => ("未发送 · 条件受阻", true),
        "manual_review" if notice.acceptance == "unknown" => ("未确认 · 待人工复核", false),
        "manual_review" => ("待人工复核", false),
        "protection_failed" => ("保护不足", true),
        "fill" => ("成交已核实", false),
        "account_anomaly" => (order.unwrap_or("执行异常"), true),
        _ => match (order, notice.acceptance.as_str()) {
            (Some(status), _) => (status, false),
            (None, "accepted") => ("已受理", false),
            (None, "not_accepted") => ("拒绝受理", true),
            (None, "not_submitted") => ("尚未发送", false),
            _ => ("执行未确认", false),
        },
    }
}
