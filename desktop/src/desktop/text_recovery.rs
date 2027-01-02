use super::{layout::button, *};
use crate::api::{MessageState, ResultProtocol, ResultRead, TextRecovery, TextRecoveryKind};

#[derive(Clone, PartialEq, Eq)]
struct RecoveryTarget {
    session: Uuid,
    message: conversation::MessageIdentity,
    action: TextRecovery,
}

#[derive(Default)]
pub(super) struct TextRecoveryUi {
    confirming: Option<RecoveryTarget>,
    pending: Option<RecoveryTarget>,
    feedback: Option<(Uuid, Option<&'static str>)>,
}

impl TextRecoveryUi {
    pub fn clear_confirmation(&mut self) {
        self.confirming = None;
    }
}

impl Session {
    fn get_recovery_message(&self, target: &RecoveryTarget) -> Option<&Message> {
        self.remote
            .as_ref()
            .filter(|(client, session)| !client.personal && *session == target.session)?;
        self.conversation
            .messages
            .iter()
            .find(|message| message.http_identity() == Some(&target.message))
    }

    fn can_resolve_stopped_text(&self, target: &RecoveryTarget) -> bool {
        self.get_recovery_message(target).is_some_and(|message| {
            message.text.is_some()
                && message.state.get_text_recovery(target.message.event_ref) == Some(target.action)
        })
    }
}

impl Desktop {
    pub(super) fn render_stopped_text(
        &self,
        index: usize,
        message: &Message,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Div {
        let MessageState::Stopped {
            notice,
            text_recovery,
        } = &message.state
        else {
            return div();
        };
        let session = &self.sessions[index];
        let ui = &session.text_recovery;
        let event = message.id();
        let feedback = ui
            .feedback
            .filter(|(id, _)| *id == event)
            .map(|(_, text)| text);
        let target = session
            .remote
            .as_ref()
            .filter(|(client, _)| !client.personal)
            .zip(message.http_identity())
            .and_then(|((_, session), identity)| {
                Some(RecoveryTarget {
                    session: *session,
                    message: identity.clone(),
                    action: message.state.get_text_recovery(identity.event_ref)?,
                })
            })
            .filter(|_| self.current == index && message.text.is_some());
        let mut panel = div()
            .flex()
            .flex_col()
            .gap(px(4.))
            .text_size(px(14.))
            .line_height(px(20.))
            .text_color(rgb(p.muted))
            .child(div().text_color(rgb(p.text)).child("已停止生成"));
        if ui
            .pending
            .as_ref()
            .is_some_and(|target| target.message.event_ref == event)
        {
            return panel.child("正在核实原消息的处理状态…");
        }
        match feedback {
            Some(None) if !message.result_checked => {
                return panel.child("暂无法核实原消息，正在重新读取状态。");
            }
            Some(Some(text)) => panel = panel.child(text),
            _ => {}
        }
        if notice.is_some() || text_recovery.is_some() {
            panel = panel.child(if target.is_some() {
                "原消息待你处理，交易确认暂缓。"
            } else {
                "原消息待发送者处理，交易确认暂缓。"
            });
        }
        let Some(target) = target else {
            return if notice.is_some() || text_recovery.is_some() {
                panel.child("请原发送者核对相关订单、提案和已保存记录。")
            } else {
                panel
            };
        };
        if ui.pending.is_some() {
            return panel;
        }
        let (label, confirm_label, explanation) = match target.action.kind {
            TextRecoveryKind::WithdrawText => (
                "放弃本条消息",
                "确认放弃消息",
                "放弃后，可按需要重新发送消息。后续交易仍须重新确认。",
            ),
            TextRecoveryKind::FinishText => (
                "结束本条讨论并保留效果",
                "确认结束并保留效果",
                "已保存的效果会保留。请先核对记录，后续交易仍须重新确认。",
            ),
        };
        let desktop = desktop.clone();
        if ui.confirming.as_ref() == Some(&target) {
            let cancel = desktop.clone();
            panel = panel.child(explanation).child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap(px(4.))
                    .child(
                        button(p, format!("cancel-text-recovery-{event}"), false)
                            .aria_label("返回")
                            .child("返回")
                            .on_click(move |_, _, cx| {
                                cancel.update(cx, |app, cx| {
                                    if app.current == index {
                                        app.sessions[index].text_recovery.clear_confirmation();
                                        app.remeasure_text_recovery(index, cx);
                                    }
                                })
                            }),
                    )
                    .child(
                        button(p, format!("confirm-text-recovery-{event}"), true)
                            .aria_label(confirm_label)
                            .child(confirm_label)
                            .on_click(move |_, _, cx| {
                                desktop.update(cx, |app, cx| {
                                    app.confirm_text_recovery(index, target.clone(), cx);
                                })
                            }),
                    ),
            );
        } else {
            panel = panel.child(
                div().flex().child(
                    button(p, format!("text-recovery-{event}"), false)
                        .aria_label(label)
                        .child(label)
                        .on_click(move |_, _, cx| {
                            desktop.update(cx, |app, cx| {
                                let session = &mut app.sessions[index];
                                if app.current == index
                                    && session.text_recovery.pending.is_none()
                                    && session.can_resolve_stopped_text(&target)
                                {
                                    session.text_recovery.confirming = Some(target.clone());
                                    session.text_recovery.feedback = None;
                                    app.remeasure_text_recovery(index, cx);
                                }
                            })
                        }),
                ),
            );
        }
        panel
    }

