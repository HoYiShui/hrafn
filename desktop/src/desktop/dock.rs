use super::{layout::*, *};
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use ely_core::{
    overlays::Popover,
    primitives::{FocusRing, Icon, IconName},
    theme::IconSize,
};
use gpui::prelude::FluentBuilder;
use std::cell::Cell;

actions!(workspace_dock, [ToggleDockFill, OpenBrowser]);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Tab {
    #[default]
    Chart,
    Research,
    Browser,
    Watch,
    Plans,
    Review,
    Accounts,
    Outputs,
    Agents,
    SideChat,
}

#[derive(Default)]
pub(super) struct Dock {
    pub tab: Tab,
    pub pinned: bool,
    pub sources: bool,
    pub personal_open: bool,
    compact: Cell<bool>,
}

impl Tab {
    const ALL: [Self; 10] = [
        Self::Chart,
        Self::Research,
        Self::Browser,
        Self::Watch,
        Self::Plans,
        Self::Review,
        Self::Accounts,
        Self::Outputs,
        Self::Agents,
        Self::SideChat,
    ];

    fn spec(self) -> (&'static str, &'static str, IconName) {
        match self {
            Self::Chart => ("dock-chart", "图表", IconName::ChartCandlestick),
            Self::Research => ("dock-research", "研究", IconName::BookOpen),
            Self::Browser => ("dock-browser", "浏览器", IconName::Globe),
            Self::Watch => ("toggle-watch", "盯盘", IconName::Bell),
            Self::Plans => ("dock-plans", "计划", IconName::ClipboardCheck),
            Self::Review => ("dock-review", "复盘", IconName::History),
            Self::Accounts => ("dock-accounts", "账户", IconName::Wallet),
            Self::Outputs => ("dock-outputs", "产物", IconName::FolderOpen),
            Self::Agents => ("dock-agents", "子 Agent", IconName::Users),
            Self::SideChat => ("dock-side-chat", "旁聊", IconName::MessageSquare),
        }
    }
}

struct Strip {
    labels: bool,
    visible: Vec<Tab>,
    folded: Vec<Tab>,
}

impl Dock {
    fn strip(&self, room: Pixels, open: bool, active: Tab, tabs: &[Tab]) -> Strip {
        let width = f32::from(room);
        let full = tabs
            .iter()
            .map(|tab| {
                let label = tab.spec().1;
                let text: f32 = label
                    .chars()
                    .map(|ch| if ch.is_ascii() { 7. } else { 11. })
                    .sum();
                8.125 * 2. + 13. + 4.875 + text + 1.625
            })
            .sum::<f32>()
            - 1.625;
        if open {
            self.compact
                .set(width < full + if self.compact.get() { 24. } else { 0. });
        }
        let labels = open && !self.compact.get();
        let (icon, gap) = if open { (26., 1.625) } else { (24., 2.) };
        let capacity = ((width + gap) / (icon + gap)).floor() as usize;
        let fit = if labels || (open && capacity >= tabs.len()) {
            tabs.len()
        } else {
            capacity.saturating_sub(1).min(tabs.len())
        };
        let mut visible = tabs[..fit].to_vec();
        let mut folded = tabs[fit..].to_vec();
        if open
            && let Some(pos) = folded.iter().position(|t| *t == active)
            && let Some(last) = visible.last_mut()
        {
            std::mem::swap(last, &mut folded[pos]);
        }
        Strip {
            labels,
            visible,
            folded,
        }
    }
}

fn unread_dot(p: &Palette) -> Div {
    div()
        .absolute()
        .top_0()
        .right_0()
        .size(px(6.5))
        .rounded_full()
        .bg(rgb(p.accent))
}

fn tool(
    id: &'static str,
    title: &'static str,
    name: IconName,
    selected: bool,
    cx: &App,
) -> Stateful<Div> {
    let p = Palette::get(cx);
    button(p, id, false)
        .size(px(22.75))
        .px_0()
        .rounded(px(6.))
        .focus_ring(cx)
        .aria_label(title)
        .desktop_tip(Tooltip::text(title))
        .when(selected, |b| b.bg(rgb(p.hover)))
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .child(
            Icon::new(name)
                .size(IconSize::Sm)
                .scale(0.93)
                .color(rgb(if selected { p.text } else { p.muted })),
        )
}

