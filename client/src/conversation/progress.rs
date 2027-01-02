mod store;
pub use store::{ProgressEventInput, ProgressStore};

use serde::Deserialize;
use std::collections::HashSet;
use uuid::Uuid;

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
#[derive(serde::Serialize)]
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

    pub fn is_web_source(&self) -> bool {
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

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolActivityStatus {
    Running,
    Succeeded,
    SourceUnavailable,
    Failed,
    ResponseLost,
    EndUnconfirmed,
}

impl ToolActivityStatus {
    pub fn from_tool_progress(
        tool: &ToolProgress,
        events: &[ProgressEvent],
        is_pending: bool,
    ) -> Self {
        match tool.status {
            ToolStatus::Running if is_pending => Self::Running,
            // The turn ended, but this snapshot does not establish the tool's outcome.
            ToolStatus::Running => Self::EndUnconfirmed,
            ToolStatus::Succeeded if tool.is_source_unavailable(events) => Self::SourceUnavailable,
            ToolStatus::Succeeded => Self::Succeeded,
            ToolStatus::Failed => Self::Failed,
            ToolStatus::ResponseLost => Self::ResponseLost,
        }
    }
}

#[derive(Default)]
pub struct MessageProgress<T = String> {
    pub tools: Vec<ToolProgress>,
    pub events: Vec<ProgressEvent>,
    pub turn_ref: Option<Uuid>,
    pub events_pending: bool,
    pub can_stop: bool,
    preview: Option<Preview<T>>,
    retired_attempts: HashSet<Uuid>,
}

#[derive(serde::Serialize)]
struct Preview<T> {
    attempt: Uuid,
    revision: u64,
    text: T,
}

impl<T: AsRef<str> + From<String>> MessageProgress<T> {
    pub fn preview(&self) -> Option<&T> {
        self.preview.as_ref().map(|preview| &preview.text)
    }

    pub fn clear_preview(&mut self) -> bool {
        if let Some(preview) = self.preview.take() {
            self.retired_attempts.insert(preview.attempt);
            return true;
        }
        false
    }

    pub fn apply_snapshot(&mut self, snapshot: Option<SessionProgress>, is_pending: bool) -> bool {
        let can_stop = is_pending && snapshot.as_ref().is_some_and(|snapshot| snapshot.can_stop);
        let stop_changed = std::mem::replace(&mut self.can_stop, can_stop) != can_stop;
        let events_pending = snapshot.as_ref().is_some_and(|s| s.events_pending);
        let (mut tools, preview, mut events, turn) = snapshot
            .map(|snapshot| {
                (
                    snapshot.tools,
                    snapshot.preview,
                    snapshot.events,
                    snapshot.turn_ref,
                )
            })
            .unwrap_or_default();
        self.turn_ref = turn;
        // Each reply owns a complete log. Replacing it also honors redactions on reconnect.
        events.retain(|event| event.seq > 0 && event.kind != ProgressEventKind::Unknown);
        events.sort_by_key(|event| event.seq);
        events.dedup_by_key(|event| event.seq);
        let events_changed = events != self.events || self.events_pending != events_pending;
        self.events_pending = events_pending;
        if events_changed {
            self.events = events;
        }
        tools.retain(|tool| tool.label().is_some());
        tools.sort_by_key(|tool| (tool.started_at_ms, tool.tool_call_ref));
        let mut seen = HashSet::new();
        tools.retain(|tool| seen.insert(tool.tool_call_ref));
        for tool in &mut tools {
            if tool.status == ToolStatus::Running
                && let Some(previous) = self.tools.iter().find(|previous| {
                    previous.tool_call_ref == tool.tool_call_ref
                        && previous.status != ToolStatus::Running
                })
            {
                tool.status = previous.status;
                tool.finished_at_ms = previous.finished_at_ms;
            }
        }
        let tools_changed = self.tools != tools;
        if tools_changed {
            self.tools = tools;
        }
        let preview_changed = self.apply_preview(preview.filter(|_| is_pending));
        events_changed || tools_changed || preview_changed || stop_changed
    }

    fn apply_preview(&mut self, preview: Option<ReplyPreview>) -> bool {
        let Some(preview) = preview else {
            return self.clear_preview();
        };
        if preview.revision == 0 || self.retired_attempts.contains(&preview.attempt) {
            return false;
        }
        if let Some(previous) = &self.preview {
            if preview.attempt == previous.attempt {
                if preview.revision <= previous.revision {
                    return false;
                }
            } else {
                self.retired_attempts.insert(previous.attempt);
            }
        }
        let changed = self
            .preview()
            .is_none_or(|text| text.as_ref() != preview.text);
        self.preview = Some(Preview {
            attempt: preview.attempt,
            revision: preview.revision,
            text: preview.text.into(),
        });
        changed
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
