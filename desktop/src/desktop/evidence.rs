use super::{
    layout::{button, row},
    *,
};
use crate::api::DialogueSource;
use gpui::prelude::FluentBuilder;

mod web_sources;
pub(super) use web_sources::{SourceControl, web_source_button};

#[derive(Clone, Copy)]
pub(super) struct SourceJump {
    source: DialogueSource,
    chart: Option<(Uuid, AnyWindowHandle)>,
}

impl Desktop {
    pub(super) fn render_dialogue_evidence(
        &self,
        index: usize,
        message: &Message,
        actions: Option<Stateful<Div>>,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<Div> {
        let identity = message.identity.as_ref()?;
        let event = identity.event_ref;
        let toggle_target = desktop.clone();
        let open = message.evidence_open;
        let inline = actions.is_some();
        let label = if message.evidence.memories.is_empty() {
            "消息凭据".to_owned()
        } else {
            format!("记忆与凭据 · {}", message.evidence.memories.len())
        };
        let toggle = button(p, format!("dialogue-evidence-{event}"), false)
            .role(Role::Button)
            .aria_expanded(open)
            .h(px(if inline { 24. } else { 28. }))
            .px(px(4.))
            .text_size(px(14.))
            .text_color(rgb(p.accent))
            .child(if open { "▾" } else { "▸" })
            .child(label)
            .on_click(move |_, _, cx| {
                toggle_target.update(cx, |app, cx| {
                    let conversation = &mut app.sessions[index].conversation;
                    if let Some((row, message)) = conversation
                        .messages
                        .iter_mut()
                        .enumerate()
                        .find(|(_, message)| message.id() == event)
                    {
                        message.evidence_open = !message.evidence_open;
                        message.receipt_open = false;
                        conversation.scroll.remeasure_items(row..row + 1);
                        app.invalidate_timeline(index, cx);
                    }
                });
            });
        let control = div().min_w_0().child(
            row()
                .justify_start()
                .flex_wrap()
                .gap(px(4.))
                .child(toggle)
                .children(actions),
        );
        if !open {
            return Some(control);
        }
        let details = div()
            .w_full()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(8.))
            .rounded(px(8.))
            .bg(rgb(p.surface))
            .border_1()
            .border_color(rgb(p.border))
            .p(px(12.))
            .children(
                message
                    .evidence
                    .memories
                    .iter()
                    .enumerate()
                    .map(|(n, memory)| {
                        let status = match memory.state.as_str() {
                            "revised" => "已有修订",
                            "closed" => "已关闭",
                            _ => "已保存",
                        };
                        let refs = memory
                            .sources
                            .iter()
                            .filter(|source| source.event_ref != event)
                            .map(|source| ("查看来源消息", *source))
                            .chain(memory.previous.map(|source| ("查看上一版", source)))
                            .chain(memory.successor.map(|source| ("查看修订", source)));
                        div()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap(px(4.))
                            .when(n > 0, |body| {
                                body.border_t_1().border_color(rgb(p.border)).pt(px(8.))
                            })
                            .when_some(memory.quote.as_ref(), |body, quote| {
                                body.child(evidence_meta(p, "用户原话"))
                                    .child(evidence_text(p, quote.clone()))
                            })
                            .child(evidence_meta(p, "保存的判断"))
                            .child(evidence_text(p, memory.content.clone()))
                            .child(evidence_meta(
                                p,
                                format!("第 {} 版 · {status}", memory.revision),
                            ))
                            .child(row().flex_wrap().gap(px(4.)).children(refs.enumerate().map(
                                |(n, (label, source))| {
                                    source_button(
                                        p,
                                        format!("memory-source-{}-{n}", memory.record_ref),
                                        label,
                                        source,
                                        index,
                                        desktop,
                                    )
                                },
                            )))
                    }),
            )
            .child(self.render_dialogue_receipt(index, identity, message, desktop, p));
        Some(control.child(details))
    }

