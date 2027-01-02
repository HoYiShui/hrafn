use super::dialogue::{MessageResult, read_message_result, result_path};
use super::*;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ResultProtocol {
    #[default]
    Unknown,
    Progress,
    Legacy,
}

pub enum ResultRead {
    Found(Box<MessageResult>),
    Missing,
    Inaccessible,
}

pub use hrafn_client::conversation::progress::{
    ProgressEvent, ProgressEventKind, ProgressStage, SessionProgress, ToolProgress, ToolStatus,
};

#[derive(Deserialize)]
struct ResultError {
    schema_version: u64,
    error: ResultErrorCode,
}

#[derive(Deserialize)]
struct ResultErrorCode {
    code: String,
}

impl Client {
    progress_replay!({
        pub(crate) fn local_replay_client(port: u16) -> Self {
            Self {
                personal: false,
                personal_conversations: false,
                port,
                agent: ureq::Agent::new_with_config(
                    ureq::Agent::config_builder()
                        .proxy(None)
                        .max_redirects(0)
                        .http_status_as_error(false)
                        .timeout_global(Some(Duration::from_secs(1)))
                        .build(),
                ),
                base: format!("http://127.0.0.1:{port}"),
                authorization: HeaderValue::from_static("Bearer synthetic-replay"),
            }
        }
    });

    pub fn get_session_result(
        &self,
        session: Uuid,
        request: &str,
        protocol: &mut ResultProtocol,
    ) -> Result<ResultRead, String> {
        let path = result_path(&self.scope(session), request)?;
        let mut queried_progress = *protocol != ResultProtocol::Legacy;
        let mut response = self.get(&if queried_progress {
            format!("{path}&progress=1")
        } else {
            path.clone()
        })?;
        if queried_progress && response.status() == StatusCode::BAD_REQUEST {
            let error = read_json::<ResultError>(response, StatusCode::BAD_REQUEST)?;
            if error.schema_version != 1 || error.error.code != "INVALID_SCOPE" {
                return Err(status_error(StatusCode::BAD_REQUEST));
            }
            response = self.get(&path)?;
            queried_progress = false;
            if matches!(response.status(), StatusCode::OK | StatusCode::NOT_FOUND) {
                *protocol = ResultProtocol::Legacy;
            }
        } else if queried_progress && response.status() == StatusCode::NOT_FOUND {
            // An archived Session can still have an authorized ordinary result.
            response = self.get(&path)?;
            queried_progress = false;
        }
        match response.status() {
            StatusCode::NOT_FOUND => Ok(ResultRead::Missing),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Ok(ResultRead::Inaccessible),
            _ => {
                let mut result = read_message_result(response)?;
                if !queried_progress {
                    result.workspace_epoch = None;
                    result.workspace_action = None;
                }
                if result.progress.is_some() {
                    *protocol = ResultProtocol::Progress;
                } else if queried_progress {
                    *protocol = ResultProtocol::Legacy;
                }
                Ok(ResultRead::Found(Box::new(result)))
            }
        }
    }
}
