use super::{dock::Tab, *};
use crate::api::{
    MessageState, ProgressStage, Receipt, ResultRead,
    workspace_action::{WorkspaceAction, WorkspaceIndicator, WorkspaceTab},
};

#[cfg(test)]
mod tests;

pub(super) struct WorkspaceFollow {
    window: AnyWindowHandle,
    active: bool,
    pub(super) enabled: bool,
    applying_dock: bool,
}

impl WorkspaceFollow {
    pub(super) fn new(window: &Window) -> Self {
        Self {
            window: window.window_handle(),
            active: window.is_window_active(),
            enabled: true,
            applying_dock: false,
        }
    }
}

#[derive(Default)]
pub(super) enum WorkspaceAuthority {
    #[default]
    Idle,
    Submitting {
        session: Uuid,
        request: Uuid,
    },
    Waiting(WorkspaceBinding),
    Applying(WorkspaceBinding),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct WorkspaceBinding {
    session: Uuid,
    request: Uuid,
    event: Uuid,
    epoch: String,
}

impl WorkspaceAuthority {
    pub(super) fn revoke(&mut self) -> bool {
        !matches!(std::mem::take(self), Self::Idle)
    }

    pub(super) fn start_submission(&mut self, session: Uuid, request: Uuid) {
        *self = Self::Submitting { session, request };
    }

    pub(super) fn bind_receipt_if_current(
        &mut self,
        session: Uuid,
        request: Uuid,
        receipt: &mut Receipt,
    ) {
        let epoch = receipt.workspace_epoch.take();
        if matches!(self, Self::Submitting { session: current, request: expected }
            if *current == session && *expected == request)
        {
            *self = match epoch {
                Some(epoch) => Self::Waiting(WorkspaceBinding {
                    session,
                    request,
                    event: receipt.event_ref,
                    epoch,
                }),
                None => Self::Idle,
            };
        }
    }

    pub(super) fn revoke_submission_if_current(&mut self, request: Uuid) {
        if matches!(self, Self::Submitting { request: expected, .. } if *expected == request) {
            self.revoke();
        }
    }

    pub(super) fn get_result_target(&self, session: Uuid) -> Option<(String, Uuid)> {
        match self {
            Self::Waiting(binding) if binding.session == session => {
                Some((binding.request.to_string(), binding.event))
            }
            _ => None,
        }
    }

    pub(super) fn claim_action_if_current(
        &mut self,
        session: Uuid,
        request: &str,
        event: Uuid,
        read: &ResultRead,
    ) -> Option<(WorkspaceBinding, WorkspaceAction)> {
        let Self::Waiting(binding) = self else {
            return None;
        };
        if binding.session != session
            || binding.event != event
            || binding.request.to_string() != request
        {
            return None;
        }
        let ResultRead::Found(result) = read else {
            self.revoke();
            return None;
        };
        if result.event_ref != event {
            self.revoke();
            return None;
        }
        let stage = result.progress.as_ref().map(|progress| progress.stage);
        if result.state.is_pending()
            && matches!(
                stage,
                None | Some(ProgressStage::Received | ProgressStage::Processing)
            )
        {
            return None;
        }
        let action = result.workspace_action.filter(|_| {
            stage == Some(ProgressStage::Completed)
                && matches!(result.state, MessageState::Reply { .. })
                && !result.state.is_hidden_reply()
                && result.workspace_epoch.as_ref() == Some(&binding.epoch)
        });
        let Some(action) = action else {
            self.revoke();
            return None;
        };
        let binding = binding.clone();
        *self = Self::Applying(binding.clone());
        Some((binding, action))
    }

    fn is_applying(&self, binding: &WorkspaceBinding) -> bool {
        matches!(self, Self::Applying(current) if current == binding)
    }

    fn consume_action_if_current(&mut self, binding: &WorkspaceBinding) -> bool {
        self.is_applying(binding) && self.revoke()
    }
}

impl Desktop {
    pub(super) fn observe_workspace_activation(&self, window: &mut Window, cx: &Context<Self>) {
        cx.observe_window_activation(window, |app, window, cx| {
            app.workspace_follow.active = window.is_window_active();
            if !app.workspace_follow.active {
                app.take_over_workspace(cx);
            }
        })
        .detach();
    }

