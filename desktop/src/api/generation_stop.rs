use super::{dialogue::is_request_id, *};

use hrafn_client::conversation::control::StopReceipt;

impl Client {
    pub fn stop_generation(&self, session: Uuid, request: &str, event: Uuid) -> Result<(), String> {
        if !is_request_id(request) {
            return Err("Invalid Hrafn request ID".into());
        }
        let response = self
            .agent
            .post(format!("{}/v1/sessions/{session}/messages/stop", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .send(
                serde_json::json!({"request_id": request, "event_ref": event})
                    .to_string()
                    .as_bytes(),
            )
            .map_err(request_error)?;
        let receipt: StopReceipt = read_json(response, StatusCode::OK)?;
        receipt.verify(session, request, event).map(|_| ())
    }
}
