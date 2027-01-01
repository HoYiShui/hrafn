use super::{ReplyState, progress::ProgressStage};
use uuid::Uuid;

pub struct WorkspaceResult<'a, A> {
    pub event_ref: Uuid,
    pub state: ReplyState,
    pub hidden: bool,
    pub stage: Option<ProgressStage>,
    pub workspace_epoch: Option<&'a str>,
    pub workspace_action: Option<A>,
}

#[derive(Default)]
pub enum WorkspaceAuthority {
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
pub struct WorkspaceBinding {
    pub session: Uuid,
    pub request: Uuid,
    pub event: Uuid,
    pub epoch: String,
}

impl WorkspaceAuthority {
    pub fn revoke(&mut self) -> bool {
        !matches!(std::mem::take(self), Self::Idle)
    }

    pub fn start_submission(&mut self, session: Uuid, request: Uuid) {
        *self = Self::Submitting { session, request };
    }

    pub fn bind_receipt_if_current(
        &mut self,
        session: Uuid,
        request: Uuid,
        event: Uuid,
        epoch: Option<String>,
    ) {
        if matches!(self, Self::Submitting { session: current, request: expected }
            if *current == session && *expected == request)
        {
            *self = match epoch {
                Some(epoch) => Self::Waiting(WorkspaceBinding {
                    session,
                    request,
                    event,
                    epoch,
                }),
                None => Self::Idle,
            };
        }
    }

    pub fn revoke_submission_if_current(&mut self, request: Uuid) {
        if matches!(self, Self::Submitting { request: expected, .. } if *expected == request) {
            self.revoke();
        }
    }

    pub fn get_result_target(&self, session: Uuid) -> Option<(String, Uuid)> {
        match self {
            Self::Waiting(binding) if binding.session == session => {
                Some((binding.request.to_string(), binding.event))
            }
            _ => None,
        }
    }

    pub fn claim_action_if_current<A>(
        &mut self,
        session: Uuid,
        request: &str,
        event: Uuid,
        read: Option<WorkspaceResult<'_, A>>,
    ) -> Option<(WorkspaceBinding, A)> {
        let Self::Waiting(binding) = self else {
            return None;
        };
        if binding.session != session
            || binding.event != event
            || binding.request.to_string() != request
        {
            return None;
        }
        let Some(result) = read else {
            self.revoke();
            return None;
        };
        if result.event_ref != event {
            self.revoke();
            return None;
        }
        let stage = result.stage;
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
                && result.state == ReplyState::Reply
                && !result.hidden
                && result.workspace_epoch == Some(binding.epoch.as_str())
        });
        let Some(action) = action else {
            self.revoke();
            return None;
        };
        let binding = binding.clone();
        *self = Self::Applying(binding.clone());
        Some((binding, action))
    }

    pub fn is_applying(&self, binding: &WorkspaceBinding) -> bool {
        matches!(self, Self::Applying(current) if current == binding)
    }

    pub fn consume_action_if_current(&mut self, binding: &WorkspaceBinding) -> bool {
        self.is_applying(binding) && self.revoke()
    }
}
