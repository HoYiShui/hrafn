use super::*;
use super::dialogue::{MessageResult, read_message_result, result_path};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ResultProtocol {
    #[default]
    Unknown,
    Progress,
    Legacy,
}

pub enum ResultRead {
    Found(MessageResult),
    Missing,
    Inaccessible,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProgressStage {
    Received,
    Processing,
    Failed,
    Completed,
    Withdrawn,
}

#[derive(Debug, Deserialize)]
pub struct SessionProgress {
    pub stage: ProgressStage,
    pub tools: Vec<ToolProgress>,
    pub preview: Option<ReplyPreview>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Running,
    Succeeded,
    Failed,
    ResponseLost,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub struct ToolProgress {
    pub tool_call_ref: Uuid,
    tool_name: String,
    label: String,
    pub status: ToolStatus,
    pub started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
}

impl ToolProgress {
    // Keep the public projection aligned with the Core allowlist.
    pub fn label(&self) -> Option<&str> {
        let label = match self.tool_name.as_str() {
            "get_candles" => "查询 K 线",
            "get_market_snapshot" => "查询市场快照",
            "build_session_context" => "读取会话上下文",
            "search_context" => "搜索会话记录",
            "list_episodes" => "列出交易阶段",
            "get_episode" => "读取交易阶段",
            "list_watches" => "列出观察",
            "get_proposal_view" => "读取提案展示",
            "create_proposal" => "创建提案",
            "replace_proposal_items" => "修改提案项",
            "record_order_confirmation" => "记录用户选择",
            "record_evidence" => "保存证据",
            "record_fact_attribution" => "记录事实归属",
            "record_memory" => "保存记忆",
            "register_watch" => "登记观察",
            "cancel_watch" => "取消观察",
            "record_clarification_resolution" => "记录澄清结论",
            _ => return None,
        };
        (self.label == label).then_some(label)
    }
}

#[derive(Debug, Deserialize)]
pub struct ReplyPreview {
    pub attempt: Uuid,
    pub revision: u64,
    pub text: String,
}

#[derive(Deserialize)]
struct ResultError {
    error: String,
}

impl Client {
    #[cfg(feature = "progress-replay")]
    pub(crate) fn local_replay_client(port: u16) -> Self {
        Self {
            port,
            agent: ureq::Agent::new_with_config(ureq::Agent::config_builder()
                .proxy(None).max_redirects(0).http_status_as_error(false)
                .timeout_global(Some(Duration::from_secs(1))).build()),
            base: format!("http://127.0.0.1:{port}"),
            authorization: HeaderValue::from_static("Bearer synthetic-replay"),
        }
    }

    pub fn get_session_result(
        &self,
        session: Uuid,
        request: &str,
        protocol: &mut ResultProtocol,
    ) -> Result<ResultRead, String> {
        let path = result_path(session, request)?;
        let mut response = self.get(&if *protocol == ResultProtocol::Legacy {
            path.clone()
        } else {
            format!("{path}&progress=1")
        })?;
        if *protocol != ResultProtocol::Legacy && response.status() == StatusCode::BAD_REQUEST {
            if read_json::<ResultError>(response, StatusCode::BAD_REQUEST)?.error != "INVALID_SCOPE" {
                return Err(status_error(StatusCode::BAD_REQUEST));
            }
            response = self.get(&path)?;
            // A valid ordinary lookup confirms compatibility even before the input enters a Run.
            if matches!(response.status(), StatusCode::OK | StatusCode::NOT_FOUND) {
                *protocol = ResultProtocol::Legacy;
            }
        }
        match response.status() {
            StatusCode::NOT_FOUND => Ok(ResultRead::Missing),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Ok(ResultRead::Inaccessible),
            _ => {
                let result = read_message_result(response)?;
                *protocol = if result.progress.is_some() {
                    ResultProtocol::Progress
                } else {
                    ResultProtocol::Legacy
                };
                Ok(ResultRead::Found(result))
            }
        }
    }
}