    pub(super) fn take_over_workspace(&mut self, cx: &mut Context<Self>) {
        if let Some(session) = self.sessions.get_mut(self.current)
            && session.workspace_authority.revoke()
        {
            cx.notify();
        }
    }

    pub(super) fn toggle_workspace_follow(&mut self, cx: &mut Context<Self>) {
        self.workspace_follow.enabled = !self.workspace_follow.enabled;
        self.save_dock_preferences();
        self.take_over_workspace(cx);
        cx.notify();
    }

    pub(super) fn workspace_following(&self) -> bool {
        self.workspace_follow.enabled
    }

    pub(super) fn can_start_workspace_submission(&self, index: usize) -> bool {
        self.current == index
            && self.workspace_follow.active
            && self.workspace_following()
            && !self.sessions[index].result_poll.disconnected
    }

    pub(super) fn is_opening_workspace_dock(&self) -> bool {
        self.workspace_follow.applying_dock
    }

    pub(super) fn schedule_workspace_action(
        &self,
        index: usize,
        binding: WorkspaceBinding,
        action: WorkspaceAction,
        cx: &mut Context<Self>,
    ) {
        let window = self.workspace_follow.window;
        let desktop = cx.weak_entity();
        cx.defer(move |cx| {
            let _ = window.update(cx, |_, window, cx| {
                let _ = desktop.update(cx, |app, cx| {
                    app.apply_workspace_action_if_current(index, binding, action, window, cx);
                });
            });
        });
    }

    fn can_apply_workspace_action(
        &self,
        index: usize,
        binding: &WorkspaceBinding,
        window: &Window,
    ) -> bool {
        self.current == index
            && self.workspace_following()
            && window.is_window_active()
            && self.sessions[index].ready
            && !self.sessions[index].result_poll.disconnected
            && self.sessions[index]
                .remote
                .as_ref()
                .is_some_and(|(_, session)| *session == binding.session)
            && self.sessions[index]
                .workspace_authority
                .is_applying(binding)
            && self.sessions[index]
                .conversation
                .has_workspace_reply(binding.request, binding.event)
    }

    pub(super) fn consume_workspace_action_if_current(
        &mut self,
        index: usize,
        binding: &WorkspaceBinding,
        window: &Window,
    ) -> bool {
        let can_apply = self.can_apply_workspace_action(index, binding, window);
        self.sessions[index]
            .workspace_authority
            .consume_action_if_current(binding)
            && can_apply
    }

