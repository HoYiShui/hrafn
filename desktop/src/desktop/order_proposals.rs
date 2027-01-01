use super::{
    layout::{button, row},
    *,
};
use crate::api::{
    MessageState,
    order_proposals::{Decision, Intent, Receipt, View},
};
use ely_core::primitives::FocusScope;
use gpui::prelude::FluentBuilder;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Selection {
    item: Uuid,
    ordinal: usize,
    decision: Decision,
    request: Uuid,
    withdrawal: bool,
}

struct Confirmation {
    receipt: Result<Receipt, String>,
    refreshed: Option<Result<View, String>>,
}

impl Selection {
    fn submit(
        self,
        client: &Client,
        session: Uuid,
        proposal: Uuid,
        view_ref: Uuid,
    ) -> Confirmation {
        let receipt = client.record_order_confirmation(
            session,
            proposal,
            view_ref,
            self.item,
            self.decision,
            self.request,
        );
        let refreshed = receipt
            .is_ok()
            .then(|| client.get_order_proposal_view(session, view_ref));
        Confirmation { receipt, refreshed }
    }

    fn title(self) -> String {
        let label = if self.withdrawal {
            "撤回批准"
        } else {
            decision_label(self.decision)
        };
        format!("第 {} 项 · {label}", self.ordinal)
    }
}

fn decision_label(decision: Decision) -> &'static str {
    match decision {
        Decision::Approve => "确认",
        Decision::Reject => "拒绝",
        Decision::Defer => "暂缓",
    }
}

pub(super) fn order_view_ref(message: &Message) -> Option<Uuid> {
    match message.state {
        MessageState::Reply { order_view_ref, .. }
            if !message.is_telegram() && !message.has_hidden_reply() =>
        {
            order_view_ref
        }
        _ => None,
    }
}

pub(super) struct Panel {
    id: Uuid,
    index: usize,
    session: Uuid,
    event: Uuid,
    access: u64,
    view_ref: Uuid,
    view: Option<Result<View, String>>,
    selection: Option<Selection>,
    busy: bool,
    receipt: Option<(Selection, Result<Receipt, String>)>,
    receipts_open: bool,
}

impl Panel {
    fn apply_confirmation(&mut self, selection: Selection, confirmation: Confirmation) {
        if let Some(view) = confirmation.refreshed {
            self.selection = None;
            self.view = Some(view);
            self.receipts_open = true;
        }
        self.receipt = Some((selection, confirmation.receipt));
        self.busy = false;
    }

    fn needs_receipt_retry(&self) -> bool {
        self.receipt
            .as_ref()
            .is_some_and(|(_, result)| result.is_err())
    }

    fn is_current(&self, app: &Desktop) -> bool {
        let session = &app.sessions[app.current];
        self.index == app.current
            && session.result_poll.access_generation == self.access
            && session
                .remote
                .as_ref()
                .is_some_and(|(_, id)| *id == self.session)
            && session
                .conversation
                .messages
                .iter()
                .any(|m| m.id() == self.event && order_view_ref(m) == Some(self.view_ref))
    }
}