impl Desktop {
    pub(super) fn restore_dock_pin(&mut self, index: usize) {
        let Some(key) = self.get_pinned_dock(index) else {
            return;
        };
        let Some(tab) = Tab::ALL.into_iter().find(|tab| tab.spec().0 == key) else {
            return;
        };
        let session = &mut self.sessions[index];
        if session.is_personal() && tab == Tab::Chart {
            return;
        }
        session.dock.pinned = true;
        session.dock.tab = tab;
    }

    pub(super) fn show_pinned_dock(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let dock = &self.sessions[self.current].dock;
        if dock.pinned {
            self.open_workspace_dock(dock.tab, window, cx);
        }
    }

    pub(super) fn dock_tab(&self) -> Tab {
        let session = &self.sessions[self.current];
        if session.watch.open {
            Tab::Watch
        } else {
            session.dock.tab
        }
    }

    pub(super) fn open_dock(&mut self, tab: Tab, window: &mut Window, cx: &mut Context<Self>) {
        if !self.is_opening_workspace_dock() {
            self.take_over_workspace(cx);
        }
        let index = self.current;
        let width = window.viewport_size().width;
        self.cancel_chart_interaction(cx);
        self.clear_pair_pointer(cx);
        let session = &mut self.sessions[index];
        session.watch.open = tab == Tab::Watch;
        session.dock.sources = false;
        if tab != Tab::Watch {
            session.dock.tab = tab;
        }
        if session.is_personal() {
            session.dock.personal_open = true;
        }
        if session.dock.pinned && !self.is_opening_workspace_dock() {
            self.save_pinned_dock(Some(tab.spec().0));
        }
        self.workspace.show_history(width);
        // Keep a manually selected panel visible on resize. Watch temporarily
        // overlays the previous tab, so Escape must leave its pane choice intact.
        if tab != Tab::Watch && !self.is_opening_workspace_dock() {
            self.workspace.select_pane(Pane::Chart);
        }
        match tab {
            Tab::Research => self.poll_studies(index, true, cx),
            Tab::Watch => self.refresh_watch(cx),
            Tab::Accounts => self.refresh_accounts(cx),
            Tab::Outputs if self.personal == Some(index) => self.poll_today(window, cx),
            Tab::Plans if self.plans.is_none() => self.open_plans(window, cx),
            Tab::Review if self.decision_review.is_none() => self.open_decision_review(window, cx),
            _ => {}
        }
        cx.notify();
    }

    pub(super) fn close_dock(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.take_over_workspace(cx);
        self.cancel_chart_interaction(cx);
        self.clear_pair_pointer(cx);
        let session = &mut self.sessions[self.current];
        session.watch.open = false;
        session.dock.personal_open = false;
        self.workspace.return_to_chat(window.viewport_size().width);
        self.workspace.close_dock();
        window.focus(&session.field.read(cx).focus().clone(), cx);
        cx.notify();
    }

    pub(super) fn toggle_dock_fill(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.workspace.is_chart_focused() {
            self.restore_layout(window, cx);
        } else {
            self.focus_chart(window, cx);
        }
    }

