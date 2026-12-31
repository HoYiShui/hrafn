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

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProgressStage {
    Received,
    Processing,
    Failed,
    Completed,
    Withdrawn,
    Stopped,
}

#[derive(Debug, Deserialize)]
pub struct SessionProgress {
    pub stage: ProgressStage,
    pub turn_ref: Option<Uuid>,
    pub reply_ref: Option<Uuid>,
    #[serde(default)]
    pub events: Vec<ProgressEvent>,
    #[serde(default)]
    pub events_pending: bool,
    pub tools: Vec<ToolProgress>,
    pub preview: Option<ReplyPreview>,
    #[serde(default)]
    pub can_stop: bool,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub struct ProgressEvent {
    pub seq: u64,
    pub at_ms: i64,
    pub kind: ProgressEventKind,
    pub tool_call_ref: Option<Uuid>,
    tool_name: Option<String>,
    pub next_reply_ref: Option<Uuid>,
    result_code: Option<ToolResultCode>,
}

impl ProgressEvent {
    pub fn skipped_tool_label(&self) -> Option<&'static str> {
        ToolProgress::visible_label(self.tool_name.as_deref()?)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProgressEventKind {
    ToolStarted,
    ToolFinished,
    ToolSkipped,
    AutoContinue,
    Retry,
    Steered,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Running,
    Succeeded,
    Failed,
    ResponseLost,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum ToolResultCode {
    SourceUnavailable,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub struct ToolProgress {
    pub tool_call_ref: Uuid,
    tool_name: String,
    label: String,
    pub status: ToolStatus,
    result_code: Option<ToolResultCode>,
    pub started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
}

impl ToolProgress {
    pub(crate) fn is_source_unavailable(&self, events: &[ProgressEvent]) -> bool {
        self.status == ToolStatus::Succeeded
            && (self.result_code == Some(ToolResultCode::SourceUnavailable)
                || events.iter().any(|event| {
                    event.kind == ProgressEventKind::ToolFinished
                        && event.tool_call_ref == Some(self.tool_call_ref)
                        && event.result_code == Some(ToolResultCode::SourceUnavailable)
                }))
    }

    pub(crate) fn is_web_source(&self) -> bool {
        matches!(
            self.tool_name.as_str(),
            "web_search" | "web_fetch" | "read_web_fetch"
        )
    }

    // Keep the public projection aligned with the Core allowlist.
    pub fn label(&self) -> Option<&str> {
        let label = Self::visible_label(&self.tool_name)?;
        (self.label == label).then_some(label)
    }

    fn visible_label(name: &str) -> Option<&'static str> {
        Some(match name {
            "web_search" => "检索公开公告与市场事件",
            "web_fetch" => "核对公开来源原文",
            "read_web_fetch" => "续读已取得的公开来源正文",
            "compare_perpetuals" => "比较公开永续合约行情",
            "get_order_book" => "查询 Bybit 永续盘口深度",
            "get_spot_order_book" => "查询 Binance 现货盘口深度",
            "get_mark_candles" => "查询 Backpack 永续历史 Mark K 线",
            "get_spot_candles" => "查询 Binance 现货历史成交 K 线",
            "get_bitcoin_blocks" => "查询比特币区块统计",
            "get_bitcoin_mempool" => "查询比特币待确认交易",
            "get_bitcoin_fees" => "查询比特币确认费率估计",
            "load_skill" => "加载交易研究方法",
            "tool_search" => "查找研究方法与参数",
            "read_market_studies" => "查询历史研究进度与结果",
            "read_study_analysis" => "读取已保存的研究分析",
            "get_account_facts" => "核对账户快照",
            "pause_watch" => "暂停观察",
            "resume_watch" => "恢复观察",
            "get_health_status" => "检查服务状态",
            "get_candles" => "查询 K 线",
            "get_market_snapshot" => "查询市场快照",
            "get_chart_context" => "读取图表与行情",
            "draw_chart" => "绘制图表标注",
            "update_drawing" => "修改图表标注",
            "remove_drawing" => "移除图表标注",
            "build_session_context" => "读取会话上下文",
            "search_context" => "搜索会话记录",
            "read_attachment" => "读取附件原文",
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
            "start_market_study" => "提交历史研究请求",
            "register_watch" => "登记观察",
            "cancel_watch" => "取消观察",
            "record_clarification_resolution" => "记录澄清结论",
            _ => return None,
        })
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn research_progress_requires_the_matching_public_label() {
        for (name, label) in [
            ("read_attachment", "读取附件原文"),
            ("get_bitcoin_mempool", "查询比特币待确认交易"),
            ("get_bitcoin_fees", "查询比特币确认费率估计"),
        ] {
            let mut tool = ToolProgress {
                tool_call_ref: Uuid::nil(),
                tool_name: name.into(),
                label: label.into(),
                status: ToolStatus::Succeeded,
                result_code: None,
                started_at_ms: 1,
                finished_at_ms: Some(2),
            };
            assert_eq!(tool.label(), Some(label), "{name}");
            tool.label.push_str(" · 私有内容");
            assert_eq!(tool.label(), None);
            tool.tool_name = "unknown".into();
            tool.label = label.into();
            assert_eq!(tool.label(), None);
        }
    }
}
