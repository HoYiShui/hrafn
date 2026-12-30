use gpui::{Pixels, px};
use serde::{Deserialize, Serialize};
use std::time::Instant;

mod sidebar_motion;

use sidebar_motion::SidebarTransition;

// The saved width is the content width. The main column also makes room
// for the outer reveal and the separator.
pub(super) const SIDEBAR_EDGE: Pixels = px(10.);
pub(super) const SIDEBAR: Pixels = px(256. + 10.);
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

// Center the standard list inside the available pane, then align the shared
// column to the reply inset on the left and the question inset on the right.
// Ease both margins out of the way in a narrow pane to leave room for the toolbar.
pub(super) fn chat_gutters(width: Pixels) -> (Pixels, Pixels) {
    const STANDARD_WIDTH: Pixels = px(820.);
    const NARROW_INSET: Pixels = px(9.75);
    let fraction = ((f32::from(width) - 720.) / 240.).clamp(0., 1.);
    let outer = (width - STANDARD_WIDTH) / 2.;
    let inset = |inner| (NARROW_INSET + (inner - NARROW_INSET) * fraction).max(outer + inner);
    (inset(px(19.5 + 13.)), inset(px(39.)))
}

pub(super) struct Workspace {
    sidebar_width: Pixels,
    sidebar_hidden: bool,
    sidebar_transition: Option<SidebarTransition>,
    sidebar_cramped: bool,
    sidebar_auto_hidden: bool,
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
            sidebar_width: SIDEBAR,
            sidebar_hidden: false,
            sidebar_cramped: false,
            sidebar_auto_hidden: false,
            sidebar_transition: None,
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
            sidebar_width: self.sidebar_width,
            sidebar_hidden: layout.sidebar_hidden,
            sidebar_cramped: self.sidebar_cramped,
            sidebar_auto_hidden: self.sidebar_auto_hidden,
            sidebar_transition: None,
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

    pub(super) fn set_sidebar_width(&mut self, width: Pixels) {
        self.sidebar_width = // Traffic lights end at 75.75. Add 13 before the five controls,
        // their 143 pt span and the 16.25 pt trailing inset.
        width.clamp(px(248.) + SIDEBAR_EDGE, px(500.) + SIDEBAR_EDGE);
    }

    pub(super) fn sidebar_width(&self) -> Pixels {
        self.sidebar_width
    }

    pub(super) fn sidebar_visible(&self) -> bool {
        !self.sidebar_hidden && !self.sidebar_auto_hidden && !self.chart_focused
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
        self.sidebar_transition = None;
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
        self.sidebar_transition = None;
        self.sidebar_hidden = self.sidebar_visible();
        self.sidebar_auto_hidden = false;
    }

    // Only a change in available space may override the current presentation.
    // Dragging the sidebar itself is an explicit request to keep it visible.
    pub(super) fn fit_sidebar(
        &mut self,
        width: Pixels,
        personal: bool,
        dragging: bool,
        now: Instant,
    ) {
        if width <= px(0.) || self.chart_focused {
            return;
        }
        let minimum = if personal || !self.chart_open {
            CHAT_MIN
        } else if self.chat_hidden {
            CHART_MIN
        } else {
            CHAT_MIN + DIVIDER + CHART_MIN
        };
        let cramped = width - self.sidebar_width < minimum;
        if cramped == self.sidebar_cramped {
            return;
        }
        self.sidebar_cramped = cramped;
        let from = self.sidebar_reveal();
        let was_visible = self.sidebar_visible();
        self.sidebar_auto_hidden = cramped && !dragging && !self.sidebar_hidden;
        if was_visible != self.sidebar_visible() {
            self.end_resize();
            self.sidebar_transition = Some(SidebarTransition::new(from, now));
        }
    }

    pub(super) fn toggle_sidebar_with_motion(&mut self, now: Instant, reduce_motion: bool) {
        let from = self.sidebar_reveal();
        let show = !self.sidebar_visible();
        self.restore_layout();
        if show != self.sidebar_visible() {
            self.toggle_sidebar();
        }
        let target = u8::from(show) as f32;
        self.sidebar_transition =
            (!reduce_motion && from != target).then(|| SidebarTransition::new(from, now));
    }

    // A single sample drives layout, clipping, opacity and title-bar chrome.
    // Retarget from the last frame so a reversal has no position jump.
    pub(super) fn update_sidebar_transition(&mut self, now: Instant, reduce_motion: bool) -> bool {
        let target = u8::from(self.sidebar_visible()) as f32;
        if !reduce_motion
            && let Some(transition) = &mut self.sidebar_transition
            && let Some(reveal) = transition.sample(target, now)
        {
            transition.reveal = reveal;
            return true;
        }
        self.sidebar_transition = None;
        false
    }

    pub(super) fn sidebar_reveal(&self) -> f32 {
        self.sidebar_transition.as_ref().map_or_else(
            || u8::from(self.sidebar_visible()) as f32,
            |motion| motion.reveal,
        )
    }

    pub(super) fn is_sidebar_settled_open(&self) -> bool {
        self.sidebar_visible() && self.sidebar_transition.is_none()
    }

    pub(super) fn sidebar_extent(&self) -> Pixels {
        self.sidebar_width * self.sidebar_reveal()
    }