    fn render_dialogue_receipt(
        &self,
        index: usize,
        identity: &super::conversation::MessageIdentity,
        message: &Message,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Div {
        let event = identity.event_ref;
        let desktop = desktop.clone();
        let open = message.receipt_open;
        let toggle = button(p, format!("dialogue-receipt-{event}"), false)
            .role(Role::Button)
            .aria_expanded(open)
            .h(px(24.))
            .pl(px(0.))
            .text_size(px(14.))
            .child(if open { "▾" } else { "▸" })
            .child("技术标识")
            .on_click(move |_, _, cx| {
                desktop.update(cx, |app, cx| {
                    let conversation = &mut app.sessions[index].conversation;
                    if let Some((row, message)) = conversation
                        .messages
                        .iter_mut()
                        .enumerate()
                        .find(|(_, message)| message.id() == event && message.evidence_open)
                    {
                        message.receipt_open = !message.receipt_open;
                        conversation.scroll.remeasure_items(row..row + 1);
                        app.invalidate_timeline(index, cx);
                    }
                });
            });
        let label = if message.evidence.reply_ref.is_some() {
            "收件与原回复可核对"
        } else {
            "收件可核对"
        };
        div()
            .min_w_0()
            .border_t_1()
            .border_color(rgb(p.border))
            .pt(px(4.))
            .child(
                row()
                    .gap(px(8.))
                    .flex_wrap()
                    .child(toggle)
                    .child(evidence_meta(p, label)),
            )
            .when(open, |panel| {
                panel.child(
                    div()
                        .min_w_0()
                        .rounded(px(8.))
                        .bg(rgb(p.subtle))
                        .p(px(8.))
                        .flex()
                        .flex_col()
                        .gap(px(4.))
                        .child(evidence_meta(p, format!("会话消息 {}", identity.seq)))
                        .child(evidence_meta(p, format!("输入 {event}")))
                        .child(evidence_meta(p, format!("请求 {}", identity.request_id)))
                        .when_some(message.evidence.reply_ref, |details, reply| {
                            details.child(evidence_meta(p, format!("原回复 {reply}")))
                        })
                        .children(message.evidence.memories.iter().map(|memory| {
                            evidence_meta(
                                p,
                                format!("第 {} 版记忆 {}", memory.revision, memory.record_ref),
                            )
                        })),
                )
            })
    }

    pub(super) fn open_dialogue_source(
        &mut self,
        index: usize,
        source: DialogueSource,
        watch: Option<Uuid>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index
            || !self.sessions[index].ready
            || source.seq <= 0
            || source.event_ref.is_nil()
        {
            return;
        }
        self.close_watch_candles(cx);
        self.sessions[index].watch.open = false;
        self.workspace.return_to_chat(window.viewport_size().width);
        self.sessions[index].conversation.source_jump = Some(SourceJump {
            source,
            chart: watch.map(|id| (id, window.window_handle())),
        });
        self.reveal_dialogue_source(index, cx);
        cx.notify();
    }

    pub(super) fn reveal_dialogue_source(&mut self, index: usize, cx: &mut Context<Self>) {
        let session = &mut self.sessions[index];
        let Some(SourceJump { source, chart }) = session.conversation.source_jump else {
            return;
        };
        if self.current != index {
            session.conversation.source_jump = None;
            return;
        }
        if session.conversation.messages.iter().any(|message| {
            message.identity.as_ref().is_some_and(|identity| {
                identity.event_ref == source.event_ref && identity.seq == source.seq
            })
        }) {
            session.conversation.source_jump = None;
            self.jump_question(source.event_ref, cx);
            if let Some((watch, handle)) = chart {
                // The source may have arrived on a later page. Open only after this update
                // releases the window, with the current Watch and message checked again.
                let desktop = cx.weak_entity();
                cx.defer(move |cx| {
                    let _ = handle.update(cx, |_, window, cx| {
                        let _ = desktop.update(cx, |app, cx| {
                            app.open_watch_snapshot(index, watch, source, window, cx);
                        });
                    });
                });
            }
        } else if !session.history_loading {
            if let Some(cursor) = session
                .conversation
                .next_before
                .filter(|cursor| *cursor > source.seq)
            {
                self.load_history(index, Some(cursor), cx);
            } else {
                session.conversation.source_jump = None;
                session.history_error = Some("该来源消息当前不可读取".into());
            }
        }
    }
}

pub(super) fn source_button(
    p: &'static Palette,
    id: String,
    label: &'static str,
    source: DialogueSource,
    index: usize,
    desktop: &Entity<Desktop>,
) -> impl IntoElement + use<> {
    let desktop = desktop.clone();
    button(p, id, false)
        .h(px(28.))
        .text_size(px(14.))
        .text_color(rgb(p.accent))
        .child(label)
        .on_click(move |_, window, cx| {
            desktop.update(cx, |app, cx| {
                app.open_dialogue_source(index, source, None, window, cx)
            });
        })
}

fn evidence_meta(p: &'static Palette, text: impl Into<SharedString>) -> Div {
    div()
        .min_w_0()
        .text_size(px(14.))
        .line_height(px(20.))
        .text_color(rgb(p.muted))
        .child(text.into())
}

fn evidence_text(p: &'static Palette, text: String) -> Div {
    div()
        .w_full()
        .min_w_0()
        .text_size(px(14.))
        .line_height(px(20.))
        .text_color(rgb(p.text))
        .child(text)
}