    fn folded_tabs(&self, tabs: Vec<Tab>, analysis: bool, cx: &Context<Self>) -> Popover {
        let desktop = cx.weak_entity();
        let unread = self.sessions[self.current].watch.unread_count();
        let trigger = tool("dock-more", "更多标签页", IconName::Ellipsis, false, cx)
            .relative()
            .when(unread > 0 && tabs.contains(&Tab::Watch), |b| {
                b.child(unread_dot(Palette::get(cx)))
            });
        let hidden = self.dock_auto_hide;
        Popover::with_opener(
            "dock-folded",
            move |toggle| trigger.on_click(move |_, w, cx| toggle(w, cx)),
            move |close, _, cx| {
                let p = Palette::get(cx);
                let mut menu = div().w(px(174.)).flex().flex_col().gap(px(2.));
                for &tab in &tabs {
                    let owner = desktop.clone();
                    let close = close.clone();
                    let (id, title, icon) = tab.spec();
                    menu = menu.child(
                        button(p, id, false)
                            .w_full()
                            .justify_start()
                            .gap(px(8.))
                            .text_size(px(13.))
                            .text_color(rgb(p.text))
                            .child(Icon::new(icon).size(IconSize::Sm))
                            .aria_label(title)
                            .child(title)
                            .when(tab == Tab::Browser, |row| {
                                row.child(div().flex_1()).child(
                                    div()
                                        .text_size(px(11.))
                                        .text_color(rgb(p.muted))
                                        .child("⇧⌘J"),
                                )
                            })
                            .when(tab == Tab::Watch && unread > 0, |row| {
                                row.child(div().flex_1()).child(
                                    div().text_color(rgb(p.accent)).child(unread.to_string()),
                                )
                            })
                            .on_click(move |_, window, cx| {
                                close(window, cx);
                                let _ = owner.update(cx, |app, cx| {
                                    if analysis && tab != Tab::Research {
                                        app.close_study_analysis(window, cx);
                                    }
                                    app.open_dock(tab, window, cx);
                                });
                            }),
                    );
                }
                let owner = desktop.clone();
                let close = close.clone();
                menu.child(
                    button(p, "dock-auto-hide", false)
                        .justify_start()
                        .text_size(px(13.))
                        .child(if hidden {
                            "始终显示工具图标"
                        } else {
                            "自动隐藏工具图标"
                        })
                        .on_click(move |_, window, cx| {
                            close(window, cx);
                            let _ = owner.update(cx, |app, cx| {
                                app.dock_auto_hide = !hidden;
                                app.save_dock_preferences();
                                cx.notify();
                            });
                        }),
                )
                .into_any_element()
            },
        )
    }

