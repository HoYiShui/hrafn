use super::*;
use crate::desktop::{
    layout::*,
    motion::HoverFade,
    settings::SettingsPage,
    tooltip::{Tooltip, TooltipExt},
};
use ely_core::{
    forms::Input,
    menus::{ContextMenu, Menu, MenuItem, menu_under},
    motion::lerp,
    primitives::{FocusRing, Icon, IconName},
    theme::{ControlSize, IconSize, Mix},
    typography::tabular,
};
use gpui::prelude::FluentBuilder;
use std::time::Duration;

const FOOTER_FADE: Duration = Duration::from_millis(200);

fn sidebar_palette(cx: &App) -> &'static Palette {
    Palette::sidebar(cx)
}

fn sidebar_footer_button(p: &'static Palette, id: &'static str, selected: bool) -> Stateful<Div> {
    focusable_button(p, id)
        .min_w(px(23.375))
        .h(px(18.5))
        .px(px(5.5))
        .gap(px(3.))
        .rounded_full()
        .when(selected, |b| b.text_color(rgb(p.accent)))
        .active(move |b| b.bg(rgb(p.pressed)))
}

fn footer_fill(p: &Palette, selected: bool, progress: f32) -> Hsla {
    let idle: Hsla = if selected {
        rgb(p.accent_fill).into()
    } else {
        rgb(p.text).opacity(0.045).into()
    };
    idle.mix(&rgb(p.text).opacity(0.07).into(), progress)
}

fn footer_icon(p: &Palette, name: IconName, progress: f32) -> Div {
    row()
        .opacity(lerp(0.63, 1., progress))
        .child(Icon::new(name).size(IconSize::Xs).color(rgb(p.text)))
}

fn shortcut_row(action: &'static str, keys: &'static str, p: &Palette) -> Div {
    row()
        .justify_between()
        .text_size(px(12.))
        .line_height(px(20.))
        .child(action)
        .child(div().text_color(rgb(p.muted)).child(keys))
}

fn status(label: impl Into<SharedString>, color: u32) -> Div {
    row()
        .flex_shrink_0()
        .whitespace_nowrap()
        .gap(px(4.))
        .text_size(px(12.))
        .line_height(px(16.))
        .text_color(rgb(color))
        .child(
            div()
                .size(px(8.))
                .flex_shrink_0()
                .rounded_full()
                .bg(rgb(color)),
        )
        .child(label.into())
}

impl Desktop {
    pub(in crate::desktop) fn sidebar(&self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let sidebar = div()
            .relative()
            .w(self.workspace.sidebar_extent())
            .h_full()
            .flex_shrink_0();
        let reveal = self.workspace.sidebar_reveal();
        if reveal == 0. {
            return sidebar;
        }
        let p = sidebar_palette(cx);
        sidebar
            .child(
                div().size_full().overflow_hidden().child(
                    div()
                        .absolute()
                        .left_0()
                        .top_0()
                        .bottom_0()
                        .w(self.workspace.sidebar_width())
                        .bg(rgb(p.sidebar))
                        .border_r_1()
                        .border_color(rgb(p.border_strong))
                        .opacity(reveal)
                        .child(
                            div()
                                .size_full()
                                .flex()
                                .flex_col()
                                .pt(px(47.))
                                .child(self.navigation_contents(false, window, cx)),
                        ),
                ),
            )
            .when(!self.workspace.sidebar_visible(), |clip| {
                clip.child(div().absolute().size_full().occlude())
            })
            .when(self.workspace.is_sidebar_settled_open(), |clip| {
                clip.child(self.sidebar_divider(cx))
            })
    }