    fn apply_workspace_action_if_current(
        &mut self,
        index: usize,
        binding: WorkspaceBinding,
        action: WorkspaceAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.can_apply_workspace_action(index, &binding, window) {
            self.sessions[index]
                .workspace_authority
                .consume_action_if_current(&binding);
            return;
        }
        match action {
            WorkspaceAction::SetChartInterval { interval } => {
                let key = ChartKey::new(self.sessions[index].selected_instrument(), interval);
                return self.load_workspace_chart(index, binding, key, window, cx);
            }
            WorkspaceAction::SetChartInstrument { instrument } => {
                let key = ChartKey::new(instrument, self.sessions[index].selected_interval());
                return self.load_workspace_chart(index, binding, key, window, cx);
            }
            WorkspaceAction::OpenWatch(target) => {
                let generation = self.sessions[index].watch.read_generation();
                return self.load_workspace_record(index, binding, cx, move |client, session| {
                    let page = client.get_watch_snapshot(session, true).ok()?;
                    Some(move |app: &mut Desktop, cx: &mut Context<Self>| {
                        let panel = &mut app.sessions[index].watch;
                        if panel.read_generation() != generation {
                            return None;
                        }
                        if panel.open_workspace_watch(page, target)? {
                            app.revalidate_dialogue_after_watch_loss(index, cx);
                        }
                        app.refresh_agent_layer(cx);
                        app.refresh_follow_up_rows(index, cx);
                        Some(Tab::Watch)
                    })
                });
            }
            WorkspaceAction::OpenPlan(target) => {
                return self.load_workspace_record(index, binding, cx, move |client, session| {
                    let page = client
                        .apply_plan_action(
                            session,
                            Uuid::new_v4(),
                            crate::api::plans::Action::Open(target.view_ref),
                        )
                        .ok()?;
                    Some(move |app: &mut Desktop, _: &mut Context<Self>| {
                        app.open_workspace_plan(session, page).then_some(Tab::Plans)
                    })
                });
            }
            WorkspaceAction::OpenDecisionReview(target) => {
                return self.load_workspace_record(index, binding, cx, move |client, session| {
                    let query = crate::api::decision_review::Query {
                        cutoff: target.as_of_ms,
                        episode: Some(target.episode_ref),
                    };
                    let page = client.get_decision_review(session, query).ok()?;
                    Some(move |app: &mut Desktop, _: &mut Context<Self>| {
                        app.open_workspace_review(session, query, page);
                        Some(Tab::Review)
                    })
                });
            }
            WorkspaceAction::OpenResearchReport(target)
            | WorkspaceAction::OpenBrowserPage(target) => {
                let source = crate::api::DialogueSource {
                    event_ref: target.source_input_ref,
                    seq: target.seq,
                };
                let kind = if matches!(action, WorkspaceAction::OpenBrowserPage(_)) {
                    resources::MessageResource::Browser(target.tool_call_ref)
                } else {
                    resources::MessageResource::Web(target.tool_call_ref)
                };
                return self.load_message_resource(index, source, kind, Some(binding), window, cx);
            }
            _ => {}
        }
        if !self.consume_workspace_action_if_current(index, &binding, window) {
            return;
        }
        if let WorkspaceAction::OpenWorkspace { tab } = action {
            self.open_workspace_dock(tab.into(), window, cx);
            return;
        }
        if self.trade_replay.is_some() || self.sessions[index].history_chart.is_some() {
            return;
        }
        let Some(chart) = self.sessions[index].chart.clone() else {
            return;
        };
        chart.update(cx, |chart, cx| {
            match action {
                WorkspaceAction::SetChartViewport { start_ms, end_ms } => {
                    chart.restore_review_viewport(start_ms, end_ms);
                }
                WorkspaceAction::SetIndicator { indicator, enabled } => match indicator {
                    WorkspaceIndicator::Ema => chart.show_ema = enabled,
                    WorkspaceIndicator::Volume => chart.show_volume = enabled,
                },
                _ => unreachable!("chart action"),
            }
            cx.notify();
        });
        self.open_workspace_dock(Tab::Chart, window, cx);
    }

    fn load_workspace_record<F>(
        &mut self,
        index: usize,
        binding: WorkspaceBinding,
        cx: &mut Context<Self>,
        read: impl FnOnce(crate::api::Client, Uuid) -> Option<F> + Send + 'static,
    ) where
        F: FnOnce(&mut Self, &mut Context<Self>) -> Option<Tab> + Send + 'static,
    {
        let session = &self.sessions[index];
        if session.is_personal() || session.navigation_activity.dialogue_only {
            self.take_over_workspace(cx);
            return;
        }
        let Some((client, id)) = session.remote.clone() else {
            return;
        };
        let access = session.result_poll.access_generation;
        let window = self.workspace_follow.window;
        let task = cx.background_spawn(async move { read(client, id) });
        cx.spawn(async move |this, cx| {
            let apply = task.await;
            let _ = window.update(cx, |_, window, cx| {
                let _ = this.update(cx, |app, cx| {
                    if app.consume_workspace_action_if_current(index, &binding, window)
                        && app.sessions[index].result_poll.access_generation == access
                        && !app.sessions[index].navigation_activity.dialogue_only
                        && let Some(tab) = apply.and_then(|apply| apply(app, cx))
                    {
                        app.open_workspace_dock(tab, window, cx);
                    }
                });
            });
        })
        .detach();
    }

    pub(super) fn open_workspace_dock(
        &mut self,
        tab: Tab,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.workspace_follow.applying_dock = true;
        self.open_dock(tab, window, cx);
        self.workspace_follow.applying_dock = false;
    }
}

impl From<WorkspaceTab> for Tab {
    fn from(tab: WorkspaceTab) -> Self {
        match tab {
            WorkspaceTab::Chart => Self::Chart,
            WorkspaceTab::Research => Self::Research,
            WorkspaceTab::Watch => Self::Watch,
            WorkspaceTab::Plans => Self::Plans,
            WorkspaceTab::Review => Self::Review,
            WorkspaceTab::Accounts => Self::Accounts,
            WorkspaceTab::Outputs => Self::Outputs,
            WorkspaceTab::Agents => Self::Agents,
            WorkspaceTab::SideChat => Self::SideChat,
            WorkspaceTab::Browser => Self::Browser,
        }
    }
}
