use super::*;
use crate::desktop::{layout::*, workspace::SIDEBAR};
use ely_core::{
    forms::Input,
    menus::{ContextMenu, Menu, MenuItem, menu_under},
    primitives::{FocusRing, Icon, IconName, Tooltip},
    theme::{ControlSize, IconSize},
};
use gpui::prelude::FluentBuilder;

fn icon(name: IconName, color: u32) -> Icon {
    Icon::new(name).size(IconSize::Sm).color(rgb(color))
}

fn status(label: impl Into<SharedString>, color: u32) -> Div {
    row()
        .gap(px(4.))
        .text_size(px(10.))
        .line_height(px(13.))
        .text_color(rgb(color))
        .child(
            div()
                .size(px(5.))
                .flex_shrink_0()
                .rounded_full()
                .bg(rgb(color)),
        )
        .child(label.into())
}

impl Desktop {
    pub(in crate::desktop) fn sidebar(
        &self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let p = Palette::get(cx);
        div()
            .w(SIDEBAR)
            .flex_shrink_0()
            .h_full()
            .py(px(8.))
            .pl(px(8.))
            .child(
                div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .rounded(px(16.))
                    .bg(rgb(p.sidebar))
                    .border_1()
                    .border_color(rgb(p.border))
                    .child(
                        ely_core::shell::drag_region("sidebar-drag", window, cx)
                            .flex()
                            .items_center()
                            .h(px(46.))
                            .flex_shrink_0()
                            .pl(px(91.))
                            .gap(px(6.))
                            .child(raven(p, 22.))
                            .child(
                                div()
                                    .text_size(px(15.))
                                    .font_weight(FontWeight::BOLD)
                                    .child("Hrafn"),
                            ),
                    )
                    .child(self.navigation_contents(window, cx)),
            )
    }

