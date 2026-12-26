use super::*;
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TextRecoveryKind {
    WithdrawText,
    FinishText,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TextRecovery {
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

impl MessageState {
    pub(crate) fn get_text_recovery(&self, event: Uuid) -> Option<TextRecovery> {
        let Self::Stopped {
            text_recovery: Some(TextRecoveryOffer::Available(action)),
            ..
        } = self
        else {
            return None;
        };
        (!event.is_nil() && action.input_ref == event).then_some(*action)
    }
}

#[derive(Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
enum TextRecoveryReceipt {
    Withdrawn { withdrawn_input_ref: Uuid },
    Finished { finished_input_ref: Uuid },
    Refused,
}

impl Client {
    pub(crate) fn resolve_stopped_text(
        &self,
        session: Uuid,
        request: Uuid,
        recovery: TextRecovery,
    ) -> Result<bool, String> {
        let body = serde_json::to_vec(&recovery).map_err(|error| error.to_string())?;
        let response = self
            .agent
            .post(format!("{}/v1/sessions/{session}", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .header("Idempotency-Key", request.to_string())
            .send(&body[..])
            .map_err(request_error)?;
        let receipt = read_json(response, StatusCode::OK)?;
        match receipt {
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stopped_projection_accepts_legacy_and_ignores_unsupported_actions() {
        let input = Uuid::from_u128(2);
        for kind in ["withdraw_text", "finish_text"] {
            let state = serde_json::from_value::<MessageState>(json!({
                "state": "stopped", "notice": "ignored for authorization",
                "text_recovery": {"kind": kind, "input_ref": input}
            }))
            .unwrap();
            assert!(state.get_text_recovery(input).is_some());
            assert!(state.get_text_recovery(Uuid::from_u128(3)).is_none());
        }
        for action in [
            json!(null),
            json!("/withdraw"),
            json!({"kind": "approve", "input_ref": input}),
            json!({"kind": "withdraw_text", "input_ref": "garbage"}),
        ] {
            let state: MessageState = serde_json::from_value(json!({
                "state": "stopped", "notice": "withdraw_text", "text_recovery": action
            }))
            .unwrap();
            assert!(matches!(state, MessageState::Stopped { .. }));
            assert!(state.get_text_recovery(input).is_none());
        }
        assert_eq!(
            serde_json::from_value::<MessageState>(json!({"state": "stopped"})).unwrap(),
            MessageState::Stopped {
                notice: None,
                text_recovery: None
            }
        );
    }
}
