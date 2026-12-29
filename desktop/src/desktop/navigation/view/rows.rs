use super::sections::{GROUP_CHILD_INSET, RowDepth};
use super::*;
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use std::{cell::Cell, rc::Rc};

pub(super) struct SessionDrag {
    pub(super) id: String,
    pub(super) over_drop_target: Rc<Cell<bool>>,
}

fn session_title(title: String, current: bool, p: &Palette) -> Div {
    div()
        .truncate()
        .text_size(px(12.5))
        .line_height(px(16.25))
        .text_color(rgb(if current { p.text } else { p.prose }))
        .font_weight(if current {
            FontWeight::MEDIUM
        } else {
            FontWeight::NORMAL
        })
        .child(title)
}

fn session_grip(p: &Palette) -> Div {
    div()
        .flex_shrink_0()
        .child(small_icon(IconName::GripVertical, p.muted))
}

fn session_label_row(pinned_shortcut: bool) -> Div {
    row()
        .gap(px(5.))
        .pl(px(if pinned_shortcut { 4. } else { 9. }))
}

struct DragLabel {
    title: String,
    first_move: Point<Pixels>,
    width: Pixels,
    current: bool,
    pinned_shortcut: bool,
    status: RowStatus,
    over_drop_target: Rc<Cell<bool>>,
}

impl Render for DragLabel {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = sidebar_palette(cx);
        let label = div().child(
            session_label_row(self.pinned_shortcut)
                .relative()
                .left(self.first_move.x)
                .top(self.first_move.y)
                .opacity(0.75)
                .w(self.width)
                .h(px(28.))
                .rounded(px(6.))
                .when(self.current, |r| r.bg(rgb(p.selection)))
                .when(!self.pinned_shortcut, |r| r.child(session_grip(p)))
                .child(div().min_w_0().flex_1().child(session_title(
                    self.title.clone(),
                    self.current,
                    p,
                )))
                .child(self.status.marks(p, false)),
        );
        // GPUI lays out the drag view before painting the sidebar, then paints it on top.
        // Read the header's drag-over result in paint, once it is known for this frame.
        self.over_drop_target.set(false);
        let over_drop_target = self.over_drop_target.clone();
        canvas(
            move |bounds, window, cx| {
                let mut label = label.into_any_element();
                label.prepaint_as_root(bounds.origin, AvailableSpace::min_size(), window, cx);
                label
            },
            move |_, mut label, window, cx| {
                if !over_drop_target.get() {
                    label.paint(window, cx);
                }
            },
        )
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct RowStatus {
    pub(super) running: bool,
    draft: bool,
    pub(super) unread: usize,
    pub(super) awaiting: bool,
    favorite: bool,
    error: bool,
}

impl RowStatus {
    pub(super) fn merge(&mut self, other: Self) {
        self.running |= other.running;
        self.draft |= other.draft;
        self.unread = self.unread.saturating_add(other.unread);
        self.awaiting |= other.awaiting;
        self.favorite |= other.favorite;
        self.error |= other.error;
    }

    pub(super) fn append_labels(&self, label: &mut String) {
        for (present, detail) in [
            (self.running, "运行中"),
            (self.draft, "有草稿"),
            (self.awaiting, "待确认"),
            (self.favorite, "已收藏"),
            (self.error, "会话出错"),
        ] {
            if present {
                label.push_str(" · ");
                label.push_str(detail);
            }
        }
        if self.unread > 0 {
            label.push_str(&format!(" · {} 条未读", self.unread));
        }
    }

    pub(super) fn marks(&self, p: &Palette, collapsed: bool) -> Div {
        row()
            .flex_shrink_0()
            .gap(px(4.))
            .when(self.favorite, |r| {
                r.child(small_icon(IconName::Star, p.warning))
            })
            .when(self.draft, |r| {
                r.child(small_icon(IconName::Pencil, p.muted))
            })
            .when(self.running, |r| {
                r.child(small_icon(IconName::Clock, p.positive))
            })
            .when(self.awaiting, |r| {
                r.child(small_icon(IconName::TriangleAlert, p.warning))
            })
            .when(self.error, |r| {
                r.child(small_icon(IconName::CircleAlert, p.negative))
            })
            .when(self.unread > 0, |r| {
                let count = match self.unread {
                    1 if collapsed => String::new(),
                    1..=99 => self.unread.to_string(),
                    _ => "99+".to_owned(),
                };
                r.child(
                    tabular(status(count, p.accent))
                        .text_size(px(11.))
                        .line_height(px(15.5)),
                )
            })
    }
}

impl Desktop {
    pub(super) fn navigation_row_status(&self, index: usize, cx: &App) -> RowStatus {
        let session = &self.sessions[index];
        let stored = session.continuity.draft();
        RowStatus {
            running: session.navigation_activity.running,
            draft: !session.field.read(cx).text().trim().is_empty()
                || stored.is_some_and(|draft| {
                    !draft.data.draft.text.trim().is_empty()
                        || draft.data.draft.discussion.is_some()
                }),
            unread: self.get_navigation_unread_count(index),
            awaiting: session.navigation_activity.awaiting_confirmation,
            favorite: self
                .navigation_metadata(index)
                .is_some_and(|entry| entry.favorite),
            error: session.error.is_some()
                || session.history_error.is_some()
                || session.market_error.is_some()
                || matches!(session.continuity, continuity::Continuity::Unavailable(_))
                || stored.is_some_and(|draft| {
                    draft.saving_error.is_some()
                        || !draft.send_errors.is_empty()
                        || draft
                            .data
                            .pending
                            .iter()
                            .any(|send| send.rejection.is_some())
                }),
        }
    }