    fn navigation_contents(
        &self,
        picker: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let p = sidebar_palette(cx);
        let sections = self.build_navigation_sections(picker, cx);
        let interactive = picker == self.navigation.searching;
        let scroll = if picker {
            &self.navigation.results_scroll
        } else {
            &self.navigation.scroll
        };
        if interactive && self.navigation.reveal_current.get() {
            let target = if picker {
                self.navigation.cursor
            } else {
                Some(self.current)
            };
            if let Some(index) = target {
                self.navigation.reveal_current.set(false);
                if let Some(row) = sections.scroll_item(index) {
                    sections.reveal_row(row, scroll);
                    window.request_animation_frame();
                }
            }
        }
        let archived = self.navigation.archived;
        let groups = self.list_session_groups();
        let now = jiff::Timestamp::now().as_millisecond();
        let is_empty = sections.items.is_empty();
        let mut list = div()
            .id(if picker {
                "search-results"
            } else {
                "session-results"
            })
            .role(Role::List)
            .flex()
            .flex_col()
            .min_h_0()
            .flex_1()
            .overflow_y_scroll()
            .track_scroll(scroll)
            .px(px(if picker { 8. } else { 14.5 }))
            .pb(px(4.));
        let selected_result = if picker {
            self.navigation_target(cx)
        } else {
            None
        };
        let pinned = sections.sticky_header(scroll);
        let mut sticky = None;
        for (position, item) in sections.items.into_iter().enumerate() {
            list = list.child(match item {
                sections::NavigationItem::Header(header) => {
                    let height = header.height();
                    let slot = div().h(height).flex_shrink_0();
                    let button = self.navigation_section_header(header, cx);
                    if let Some((_, y, _)) = pinned.filter(|(index, _, _)| *index == position) {
                        sticky = Some(
                            div()
                                .absolute()
                                .left(px(14.5))
                                .right(px(14.5))
                                .top(y)
                                .h(height)
                                .bg(rgb(p.sidebar))
                                .block_mouse_except_scroll()
                                .child(button),
                        );
                        slot.into_any_element()
                    } else {
                        slot.child(button).into_any_element()
                    }
                }
                sections::NavigationItem::More { key, hidden } => self
                    .navigation_more_button(key, hidden, cx)
                    .into_any_element(),
                sections::NavigationItem::Session { index, .. } if picker => {
                    let selected = selected_result == Some(index);
                    row()
                        .id(("palette-session", index))
                        .h(px(29.))
                        .flex_shrink_0()
                        .px(px(8.))
                        .gap(px(7.))
                        .rounded(px(6.))
                        .role(Role::ListItem)
                        .aria_selected(selected)
                        .cursor_pointer()
                        .when(selected, |r| r.bg(rgb(p.selection)))
                        .when(!selected, |r| r.hover(|s| s.bg(rgb(p.hover))))
                        .on_mouse_down(MouseButton::Left, |_, w, _| w.prevent_default())
                        .on_click(cx.listener(move |app, _, w, cx| {
                            app.open_navigation_session(index, w, cx)
                        }))
                        .child(
                            div()
                                .h(px(13.))
                                .w(px(2.))
                                .rounded_full()
                                .when(selected, |d| d.bg(rgb(p.focus))),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(px(12.5))
                                .line_height(px(16.25))
                                .font_weight(if selected {
                                    FontWeight::MEDIUM
                                } else {
                                    FontWeight::NORMAL
                                })
                                .child(self.navigation_title(index).to_owned()),
                        )
                        .when_some(
                            self.navigation_metadata(index)
                                .and_then(|e| e.group.clone()),
                            |r, group| {
                                r.child(
                                    auxiliary_text(p.muted)
                                        .max_w(px(130.))
                                        .truncate()
                                        .child(group),
                                )
                            },
                        )
                        .child(self.navigation_row_status(index, cx).marks(p, false))
                        .when_some(self.navigation_age(index, now), |r, age| {
                            r.child(auxiliary_text(p.muted).child(age))
                        })
                        .into_any_element()
                }
                sections::NavigationItem::Personal(index) => self
                    .personal_avatar(index, &groups, window, cx)
                    .into_any_element(),
                sections::NavigationItem::Session { index, .. } if self.personal == Some(index) => {
                    self.personal_avatar(index, &groups, window, cx)
                        .into_any_element()
                }
                sections::NavigationItem::Session { index, depth } => self
                    .navigation_row(index, depth, &groups, now, window, cx)
                    .into_any_element(),
            });
        }
        if is_empty {
            let label = if picker && !self.navigation.query.read(cx).text().trim().is_empty() {
                "没有匹配的会话"
            } else if archived {
                "没有已归档的会话"
            } else {
                "没有可见的会话"
            };
            list = list.child(
                div()
                    .px(px(8.))
                    .py(px(12.))
                    .text_size(px(12.))
                    .text_color(rgb(p.muted))
                    .child(label),
            );
        }
        if picker {
            return div()
                .flex()
                .flex_col()
                .min_h_0()
                .flex_1()
                .child(self.search_field(cx))
                .when(self.navigation.show_help, |body| {
                    body.child(
                        div()
                            .id("navigation-shortcuts")
                            .px(px(16.))
                            .pb(px(4.))
                            .max_h(relative(0.45))
                            .flex_shrink_0()
                            .overflow_y_scroll()
                            .child(shortcut_row("侧边栏 / 新会话", "⌘B / ⌘N", p))
                            .child(shortcut_row("后退 / 前进", "⌘[ / ⌘]", p))
                            .child(shortcut_row("搜索 / 定位当前", "⌘K / ⌘J", p))
                            .child(shortcut_row("上次会话", "⌃Tab", p))
                            .child(shortcut_row("选择 / 首尾", "↑↓ / ⌘↑↓", p))
                            .child(shortcut_row("翻页", "PgUp / PgDn", p))
                            .child(shortcut_row("打开 / 退出", "↵ / Esc", p))
                            .child(shortcut_row("收藏 / 置顶", "⌘D / ⇧⌘P", p))
                            .child(shortcut_row("归档 / 恢复", "⇧⌘⌫", p))
                            .child(shortcut_row("改名 / 输入框", "⇧⌘R / ⌘L", p))
                            .child(shortcut_row("查找消息", "⌘F", p))
                            .child(shortcut_row("发送 / 换行", "↵ / ⇧↵", p))
                            .child(shortcut_row("展开发送 / 收起", "⌘↵ / Esc", p))
                            .child(shortcut_row("快捷键", "⌘/", p)),
                    )
                })
                .child(list);
        }
        let all = self.is_session_archived(self.current);
        let archive_count = self
            .sessions
            .iter()
            .enumerate()
            .filter(|(i, _)| !self.is_navigation_revoked(*i) && self.is_session_archived(*i))
            .count();
        let archive = sidebar_footer_button(p, "session-archive-list", archived)
            .focus_ring(cx)
            .aria_expanded(archived)
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .on_click(cx.listener(|app, _, _, cx| app.toggle_archive_list(cx)));
        let archive = HoverFade {
            id: "session-archive-list",
            duration: FOOTER_FADE,
            build: move |progress| {
                let archive = archive.bg(footer_fill(p, archived, progress));
                if archived {
                    archive
                        .aria_label("返回会话")
                        .desktop_tip(Tooltip::text("返回会话"))
                        .child(small_icon(IconName::ArrowLeft, p.accent))
                        .child(auxiliary_text(p.accent).child("归档"))
                } else {
                    archive
                        .aria_label(format!("已归档 {archive_count}"))
                        .desktop_tip(Tooltip::detail("已归档", archive_count.to_string()))
                        .child(footer_icon(p, IconName::Archive, progress))
                        .when(archive_count > 0, |b| {
                            b.child(
                                auxiliary_text(p.muted)
                                    .text_color(
                                        Hsla::from(rgb(p.muted)).mix(&rgb(p.text).into(), progress),
                                    )
                                    .child(archive_count.to_string()),
                            )
                        })
                }
            },
        };
        let footer_height = px(51.5);
        let mut footer = row()
            .gap(px(4.875))
            .flex_shrink_0()
            .mx(px(14.5))
            .h(footer_height)
            .pb(px(4.5))
            .border_t_1()
            .border_color(rgb(p.text).opacity(0.07))
            .child(self.sidebar_more(window, cx))
            .child(self.background_tasks(window, cx))
            .child(archive)
            .child(div().flex_1().min_w_0());
        if self.discovery.is_some() {
            let label = if self.discovery_loading {
                "正在读取会话"
            } else {
                "刷新会话"
            };
            let refresh = sidebar_footer_button(p, "refresh-navigation", false)
                .aria_label(label)
                .focus_ring(cx)
                .desktop_tip(Tooltip::text(label))
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(
                    cx.listener(|app, _, window, cx| app.refresh_navigation_sessions(window, cx)),
                );
            footer = footer.child(HoverFade {
                id: "refresh-navigation",
                duration: FOOTER_FADE,
                build: move |progress| {
                    refresh
                        .bg(footer_fill(p, false, progress))
                        .child(footer_icon(p, IconName::RefreshCw, progress))
                },
            });
        }
        div()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .child(self.session_filters(&groups, window, cx))
            .child(
                div()
                    .relative()
                    .flex()
                    .flex_col()
                    .min_h_0()
                    .flex_1()
                    .overflow_hidden()
                    .child(list)
                    .children(sticky),
            )
            .when_some(
                self.session_creation_status()
                    .filter(|_| self.session_directory_client().is_some() && interactive),
                |body, label| {
                    body.child(
                        div()
                            .id("session-creation-status")
                            .px(px(12.))
                            .pb(px(6.))
                            .text_size(px(11.5))
                            .text_color(rgb(if self.can_create_session() {
                                p.negative
                            } else {
                                p.muted
                            }))
                            .when(self.can_create_session(), |d| {
                                d.cursor_pointer()
                                    .on_click(cx.listener(|app, _, w, cx| app.start_session(w, cx)))
                            })
                            .child(label),
                    )
                },
            )
            .when_some(
                self.navigation
                    .error
                    .or(self.navigation.personal_change_error.as_deref())
                    .or(self.discovery_error.as_deref()),
                |body, error| {
                    body.child(
                        div()
                            .px(px(12.))
                            .pb(px(4.))
                            .text_size(px(12.))
                            .text_color(rgb(p.negative))
                            .child(error.to_owned()),
                    )
                },
            )
            .when(
                self.sessions[self.current].remote.is_none() || all,
                |body| {
                    let note = if self.is_shared_personal_archive(self.current) {
                        "已归档 · 草稿保留在本机"
                    } else if all {
                        "当前会话已在本机归档"
                    } else {
                        "本地练习 · 示例对话退出后清空"
                    };
                    body.child(
                        div()
                            .px(px(12.))
                            .pb(px(8.))
                            .text_size(px(12.))
                            .text_color(rgb(p.muted))
                            .child(note),
                    )
                },
            )
            // Remove footer controls as collapse starts. Preserve the list viewport
            // so that reversing the transition does not clamp its scroll offset.
            .child(if self.workspace.sidebar_visible() {
                footer
            } else {
                div().flex_shrink_0().h(footer_height)
            })
    }

