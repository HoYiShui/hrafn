use super::*;
use hrafn_client::conversation::control::TextRecoveryReceipt;
pub(crate) use hrafn_client::conversation::control::{
    TextRecovery, TextRecoveryKind, TextRecoveryOffer,
};

impl MessageState {
    pub(crate) fn get_text_recovery(&self, event: Uuid) -> Option<TextRecovery> {
        let Self::Stopped {
            text_recovery: Some(offer),
            ..
        } = self
        else {
            return None;
        };
        offer.get_action(event)
    }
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
        let receipt: TextRecoveryReceipt = read_json(response, StatusCode::OK)?;
        receipt.verify(recovery)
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
