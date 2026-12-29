use crate::api::{ReplyPreview, SessionProgress, ToolProgress, ToolStatus};
use gpui::SharedString;
use std::collections::HashSet;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ToolActivityStatus {
    Running,
    Succeeded,
    Failed,
    ResponseLost,
    EndUnconfirmed,
}

impl ToolActivityStatus {
    pub fn from_tool_status(status: ToolStatus, is_pending: bool) -> Self {
        match status {
            ToolStatus::Running if is_pending => Self::Running,
            // The turn ended, but this snapshot does not establish the tool's outcome.
            ToolStatus::Running => Self::EndUnconfirmed,
            ToolStatus::Succeeded => Self::Succeeded,
            ToolStatus::Failed => Self::Failed,
            ToolStatus::ResponseLost => Self::ResponseLost,
        }
    }
}

#[derive(Default)]
pub(super) struct MessageProgress {
    pub tools: Vec<ToolProgress>,
    pub expanded: bool,
    pub reveal_on_expand: bool,
    pub can_stop: bool,
    preview: Option<Preview>,
    retired_attempts: HashSet<Uuid>,
}

struct Preview {
    attempt: Uuid,
    revision: u64,
    text: SharedString,
}

impl MessageProgress {
    pub fn preview(&self) -> Option<&SharedString> {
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
        let (mut tools, preview) = snapshot
            .map(|snapshot| (snapshot.tools, snapshot.preview))
            .unwrap_or_default();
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
        if self.tools.is_empty() {
            self.expanded = false;
        }
        let preview_changed = self.apply_preview(preview.filter(|_| is_pending));
        tools_changed || preview_changed || stop_changed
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