    pub(super) fn remeasure_text_recovery(&self, index: usize, cx: &mut Context<Self>) {
        let conversation = &self.sessions[index].conversation;
        conversation
            .scroll
            .remeasure_items(0..conversation.messages.len());
        self.invalidate_timeline(index, cx);
    }

    fn confirm_text_recovery(
        &mut self,
        index: usize,
        target: RecoveryTarget,
        cx: &mut Context<Self>,
    ) {
        let session = &mut self.sessions[index];
        if self.current != index
            || session.text_recovery.pending.is_some()
            || session.text_recovery.confirming.as_ref() != Some(&target)
            || !session.can_resolve_stopped_text(&target)
        {
            return;
        }
        let (client, _) = session.remote.clone().unwrap();
        let generation = session.result_poll.generation;
        let access = session.result_poll.access_generation;
        session.text_recovery.confirming = None;
        session.text_recovery.pending = Some(target.clone());
        let observation = session.conversation.begin_read();
        self.remeasure_text_recovery(index, cx);
        let request = target.message.request_id.clone();
        let event = target.message.event_ref;
        let session_ref = target.session;
        let preflight = client.clone();
        let read = cx.background_spawn(async move {
            get_recovery_result(&preflight, session_ref, &request, event)
        });
        cx.spawn(async move |this, cx| {
            let read = read.await;
            let _ = this.update(cx, |app, cx| {
                let session = &app.sessions[index];
                if !app.has_pending_text_recovery(index, access, &target) {
                    return;
                }
                if app.current != index || session.result_poll.generation != generation {
                    app.sessions[index].text_recovery.pending = None;
                    app.remeasure_text_recovery(index, cx);
                    return;
                }
                let still_allowed = matches!(&read, Ok((ResultRead::Found(result), _))
                    if result.state.get_text_recovery(event) == Some(target.action));
                if still_allowed && session.can_resolve_stopped_text(&target) {
                    app.resolve_stopped_text(index, access, target, client, cx);
                } else {
                    app.update_recovery_result(
                        index,
                        &target,
                        read,
                        observation,
                        "处理状态已变化，请核对原消息。",
                        cx,
                    );
                }
            });
        })
        .detach();
    }

    fn has_pending_text_recovery(
        &self,
        index: usize,
        access: u64,
        target: &RecoveryTarget,
    ) -> bool {
        let session = &self.sessions[index];
        session.result_poll.access_generation == access
            && session.text_recovery.pending.as_ref() == Some(target)
            && session.get_recovery_message(target).is_some()
    }

    fn resolve_stopped_text(
        &mut self,
        index: usize,
        access: u64,
        target: RecoveryTarget,
        client: Client,
        cx: &mut Context<Self>,
    ) {
        let request = target.message.request_id.clone();
        let event = target.message.event_ref;
        let session_ref = target.session;
        let action = target.action;
        let task = cx.background_spawn(async move {
            let receipt = client.resolve_stopped_text(session_ref, Uuid::new_v4(), action);
            let read = get_recovery_result(&client, session_ref, &request, event);
            (receipt, read)
        });
        cx.spawn(async move |this, cx| {
            let (receipt, read) = task.await;
            let _ = this.update(cx, |app, cx| {
                if !app.has_pending_text_recovery(index, access, &target) {
                    return;
                }
                let resolved = matches!(&read, Ok((ResultRead::Found(result), _))
                    if matches!(result.state, MessageState::Stopped { notice: None, text_recovery: None }));
                let feedback = match (receipt, resolved, action.kind) {
                    (Ok(true), true, TextRecoveryKind::WithdrawText) => "本条消息已放弃。",
                    (Ok(true), true, TextRecoveryKind::FinishText) => "本条讨论已结束，已保存的效果已保留。",
                    (Ok(false), _, _) => "服务端未接受本次处理，请核对原消息。",
                    _ => "请核对原消息的最新处理状态。",
                };
                // Snapshot after the command. Any already-issued polls may still show the pre-command state.
                let observation = app.sessions[index].conversation.begin_read();
                app.update_recovery_result(index, &target, read, observation, feedback, cx);
            });
        }).detach();
    }

    fn update_recovery_result(
        &mut self,
        index: usize,
        target: &RecoveryTarget,
        read: Result<(ResultRead, ResultProtocol), String>,
        observation: u64,
        feedback: &'static str,
        cx: &mut Context<Self>,
    ) {
        let session = &mut self.sessions[index];
        let event = target.message.event_ref;
        session.text_recovery.pending = None;
        let feedback = match read {
            Ok((ResultRead::Inaccessible, _)) => {
                session.revoke_conversation_access();
                session.history_error = Some("当前无权读取会话".into());
                self.invalidate_timeline(index, cx);
                cx.notify();
                return;
            }
            Ok((read, protocol)) => {
                session.conversation.update_result(
                    &target.message.request_id,
                    event,
                    read,
                    protocol,
                    observation,
                );
                Some(feedback)
            }
            Err(_) => {
                session.conversation.recheck_result(event, observation);
                None
            }
        };
        session.text_recovery.feedback = Some((event, feedback));
        self.remeasure_text_recovery(index, cx);
    }
}

fn get_recovery_result(
    client: &Client,
    session: Uuid,
    request: &str,
    event: Uuid,
) -> Result<(ResultRead, ResultProtocol), String> {
    let mut protocol = ResultProtocol::Unknown;
    let read = client.get_session_result(session, request, &mut protocol)?;
    if matches!(&read, ResultRead::Found(result) if result.event_ref != event) {
        return Err("Invalid Hrafn text recovery result identity".into());
    }
    Ok((read, protocol))
}
