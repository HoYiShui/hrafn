use super::*;
use studies::Study;

#[derive(Clone, Copy, Debug)]
pub(crate) enum CompanionFailure {
    Denied,
    Rejected,
    Unavailable,
}

#[derive(Deserialize)]
pub(crate) struct SideChatPage {
    pub messages: Vec<SideChatMessage>,
    pub next_before: Option<i64>,
}

#[derive(Deserialize)]
pub(crate) struct SideChatMessage {
    pub seq: i64,
    pub request_id: String,
    pub text: String,
    pub result: MessageState,
}

#[derive(Deserialize)]
pub(crate) struct DelegatedStudy {
    pub session_ref: Uuid,
    #[serde(flatten)]
    pub study: Study,
}

#[derive(Deserialize)]
pub(crate) struct DelegatedStudies {
    pub studies: Vec<DelegatedStudy>,
    pub more: Vec<String>,
}

fn read_companion<T: serde::de::DeserializeOwned>(
    response: Response<ureq::Body>,
    expected: StatusCode,
) -> Result<T, CompanionFailure> {
    match response.status() {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => {
            Err(CompanionFailure::Denied)
        }
        StatusCode::BAD_REQUEST | StatusCode::CONFLICT => Err(CompanionFailure::Rejected),
        _ => read_json(response, expected).map_err(|_| CompanionFailure::Unavailable),
    }
}

impl Client {
    fn side_chat_path(&self, parent: Uuid) -> String {
        let kind = if self.personal {
            "personal"
        } else {
            "sessions"
        };
        format!("/v1/{kind}/{parent}/side-chat")
    }

    pub(crate) fn list_side_chat_messages(
        &self,
        parent: Uuid,
        before: Option<i64>,
    ) -> Result<SideChatPage, CompanionFailure> {
        let mut path = self.side_chat_path(parent);
        if let Some(before) = before {
            path.push_str(&format!("?before={before}"));
        }
        let response = self.get(&path).map_err(|_| CompanionFailure::Unavailable)?;
        read_companion(response, StatusCode::OK)
    }

    pub(crate) fn send_side_chat_message(
        &self,
        parent: Uuid,
        request: Uuid,
        text: &str,
    ) -> Result<(), CompanionFailure> {
        let response = self
            .agent
            .post(format!("{}{}", self.base, self.side_chat_path(parent)))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .header("Idempotency-Key", request.to_string())
            .send(serde_json::json!({ "text": text }).to_string())
            .map_err(|_| CompanionFailure::Unavailable)?;
        let receipt: Receipt = read_companion(response, StatusCode::CREATED)?;
        if receipt.seq < 1 || receipt.event_ref.is_nil() {
            return Err(CompanionFailure::Unavailable);
        }
        Ok(())
    }

    pub(crate) fn list_delegated_studies(
        &self,
        parent: Uuid,
    ) -> Result<DelegatedStudies, CompanionFailure> {
        if self.personal {
            let response = self
                .get(&format!("/v1/personal/{parent}/agents"))
                .map_err(|_| CompanionFailure::Unavailable)?;
            return read_companion(response, StatusCode::OK);
        }
        let studies = self.list_studies(parent).map_err(|e| match e {
            studies::Failure::Denied => CompanionFailure::Denied,
            _ => CompanionFailure::Unavailable,
        })?;
        Ok(DelegatedStudies {
            studies: studies
                .into_iter()
                .map(|study| DelegatedStudy {
                    session_ref: parent,
                    study,
                })
                .collect(),
            more: Vec::new(),
        })
    }
}
