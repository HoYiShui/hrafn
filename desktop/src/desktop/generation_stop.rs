use super::{conversation::MessageIdentity, layout::button, *};
use crate::api::{ResultProtocol, ResultRead};
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use gpui::prelude::FluentBuilder;

#[derive(Default)]
pub(super) struct GenerationStop {
    pending: Option<Uuid>,
    error: Option<(Uuid, String)>,
}

impl Session {
    pub(super) fn stoppable_input(&self) -> Option<&MessageIdentity> {
        self.remote
            .as_ref()
            .filter(|(client, _)| !client.personal)?;
        self.conversation.messages.iter().rev().find_map(|message| {
            (message.state.is_pending() && message.progress.can_stop)
                .then_some(message.http_identity())
                .flatten()
        })
    }
}

impl Desktop {
    pub(super) fn generation_stop_button(&self, cx: &Context<Self>) -> Option<Stateful<Div>> {
        let p = Palette::get(cx);
        let index = self.current;
        let session = &self.sessions[index];
        let target = session.stoppable_input()?;
        let event = target.event_ref;
        let stop = &session.generation_stop;
        let pending = stop.pending.is_some();
        let error = stop.error.as_ref().filter(|(failed, _)| *failed == event);
        let label = if pending {
            "正在停止…"
        } else {
            "停止生成"
        };

        Some(
            button(p, "stop-generation", false)
                .aria_label(if error.is_some() {
                    "重试停止"
                } else {
                    label
                })
                .map(|b| match error {
                    Some((_, error)) => {
                        b.desktop_tip(Tooltip::text(format!("停止状态待核实 · {error}")))
                    }
                    None if pending || session.composer_size.expanded => {
                        b.desktop_tip(Tooltip::text(label))
                    }
                    None => b.desktop_tip(Tooltip::with_meta(label, "Esc")),
                })
                .h(px(26.))
                .rounded_full()
                .bg(rgb(p.error_fill))
                .text_color(rgb(p.negative))
                .when(error.is_none() && !pending, |b| b.w(px(26.)).px_0())
                .child(div().size(px(10.)).rounded(px(2.)).bg(rgb(if pending {
                    p.muted
                } else {
                    p.negative
                })))
                .when(error.is_some(), |b| b.child("重试停止"))
                .when(pending, |b| b.cursor(CursorStyle::Arrow).child(label))
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .when(!pending, |control| {
                    control.on_click(cx.listener(move |app, _, window, cx| {
                        app.stop_generation(index, event, window, cx)
                    }))
                }),
        )
    }

    pub(super) fn stop_current_generation(
        &mut self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let index = self.current;
        let s = &self.sessions[index];
        let Some(event) = s.stoppable_input().map(|target| target.event_ref) else {
            return false;
        };
        if s.generation_stop.pending.is_none() {
            self.stop_generation(index, event, window, cx);
        }
        true
    }

    fn stop_generation(
        &mut self,
        index: usize,
        event: Uuid,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let session = &mut self.sessions[index];
        let Some(target) = session
            .stoppable_input()
            .filter(|target| target.event_ref == event)
        else {
            return;
        };
        let Some((client, session_ref)) = session.remote.clone() else {
            return;
        };
        if session.generation_stop.pending.is_some() {
            return;
        }
        let request = target.request_id.clone();
        session.workspace_authority.revoke();
        session.generation_stop.pending = Some(event);
        session.generation_stop.error = None;
        let access_generation = session.result_poll.access_generation;
        let observation = session.conversation.begin_read();
        cx.notify();
        let request_for_task = request.clone();
        let task = cx.background_spawn(async move {
            client.stop_generation(session_ref, &request_for_task, event)?;
            let mut protocol = ResultProtocol::Unknown;
            let read = client.get_session_result(session_ref, &request_for_task, &mut protocol)?;
            Ok::<_, String>((read, protocol))
        });
        cx.spawn_in(window, async move |this, cx| {
            let result = task.await;
            let _ = this.update_in(cx, |app, window, cx| {
                let session = &mut app.sessions[index];
                if session.result_poll.access_generation != access_generation {
                    return;
                }
                session.generation_stop.pending = None;
                match result {
                    Ok((ResultRead::Inaccessible, _)) => {
                        session.revoke_conversation_access();
                        session.history_error = Some("当前无权读取会话".into());
                        app.invalidate_timeline(index, cx);
                    }
                    Ok((read, protocol)) => {
                        if session.conversation.update_result(
                            &request,
                            event,
                            read,
                            protocol,
                            observation,
                        ) {
                            app.mark_timeline_content_changed(index, cx);
                        }
                        // The clock represents all work in this session, not just this input.
                        app.refresh_navigation_sessions(window, cx);
                    }
                    Err(error) => session.generation_stop.error = Some((event, error)),
                }
                cx.notify();
            });
        })
        .detach();
    }
}
