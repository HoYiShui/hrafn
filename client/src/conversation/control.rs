use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Default)]
pub struct GenerationStop {
    pending: Option<Uuid>,
    pub error: Option<(Uuid, String)>,
}

impl GenerationStop {
    pub fn is_pending(&self) -> bool {
        self.pending.is_some()
    }

    pub fn start_if_current(&mut self, event: Uuid, stoppable: Uuid) -> bool {
        if self.is_pending() || event != stoppable {
            return false;
        }
        self.pending = Some(event);
        self.error = None;
        true
    }

    pub fn finish_if_current(&mut self, event: Uuid, error: Option<String>) -> bool {
        if self.pending != Some(event) {
            return false;
        }
        self.pending = None;
        self.error = error.map(|message| (event, message));
        true
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TextRecoveryKind {
    WithdrawText,
    FinishText,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TextRecovery {
    pub kind: TextRecoveryKind,
    pub input_ref: Uuid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(untagged)]
pub enum TextRecoveryOffer {
    Available(TextRecovery),
    Unsupported(#[serde(deserialize_with = "read_unsupported")] ()),
}

fn read_unsupported<'de, D: serde::Deserializer<'de>>(input: D) -> Result<(), D::Error> {
    serde::de::IgnoredAny::deserialize(input).map(|_| ())
}

impl TextRecoveryOffer {
    pub fn get_action(&self, event: Uuid) -> Option<TextRecovery> {
        let Self::Available(action) = self else {
            return None;
        };
        (!event.is_nil() && action.input_ref == event).then_some(*action)
    }
}

#[derive(Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum TextRecoveryReceipt {
    Withdrawn { withdrawn_input_ref: Uuid },
    Finished { finished_input_ref: Uuid },
    Refused,
}

impl TextRecoveryReceipt {
    pub fn verify(self, recovery: TextRecovery) -> Result<bool, String> {
        match self {
            TextRecoveryReceipt::Refused => Ok(false),
            TextRecoveryReceipt::Withdrawn {
                withdrawn_input_ref,
            } if recovery.kind == TextRecoveryKind::WithdrawText
                && recovery.input_ref == withdrawn_input_ref =>
            {
                Ok(true)
            }
            TextRecoveryReceipt::Finished { finished_input_ref }
                if recovery.kind == TextRecoveryKind::FinishText
                    && recovery.input_ref == finished_input_ref =>
            {
                Ok(true)
            }
            _ => Err("Invalid Hrafn text recovery receipt".into()),
        }
    }
}

#[derive(Deserialize)]
pub struct StopReceipt {
    schema_version: u64,
    kind: String,
    session_ref: Uuid,
    request_id: String,
    event_ref: Uuid,
    state: StopState,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopState {
    Stopped,
    Inactive,
}

impl StopReceipt {
    pub fn verify(self, session: Uuid, request: &str, event: Uuid) -> Result<StopState, String> {
        if self.schema_version != 1
            || self.kind != "stop_generation"
            || self.session_ref != session
            || self.request_id != request
            || self.event_ref != event
        {
            return Err("Invalid Hrafn stop receipt".into());
        }
        Ok(self.state)
    }
}