    fn session_filters(
        &self,
        groups: &std::collections::BTreeSet<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let p = sidebar_palette(cx);
        let mut menu = Menu::new();
        let active = &self.navigation.filter;
        for filter in [
            Filter::All,
            Filter::Favorites,
            Filter::Pinned,
            Filter::Unread,
            Filter::Running,
            Filter::Awaiting,
            Filter::Ungrouped,
        ]
        .into_iter()
        .chain(groups.iter().cloned().map(Filter::Group))
        {
            let desktop = cx.weak_entity();
            let label = if let Filter::Group(name) = &filter {
                format!("分组 · {name}")
            } else {
                filter.label().to_owned()
            };
            menu = menu.item(
                MenuItem::radio(label, &filter == active).on_click(move |_, cx| {
                    let _ =
                        desktop.update(cx, |app, cx| app.apply_session_filter(filter.clone(), cx));
                }),
            );
        }
        let scope = match active {
            Filter::All | Filter::Favorites if self.navigation.archived => "已归档会话",
            Filter::All | Filter::Favorites => "全部会话",
            _ => active.label(),
        };
        let trigger = button(p, "session-filter", false)
            .max_w_full()
            .h(px(28.))
            .px(px(6.5))
            .gap(px(4.))
            .rounded(px(7.))
            .focus_ring(cx)
            .aria_label(format!("筛选会话，当前{}", active.label()))
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(px(13.))
                    .text_color(rgb(p.text))
                    .font_weight(FontWeight::MEDIUM)
                    .child(scope.to_owned()),
            )
            .child(small_icon(IconName::ChevronDown, p.muted));
        let picker = menu_under(
            "session-filter-menu".into(),
            &menu,
            move |toggle| {
                trigger
                    .on_click(move |event, window, cx| toggle(event, window, cx))
                    .into_any_element()
            },
            window,
            cx,
        );
        let favorites = *active == Filter::Favorites;
        let tab = |id: &'static str, name: &'static str, symbol, selected, target: Filter| {
            let fg = if selected { p.text } else { p.prose };
            focusable_button(p, id)
                .hover(move |s| s.bg(rgb(if selected { p.selection } else { p.hover })))
                .active(move |s| s.bg(rgb(p.pressed)))
                .flex_1()
                .min_w_0()
                .h(px(24.))
                .px(px(6.5))
                .gap(px(6.))
                .justify_start()
                .rounded(px(6.))
                .focus_ring(cx)
                .aria_label(name)
                .aria_selected(selected)
                .when(selected, |b| b.bg(rgb(p.selection)))
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .child(small_icon(symbol, fg))
                .child(
                    div()
                        .text_size(px(12.5))
                        .text_color(rgb(fg))
                        .font_weight(if selected {
                            FontWeight::MEDIUM
                        } else {
                            FontWeight::NORMAL
                        })
                        .child(name),
                )
                .on_click(
                    cx.listener(move |app, _, _, cx| app.apply_session_filter(target.clone(), cx)),
                )
        };
        div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .px(px(18.))
            .pb(px(9.))
            .gap(px(5.))
            .child(
                row()
                    .id("session-filter-row")
                    .group("session-filter-row")
                    .gap(px(8.))
                    .child(picker.min_w_0().flex_shrink_1())
                    .child(
                        auxiliary_text(p.muted)
                            .flex_shrink_0()
                            .opacity(0.)
                            .group_hover("session-filter-row", |s| s.opacity(1.))
                            .child("筛选会话"),
                    ),
            )
            .child(
                row()
                    .gap(px(3.25))
                    .child(
                        tab(
                            "session-all",
                            if self.navigation.archived {
                                "归档"
                            } else {
                                "会话"
                            },
                            IconName::MessageSquare,
                            !favorites,
                            Filter::All,
                        )
                        .desktop_tip(Tooltip::text("显示全部会话")),
                    )
                    .child(
                        tab(
                            "session-favorites",
                            "收藏",
                            IconName::Star,
                            favorites,
                            if favorites {
                                Filter::All
                            } else {
                                Filter::Favorites
                            },
                        )
                        .desktop_tip(Tooltip::detail("筛选收藏", "⌘D 收藏当前会话")),
                    ),
            )
    }

    fn background_tasks(
        &self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let index = self.current;
        let p = sidebar_palette(cx);
        let available = self.sessions[index].remote.is_some() && !self.is_navigation_revoked(index);
        let mut menu = Menu::new();
        if available {
            let mut targets = vec![("委派研究", IconName::Users, dock::Tab::Agents)];
            if !self.sessions[index].is_personal() {
                targets.push(("盯盘任务", IconName::Bell, dock::Tab::Watch));
            }
            for (label, icon, tab) in targets {
                let desktop = cx.weak_entity();
                menu = menu.item(MenuItem::new(label).icon(icon).on_click(move |window, cx| {
                    let _ = desktop.update(cx, |app, cx| {
                        if app.current == index
                            && !app.is_navigation_revoked(index)
                            && app.sessions[index].remote.is_some()
                        {
                            app.open_dock(tab, window, cx);
                        }
                    });
                }));
            }
        } else {
            menu = menu.item(MenuItem::new("当前会话无法读取后台任务").disabled(true));
        }
        menu_under(
            "sidebar-tasks-menu".into(),
            &menu,
            move |toggle| {
                HoverFade {
                    id: "sidebar-tasks",
                    duration: FOOTER_FADE,
                    build: move |progress| {
                        sidebar_footer_button(p, "sidebar-tasks", false)
                            .bg(footer_fill(p, false, progress))
                            .on_mouse_down(MouseButton::Left, |_, window, _| {
                                window.prevent_default()
                            })
                            .aria_label("后台任务")
                            .desktop_tip(Tooltip::text("后台任务"))
                            .child(footer_icon(p, IconName::History, progress))
                            .on_click(move |event, window, cx| toggle(event, window, cx))
                    },
                }
                .into_any_element()
            },
            window,
            cx,
        )
    }

    fn sidebar_more(
        &self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let desktop = cx.weak_entity();
        let help = desktop.clone();
        let search = desktop.clone();
        let settings = desktop.clone();
        let menu = Menu::new()
            .item(
                MenuItem::new("搜索会话")
                    .keys("cmd-k")
                    .icon(IconName::Search)
                    .on_click(move |w, cx| {
                        let _ = search.update(cx, |app, cx| app.open_session_search(w, cx));
                    }),
            )
            .item(MenuItem::submenu("最近访问", self.recent_menu(cx)).icon(IconName::List))
            .item(
                MenuItem::new("会话快捷键")
                    .keys("cmd-/")
                    .icon(IconName::Keyboard)
                    .on_click(move |w, cx| {
                        let _ = help.update(cx, |app, cx| app.toggle_navigation_help(w, cx));
                    }),
            )
            .separator()
            .item(
                MenuItem::new("外观")
                    .icon(IconName::Settings)
                    .keys("cmd-,")
                    .on_click(move |_, cx| {
                        let _ = desktop.update(cx, |app, cx| app.open_appearance(cx));
                    }),
            )
            .item(
                MenuItem::submenu(
                    "设置",
                    Menu::new().item(MenuItem::new("个人助手").icon(IconName::User).on_click(
                        move |_, cx| {
                            let _ = settings.update(cx, |app, cx| {
                                app.open_settings(SettingsPage::PersonalHistory, cx);
                            });
                        },
                    )),
                )
                .icon(IconName::Settings),
            );
        let p = sidebar_palette(cx);
        menu_under(
            "sidebar-actions-menu".into(),
            &menu,
            move |toggle| {
                window_button_probe!(
                    row().child(
                        sidebar_footer_button(p, "sidebar-more", false)
                            .w(px(26.125))
                            .bg(gpui::transparent_black())
                            .hover(move |style| style.bg(rgb(p.text).opacity(0.07)))
                            .on_mouse_down(MouseButton::Left, |_, window, _| window
                                .prevent_default())
                            .aria_label("更多")
                            .desktop_tip(Tooltip::text("更多"))
                            .child(small_icon(IconName::Ellipsis, p.muted))
                            .on_click(move |event, window, cx| toggle(event, window, cx))
                    ),
                    "sidebar-more"
                )
                .into_any_element()
            },
            window,
            cx,
        )
    }

    fn recent_menu(&self, cx: &Context<Self>) -> Menu {
        let mut recent = self
            .navigation
            .recent
            .iter()
            .rev()
            .copied()
            .filter(|&index| self.is_recent_session_available(index))
            .take(12)
            .peekable();
        if recent.peek().is_none() {
            return Menu::new().item(MenuItem::new("暂无最近访问").disabled(true));
        }
        let mut menu = Menu::new();
        for (position, index) in recent.enumerate() {
            let desktop = cx.weak_entity();
            let id = self.sessions[index].navigation_id.clone();
            let title = self.navigation_title(index);
            let mut short: String = title.chars().take(32).collect();
            if title.len() > short.len() {
                short.push('…');
            }
            let mut item = MenuItem::new(short);
            if position == 0 {
                item = item.keys("ctrl-tab");
            }
            menu = menu.item(item.on_click(move |w, cx| {
                let _ = desktop.update(cx, |app, cx| {
                    if app.can_navigate_sessions(cx)
                        && let Some(i) = app.sessions.iter().position(|s| s.navigation_id == id)
                        && app.is_recent_session_available(i)
                    {
                        app.open_navigation_session(i, w, cx);
                    }
                });
            }));
        }
        menu
    }

    fn search_field(&self, cx: &Context<Self>) -> Div {
        div()
            .h(px(40.))
            .flex_shrink_0()
            .px(px(8.))
            .pb(px(8.))
            .key_context("SessionNavigation SessionSearch")
            .on_action(cx.listener(|app, _: &CloseNavigation, window, cx| {
                app.dismiss_navigation(window, cx)
            }))
            .on_action(
                cx.listener(|app, _: &PreviousSession, _, cx| app.move_search_cursor(-1, cx)),
            )
            .on_action(cx.listener(|app, _: &NextSession, _, cx| app.move_search_cursor(1, cx)))
            .on_action(
                cx.listener(|app, _: &FirstResult, _, cx| app.move_search_cursor(isize::MIN, cx)),
            )
            .on_action(
                cx.listener(|app, _: &LastResult, _, cx| app.move_search_cursor(isize::MAX, cx)),
            )
            .on_action(cx.listener(|app, _: &PreviousPage, _, cx| app.move_search_page(-1, cx)))
            .on_action(cx.listener(|app, _: &NextPage, _, cx| app.move_search_page(1, cx)))
            .child(
                Input::new(&self.navigation.query)
                    .size(ControlSize::Lg)
                    .clearable(),
            )
    }

    fn session_menu(
        &self,
        index: usize,
        pinned: bool,
        archived: bool,
        groups: &std::collections::BTreeSet<String>,
        cx: &Context<Self>,
    ) -> Menu {
        let pin = cx.weak_entity();
        let archive = pin.clone();
        let rename = pin.clone();
        let favorite = pin.clone();
        let personal = self.sessions[index].is_personal();
        let starred = self.navigation_metadata(index).is_some_and(|e| e.favorite);
        let mut menu = self.build_personal_menu(index, cx);
        if !personal {
            menu = menu.item(
                MenuItem::new(if pinned { "取消置顶" } else { "置顶" })
                    .keys("cmd-shift-p")
                    .icon(if pinned {
                        IconName::PinOff
                    } else {
                        IconName::Pin
                    })
                    .on_click(move |_, cx| {
                        let _ = pin.update(cx, |app, cx| app.toggle_pin(index, cx));
                    }),
            );
        }
        menu = menu.item(
            MenuItem::new("在本机重命名")
                .keys("cmd-shift-r")
                .icon(IconName::Pencil)
                .on_click(move |window, cx| {
                    let _ = rename.update(cx, |app, cx| {
                        app.edit_navigation_name(index, false, window, cx)
                    });
                }),
        );
        if !personal {
            menu = menu.separator().item(
                MenuItem::new(if archived {
                    "恢复到会话列表"
                } else {
                    "归档到本机"
                })
                .keys("cmd-shift-backspace")
                .icon(if archived {
                    IconName::ArrowLeft
                } else {
                    IconName::Archive
                })
                .on_click(move |window, cx| {
                    let _ = archive.update(cx, |app, cx| {
                        app.set_session_archived(index, !archived, window, cx)
                    });
                }),
            );
        }
        menu.separator()
            .item(
                MenuItem::new(if starred { "取消收藏" } else { "收藏" })
                    .keys("cmd-d")
                    .icon(IconName::Star)
                    .on_click(move |_, cx| {
                        let _ = favorite.update(cx, |app, cx| app.toggle_favorite(index, cx));
                    }),
            )
            .item(
                MenuItem::submenu("移动到分组", self.session_group_menu(index, groups, cx))
                    .icon(IconName::Folder),
            )
    }

    fn session_group_menu(
        &self,
        index: usize,
        groups: &std::collections::BTreeSet<String>,
        cx: &Context<Self>,
    ) -> Menu {
        let current = self
            .navigation_metadata(index)
            .and_then(|e| e.group.as_ref());
        let mut menu = Menu::new();
        for name in groups {
            let desktop = cx.weak_entity();
            let name = name.clone();
            let selected = current == Some(&name);
            menu = menu.item(
                MenuItem::radio(name.clone(), selected).on_click(move |_, cx| {
                    let _ = desktop.update(cx, |app, cx| {
                        app.move_session_to_group(index, Some(name.clone()), cx)
                    });
                }),
            );
        }
        let create = cx.weak_entity();
        let remove = create.clone();
        if !groups.is_empty() {
            menu = menu.separator();
        }
        menu = menu.item(MenuItem::new("新建分组…").on_click(move |window, cx| {
            let _ = create.update(cx, |app, cx| {
                app.edit_navigation_name(index, true, window, cx)
            });
        }));
        if current.is_some() {
            menu = menu.item(MenuItem::new("移出分组").on_click(move |_, cx| {
                let _ = remove.update(cx, |app, cx| app.move_session_to_group(index, None, cx));
            }));
        }
        menu
    }

    pub(in crate::desktop) fn navigation_overlay(
        &self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let p = sidebar_palette(cx);
        if self.navigation.renaming.is_some() {
            let title = if self.navigation.creating_group {
                "新建分组"
            } else {
                "在本机重命名会话"
            };
            let dialog = div()
                .id("rename-session-overlay")
                .absolute()
                .inset_0()
                .size_full()
                .flex()
                .items_center()
                .justify_center()
                .occlude()
                .bg(rgba(p.shadow))
                .child(
                    div()
                        .id("rename-session-dialog")
                        .role(Role::Dialog)
                        .aria_label(title)
                        .key_context("SessionNavigation")
                        .on_action(cx.listener(|app, _: &CloseNavigation, window, cx| {
                            app.dismiss_navigation(window, cx)
                        }))
                        .on_mouse_down_out(cx.listener(|app, _: &MouseDownEvent, window, cx| {
                            app.close_session_rename(window, cx)
                        }))
                        .w(px(340.))
                        .p(px(20.))
                        .flex()
                        .flex_col()
                        .gap(px(12.))
                        .rounded(px(16.))
                        .bg(rgb(p.surface))
                        .border_1()
                        .border_color(rgb(p.border))
                        .shadow_md()
                        .child(
                            div()
                                .text_size(px(15.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(title),
                        )
                        .child(Input::new(&self.navigation.rename_field).size(ControlSize::Lg))
                        .when_some(self.navigation.error, |d, text| {
                            d.child(
                                div()
                                    .text_size(px(12.))
                                    .text_color(rgb(p.negative))
                                    .child(text),
                            )
                        })
                        .child(
                            row()
                                .justify_end()
                                .gap(px(4.))
                                .child(
                                    button(p, "cancel-session-name", false)
                                        .tab_index(0)
                                        .focus_ring(cx)
                                        .child("取消")
                                        .on_click(cx.listener(|app, _, window, cx| {
                                            app.close_session_rename(window, cx)
                                        })),
                                )
                                .child(
                                    button(p, "save-session-name", true)
                                        .tab_index(0)
                                        .focus_ring(cx)
                                        .child("保存")
                                        .on_click(cx.listener(|app, _, window, cx| {
                                            app.save_session_name(window, cx)
                                        })),
                                ),
                        ),
                );
            return Some(deferred(dialog).with_priority(3).into_any_element());
        }
        if self.navigation.searching {
            let picker = div()
                .id("compact-session-picker")
                .absolute()
                .left((window.viewport_size().width - px(560.)) * 0.5)
                .top(window.viewport_size().height * 0.15)
                .w(px(560.))
                .h(px(if self.navigation.show_help {
                    508.
                } else {
                    (self.visible_navigation_sessions(cx).len().clamp(1, 9) as f32 * 29.) + 96.
                }))
                .max_h(relative(0.75))
                .p(px(8.))
                .flex()
                .flex_col()
                .occlude()
                .rounded(px(12.))
                .border_1()
                .border_color(rgb(p.border))
                .bg(rgb(p.sidebar))
                .shadow_md()
                .child(self.navigation_contents(true, window, cx))
                .child(
                    div()
                        .flex_shrink_0()
                        .text_size(px(11.))
                        .text_color(rgb(p.muted))
                        .px(px(10.))
                        .pt(px(6.))
                        .child("↑ ↓ 选择       ↵ 打开       Esc 关闭"),
                );
            let backdrop = div()
                .id("compact-session-backdrop")
                .absolute()
                .inset_0()
                .size_full()
                .child(
                    div()
                        .id("dismiss-compact-picker")
                        .bg(rgba(0x0809125c))
                        .absolute()
                        .inset_0()
                        .size_full()
                        .occlude()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|app, _, window, cx| app.close_session_search(window, cx)),
                        ),
                )
                .child(picker);
            return Some(deferred(backdrop).with_priority(1).into_any_element());
        }
        self.archive_overlay(window, cx)
    }
}

mod personal;
mod rows;
mod sections;

fn small_icon(name: IconName, color: u32) -> Icon {
    Icon::new(name).size(IconSize::Sm).color(rgb(color))
}

fn auxiliary_text(color: u32) -> Div {
    tabular(div())
        .text_size(px(11.))
        .line_height(px(15.5))
        .text_color(rgb(color))
        .whitespace_nowrap()
}