    pub(super) fn dock_header(
        &self,
        width: Pixels,
        open: bool,
        analysis: bool,
        cx: &Context<Self>,
    ) -> Div {
        let p = Palette::get(cx);
        let session = &self.sessions[self.current];
        let active = if analysis {
            Tab::Research
        } else {
            self.dock_tab()
        };
        let tabs: Vec<_> = Tab::ALL
            .into_iter()
            .filter(|t| !session.is_personal() || !matches!(t, Tab::Chart))
            .collect();
        let strip = session.dock.strip(
            width - px(if open { 116. } else { 44. }),
            open,
            active,
            &tabs,
        );
        let mut bar = row()
            .group("dock-header")
            .h_full()
            .flex_shrink_0()
            .gap(px(if open { 1.625 } else { 2. }))
            .when(open, |b| {
                b.w(width)
                    .pl(px(12.))
                    .pr(px(9.75))
                    .border_l_1()
                    .border_color(rgb(p.border))
            })
            .when(!open, |b| {
                b.child(div().h(px(13.)).w(px(1.)).mr(px(6.)).bg(rgb(p.border)))
            });
        for tab in strip.visible {
            let (id, label, icon) = tab.spec();
            let selected = open && active == tab;
            let unread = if tab == Tab::Watch {
                session.watch.unread_count()
            } else {
                0
            };
            let tip = if unread > 0 {
                format!("盯盘 · {unread} 条未读")
            } else {
                label.to_string()
            };
            let tab_button = focusable_button(p, id)
                .active(move |s| s.bg(rgb(p.pressed)))
                .relative()
                .aria_label(label)
                .aria_expanded(selected)
                .aria_selected(selected)
                .focus_ring(cx)
                .desktop_tip(if tab == Tab::Browser {
                    Tooltip::with_meta(label, "⇧⌘J")
                } else {
                    Tooltip::text(tip)
                })
                .rounded(px(6.))
                .h(px(if open { 22.75 } else { 24. }))
                .when(selected, |b| b.bg(rgb(p.subtle)).text_color(rgb(p.text)))
                .when(!open && self.dock_auto_hide && unread == 0, |b| {
                    b.opacity(0.)
                        .group_hover("dock-header", |s| s.opacity(1.))
                        .focus(|s| s.opacity(1.))
                })
                .when(!strip.labels, |b| {
                    b.w(px(if open { 26. } else { 24. })).px_0()
                })
                .when(strip.labels, |b| {
                    b.px(px(8.125))
                        .gap(px(4.875))
                        .text_size(px(11.))
                        .line_height(px(16.))
                })
                .child(
                    Icon::new(icon)
                        .size(IconSize::Sm)
                        .scale(if open { 0.93 } else { 1. }),
                )
                .when(strip.labels, |b| b.child(label))
                .when(unread > 0, |b| b.child(unread_dot(p)))
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(cx.listener(move |app, _, window, cx| {
                    if analysis && tab != Tab::Research {
                        app.close_study_analysis(window, cx);
                    }
                    if tab == Tab::Watch && app.sessions[app.current].watch.open {
                        app.close_watch_if_open(cx);
                    } else {
                        app.open_dock(tab, window, cx);
                    }
                }));
            bar = bar.child(super::motion::HoverFade {
                id,
                duration: std::time::Duration::from_millis(180),
                build: move |progress| {
                    let base = if selected { p.text } else { p.muted };
                    tab_button
                        .text_color(rgb(base).blend(rgb(p.text).opacity(progress)))
                        .when(progress > 0., |b| {
                            let fill = rgb(p.hover).opacity(progress);
                            b.bg(if selected {
                                rgb(p.subtle).blend(fill)
                            } else {
                                fill
                            })
                        })
                },
            });
        }
        if !strip.folded.is_empty() || !open {
            bar = bar.child(self.folded_tabs(strip.folded, analysis, cx));
        }
        let pinned = session.dock.pinned;
        let filled = self.workspace.is_chart_focused();
        bar.child(div().flex_1().min_w_0())
            .child(
                tool("dock-resources", "产物与来源", IconName::Network, false, cx).on_click(
                    cx.listener(move |app, _, window, cx| {
                        if analysis {
                            app.close_study_analysis(window, cx);
                        }
                        app.open_dock(Tab::Outputs, window, cx);
                        app.sessions[app.current].dock.sources = true;
                    }),
                ),
            )
            .when(open, |bar| {
                bar.child(
                    tool(
                        "dock-pin",
                        if pinned {
                            "取消为此对话保持打开"
                        } else {
                            "为此对话保持打开"
                        },
                        if pinned {
                            IconName::PinOff
                        } else {
                            IconName::Pin
                        },
                        pinned,
                        cx,
                    )
                    .on_click(cx.listener(|app, _, _, cx| {
                        let pinned = !app.sessions[app.current].dock.pinned;
                        app.sessions[app.current].dock.pinned = pinned;
                        app.save_pinned_dock(pinned.then(|| app.dock_tab().spec().0));
                        cx.notify();
                    })),
                )
                .child(
                    tool(
                        if filled {
                            "restore-layout"
                        } else {
                            "focus-chart"
                        },
                        if filled {
                            "恢复布局 · ⌥⌘F"
                        } else {
                            "铺满窗口 · ⌥⌘F"
                        },
                        if filled {
                            IconName::Minimize2
                        } else {
                            IconName::Maximize2
                        },
                        false,
                        cx,
                    )
                    .on_click(cx.listener(|app, _, window, cx| app.toggle_dock_fill(window, cx))),
                )
                .child(
                    tool("toggle-chart", "关闭工作区", IconName::X, false, cx).on_click(
                        cx.listener(move |app, _, window, cx| {
                            if analysis {
                                app.close_study_analysis(window, cx);
                            }
                            app.close_dock(window, cx);
                        }),
                    ),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use super::{Dock, Tab};
    use gpui::px;
    #[test]
    fn active_tab_survives_folding_and_the_rail_uses_the_same_order() {
        let dock = Dock::default();
        let wide = dock.strip(px(900.), true, Tab::Chart, &Tab::ALL);
        assert!(wide.labels);
        assert_eq!(wide.visible, Tab::ALL);
        let closed = dock.strip(px(350.), false, Tab::Chart, &Tab::ALL);
        assert!(!closed.labels);
        assert_eq!(closed.visible, wide.visible);
        let small = dock.strip(px(135.), true, Tab::SideChat, &Tab::ALL);
        assert!(small.visible.contains(&Tab::SideChat));
        assert_eq!(small.visible.len() + small.folded.len(), Tab::ALL.len());
        for tab in Tab::ALL {
            assert_ne!(small.visible.contains(&tab), small.folded.contains(&tab));
        }
    }
}
