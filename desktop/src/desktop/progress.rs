use crate::api::SessionProgress;
use gpui::SharedString;
use hrafn_client::conversation::progress::MessageProgress as Progress;
pub(super) use hrafn_client::conversation::progress::ToolActivityStatus;

#[derive(Default)]
pub(super) struct MessageProgress {
    progress: Progress<SharedString>,
    pub expanded: bool,
    pub reveal_on_expand: bool,
}

impl std::ops::Deref for MessageProgress {
    type Target = Progress<SharedString>;
    fn deref(&self) -> &Self::Target {
        &self.progress
    }
}

impl MessageProgress {
    pub fn clear_preview(&mut self) -> bool {
        self.progress.clear_preview()
    }

    pub fn apply_snapshot(&mut self, snapshot: Option<SessionProgress>, is_pending: bool) -> bool {
        let changed = self.progress.apply_snapshot(snapshot, is_pending);
        if self.tools.is_empty() && self.events.is_empty() {
            self.expanded = false;
        }
        changed
    }
}
