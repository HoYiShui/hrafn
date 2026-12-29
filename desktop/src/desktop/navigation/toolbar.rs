use super::*;
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use crate::desktop::{
    chrome::{SIDEBAR_TOOL_GAP, SIDEBAR_TOOL_SIZE},
    layout::{focusable_button, glyph, row},
};
use ely_core::primitives::FocusRing;
use gpui::prelude::FluentBuilder;
use std::collections::VecDeque;

actions!(sidebar, [ToggleSidebar, GoBack, GoForward, NewSession]);

pub(super) fn bind_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("cmd-b", ToggleSidebar, Some("HrafnDesktop")),
        KeyBinding::new("cmd-[", GoBack, Some("HrafnDesktop")),
        KeyBinding::new("cmd-]", GoForward, Some("HrafnDesktop")),
        KeyBinding::new("cmd-n", NewSession, Some("HrafnDesktop")),
    ]);
}

#[derive(Clone, Copy)]
pub(super) enum Direction {
    Back,
    Forward,
}

#[derive(Default)]
pub(super) struct History {
    back: VecDeque<usize>,
    forward: VecDeque<usize>,
}

impl History {
    pub(super) fn visit(&mut self, previous: usize) {
        if self.back.len() == 100 {
            self.back.pop_front();
        }
        self.back.push_back(previous);
        self.forward.clear();
    }

    pub(super) fn remove(&mut self, index: usize) {
        self.back.retain(|&i| i != index);
        self.forward.retain(|&i| i != index);
    }

    fn target(
        &self,
        direction: Direction,
        current: usize,
        allowed: impl Fn(usize) -> bool,
    ) -> Option<usize> {
        let stack = match direction {
            Direction::Back => &self.back,
            Direction::Forward => &self.forward,
        };
        stack
            .iter()
            .rev()
            .copied()
            .find(|&i| i != current && allowed(i))
    }

    pub(super) fn traverse(&mut self, direction: Direction, current: usize, target: usize) {
        let (from, to) = match direction {
            Direction::Back => (&mut self.back, &mut self.forward),
            Direction::Forward => (&mut self.forward, &mut self.back),
        };
        if let Some(pos) = from.iter().rposition(|&i| i == target) {
            from.truncate(pos);
            to.push_back(current);
        }
    }
}

impl Desktop {
    fn history_target(&self, direction: Direction) -> Option<usize> {
        self.navigation
            .history
            .target(direction, self.current, |i| {
                !self.is_navigation_revoked(i)
                    && !self.is_session_archived(i)
                    && (!self.sessions[i].is_personal() || self.personal == Some(i))
            })
    }

    fn navigate_history(
        &mut self,
        direction: Direction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.can_navigate_sessions(cx)
            && !self.appearance_open
            && let Some(index) = self.history_target(direction)
        {
            self.navigate_to_session(index, Some(direction), window, cx);
        }
    }

