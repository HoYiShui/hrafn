use super::{Desktop, Palette, Watch, WatchPanel, button};
use crate::api::watch::{WatchAction, WatchControl, WatchControlError, WatchSnapshot};
use gpui::*;
use std::collections::HashMap;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Controls {
    by_watch: HashMap<Uuid, Submission>,
    pub(super) notice: Option<(String, bool)>,
    pub(super) stale_target: Option<Uuid>,
}

#[derive(Clone, Copy)]
struct Retry {
    control: WatchControl,
    request: Uuid,
}

enum Submission {
    Sending(Uuid),
    Refreshing(Option<Retry>),
    Retry(Retry),
}

impl Controls {
    pub(super) fn remove(&mut self, watch: Uuid) {
        self.by_watch.remove(&watch);
    }

    fn begin(&mut self, control: WatchControl) -> Option<Uuid> {
        let request = match self.by_watch.get(&control.watch_ref) {
            Some(Submission::Sending(_) | Submission::Refreshing(_)) => return None,
            Some(Submission::Retry(retry)) if retry.control == control => retry.request,
            _ => Uuid::new_v4(),
        };
        self.by_watch
            .insert(control.watch_ref, Submission::Sending(request));
        self.notice = None;
        self.stale_target = None;
        Some(request)
    }

    fn complete(
        &mut self,
        control: WatchControl,
        request: Uuid,
        result: Result<(), WatchControlError>,
        visible: bool,
    ) -> bool {
        let Some(submission) = self.by_watch.get_mut(&control.watch_ref) else {
            return false;
        };
        if !matches!(submission, Submission::Sending(id) if *id == request) {
            return false;
        }
        let retry = matches!(result, Err(WatchControlError::Uncertain(_)))
            .then_some(Retry { control, request });
        *submission = Submission::Refreshing(retry);
        if visible {
            self.stale_target =
                matches!(result, Err(WatchControlError::Stale)).then_some(control.watch_ref);
            let warning = result.is_err();
            let text = match result {
                Ok(()) => match control.action {
                    WatchAction::Pause => "观察已暂停".into(),
                    WatchAction::Resume => "观察已恢复".into(),
                },
                Err(WatchControlError::Stale) => "观察版本或状态已变化，请查看最新跟进卡。".into(),
                Err(WatchControlError::Unavailable) => {
                    "观察已不可操作，请查看最新会话权限。".into()
                }
                Err(WatchControlError::Failed(error)) => format!("观察操作失败 · {error}"),
                Err(WatchControlError::Uncertain(error)) => {
                    format!("未收到观察回执 · {error}。请查看最新跟进卡。")
                }
            };
            self.notice = Some((text, warning));
        }
        true
    }

    pub(super) fn reconcile(&mut self, snapshot: &WatchSnapshot) {
        self.by_watch.retain(|watch_ref, submission| {
            let retry = match submission {
                Submission::Sending(_) => return true,
                Submission::Refreshing(None) => return false,
                Submission::Refreshing(Some(retry)) | Submission::Retry(retry) => *retry,
            };
            let unchanged = snapshot
                .watches
                .iter()
                .find(|watch| watch.watch_ref == *watch_ref)
                .and_then(Watch::get_control)
                == Some(retry.control);
            if unchanged {
                *submission = Submission::Retry(retry);
            }
            unchanged
        });
    }
}

impl Watch {
    fn get_control(&self) -> Option<WatchControl> {
        Some(WatchControl {
            watch_ref: self.watch_ref,
            expected_revision: self.revision,
            action: self.control?,
        })
    }
}

impl WatchPanel {
    fn get_control(&self, target: Uuid) -> Option<WatchControl> {
        self.last
            .as_ref()?
            .1
            .watches
            .iter()
            .find(|watch| watch.watch_ref == target)?
            .get_control()
    }
}

