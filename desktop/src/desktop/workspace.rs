use gpui::{Pixels, px};
use serde::{Deserialize, Serialize};

pub(super) const SIDEBAR: Pixels = px(216.);
pub(super) const DIVIDER: Pixels = px(8.);
const CHAT_MIN: Pixels = px(368.);
const CHART_MIN: Pixels = px(416.);

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Pane {
    Chat,
    Chart,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Layout {
    Single(Pane),
    Split { chart_width: Pixels },
}

pub(super) struct Workspace {
    sidebar_hidden: bool,
    chat_hidden: bool,
    chart_focused: bool,
    narrow_pane: Pane,
    chart_open: bool,
    chart_width: Pixels,
    resize_offset: Option<Pixels>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default)]
pub(super) struct WorkspaceLayout {
    sidebar_hidden: bool,
    chat_hidden: bool,
    chart_focused: bool,
    narrow_pane: Pane,
    chart_open: bool,
    chart_width: f32,
}

impl Default for WorkspaceLayout {
    fn default() -> Self {
        Workspace::default().preferences()
    }
}

impl Default for Workspace {
    fn default() -> Self {
        Self {
            sidebar_hidden: false,
            chat_hidden: false,
            chart_focused: false,
            narrow_pane: Pane::Chat,
            chart_open: true,
            chart_width: px(480.),
            resize_offset: None,
        }
    }
}

impl Workspace {
    pub(super) fn preferences(&self) -> WorkspaceLayout {
        WorkspaceLayout {
            sidebar_hidden: self.sidebar_hidden,
            chat_hidden: self.chat_hidden,
            chart_focused: self.chart_focused,
            narrow_pane: self.narrow_pane,
            chart_open: self.chart_open,
            chart_width: self.chart_width.into(),
        }
    }

    pub(super) fn restore_preferences(&mut self, layout: WorkspaceLayout) {
        *self = Self {
            sidebar_hidden: layout.sidebar_hidden,
            chat_hidden: layout.chat_hidden,
            chart_focused: layout.chart_focused,
            narrow_pane: layout.narrow_pane,
            chart_open: layout.chart_open,
            chart_width: if layout.chart_width.is_finite() && px(layout.chart_width) >= CHART_MIN {
                px(layout.chart_width)
            } else {
                Self::default().chart_width
            },
            resize_offset: None,
        };
    }

    pub(super) fn sidebar_visible(&self) -> bool {
        !self.sidebar_hidden && !self.chart_focused
    }

    pub(super) fn is_chart_focused(&self) -> bool {
        self.chart_focused
    }

    pub(super) fn is_composer_visible(&self) -> bool {
        !self.chat_hidden && !self.chart_focused
    }

    pub(super) fn hide_chat(&mut self) {
        self.chat_hidden = true;
        self.end_resize();
    }

    pub(super) fn focus_chart(&mut self) {
        self.chart_focused = true;
        self.end_resize();
    }

    pub(super) fn restore_layout(&mut self) {
        self.chart_focused = false;
    }

    pub(super) fn return_to_chat(&mut self, width: Pixels) {
        self.restore_layout();
        self.chat_hidden = false;
        if !self.is_wide(width) {
            self.select_pane(Pane::Chat);
        }
    }

    pub(super) fn toggle_sidebar(&mut self) {
        self.end_resize();
        self.sidebar_hidden = !self.sidebar_hidden;
    }

    pub(super) fn content_width(&self, width: Pixels) -> Pixels {
        if self.sidebar_visible() {
            width - SIDEBAR
        } else {
            width
        }
    }

    pub(super) fn is_wide(&self, width: Pixels) -> bool {
        self.content_width(width) >= DIVIDER + CHAT_MIN + CHART_MIN
    }

    fn clamp_chart_width(&self, width: Pixels, chart_width: Pixels) -> Pixels {
        chart_width.clamp(CHART_MIN, self.content_width(width) - DIVIDER - CHAT_MIN)
    }