    fn toggle_sidebar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.navigation.renaming.is_some()
            || self.appearance_open
            || self.navigation.resize_origin.is_some()
            || self.navigation.query.read(cx).edits().1
        {
            return;
        }
        self.close_session_search(window, cx);
        self.workspace
            .toggle_sidebar_with_motion(std::time::Instant::now(), cx.reduce_motion());
        self.clear_pair_pointer(cx);
        if let Some(chart) = self.sessions[self.current].visible_chart() {
            chart.update(cx, |chart, cx| {
                chart.clear_pointer();
                cx.notify();
            });
        }
        cx.notify();
    }

    pub(super) fn start_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.can_navigate_sessions(cx) && !self.appearance_open && self.can_create_session() {
            self.create_session(window, cx);
        }
    }

    pub(super) fn toolbar_actions(&self, root: Div, cx: &Context<Self>) -> Div {
        root.on_mouse_down(
            MouseButton::Navigate(NavigationDirection::Back),
            cx.listener(|app, _, window, cx| app.navigate_history(Direction::Back, window, cx)),
        )
        .on_mouse_down(
            MouseButton::Navigate(NavigationDirection::Forward),
            cx.listener(|app, _, window, cx| app.navigate_history(Direction::Forward, window, cx)),
        )
        .on_action(cx.listener(|app, _: &ToggleSidebar, window, cx| app.toggle_sidebar(window, cx)))
        .on_action(cx.listener(|app, _: &GoBack, window, cx| {
            app.navigate_history(Direction::Back, window, cx)
        }))
        .on_action(cx.listener(|app, _: &GoForward, window, cx| {
            app.navigate_history(Direction::Forward, window, cx)
        }))
        .on_action(cx.listener(|app, _: &NewSession, window, cx| app.start_session(window, cx)))
    }

    pub(in crate::desktop) fn sidebar_toolbar(&self, cx: &Context<Self>) -> impl IntoElement {
        let p = if self.workspace.sidebar_visible() {
            Palette::sidebar(cx)
        } else {
            Palette::get(cx)
        };
        let visible = self.workspace.sidebar_visible();
        let searching = self.navigation.searching;
        let rotation = std::f32::consts::PI * (1. - self.workspace.sidebar_reveal());
        let unread = !visible
            && self.sessions.iter().enumerate().any(|(index, _)| {
                !self.is_navigation_revoked(index)
                    && !self.is_session_archived(index)
                    && self.get_navigation_unread_count(index) > 0
            });
        let creation = self.session_creation_status();
        let tool = |id: &'static str,
                    label: String,
                    keys: &'static str,
                    svg: &'static [u8],
                    enabled: bool| {
            let hovered = enabled && self.navigation.hovered_tool == Some(id);
            let fill = rgb(Palette::muted_fill(cx));
            let animate_press = enabled && !cx.reduce_motion();
            let mode = HoverListenerMode::InputModalityIndependent;
            let control = if enabled {
                // GPUI's style-only hover is suppressed by keyboard input even when
                // the tooltip's hitbox remains under the pointer after Escape.
                focusable_button(p, id)
                    .hover_listener_mode(mode)
                    .on_hover(cx.listener(move |app, inside, _, cx| {
                        let current = &mut app.navigation.hovered_tool;
                        if *inside {
                            *current = Some(id);
                        } else if *current == Some(id) {
                            *current = None;
                        } else {
                            return;
                        }
                        cx.notify();
                    }))
            } else {
                window_button_probe!(row(), id)
                    .id(id)
                    .role(Role::Button)
                    .justify_center()
                    .flex_shrink_0()
            };
            control
                .size(SIDEBAR_TOOL_SIZE)
                .px_0()
                .rounded(px(12.))
                .aria_label(format!("{label} {keys}"))
                .when(!searching && (enabled || id == "new-session"), |b| {
                    b.desktop_tip(
                        Tooltip::with_meta(label, keys)
                            .below()
                            .with_hover_mode(mode),
                    )
                })
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .when(!enabled, |b| {
                    b.opacity(0.32).cursor_default().tab_stop(false)
                })
                .focus_ring(cx)
                .group(id)
                .relative()
                .child(
                    // During a held drag GPUI suppresses the hover callback. The
                    // parent hitbox still tracks re-entry and must stay full size.
                    row()
                        .id("toolbar-face")
                        .size(SIDEBAR_TOOL_SIZE)
                        .justify_center()
                        .rounded(px(12.))
                        .opacity(if hovered { 1. } else { 0.6 })
                        .when(hovered, |face| face.bg(fill))
                        .when(enabled, |face| {
                            face.group_hover(id, |s| s.opacity(1.).bg(fill))
                        })
                        .when(animate_press, |face| {
                            face.group_active(id, |s| s.size(SIDEBAR_TOOL_SIZE * 0.9))
                        })
                        .child(
                            glyph(svg, 15., p.text)
                                .when(id == "toggle-sidebar" && rotation != 0., |icon| {
                                    icon.with_transformation(Transformation::rotate(radians(
                                        rotation,
                                    )))
                                })
                                .id("toolbar-icon")
                                .when(animate_press, |icon| {
                                    icon.group_active(id, |s| s.size(px(13.5)))
                                }),
                        ),
                )
        };
        let history = |id, direction, caption: &str, keys, svg| {
            let next = self.history_target(direction);
            let label = next.map_or_else(
                || caption.to_owned(),
                |index| {
                    let title = self.navigation_title(index);
                    let short = if title.chars().count() > 22 {
                        format!("{}…", title.chars().take(21).collect::<String>())
                    } else {
                        title.to_owned()
                    };
                    format!("{caption}到“{short}”")
                },
            );
            tool(id, label, keys, svg, next.is_some()).when(next.is_some(), |b| {
                b.on_click(cx.listener(move |app, _, window, cx| {
                    app.navigate_history(direction, window, cx)
                }))
            })
        };
        row()
            .id(if visible {
                "sidebar-open-tools"
            } else {
                "sidebar-closed-tools"
            })
            .gap(SIDEBAR_TOOL_GAP)
            .flex_shrink_0()
            .occlude()
            .child(
                tool(
                    "toggle-sidebar",
                    if visible {
                        "收起侧边栏"
                    } else {
                        "展开侧边栏"
                    }
                    .into(),
                    "⌘B",
                    include_bytes!("../../../assets/sidebar.svg"),
                    true,
                )
                .when(unread, |b| {
                    b.child(
                        div()
                            .absolute()
                            .size(px(8.))
                            .top(px(-1.625))
                            .right(px(-1.625))
                            .border_2()
                            .border_color(rgb(p.background))
                            .rounded_full()
                            .bg(rgb(p.focus)),
                    )
                })
                .aria_expanded(visible)
                .on_click(cx.listener(|app, _, window, cx| app.toggle_sidebar(window, cx))),
            )
            .child(history(
                "session-back",
                Direction::Back,
                "后退",
                "⌘[",
                include_bytes!("../../../assets/session-back.svg"),
            ))
            .child(history(
                "session-forward",
                Direction::Forward,
                "前进",
                "⌘]",
                include_bytes!("../../../assets/session-forward.svg"),
            ))
            .child(
                tool(
                    "search-sessions",
                    if searching {
                        "关闭搜索"
                    } else {
                        "搜索会话"
                    }
                    .into(),
                    if searching { "Esc" } else { "⌘K" },
                    include_bytes!("../../../assets/session-search.svg"),
                    true,
                )
                .aria_expanded(searching)
                .when(searching, |b| b.bg(rgb(p.accent_fill)))
                .on_click(cx.listener(|app, _, window, cx| {
                    if app.navigation.searching {
                        app.close_session_search(window, cx);
                    } else {
                        app.open_session_search(window, cx);
                    }
                })),
            )
            .child(
                tool(
                    "new-session",
                    creation.unwrap_or("新建会话").into(),
                    "⌘N",
                    include_bytes!("../../../assets/session-new.svg"),
                    self.can_create_session(),
                )
                .when(self.can_create_session(), |b| {
                    b.on_click(cx.listener(|app, _, window, cx| app.start_session(window, cx)))
                }),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Direction::{Back, Forward},
        History,
    };

    #[test]
    fn history_keeps_repeat_visits_until_a_new_branch() {
        let mut history = History::default();
        for id in [0, 1, 0] {
            history.visit(id);
        }
        assert_eq!(history.target(Back, 2, |_| true), Some(0));
        history.traverse(Back, 2, 0);
        assert_eq!(history.target(Back, 0, |_| true), Some(1));
        history.traverse(Back, 0, 1);
        assert_eq!(history.target(Forward, 1, |_| true), Some(0));
        history.remove(0);
        assert_eq!(history.target(Forward, 1, |_| true), Some(2));
        history.visit(1);
        assert_eq!(history.target(Forward, 3, |_| true), None);
        assert_eq!(history.target(Back, 3, |i| i != 1), None);
    }
}
