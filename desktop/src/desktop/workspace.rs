use gpui::{Pixels, px};

pub(super) const SIDEBAR: Pixels = px(216.);
pub(super) const DIVIDER: Pixels = px(8.);
const CHAT_MIN: Pixels = px(368.);
const CHART_MIN: Pixels = px(416.);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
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
    narrow_pane: Pane,
    chart_open: bool,
    chart_width: Pixels,
    resize_offset: Option<Pixels>,
}

impl Default for Workspace {
    fn default() -> Self {
        Self {
            sidebar_hidden: false,
            narrow_pane: Pane::Chat,
            chart_open: true,
            chart_width: px(480.),
            resize_offset: None,
        }
    }
}

impl Workspace {
    pub(super) fn sidebar_visible(&self) -> bool {
        !self.sidebar_hidden
    }

    pub(super) fn toggle_sidebar(&mut self) {
        self.end_resize();
        self.sidebar_hidden = !self.sidebar_hidden;
    }

    pub(super) fn content_width(&self, width: Pixels) -> Pixels {
        if self.sidebar_hidden {
            width
        } else {
            width - SIDEBAR
        }
    }

    pub(super) fn is_wide(&self, width: Pixels) -> bool {
        self.content_width(width) >= DIVIDER + CHAT_MIN + CHART_MIN
    }

    fn clamp_chart_width(&self, width: Pixels, chart_width: Pixels) -> Pixels {
        chart_width.clamp(CHART_MIN, self.content_width(width) - DIVIDER - CHAT_MIN)
    }

    pub(super) fn layout(&self, width: Pixels) -> Layout {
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