    // Research borrows the chart slot without changing saved pane preferences.
    pub(super) fn research_width(&self, width: Pixels) -> Option<Pixels> {
        self.is_wide(width).then(|| {
            self.clamp_chart_width(
                width,
                self.chart_width.max(self.content_width(width) * 0.48),
            )
        })
    }

    pub(super) fn layout(&self, width: Pixels) -> Layout {
        if !self.is_composer_visible() {
            return Layout::Single(Pane::Chart);
        }
        if !self.is_wide(width) {
            return Layout::Single(self.narrow_pane);
        }
        if !self.chart_open {
            return Layout::Single(Pane::Chat);
        }
        Layout::Split {
            chart_width: self.clamp_chart_width(width, self.chart_width),
        }
    }

    pub(super) fn toggle_chart(&mut self) {
        self.chart_open = !self.chart_open;
        self.end_resize();
    }

    pub(super) fn select_pane(&mut self, pane: Pane) {
        self.narrow_pane = pane;
    }

    pub(super) fn show_history(&mut self, width: Pixels) {
        if self.is_wide(width) {
            self.chart_open = true;
        } else {
            self.select_pane(Pane::Chart);
        }
    }

    pub(super) fn is_resizing(&self) -> bool {
        self.resize_offset.is_some()
    }

    pub(super) fn adjust_chart_width(&mut self, width: Pixels, delta: Pixels) {
        if let Layout::Split { chart_width } = self.layout(width) {
            self.chart_width = self.clamp_chart_width(width, chart_width + delta);
        }
    }

    pub(super) fn start_resize(&mut self, width: Pixels, pointer: Pixels) {
        if let Layout::Split { chart_width } = self.layout(width) {
            self.resize_offset = Some(width - pointer - chart_width);
        }
    }

    pub(super) fn resize_chart(&mut self, width: Pixels, pointer: Pixels) -> bool {
        let Some(offset) = self.resize_offset else {
            return false;
        };
        if !matches!(self.layout(width), Layout::Split { .. }) {
            self.end_resize();
            return false;
        }
        self.chart_width = self.clamp_chart_width(width, width - pointer - offset);
        true
    }