    pub(in crate::desktop) fn compact_session_button(
        &self,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let p = Palette::get(cx);
        let name = self.navigation_title(self.current).to_owned();
        button(p, "compact-sessions", self.navigation.searching)
            .flex_shrink(1.)
            .min_w_0()
            .max_w(px(208.))
            .justify_start()
            .gap(px(6.))
            .role(Role::Button)
            .aria_label(format!("切换会话，当前 {name}"))
            .aria_expanded(self.navigation.searching)
            .tab_index(0)
            .focus_ring(cx)
            .tooltip(Tooltip::text("切换会话 · ⌘K"))
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .on_click(cx.listener(|app, _, window, cx| {
                if app.navigation.searching {
                    app.close_session_search(window, cx);
                } else {
                    app.open_session_search(window, cx);
                }
            }))
            .child(icon(IconName::Search, p.muted))
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_color(rgb(p.text))
                    .max_w(px(158.))
                    .child(name),
            )
    }

    fn navigation_contents(&self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let p = Palette::get(cx);
        let visible = self.visible_navigation_sessions(cx);
        // Resolve the row after the query, ordering and workspace have settled.
        if self.navigation.reveal_current.replace(false)
            && let Some(row) = visible.iter().position(|&i| i == self.current)
        {
            self.navigation.scroll.scroll_to_item(row);
        }
        let archived = self.navigation.archived;
        let mut list = div()
            .id("session-results")
            .role(Role::List)
            .flex()
            .flex_col()
            .min_h_0()
            .flex_1()
            .overflow_y_scroll()
            .track_scroll(&self.navigation.scroll)
            .gap(px(4.))
            .px(px(8.))
            .pb(px(3.));
        let groups = self.list_session_groups();
        for index in visible.iter().copied() {
            list = list.child(self.navigation_row(index, &groups, window, cx));
        }
        if visible.is_empty() {
            let label = if !self.navigation.query.read(cx).text().trim().is_empty() {
                "没有匹配的会话"
            } else if archived {
                "没有已归档的会话"
            } else {
                "没有可见的会话"
            };
            list = list.child(
                div()
                    .px(px(9.))
                    .py(px(13.))
                    .text_size(px(12.))
                    .text_color(rgb(p.muted))
                    .child(label),
            );
        }
        let all = self.is_session_archived(self.current);
        let archive_count = self
            .sessions
            .iter()
            .enumerate()
            .filter(|(i, _)| !self.is_navigation_revoked(*i) && self.is_session_archived(*i))
            .count();
        let archive_label = if archived {
            "返回会话"
        } else {
            "已归档"
        };
        let mut footer = row()
            .gap(px(3.))
            .justify_between()
            .border_t_1()
            .border_color(rgb(p.border))
            .mx(px(8.))
            .pt(px(5.))
            .pb(px(6.))
            .child(
                button(p, "session-archive-list", archived)
                    .justify_start()
                    .h(px(27.))
                    .role(Role::Button)
                    .aria_label(archive_label)
                    .tab_index(0)
                    .focus_ring(cx)
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_click(cx.listener(|app, _, _, cx| app.toggle_archive_list(cx)))
                    .child(icon(
                        if archived {
                            IconName::ArrowLeft
                        } else {
                            IconName::Archive
                        },
                        p.muted,
                    ))
                    .child(archive_label)
                    .when(!archived && archive_count > 0, |button| {
                        button.child(archive_count.to_string())
                    }),
            );
        footer = footer.child(
            button(p, "navigation-help", self.navigation.show_help)
                .h(px(27.))
                .px(px(5.))
                .role(Role::Button)
                .aria_label("会话快捷键")
                .tab_index(0)
                .focus_ring(cx)
                .tooltip(Tooltip::text("会话快捷键 · ⌘/"))
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(cx.listener(|app, _, window, cx| app.toggle_navigation_help(window, cx)))
                .child("⌘/"),
        );
        if self.discovery.is_some() {
            let label = if self.discovery_loading {
                "正在读取会话"
            } else {
                "刷新会话"
            };
            footer =
                footer.child(
                    button(p, "refresh-navigation", false)
                        .h(px(27.))
                        .px(px(5.))
                        .role(Role::Button)
                        .aria_label(label)
                        .tab_index(0)
                        .focus_ring(cx)
                        .tooltip(Tooltip::text(label))
                        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                        .on_click(cx.listener(|app, _, window, cx| {
                            app.refresh_navigation_sessions(window, cx)
                        }))
                        .child(icon(IconName::RefreshCw, p.muted)),
                );
        }
        div()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .when_some(
                self.personal.filter(|&i| {
                    !self.is_navigation_revoked(i) && self.has_fixed_personal_row(cx)
                }),
                |body, index| {
                    body.child(
                        div()
                            .mx(px(8.))
                            .flex_shrink_0()
                            .child(self.navigation_row(index, &groups, window, cx)),
                    )
                },
            )
            .child(self.search_field(cx))
            .when(self.navigation.show_help, |body| {
                body.child(div().px(px(12.)).pb(px(6.)).text_size(px(11.)).line_height(px(16.)).text_color(rgb(p.muted))
                    .child("⌘J 定位当前 · ⌃Tab 上次会话\n⌘K 搜索 · ⌘L 回到输入框\n↑↓ 选项 · ⌘↑↓ 首尾 · PgUp/Dn 翻页\n↵ 打开 · Esc 退出 · ⌘/ 帮助\n⌘D 收藏 · ⇧⌘P 置顶 · ⇧⌘R 改名"))
            })
            .child(list)
            .when_some(
                self.navigation.error.or(self.navigation.personal_change_error.as_deref()).or(self.discovery_error.as_deref()),
                |body, error| {
                    body.child(
                        div()
                            .px(px(12.))
                            .pb(px(5.))
                            .text_size(px(11.))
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
                            .pb(px(6.))
                            .text_size(px(10.))
                            .text_color(rgb(p.muted))
                            .child(note),
                    )
                },
            )
            .when(self.sessions[self.current].remote.as_ref().is_some_and(|(client, _)| client.personal_conversations)
                && !self.is_navigation_revoked(self.current) && self.personal.is_some(), |body| {
                let label = if self.navigation.personal_change_pending {
                    "正在更换主会话…"
                } else if all {
                    "恢复为主会话"
                } else {
                    "归档并新建主会话"
                };
                body.child(button(p, "personal-change-main", false)
                    .mx(px(8.))
                    .mb(px(5.))
                    .h(px(28.))
                    .role(Role::Button)
                    .aria_label(label)
                    .tab_index(0)
                    .focus_ring(cx)
                    .child(label)
                    .on_click(cx.listener(|app, _, window, cx| app.change_personal_main(window, cx))))
            })
            .child(self.session_filters(&groups, window, cx))
            .child(footer)
    }

    fn session_filters(
        &self,
        groups: &std::collections::BTreeSet<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let p = Palette::get(cx);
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
        let trigger = button(p, "session-filter", *active != Filter::All)
            .h(px(26.))
            .max_w(px(112.))
            .px(px(6.))
            .tab_index(0)
            .role(Role::Button)
            .focus_ring(cx)
            .aria_label("筛选会话")
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .child(div().truncate().child(format!("{} ▾", active.label())));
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
        row()
            .mx(px(8.))
            .py(px(4.))
            .flex_shrink_0()
            .justify_between()
            .child(picker)
            .child(
                button(p, "session-favorites", *active == Filter::Favorites)
                    .h(px(26.))
                    .px(px(5.))
                    .tab_index(0)
                    .role(Role::Button)
                    .focus_ring(cx)
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .tooltip(Tooltip::text("筛选收藏 · ⌘D 收藏会话"))
                    .child("★ 收藏")
                    .on_click(cx.listener(|app, _, _, cx| {
                        let filter = if app.navigation.filter == Filter::Favorites {
                            Filter::All
                        } else {
                            Filter::Favorites
                        };
                        app.apply_session_filter(filter, cx);
                    })),
            )
    }

    fn search_field(&self, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let field = div().h(px(40.)).flex_shrink_0().px(px(8.)).pb(px(8.));
        if self.navigation.searching {
            field
                .key_context("SessionNavigation SessionSearch")
                .on_action(cx.listener(|app, _: &CloseNavigation, window, cx| {
                    app.dismiss_navigation(window, cx)
                }))
                .on_action(
                    cx.listener(|app, _: &PreviousSession, _, cx| app.move_search_cursor(-1, cx)),
                )
                .on_action(cx.listener(|app, _: &NextSession, _, cx| app.move_search_cursor(1, cx)))
                .on_action(
                    cx.listener(|app, _: &FirstResult, _, cx| {
                        app.move_search_cursor(isize::MIN, cx)
                    }),
                )
                .on_action(
                    cx.listener(|app, _: &LastResult, _, cx| {
                        app.move_search_cursor(isize::MAX, cx)
                    }),
                )
                .on_action(cx.listener(|app, _: &PreviousPage, _, cx| app.move_search_page(-1, cx)))
                .on_action(cx.listener(|app, _: &NextPage, _, cx| app.move_search_page(1, cx)))
                .child(
                    Input::new(&self.navigation.query)
                        .size(ControlSize::Sm)
                        .clearable()
                        .prefix(icon(IconName::Search, p.muted)),
                )
        } else {
            field.child(
                button(p, "search-sessions", false)
                    .w_full()
                    .h(px(29.))
                    .justify_start()
                    .bg(rgb(p.surface))
                    .border_1()
                    .border_color(rgb(p.border))
                    .px(px(7.))
                    .tab_index(0)
                    .focus_ring(cx)
                    .role(Role::Button)
                    .aria_label("搜索会话")
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_click(cx.listener(|app, _, window, cx| app.open_session_search(window, cx)))
                    .child(icon(IconName::Search, p.muted))
                    .child(div().flex_1().child("搜索会话"))
                    .child(
                        div()
                            .text_size(px(10.))
                            .text_color(rgb(p.muted))
                            .child("⌘K"),
                    ),
            )
        }
    }

    fn navigation_row(
        &self,
        index: usize,
        groups: &std::collections::BTreeSet<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let p = Palette::get(cx);
        let session = &self.sessions[index];
        let archived = self.is_session_archived(index);
        let pinned = self
            .navigation_metadata(index)
            .is_some_and(|entry| entry.pinned);
        let current = self.current == index;
        let cursor = self.navigation.cursor == Some(index);
        let name = self.navigation_title(index).to_owned();
        let unread = self.get_navigation_unread_count(index);
        let favorite = self.navigation_metadata(index).is_some_and(|e| e.favorite);
        let category = self
            .navigation_metadata(index)
            .and_then(|e| e.group.as_ref());
        let running = session.navigation_activity.running;
        let awaiting = session.navigation_activity.awaiting_confirmation;
        let group: SharedString = format!("session-row-{}", session.navigation_id).into();
        let mut status_line = row().gap(px(6.)).overflow_hidden();
        let mut detail = Vec::new();
        if running {
            status_line = status_line.child(status("运行中", p.positive));
            detail.push("运行中".to_owned());
        }
        if awaiting {
            status_line = status_line.child(status("待确认", p.warning));
            detail.push("待确认".to_owned());
        }
        if unread > 0 {
            status_line = status_line.child(status(format!("{} 未读", unread.min(99)), p.accent));
            detail.push(if session.is_personal() {
                "有未读消息".to_owned()
            } else {
                format!("{unread} 条 Watch 未读")
            });
        }
        if let Some(category) = category {
            status_line = status_line.child(
                div()
                    .truncate()
                    .text_size(px(10.))
                    .line_height(px(13.))
                    .text_color(rgb(p.muted))
                    .child(category.clone()),
            );
            detail.push(category.clone());
        }
        let label = if detail.is_empty() {
            name.clone()
        } else {
            format!("{name} · {}", detail.join(" · "))
        };
        let menu = self.session_menu(index, pinned, archived, groups, cx);
        let trigger = button(p, ("session-more", index), false)
            .size(px(25.))
            .px_0()
            .role(Role::Button)
            .aria_label(format!("{name}的操作"))
            .tab_index(0)
            .focus_ring(cx)
            .when(!current, |button| {
                button
                    .opacity(0.)
                    .group_hover(group.clone(), |s| s.opacity(1.))
                    .focus(|s| s.opacity(1.))
            })
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .on_mouse_down(MouseButton::Right, |_, window, _| window.prevent_default())
            .child(icon(IconName::Ellipsis, p.muted));
        let dots = menu_under(
            ("session-actions", index).into(),
            &menu,
            move |toggle| {
                trigger
                    .on_click(move |event, window, cx| toggle(event, window, cx))
                    .into_any_element()
            },
            window,
            cx,
        );
        ContextMenu::new(("session-context", index), menu)
            .flex_shrink_0()
            .child(
                row()
                    .id(("session-row", index))
                    .group(group)
                    .h(px(40.))
                    .pr(px(4.))
                    .gap(px(1.))
                    .rounded(px(8.))
                    .border_1()
                    .border_color(transparent_black())
                    .when(current, |r| {
                        r.bg(rgb(p.surface)).border_color(rgb(p.border))
                    })
                    .when(cursor, |r| {
                        r.bg(rgb(p.accent_fill)).border_color(rgb(p.focus))
                    })
                    .when(!current && !cursor, |r| r.hover(|s| s.bg(rgb(p.hover))))
                    .child(
                        (if self.personal == Some(index) {
                            button(p, "personal-session", false)
                                .justify_start()
                                .pr_0()
                                .text_color(rgb(p.text))
                        } else {
                            window_button_probe!(row(), format!("session-open-{index}"))
                                .id(("session-open", index))
                        })
                        .min_w_0()
                        .flex_1()
                        .h_full()
                        .gap(px(8.))
                        .pl(px(8.))
                        .role(Role::ListItem)
                        .aria_label(label.clone())
                        .aria_selected(current)
                        .tab_index(0)
                        .focus_ring(cx)
                        .cursor_pointer()
                        .tooltip(Tooltip::text(label))
                        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                        // The context menu restores the focus it sees when it opens.
                        .on_mouse_down(MouseButton::Right, |_, window, _| window.prevent_default())
                        .on_click(cx.listener(move |app, _, window, cx| {
                            app.open_navigation_session(index, window, cx)
                        }))
                        .when(session.is_personal(), |r| r.child(raven(p, 16.)))
                        .when(!session.is_personal(), |r| {
                            r.child(icon(
                                if pinned {
                                    IconName::Pin
                                } else {
                                    IconName::MessageSquare
                                },
                                if current || pinned { p.accent } else { p.muted },
                            ))
                        })
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .flex()
                                .flex_col()
                                .child(
                                    div()
                                        .truncate()
                                        .text_size(px(13.))
                                        .line_height(px(17.))
                                        .when(current || unread > 0, |name| {
                                            name.font_weight(FontWeight::SEMIBOLD)
                                        })
                                        .child(name),
                                )
                                .when(!detail.is_empty(), |text| text.child(status_line)),
                        ),
                    )
                    .when(favorite, |r| {
                        r.child(div().text_color(rgb(p.warning)).child("★"))
                    })
                    .child(dots),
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
        let mut menu = Menu::new();
        if !personal {
            menu = menu.item(
                MenuItem::new(if pinned {
                    "取消置顶   ⇧⌘P"
                } else {
                    "置顶   ⇧⌘P"
                })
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
            MenuItem::new("在本机重命名   ⇧⌘R")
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
                MenuItem::new(if starred {
                    "取消收藏   ⌘D"
                } else {
                    "收藏   ⌘D"
                })
                .on_click(move |_, cx| {
                    let _ = favorite.update(cx, |app, cx| app.toggle_favorite(index, cx));
                }),
            )
            .item(MenuItem::submenu(
                "移动到分组",
                self.session_group_menu(index, groups, cx),
            ))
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
        let p = Palette::get(cx);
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
                        .p(px(18.))
                        .flex()
                        .flex_col()
                        .gap(px(12.))
                        .rounded(px(14.))
                        .bg(rgb(p.surface))
                        .border_1()
                        .border_color(rgb(p.border))
                        .shadow_lg()
                        .child(
                            div()
                                .text_size(px(15.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(title),
                        )
                        .child(Input::new(&self.navigation.rename_field))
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
                                .gap(px(6.))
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
        if self.navigation.searching && !self.workspace.sidebar_visible() {
            let picker = div()
                .id("compact-session-picker")
                .absolute()
                .left(px(88.))
                .top(px(54.))
                .w(px(320.))
                .h(px(340.))
                .max_h(relative(0.75))
                .p(px(8.))
                .flex()
                .flex_col()
                .occlude()
                .rounded(px(12.))
                .border_1()
                .border_color(rgb(p.border))
                .bg(rgb(p.sidebar))
                .shadow_lg()
                .child(self.navigation_contents(window, cx));
            let backdrop = div()
                .id("compact-session-backdrop")
                .absolute()
                .inset_0()
                .size_full()
                .child(
                    div()
                        .id("dismiss-compact-picker")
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
        None
    }
}
