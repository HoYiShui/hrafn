use super::*;

pub(crate) enum SessionCreationError {
    Retry(&'static str),
    Rejected(&'static str),
}

#[derive(Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
enum SessionCreationReceipt {
    Created { session_ref: Uuid },
    Refused,
}

impl Client {
    pub(crate) fn create_session(&self, request: Uuid) -> Result<Uuid, SessionCreationError> {
        use SessionCreationError::{Rejected, Retry};

        let response = self
            .agent
            .post(format!("{}/v1/sessions", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .header("Idempotency-Key", request.to_string())
            .send(r#"{"name":"新会话"}"#.as_bytes())
            .map_err(|_| Retry("无法连接 Hrafn 以确认创建结果，点击重试"))?;
        match response.status() {
            StatusCode::OK => {}
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                return Err(Retry("当前无权新建会话，点击重试"));
            }
            StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND | StatusCode::CONFLICT => {
                return Err(Rejected("Hrafn 拒绝新建会话，点击重试"));
            }
            _ => return Err(Retry("暂时无法确认会话是否已创建，点击重试")),
        }
        match read_json(response, StatusCode::OK) {
            Ok(SessionCreationReceipt::Created { session_ref }) if !session_ref.is_nil() => {
                Ok(session_ref)
            }
            Ok(SessionCreationReceipt::Refused) => Err(Rejected("Hrafn 拒绝新建会话，点击重试")),
            _ => Err(Retry("无法读取创建结果，点击重试")),
        }
    }
}