    pub(super) fn end_resize(&mut self) {
        self.resize_offset = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collapsing_the_sidebar_reclaims_its_width_and_ends_dragging() {
        let mut workspace = Workspace::default();
        let width = px(912.);
        workspace.select_pane(Pane::Chart);
        assert_eq!(workspace.layout(width), Layout::Single(Pane::Chart));
        workspace.toggle_sidebar();
        assert_eq!(workspace.content_width(width), width);
        assert_eq!(
            workspace.layout(width),
            Layout::Split {
                chart_width: px(480.)
            }
        );
        assert_eq!(
            workspace.layout(px(792.)),
            Layout::Split {
                chart_width: CHART_MIN
            }
        );
        assert_eq!(workspace.layout(px(791.)), Layout::Single(Pane::Chart));
        workspace.start_resize(width, px(428.));
        workspace.toggle_sidebar();
        assert!(!workspace.resize_chart(px(1200.), px(500.)));
        assert_eq!(workspace.layout(width), Layout::Single(Pane::Chart));
        assert_eq!(workspace.content_width(width), width - SIDEBAR);
    }

    #[test]
    fn wide_defaults_to_both_panes_and_preserves_the_chart_preference_across_resize() {
        let mut workspace = Workspace::default();
        let wide = px(1184.);
        let narrow = px(912.);
        assert_eq!(
            workspace.layout(wide),
            Layout::Split {
                chart_width: px(480.)
            }
        );
        assert_eq!(workspace.layout(narrow), Layout::Single(Pane::Chat));
        workspace.toggle_chart();
        assert_eq!(workspace.layout(wide), Layout::Single(Pane::Chat));
        workspace.show_history(narrow);
        assert_eq!(workspace.layout(narrow), Layout::Single(Pane::Chart));
        assert_eq!(workspace.layout(wide), Layout::Single(Pane::Chat));
        workspace.show_history(wide);
        assert_eq!(
            workspace.layout(wide),
            Layout::Split {
                chart_width: px(480.)
            }
        );
        workspace.select_pane(Pane::Chat);
        assert_eq!(workspace.layout(narrow), Layout::Single(Pane::Chat));
    }

    #[test]
    fn hiding_chat_keeps_the_sidebar_and_restores_the_resized_split() {
        let mut workspace = Workspace::default();
        let width = px(1184.);
        workspace.start_resize(width, px(700.));
        assert!(workspace.resize_chart(width, px(650.)));
        let split = Layout::Split {
            chart_width: px(530.),
        };
        assert_eq!(workspace.layout(width), split);

        workspace.hide_chat();
        assert_eq!(workspace.layout(width), Layout::Single(Pane::Chart));
        assert!(workspace.sidebar_visible());
        assert!(!workspace.is_composer_visible());
        assert!(!workspace.resize_chart(width, px(550.)));
        workspace.return_to_chat(width);
        assert_eq!(workspace.layout(width), split);
        assert!(workspace.is_composer_visible());
        assert!(!workspace.resize_chart(width, px(550.)));
    }

    #[test]
    fn restoring_chart_focus_keeps_the_sidebar_preference_and_narrow_pane() {
        let mut workspace = Workspace::default();
        let wide = px(1184.);
        let narrow = px(912.);
        workspace.select_pane(Pane::Chart);
        workspace.start_resize(wide, px(700.));
        assert!(workspace.resize_chart(wide, px(650.)));
        let split = workspace.layout(wide);

        workspace.focus_chart();
        assert!(!workspace.sidebar_visible());
        assert_eq!(workspace.content_width(narrow), narrow);
        assert_eq!(workspace.layout(wide), Layout::Single(Pane::Chart));
        assert_eq!(workspace.layout(narrow), Layout::Single(Pane::Chart));
        assert!(!workspace.is_composer_visible());
        workspace.restore_layout();
        assert!(workspace.sidebar_visible());
        assert_eq!(workspace.layout(wide), split);
        assert_eq!(workspace.layout(narrow), Layout::Single(Pane::Chart));
        assert!(workspace.is_composer_visible());
        assert!(!workspace.resize_chart(wide, px(550.)));

        workspace.toggle_sidebar();
        workspace.focus_chart();
        workspace.restore_layout();
        assert!(!workspace.sidebar_visible());
        assert_eq!(workspace.layout(wide), split);
        assert_eq!(workspace.layout(px(791.)), Layout::Single(Pane::Chart));
    }

    #[test]
    fn returning_to_chat_reveals_it_at_the_restored_sidebar_boundary() {
        let mut workspace = Workspace::default();
        let narrow = px(1007.);
        workspace.select_pane(Pane::Chart);
        workspace.focus_chart();
        assert!(workspace.is_wide(narrow));
        workspace.return_to_chat(narrow);
        assert!(workspace.sidebar_visible());
        assert!(!workspace.is_chart_focused());
        assert_eq!(workspace.layout(narrow), Layout::Single(Pane::Chat));
        assert_eq!(
            workspace.layout(px(1008.)),
            Layout::Split {
                chart_width: CHART_MIN
            }
        );
    }

    #[test]
    fn restoring_focus_keeps_the_custom_chat_and_chart_visibility() {
        let mut workspace = Workspace::default();
        let width = px(1184.);
        workspace.toggle_chart();
        workspace.focus_chart();
        assert_eq!(workspace.layout(width), Layout::Single(Pane::Chart));
        workspace.restore_layout();
        assert_eq!(workspace.layout(width), Layout::Single(Pane::Chat));

        workspace.hide_chat();
        workspace.focus_chart();
        workspace.restore_layout();
        assert!(workspace.sidebar_visible());
        assert!(!workspace.is_composer_visible());
        assert_eq!(workspace.layout(width), Layout::Single(Pane::Chart));
        workspace.return_to_chat(width);
        assert!(workspace.is_composer_visible());
        assert_eq!(workspace.layout(width), Layout::Single(Pane::Chat));
    }

    #[cfg(feature = "replay-gpu")]
    #[test]
    fn enter_reaches_the_composer_only_after_returning_to_chat() {
        use crate::{annotation::Annotation, desktop::Desktop};
        use gpui::{NoopTextSystem, TestApp};
        use std::sync::Arc;

        // TestApp uses GPUI's in-memory platform and never opens a native window.
        let mut app = TestApp::with_text_system_and_assets(
            Arc::new(NoopTextSystem::new()),
            Arc::new(ely_core::Assets),
        );
        app.update(|cx| {
            ely_core::theme::Theme::init(cx);
            ely_core::forms::bind_keys(cx);
        });
        let mut window = app.open_window(|window, cx| {
            let mut desktop = Desktop::empty(window, cx);
            desktop.add_session(
                "布局测试".into(),
                super::super::SessionOrigin::Offline("layout-test"),
                window,
                cx,
            );
            desktop
        });
        let (field, chart) = window.update(|desktop, window, cx| {
            let session = &desktop.sessions[0];
            let field = session.field.clone();
            field.update(cx, |field, cx| field.set_text("review the chart", cx));
            window.focus(&field.read(cx).focus().clone(), cx);
            (field, session.chart.clone().unwrap())
        });
        window.draw();

        window.update(|desktop, window, cx| desktop.hide_chat(window, cx));
        window.draw();
        window.simulate_keystrokes("enter");
        window.update(|desktop, window, cx| {
            assert!(desktop.focus.is_focused(window));
            assert_eq!(field.read(cx).committed(), "review the chart");
            assert!(desktop.sessions[0].conversation.messages.is_empty());
            desktop.focus_chart(window, cx);
        });
        let mark = window.update(|_, _, cx| {
            chart.update(cx, |chart, cx| {
                let mark = Annotation::Horizontal {
                    start_ms: chart.bars.last().unwrap().time.as_millisecond(),
                    price: crate::annotation::Price::from_dollars(96_000),
                };
                chart.drawings.add(mark);
                cx.notify();
                mark
            })
        });
        window.draw();
        window.simulate_keystrokes("enter");
        window.update(|desktop, window, cx| {
            assert!(desktop.focus.is_focused(window));
            assert_eq!(field.read(cx).committed(), "review the chart");
            assert!(desktop.sessions[0].conversation.messages.is_empty());
            desktop.return_to_chat(window, cx);
        });
        window.draw();
        window.update(|desktop, window, cx| {
            assert!(field.read(cx).focus().is_focused(window));
            let session = &desktop.sessions[0];
            assert_eq!(session.field.entity_id(), field.entity_id());
            assert_eq!(
                session.chart.as_ref().unwrap().entity_id(),
                chart.entity_id()
            );
            assert_eq!(chart.read(cx).drawings.selected, Some(0));
            assert_eq!(chart.read(cx).drawings.marks, [mark]);
        });
        window.simulate_keystrokes("enter");
        window.read(|desktop, _| {
            let messages = &desktop.sessions[0].conversation.messages;
            assert_eq!(messages.len(), 1);
            assert_eq!(messages[0].discussion.as_ref().unwrap().annotations, [mark]);
        });
    }

    #[test]
    fn divider_leaves_both_panes_usable_and_restores_width_at_full_size() {
        let mut workspace = Workspace::default();
        let wide = px(1184.);
        workspace.start_resize(wide, px(700.));
        assert!(workspace.resize_chart(wide, px(400.)));
        assert_eq!(
            workspace.layout(wide),
            Layout::Split {
                chart_width: px(592.)
            }
        );
        workspace.end_resize();
        assert!(!workspace.resize_chart(wide, px(900.)));
        assert_eq!(
            workspace.layout(px(1008.)),
            Layout::Split {
                chart_width: CHART_MIN
            }
        );
        assert_eq!(workspace.layout(px(1007.)), Layout::Single(Pane::Chat));
        assert_eq!(
            workspace.layout(wide),
            Layout::Split {
                chart_width: px(592.)
            }
        );
        workspace.start_resize(wide, px(588.));
        assert!(workspace.resize_chart(wide, px(1000.)));
        assert_eq!(
            workspace.layout(wide),
            Layout::Split {
                chart_width: CHART_MIN
            }
        );
    }
}