impl Desktop {
    pub(super) fn render_order_proposal_entry(
        &self,
        index: usize,
        message: &Message,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<AnyElement> {
        let view = order_view_ref(message)?;
        let event = message.id();
        let desktop = desktop.downgrade();
        Some(
            row()
                .child(
                    button(p, format!("order-view-{view}"), true)
                        .child("查看订单提案")
                        .on_click(move |_, window, cx| {
                            let _ = desktop.update(cx, |app, cx| {
                                app.open_order_proposal(index, event, view, window, cx)
                            });
                        }),
                )
                .into_any_element(),
        )
    }

    fn open_order_proposal(
        &mut self,
        index: usize,
        event: Uuid,
        view_ref: Uuid,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let session = &self.sessions[self.current];
        let Some((_, id)) = session.remote.as_ref() else {
            return;
        };
        let panel = Panel {
            id: Uuid::new_v4(),
            index,
            session: *id,
            event,
            view_ref,
            access: session.result_poll.access_generation,
            view: None,
            selection: None,
            busy: false,
            receipt: None,
            receipts_open: false,
        };
        if session.is_personal() || self.order_proposal.is_some() || !panel.is_current(self) {
            return;
        }
        let panel_id = panel.id;
        self.cancel_chart_interaction(cx);
        window.focus(&self.focus, cx);
        self.order_proposal = Some(panel);
        self.refresh_order_proposal(panel_id, cx);
    }

    fn order_proposal_panel(&mut self, id: Uuid) -> Option<&mut Panel> {
        if self
            .order_proposal
            .as_ref()
            .is_some_and(|panel| panel.id == id && panel.is_current(self))
        {
            return self.order_proposal.as_mut();
        }
        None
    }

    fn refresh_order_proposal(&mut self, id: Uuid, cx: &mut Context<Self>) {
        let Some((client, session)) = self.sessions[self.current].remote.clone() else {
            return;
        };
        let Some(panel) = self
            .order_proposal_panel(id)
            .filter(|panel| !panel.busy && !panel.needs_receipt_retry())
        else {
            return;
        };
        let view_ref = panel.view_ref;
        panel.selection = None;
        panel.busy = true;
        cx.notify();
        let task =
            cx.background_spawn(async move { client.get_order_proposal_view(session, view_ref) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                if let Some(panel) = app.order_proposal_panel(id) {
                    panel.view = Some(result);
                    panel.busy = false;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn select_order_decision(
        &mut self,
        id: Uuid,
        item: Uuid,
        decision: Decision,
        cx: &mut Context<Self>,
    ) {
        let Some(panel) = self
            .order_proposal_panel(id)
            .filter(|panel| !panel.busy && !panel.needs_receipt_retry())
        else {
            return;
        };
        let Some(Ok(view)) = &panel.view else { return };
        let Some((index, member)) = view
            .items
            .iter()
            .enumerate()
            .find(|(_, member)| member.item_ref == item && view.can_select(member, decision))
        else {
            return;
        };
        panel.selection = Some(Selection {
            item,
            ordinal: index + 1,
            decision,
            request: Uuid::new_v4(),
            withdrawal: member.status == "approved",
        });
        cx.notify();
    }

    fn submit_order_decision(&mut self, id: Uuid, selection: Selection, cx: &mut Context<Self>) {
        let Some((client, session)) = self.sessions[self.current].remote.clone() else {
            return;
        };
        let Some(panel) = self
            .order_proposal_panel(id)
            .filter(|panel| !panel.busy && panel.selection == Some(selection))
        else {
            return;
        };
        let Some(Ok(view)) = &panel.view else { return };
        let proposal = view.proposal_ref;
        let view_ref = view.view_ref;
        panel.busy = true;
        cx.notify();
        let task =
            cx.background_spawn(
                async move { selection.submit(&client, session, proposal, view_ref) },
            );
        cx.spawn(async move |this, cx| {
            let confirmation = task.await;
            let _ = this.update(cx, |app, cx| {
                if let Some(panel) = app.order_proposal_panel(id) {
                    panel.apply_confirmation(selection, confirmation);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn close_order_proposal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.order_proposal = None;
        window.focus(&self.focus, cx);
        cx.notify();
    }

    pub(super) fn render_order_proposal(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let panel = self.order_proposal.as_ref()?;
        if !panel.is_current(self) {
            self.order_proposal = None;
            return None;
        }
        let p = Palette::get(cx);
        let id = panel.id;
        let uncertain = panel.needs_receipt_retry();
        let header = row()
            .group("proposal-header")
            .h(px(56.))
            .flex_shrink_0()
            .pl(px(92.))
            .pr(px(20.))
            .gap(px(12.))
            .border_b_1()
            .border_color(rgb(p.border))
            .child(
                div()
                    .text_size(px(18.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("订单提案"),
            )
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .text_color(rgb(p.muted))
                    .child(self.navigation_title(self.current).to_owned()),
            )
            .when(!panel.busy && !uncertain, |bar| {
                bar.child(
                    button(p, "order-refresh", false)
                        .when(
                            matches!(&panel.view, Some(Ok(view)) if view.current)
                                && panel.receipt.is_none(),
                            |b| {
                                b.opacity(0.)
                                    .group_hover("proposal-header", |s| s.opacity(1.))
                                    .focus(|s| s.opacity(1.))
                            },
                        )
                        .child("刷新展示")
                        .on_click(
                            cx.listener(move |app, _, _, cx| app.refresh_order_proposal(id, cx)),
                        ),
                )
            })
            .child(
                button(p, "order-close", false)
                    .child("返回原会话")
                    .on_click(
                        cx.listener(|app, _, window, cx| app.close_order_proposal(window, cx)),
                    ),
            );
        let content = match &panel.view {
            Some(Ok(view)) => Self::render_order_view(panel, view, p, cx),
            Some(Err(error)) => div()
                .p(px(24.))
                .child(format!("无法读取订单提案 · {error}"))
                .children(panel.receipt.as_ref().and_then(|(selection, result)| {
                    result
                        .as_ref()
                        .ok()
                        .map(|receipt| selection_receipt(*selection, receipt, p))
                })),
            None => div().p(px(24.)).child("正在读取原订单展示…"),
        };
        let body = div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(p.background))
            .text_color(rgb(p.text))
            .font_family("Geist")
            .text_sm()
            .child(header)
            .child(content);
        Some(
            div()
                .size_full()
                .on_key_down(cx.listener(|app, e: &KeyDownEvent, window, cx| {
                    if e.keystroke.key == "escape" {
                        app.close_order_proposal(window, cx);
                        cx.stop_propagation();
                    }
                }))
                .child(FocusScope::new(&self.focus).root().size_full().child(body))
                .into_any_element(),
        )
    }

    fn render_order_view(
        panel: &Panel,
        view: &View,
        p: &'static Palette,
        cx: &Context<Self>,
    ) -> Div {
        let id = panel.id;
        let uncertain = panel.needs_receipt_retry();
        let mut choices = div()
            .id("order-items")
            .h_full()
            .w(relative(0.49))
            .max_w(px(432.))
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap(px(12.))
            .p(px(16.))
            .border_r_1()
            .border_color(rgb(p.border))
            .child(div().text_color(rgb(p.muted)).child(if view.current {
                format!("第 {} 版 · {} 项", view.revision, view.items.len())
            } else {
                format!("第 {} 版 · 已被替换", view.revision)
            }));
        for (index, item) in view.items.iter().enumerate() {
            let ordinal = index + 1;
            let item_ref = item.item_ref;
            let selected = panel.selection.filter(|choice| choice.item == item_ref);
            let mut actions = row().flex_wrap().gap(px(8.));
            for (key, decision) in [
                ("approve", Decision::Approve),
                ("reject", Decision::Reject),
                ("defer", Decision::Defer),
            ] {
                if view.can_select(item, decision) && !panel.busy && !uncertain {
                    let label = if item.status == "approved" {
                        "撤回批准"
                    } else {
                        decision_label(decision)
                    };
                    actions = actions.child(
                        button(
                            p,
                            format!("order-{ordinal}-{key}"),
                            selected.is_some_and(|s| s.decision == decision),
                        )
                        .child(label)
                        .on_click(cx.listener(move |app, _, _, cx| {
                            app.select_order_decision(id, item_ref, decision, cx)
                        })),
                    );
                }
            }
            choices = choices.child(
                div()
                    .flex_shrink_0()
                    .rounded(px(8.))
                    .when(selected.is_some(), |item| item.bg(rgb(p.subtle)))
                    .p(px(12.))
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .child(
                        div()
                            .text_size(px(16.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(format!("{ordinal}. {}", item_title(&item.intent))),
                    )
                    .child(
                        div()
                            .text_color(rgb(p.muted))
                            .child(item_status(view, item)),
                    )
                    .child(actions),
            );
        }
        if let Some(selection) = panel.selection {
            choices = choices
                .child(div().text_color(rgb(p.text)).child(selection.title()))
                .when(
                    selection.decision == Decision::Approve && !uncertain,
                    |choices| {
                        choices.child(
                            div()
                                .text_color(rgb(p.muted))
                                .child("提交确认会登记该项的订单待办。"),
                        )
                    },
                )
                .child(if panel.busy {
                    div().text_color(rgb(p.muted)).child("正在提交选择…")
                } else {
                    row()
                        .flex_wrap()
                        .gap(px(4.))
                        .child(
                            button(p, "order-submit", true)
                                .child(if uncertain {
                                    "重试同一选择"
                                } else {
                                    "提交选择"
                                })
                                .on_click(cx.listener(move |app, _, _, cx| {
                                    app.submit_order_decision(id, selection, cx)
                                })),
                        )
                        .when(!uncertain, |actions| {
                            actions.child(
                                button(p, "order-clear", false).child("清除选择").on_click(
                                    cx.listener(move |app, _, _, cx| {
                                        if let Some(panel) =
                                            app.order_proposal_panel(id).filter(|panel| {
                                                !panel.busy && panel.selection == Some(selection)
                                            })
                                        {
                                            panel.selection = None;
                                            cx.notify();
                                        }
                                    }),
                                ),
                            )
                        })
                });
        }
        if let Some((_, Err(error))) = &panel.receipt {
            choices = choices.child(
                div()
                    .text_color(rgb(p.negative))
                    .child(format!("尚未取得回执 · {error}")),
            );
        }
        let latest = panel.receipt.as_ref().and_then(|(selection, result)| {
            result
                .as_ref()
                .ok()
                .filter(|receipt| {
                    !view
                        .decision_receipts
                        .iter()
                        .any(|saved| saved.decision_ref == receipt.decision_ref)
                })
                .map(|receipt| selection_receipt(*selection, receipt, p))
        });
        if !view.decision_receipts.is_empty() || latest.is_some() {
            choices = choices.child(
                row().child(
                    button(p, "order-receipts", panel.receipts_open)
                        .child("选择回执")
                        .on_click(cx.listener(move |app, _, _, cx| {
                            if let Some(panel) = app.order_proposal_panel(id) {
                                panel.receipts_open = !panel.receipts_open;
                                cx.notify();
                            }
                        })),
                ),
            );
            if panel.receipts_open {
                choices = choices.children(latest);
                for receipt in view.decision_receipts.iter().rev() {
                    let ordinals = view
                        .items
                        .iter()
                        .enumerate()
                        .filter(|(_, item)| receipt.item_refs.contains(&item.item_ref))
                        .map(|(index, _)| (index + 1).to_string())
                        .collect::<Vec<_>>()
                        .join("、");
                    choices = choices.child(
                        div()
                            .child(format!("第 {ordinals} 项"))
                            .child(receipt_line(receipt, p)),
                    );
                }
            }
        }
        row().flex_1().min_h_0().min_w_0().child(choices).child(
            div()
                .id("order-sealed-display")
                .h_full()
                .flex_1()
                .min_w_0()
                .overflow_y_scroll()
                .p(px(20.))
                .line_height(px(24.))
                .child(
                    div()
                        .pb(px(8.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child("原订单展示"),
                )
                .child(div().child(view.text.clone())),
        )
    }
}

fn item_title(intent: &Intent) -> String {
    match intent {
        Intent::Place {
            market,
            side,
            position_effect,
        } => format!(
            "{market} · {}{}",
            match side.as_str() {
                "buy" => "买入",
                "sell" => "卖出",
                value => value,
            },
            match position_effect.as_str() {
                "reduce" => "减仓",
                "increase" => "增仓",
                value => value,
            }
        ),
        Intent::Cancel { order_ref } => format!("撤销订单 {order_ref}"),
    }
}

fn item_status(view: &View, item: &crate::api::order_proposals::Item) -> String {
    if let Some(execution) = item.execution.as_ref().filter(|e| e.network == "TESTNET") {
        let parent = execution
            .orders
            .iter()
            .find(|order| order.role == "parent" && matches!(item.intent, Intent::Place { .. }));
        let status = match (execution.state.as_str(), parent.map(|o| o.status.as_str())) {
            ("unknown" | "conflict", _) => "结果未知 · 待核对",
            ("succeeded", Some("partially_filled")) => "部分成交",
            ("succeeded", Some("filled")) => "全部成交",
            ("succeeded", Some("open")) => "挂单中",
            ("succeeded", Some("cancelled")) => "订单已取消",
            ("succeeded", _) if matches!(item.intent, Intent::Cancel { .. }) => "撤单已确认",
            ("failed", Some("rejected")) => "订单被拒绝",
            ("failed", _) => "执行失败",
            _ => "结果待核对",
        };
        return match parent.and_then(|order| order.verified_fill_quantity.as_deref()) {
            Some(quantity) => format!("{status} · 已核实成交 {quantity}"),
            None => status.into(),
        };
    }
    match item.status.as_str() {
        "proposed" if view.can_select(item, Decision::Approve) => "待选择",
        "approved" => "已批准",
        "rejected" => "已拒绝",
        "deferred" => "已暂缓",
        "executing" => "执行中",
        "completed" => "待办已完成 · 订单状态见执行通知",
        "failed" => "执行失败",
        _ => "当前不可确认",
    }
    .into()
}

fn selection_receipt(selection: Selection, receipt: &Receipt, p: &'static Palette) -> Div {
    div()
        .child(selection.title())
        .child(receipt_line(receipt, p))
}

fn receipt_line(receipt: &Receipt, p: &'static Palette) -> Div {
    div()
        .text_color(rgb(if receipt.state == "refused" {
            p.negative
        } else {
            p.muted
        }))
        .child(div().child(receipt.text.clone()))
        .children(
            receipt
                .decision_ref
                .map(|id| div().text_xs().child(id.to_string())),
        )
}

#[cfg(test)]
mod tests;