    pub(super) fn navigation_age(&self, index: usize, now: i64) -> Option<String> {
        let session = &self.sessions[index];
        let metadata = self.navigation_metadata(index);
        let activity = session
            .navigation_activity
            .latest_activity_ms
            .max(session.watch.latest_activity_ms())
            .max(metadata.and_then(|entry| entry.latest_activity_ms));
        activity.map(|then| format_navigation_age(now, then))
    }

    pub(super) fn navigation_row(
        &self,
        index: usize,
        depth: RowDepth,
        groups: &std::collections::BTreeSet<String>,
        now: i64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let p = sidebar_palette(cx);
        let metadata = self.navigation_metadata(index);
        let pinned = metadata.is_some_and(|entry| entry.pinned);
        let archived = self.is_session_archived(index);
        let current = self.current == index;
        let cursor = !self.navigation.searching && self.navigation.cursor == Some(index);
        let name = self.navigation_title(index).to_owned();
        let state = self.navigation_row_status(index, cx);
        let age = self.navigation_age(index, now);
        let mut label = name.clone();
        state.append_labels(&mut label);
        if pinned {
            label.push_str(" · 已置顶");
        }
        let category = metadata.and_then(|entry| entry.group.as_ref());
        if let Some(category) = category {
            label.push_str(" · ");
            label.push_str(category);
        }
        if let Some(age) = &age {
            label.push_str(" · 活动于");
            label.push_str(age);
        }

        let pin_row = matches!(depth, RowDepth::Pinned { .. });
        // The pinned shortcut and its project row have independent focus and menus.
        let slot = if pin_row { !index } else { index };
        let group = SharedString::from(format!(
            "session-row-{pin_row}-{}",
            self.sessions[index].navigation_id
        ));
        let row_focus = window.use_keyed_state(("session-row-focus", slot), cx, |_, cx| {
            cx.focus_handle().tab_stop(true)
        });
        let more_focus = window.use_keyed_state(("session-more-focus", slot), cx, |_, cx| {
            cx.focus_handle().tab_stop(true)
        });
        let reveal_actions = cursor
            || row_focus.read(cx).is_focused(window)
            || more_focus.read(cx).is_focused(window);
        let menu = self.session_menu(index, pinned, archived, groups, cx);
        let trigger = button(p, ("session-more", slot), false)
            .size(px(18.))
            .px_0()
            .rounded(px(5.))
            .track_focus(more_focus.read(cx))
            .aria_label(format!("{name}的操作"))
            .focus_ring(cx)
            .desktop_tip(Tooltip::text("更多操作"))
            .when(!reveal_actions, |b| {
                b.opacity(0.)
                    .group_hover(group.clone(), |s| s.opacity(1.))
                    .focus(|s| s.opacity(1.))
            })
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .on_mouse_down(MouseButton::Right, |_, window, _| window.prevent_default())
            .child(small_icon(IconName::EllipsisVertical, p.muted));
        let dots = menu_under(
            ("session-actions", slot).into(),
            &menu,
            move |toggle| {
                trigger
                    .on_click(move |event, window, cx| toggle(event, window, cx))
                    .into_any_element()
            },
            window,
            cx,
        );
        let detail = if reveal_actions || state.running {
            None
        } else if pin_row {
            category.cloned()
        } else {
            age
        };
        let tail = row()
            .relative()
            .flex_shrink_0()
            .min_w(px(18.))
            .h(px(18.))
            .justify_end()
            .when_some(detail, |r, age| {
                r.child(
                    auxiliary_text(p.muted)
                        .max_w(px(90.))
                        .truncate()
                        .child(age)
                        .id(("session-time", slot))
                        .group_hover(group.clone(), |s| s.opacity(0.)),
                )
            })
            .child(div().absolute().right_0().top_0().child(dots));
        let show_category = category.filter(|_| matches!(depth, RowDepth::Plain));
        let open = window_button_probe!(
            session_label_row(pin_row),
            if pin_row {
                format!("pinned-open-{index}")
            } else {
                format!("session-open-{index}")
            }
        )
        .id(("session-open", slot));
        let body = row()
            .id(("session-row", slot))
            .group(group.clone())
            .h(px(if show_category.is_some() { 36. } else { 28. }))
            .pr(px(8.))
            .gap(px(4.))
            .rounded(px(6.))
            .when(current, |r| r.bg(rgb(p.selection)))
            .when(cursor && !current, |r| {
                r.bg(rgb(p.accent_fill))
                    .border_1()
                    .border_color(rgb(p.focus))
            })
            .when(!current && !cursor, |r| r.hover(|s| s.bg(rgb(p.hover))))
            .when(pin_row, |r| {
                r.pl(px(8.)).child(
                    button(p, ("session-unpin", index), false)
                        .px_0()
                        .w(px(12.))
                        .h(px(18.))
                        .aria_label("取消置顶")
                        .desktop_tip(Tooltip::text("取消置顶"))
                        .on_click(cx.listener(move |app, _, _, cx| app.toggle_pin(index, cx)))
                        .child(small_icon(IconName::Pin, p.muted)),
                )
            })
            .child(
                open.min_w_0()
                    .flex_1()
                    .h_full()
                    .track_focus(row_focus.read(cx))
                    .rounded(px(6.))
                    .role(Role::ListItem)
                    .aria_label(label.clone())
                    .aria_selected(current)
                    .tab_index(0)
                    .focus_visible(move |s| {
                        s.shadow(vec![
                            BoxShadow::new(px(0.), px(0.), rgb(p.focus).into())
                                .spread_radius(px(1.)),
                        ])
                    })
                    .cursor_pointer()
                    .desktop_tip(Tooltip::text(label))
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_mouse_down(MouseButton::Right, |_, window, _| window.prevent_default())
                    .on_click(cx.listener(move |app, _, window, cx| {
                        app.open_navigation_session(index, window, cx)
                    }))
                    .when(!matches!(depth, RowDepth::Plain) && !archived, |r| {
                        let drag = SessionDrag {
                            id: self.sessions[index].navigation_id.clone(),
                            over_drop_target: Rc::default(),
                        };
                        let title = name.clone();
                        // GPUI anchors the drag to the first move past the threshold.
                        // Preserve the actual grab point even across a row repaint.
                        let grab = window.use_keyed_state(("session-grab", slot), cx, |_, _| {
                            Cell::new(Point::<Pixels>::default())
                        });
                        let start = grab.clone();
                        let width = Rc::new(Cell::new(px(0.)));
                        let measured = width.clone();
                        r.child(
                            canvas(
                                move |bounds, _, _| measured.set(bounds.size.width),
                                |_, _, _, _| {},
                            )
                            .absolute()
                            .inset_0(),
                        )
                        .on_mouse_down(MouseButton::Left, move |event, _, cx| {
                            start.read(cx).set(event.position);
                        })
                        .on_drag(drag, move |drag, _, window, cx| {
                            let first_move = window.mouse_position() - grab.read(cx).get();
                            cx.new(|_| DragLabel {
                                title: title.clone(),
                                first_move,
                                width: width.get(),
                                current,
                                pinned_shortcut: pin_row,
                                status: state,
                                over_drop_target: drag.over_drop_target.clone(),
                            })
                        })
                    })
                    .when(matches!(depth, RowDepth::Child { .. }) && !archived, |r| {
                        r.child(session_grip(p))
                    })
                    .when(pinned && matches!(depth, RowDepth::Plain), |r| {
                        r.child(small_icon(IconName::Pin, p.muted))
                    })
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .child(
                                session_title(name, current, p)
                                    .id(("session-title", slot))
                                    .group_hover(group, |s| s.text_color(rgb(p.text))),
                            )
                            .when_some(show_category, |d, category| {
                                d.child(auxiliary_text(p.muted).truncate().child(category.clone()))
                            }),
                    )
                    .child(state.marks(p, false)),
            )
            .child(tail);
        let section_end = matches!(
            depth,
            RowDepth::Pinned { last: true } | RowDepth::Child { last: true }
        );
        div()
            .flex_shrink_0()
            .pb(px(if section_end { 7. } else { 1. }))
            .when(matches!(depth, RowDepth::Child { .. }), |r| {
                r.pl(GROUP_CHILD_INSET)
            })
            .child(ContextMenu::new(("session-context", slot), menu).child(body))
    }
}

fn format_navigation_age(now: i64, activity: i64) -> String {
    let minutes = now.saturating_sub(activity) / 60_000;
    match minutes {
        ..=59 => format!("{}m", minutes.max(1)),
        60..=1_439 => format!("{}h", minutes / 60),
        1_440..=10_079 => format!("{}d", minutes / 1_440),
        10_080..=43_199 => format!("{}w", minutes / 10_080),
        43_200..=525_599 => format!("{}mo", minutes / 43_200),
        _ => format!("{}y", minutes / 525_600),
    }
}