    pub(super) fn content_width(&self, width: Pixels) -> Pixels {
        width - self.sidebar_extent()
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

    pub(super) fn close_dock(&mut self) {
        if self.chart_open {
            self.toggle_chart();
        }
        self.narrow_pane = Pane::Chat;
        self.end_resize();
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
    fn chat_column_reserves_toolbar_space_and_caps_wide_lines() {
        for width in [CHAT_MIN, px(720.)] {
            assert_eq!(chat_gutters(width), (px(9.75), px(9.75)));
        }
        assert_eq!(chat_gutters(px(744.)), (px(12.025), px(12.675)));
        for width in [800., 840., 960., 1040., 1352., 1920.] {
            let width = px(width);
            let (left, right) = chat_gutters(width);
            assert_eq!(width - left - right, px(748.5));
            assert_eq!(right - left, px(6.5));
        }
    }

    #[test]
    fn chat_column_follows_the_visible_sidebar_without_changing_line_width() {
        let mut workspace = Workspace::default();
        let width = px(1618.);
        let column_left = |workspace: &Workspace| {
            workspace.sidebar_extent() + chat_gutters(workspace.content_width(width)).0
        };
        let open = column_left(&workspace);
        workspace.set_sidebar_width(SIDEBAR + px(48.));
        assert_eq!(column_left(&workspace), open + px(24.));
        workspace.toggle_sidebar();
        assert_eq!(column_left(&workspace), open - SIDEBAR / 2.);
    }

    #[test]
    fn sidebar_tracks_space_without_persisting_an_automatic_collapse() {
        let now = Instant::now();
        let mut w = Workspace::default();
        let wide = px(1058.);
        assert_eq!(SIDEBAR, px(266.));
        assert_eq!(wide, SIDEBAR + CHAT_MIN + DIVIDER + CHART_MIN);
        w.fit_sidebar(wide + px(1.), false, false, now);
        assert!(w.sidebar_visible());
        let narrow = px(1057.);
        w.fit_sidebar(wide, false, false, now);
        assert!(w.sidebar_visible());
        w.fit_sidebar(narrow, false, false, now);
        assert!(!w.sidebar_visible());
        assert!(!w.preferences().sidebar_hidden);
        w.fit_sidebar(wide, false, false, now);
        assert!(w.sidebar_visible());
        w.fit_sidebar(narrow, false, false, now);
        w.toggle_sidebar_with_motion(now, true);
        w.fit_sidebar(px(912.), false, false, now);
        assert!(w.sidebar_visible());
        w.toggle_sidebar_with_motion(now, true);
        w.fit_sidebar(wide, false, false, now);
        assert!(!w.sidebar_visible());
        assert!(w.preferences().sidebar_hidden);
        w.toggle_sidebar();
        w.fit_sidebar(narrow, false, true, now);
        assert!(w.is_sidebar_settled_open());
        w.fit_sidebar(px(912.), true, false, now);
        assert!(w.sidebar_visible());
    }

    #[test]
    fn reversing_the_sidebar_uses_the_last_painted_width() {
        use std::time::Duration;
        let start = Instant::now();
        let half = Duration::from_millis(160);
        let mut w = Workspace::default();
        w.toggle_sidebar_with_motion(start, false);
        assert!(w.update_sidebar_transition(start + half, false));
        let extent = w.sidebar_extent();
        assert!((f32::from(extent) - 133.).abs() < 0.01);
        w.toggle_sidebar_with_motion(start + half, false);
        assert_eq!(w.sidebar_extent(), extent);
        assert!(w.update_sidebar_transition(start + half * 2, false));
        assert!((f32::from(w.sidebar_extent()) - 199.5).abs() < 0.01);
        assert!(!w.update_sidebar_transition(start + half * 3, false));
        assert!(w.is_sidebar_settled_open());
        w.toggle_sidebar_with_motion(start, false);
        assert!(!w.update_sidebar_transition(start + half, true));
        assert_eq!(w.sidebar_extent(), px(0.));
        w.toggle_sidebar_with_motion(start, true);
        assert!(w.is_sidebar_settled_open());
    }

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
        let narrow = px(1057.);
        workspace.select_pane(Pane::Chart);
        workspace.focus_chart();
        assert!(workspace.is_wide(narrow));
        workspace.return_to_chat(narrow);
        assert!(workspace.sidebar_visible());
        assert!(!workspace.is_chart_focused());
        assert_eq!(workspace.layout(narrow), Layout::Single(Pane::Chat));
        assert_eq!(
            workspace.layout(px(1058.)),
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
                chart_width: px(542.)
            }
        );
        workspace.end_resize();
        assert!(!workspace.resize_chart(wide, px(900.)));
        assert_eq!(
            workspace.layout(px(1058.)),
            Layout::Split {
                chart_width: CHART_MIN
            }
        );
        assert_eq!(workspace.layout(px(1057.)), Layout::Single(Pane::Chat));
        assert_eq!(
            workspace.layout(wide),
            Layout::Split {
                chart_width: px(542.)
            }
        );
        workspace.start_resize(wide, px(598.));
        assert!(workspace.resize_chart(wide, px(1000.)));
        assert_eq!(
            workspace.layout(wide),
            Layout::Split {
                chart_width: CHART_MIN
            }
        );
    }
}