impl Desktop {
    fn submit_watch_control_if_current(
        &mut self,
        index: usize,
        control: WatchControl,
        cx: &mut Context<Self>,
    ) {
        if index != self.current {
            return;
        }
        let session = &mut self.sessions[index];
        let Some((client, session_ref)) = session.remote.clone() else {
            return;
        };
        if !session.ready
            || !session.watch.open
            || session.is_personal()
            || session.navigation_activity.dialogue_only
        {
            return;
        }
        if session.watch.get_control(control.watch_ref) != Some(control) {
            session.watch.controls.stale_target = Some(control.watch_ref);
            session.watch.controls.notice =
                Some(("观察版本或状态已变化，请使用当前跟进卡。".into(), true));
            self.read_watch(index, true, cx);
            cx.notify();
            return;
        }
        let Some(request) = session.watch.controls.begin(control) else {
            return;
        };
        let access_generation = session.result_poll.access_generation;
        let task = cx.background_spawn(async move {
            client.submit_watch_control(session_ref, request, control)
        });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                let Some(session) = app.sessions.get_mut(index) else {
                    return;
                };
                if session.result_poll.access_generation != access_generation
                    || !session
                        .remote
                        .as_ref()
                        .is_some_and(|(_, id)| *id == session_ref)
                {
                    return;
                }
                let foreground = app.current == index;
                if !session.watch.controls.complete(
                    control,
                    request,
                    result,
                    foreground && session.watch.open,
                ) {
                    return;
                }
                // A read started before the command completed can carry its old revision.
                session.watch.generation += 1;
                session.watch.reading = false;
                session.watch.next_read = None;
                if foreground {
                    app.read_watch(index, true, cx);
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }
}

pub(super) fn watch_control_button(
    panel: &WatchPanel,
    p: &'static Palette,
    watch: &Watch,
    index: usize,
    desktop: &Entity<Desktop>,
) -> Option<AnyElement> {
    let waiting = match panel.controls.by_watch.get(&watch.watch_ref) {
        Some(Submission::Sending(_)) => Some("正在提交…"),
        Some(Submission::Refreshing(_)) => Some("正在核对…"),
        _ => None,
    };
    if let Some(waiting) = waiting {
        return Some(
            super::row()
                .id(format!("watch-pending-{}", watch.watch_ref))
                .role(Role::Status)
                .h(px(27.))
                .px(px(9.))
                .text_size(px(12.))
                .text_color(rgb(p.muted))
                .child(waiting)
                .into_any_element(),
        );
    }
    let control = watch.get_control()?;
    let (id, label) = match control.action {
        WatchAction::Pause => ("watch-pause", "暂停观察"),
        WatchAction::Resume => ("watch-resume", "恢复观察"),
    };
    let desktop = desktop.clone();
    Some(
        button(p, format!("{id}-{}", watch.watch_ref), false)
            .h(px(27.))
            .text_size(px(12.))
            .text_color(rgb(p.accent))
            .aria_label(label)
            .child(label)
            .on_click(move |event, _, cx| {
                if event.click_count() == 1 {
                    desktop.update(cx, |app, cx| {
                        app.submit_watch_control_if_current(index, control, cx)
                    });
                }
            })
            .into_any_element(),
    )
}

#[cfg(test)]
mod tests {
    use super::{Controls, Uuid, WatchAction, WatchControl, WatchControlError, WatchSnapshot};

    #[test]
    fn a_lost_receipt_reuses_the_key_only_for_the_same_watch_revision() {
        let mut controls = Controls::default();
        let control = WatchControl {
            watch_ref: Uuid::new_v4(),
            expected_revision: 2,
            action: WatchAction::Pause,
        };
        let receipt = controls.begin(control).unwrap();
        assert!(controls.begin(control).is_none());
        assert!(!controls.complete(control, Uuid::new_v4(), Ok(()), true));
        assert!(controls.complete(
            control,
            receipt,
            Err(WatchControlError::Uncertain("lost".into())),
            false,
        ));
        assert!(controls.notice.is_none());
        assert!(controls.begin(control).is_none());

        let mut snapshot = WatchSnapshot::default();
        snapshot.watches.push(
            serde_json::from_value(serde_json::json!({
                "watch_ref": control.watch_ref, "revision": 2, "kind": "observation",
                "status": "active", "control": "pause"
            }))
            .unwrap(),
        );
        controls.reconcile(&snapshot);
        assert_eq!(controls.begin(control), Some(receipt));
        assert!(controls.complete(
            control,
            receipt,
            Err(WatchControlError::Uncertain("lost".into())),
            true
        ));
        snapshot.watches[0].revision += 1;
        controls.reconcile(&snapshot);
        let newer = snapshot.watches[0].get_control().unwrap();
        assert_ne!(controls.begin(newer), Some(receipt));
        controls.remove(control.watch_ref);
        assert!(!controls.complete(control, receipt, Ok(()), true));
    }
}
