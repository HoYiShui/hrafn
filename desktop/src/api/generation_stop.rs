use super::{dialogue::is_request_id, *};

#[derive(Deserialize)]
struct StopReceipt {
    schema_version: u64,
    kind: String,
    session_ref: Uuid,
    request_id: String,
    event_ref: Uuid,
    state: StopState,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum StopState {
    Stopped,
    Inactive,
}

impl Client {
    pub fn stop_generation(&self, session: Uuid, request: &str, event: Uuid) -> Result<(), String> {
        if !is_request_id(request) {
            return Err("Invalid Hrafn request ID".into());
        }
        let response = self
            .agent
            .post(format!(
                "{}/v1/sessions/{session}/messages/stop",
                self.base
            ))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .send(
                serde_json::json!({"request_id": request, "event_ref": event})
                    .to_string()
                    .as_bytes(),
            )
            .map_err(request_error)?;
        let receipt: StopReceipt = read_json(response, StatusCode::OK)?;
        if receipt.schema_version != 1
            || receipt.kind != "stop_generation"
            || receipt.session_ref != session
            || receipt.request_id != request
            || receipt.event_ref != event
        {
            return Err("Invalid Hrafn stop receipt".into());
        }
        match receipt.state {
            StopState::Stopped | StopState::Inactive => Ok(()),
        }
    }
}
