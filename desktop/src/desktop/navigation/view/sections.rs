use super::*;
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use std::collections::HashMap;

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
enum SectionKind<'a> {
    Pinned,
    Group(&'a str),
    Ungrouped,
}

impl<'a> SectionKind<'a> {
    fn label(self) -> &'a str {
        match self {
            Self::Pinned => "置顶",
            Self::Group(name) => name,
            Self::Ungrouped => "未分组",
        }
    }

    fn collapse_key(self) -> String {
        match self {
            Self::Pinned => "pinned".to_owned(),
            Self::Group(name) => format!("group:{name}"),
            Self::Ungrouped => "ungrouped".to_owned(),
        }
    }
}

pub(super) struct SectionHeader<'a> {
    kind: SectionKind<'a>,
    key: String,
    folded: bool,
    count: usize,
    hidden: Vec<usize>,
}

impl SectionHeader<'_> {
    pub(super) fn height(&self) -> Pixels {
        px(if self.kind == SectionKind::Pinned {
            23.
        } else {
            32.
        })
    }
}

#[derive(Clone, Copy)]
pub(super) enum RowDepth {
    Plain,
    Pinned { last: bool },
    Child { last: bool },
}

const RECENT_LIMIT: usize = 5;
pub(super) const GROUP_CHILD_INSET: Pixels = px(19.5);

pub(super) enum NavigationItem<'a> {
    Personal(usize),
    Header(SectionHeader<'a>),
    More { key: String, hidden: usize },
    Session { index: usize, depth: RowDepth },
}

pub(in crate::desktop::navigation) struct NavigationSections<'a> {
    pub(super) items: Vec<NavigationItem<'a>>,
}

impl NavigationSections<'_> {
    // Keep one direct scroll child per item so search, history and row bounds
    // continue to use the same indices while a header floats above the list.
    pub(in crate::desktop::navigation) fn sticky_header(
        &self,
        scroll: &ScrollHandle,
    ) -> Option<(usize, Pixels, Pixels)> {
        let top = scroll.bounds().top() - scroll.offset().y;
        let mut pinned: Option<(usize, Pixels)> = None;
        for (i, item) in self.items.iter().enumerate() {
            let NavigationItem::Header(header) = item else {
                continue;
            };
            let Some(bounds) = scroll.bounds_for_item(i) else {
                break;
            };
            let y = bounds.top() - top;
            if y >= px(0.) {
                return pinned.map(|(index, height)| (index, (y - height).min(px(0.)), height));
            }
            pinned = Some((i, header.height()));
        }
        pinned.map(|(index, height)| (index, px(0.), height))
    }

    pub(in crate::desktop::navigation) fn reveal_row(&self, row: usize, scroll: &ScrollHandle) {
        let inset = self.items[..row]
            .iter()
            .rev()
            .find_map(|item| match item {
                NavigationItem::Header(header) => Some(header.height()),
                _ => None,
            })
            .unwrap_or_default();
        if let Some(bounds) = scroll.bounds_for_item(row)
            && bounds.top() + scroll.offset().y < scroll.bounds().top() + inset
        {
            let y = scroll.bounds().top() + inset - bounds.top();
            scroll.set_offset(point(px(0.), y.min(px(0.))));
        }
        scroll.scroll_to_item(row);
    }

    pub(in crate::desktop::navigation) fn visible_sessions(
        &self,
    ) -> impl Iterator<Item = usize> + '_ {
        let mut seen = std::collections::HashSet::new();
        self.items.iter().filter_map(move |item| match item {
            NavigationItem::Session { index, .. } => seen.insert(*index).then_some(*index),
            NavigationItem::Personal(_)
            | NavigationItem::Header(_)
            | NavigationItem::More { .. } => None,
        })
    }

    pub(in crate::desktop::navigation) fn scroll_item(&self, index: usize) -> Option<usize> {
        self.items.iter().position(|item| {
            matches!(item, NavigationItem::Personal(row) | NavigationItem::Session { index: row, .. } if *row == index)
        })
    }
}

impl Desktop {
    fn navigation_section(&self, index: usize) -> SectionKind<'_> {
        let metadata = self.navigation_metadata(index);
        if let Some(name) = metadata.and_then(|entry| entry.group.as_deref()) {
            SectionKind::Group(name)
        } else {
            SectionKind::Ungrouped
        }
    }

    pub(in crate::desktop::navigation) fn build_navigation_sections(
        &self,
        picker: bool,
        cx: &App,
    ) -> NavigationSections<'_> {
        let rows = self.matching_navigation_sessions(picker, cx);
        if !self.uses_grouped_sidebar(picker) {
            return NavigationSections {
                items: rows
                    .into_iter()
                    .map(|index| NavigationItem::Session {
                        index,
                        depth: RowDepth::Plain,
                    })
                    .collect(),
            };
        }

        // A section inherits the position of its first row. Rows within each
        // section follow activity independently of pinned shortcuts.
        let mut section_positions = HashMap::new();
        let mut sections: Vec<(SectionKind<'_>, Vec<usize>)> = Vec::new();
        let pins: Vec<_> = rows
            .iter()
            .copied()
            .filter(|&i| self.navigation_metadata(i).is_some_and(|m| m.pinned))
            .collect();
        if !pins.is_empty() {
            sections.push((SectionKind::Pinned, pins));
        }
        // Pinning adds a shortcut. It should not pull the whole project
        // ahead of more recently active groups or displace their latest five.
        let mut project_rows = rows;
        project_rows.sort_by_key(|&index| {
            let session = &self.sessions[index];
            let activity = session
                .navigation_activity
                .latest_activity_ms
                .max(session.watch.latest_activity_ms())
                .max(
                    self.navigation_metadata(index)
                        .and_then(|entry| entry.latest_activity_ms),
                );
            (std::cmp::Reverse(activity), session.remote.is_none(), index)
        });
        for index in project_rows {
            let kind = self.navigation_section(index);
            let position = *section_positions.entry(kind).or_insert_with(|| {
                sections.push((kind, Vec::new()));
                sections.len() - 1
            });
            sections[position].1.push(index);
        }

        let mut items = Vec::new();
        if let Some(index) = self.personal.filter(|&i| !self.is_navigation_revoked(i)) {
            items.push(NavigationItem::Personal(index));
        }
        for (kind, mut rows) in sections {
            let key = kind.collapse_key();
            let folded = self.navigation.data.collapsed.contains(&key);
            let count = rows.len();
            let expanded = self.navigation.expanded_sections.contains(&key);
            let limit = if folded {
                0
            } else if kind == SectionKind::Pinned || expanded {
                count
            } else {
                RECENT_LIMIT
            };
            let mut hidden = Vec::new();
            if count > limit {
                hidden = rows.split_off(limit);
                if kind != SectionKind::Pinned
                    && let Some(at) = hidden.iter().position(|&index| index == self.current)
                {
                    rows.push(hidden.remove(at));
                }
            }
            let more = (!folded
                && kind != SectionKind::Pinned
                && (!hidden.is_empty() || (expanded && count > RECENT_LIMIT)))
                .then(|| NavigationItem::More {
                    key: key.clone(),
                    hidden: hidden.len(),
                });
            items.push(NavigationItem::Header(SectionHeader {
                kind,
                key,
                folded,
                count,
                hidden,
            }));
            let len = rows.len();
            items.extend(rows.into_iter().enumerate().map(|(position, index)| {
                NavigationItem::Session {
                    index,
                    depth: if kind == SectionKind::Pinned {
                        RowDepth::Pinned {
                            last: position + 1 == len,
                        }
                    } else {
                        RowDepth::Child {
                            last: position + 1 == len && more.is_none(),
                        }
                    },
                }
            }));
            items.extend(more);
        }
        NavigationSections { items }
    }

    pub(super) fn navigation_more_button(
        &self,
        key: String,
        hidden: usize,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let expanded = hidden == 0;
        let label = if expanded {
            "只显示最近会话".to_owned()
        } else {
            format!("再显示 {hidden} 条")
        };
        let id = SharedString::from(format!("session-more-{key}"));
        let p = sidebar_palette(cx);
        let control = button(p, id, false)
            .h(px(24.))
            .w_full()
            .pl(px(9.))
            .rounded(px(6.))
            .justify_start()
            .text_size(px(11.))
            .font_weight(FontWeight::NORMAL)
            .line_height(px(15.73))
            .focus_ring(cx)
            .aria_expanded(expanded)
            .aria_label(label.clone())
            .child(
                small_icon(
                    if expanded {
                        IconName::ChevronRight
                    } else {
                        IconName::ChevronDown
                    },
                    p.muted,
                )
                .scale(0.75),
            )
            .child(div().min_w_0().truncate().child(label))
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .on_click(cx.listener(move |app, _, _, cx| {
                if expanded {
                    app.navigation.expanded_sections.remove(&key);
                } else {
                    app.navigation.expanded_sections.insert(key.clone());
                }
                if !app.sessions[app.current].is_personal()
                    && app.navigation_section(app.current).collapse_key() == key
                {
                    app.navigation.reveal_current.set(true);
                }
                cx.notify();
            }));
        div()
            .flex_shrink_0()
            .pl(GROUP_CHILD_INSET)
            .pb(px(6.))
            .child(control)
    }

    fn get_session_index_for_group_drop(
        &self,
        drag: &rows::SessionDrag,
        target: Option<&str>,
    ) -> Option<usize> {
        let index = self
            .sessions
            .iter()
            .position(|s| s.navigation_id == drag.id)?;
        (!self.sessions[index].is_personal()
            && !self.is_navigation_revoked(index)
            && !self.is_session_archived(index)
            && self
                .navigation_metadata(index)
                .and_then(|entry| entry.group.as_deref())
                != target)
            .then_some(index)
    }

    pub(super) fn navigation_section_header(
        &self,
        header: SectionHeader<'_>,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let p = sidebar_palette(cx);
        let SectionHeader {
            kind,
            key,
            folded,
            count,
            hidden,
            ..
        } = header;
        let name = kind.label().to_owned();
        let hidden_count = hidden.len();
        let mut status = super::rows::RowStatus::default();
        for index in hidden {
            status.merge(self.navigation_row_status(index, cx));
        }
        let mut label = format!("{name} · {count} 个会话");
        if hidden_count > 0 {
            label.push_str(&format!(" · 折叠 {hidden_count} 个"));
        }
        status.append_labels(&mut label);
        let pinned = kind == SectionKind::Pinned;
        let group = SharedString::from(format!("section-hover-{key}"));
        let create_in = match kind {
            SectionKind::Group(name) => Some(name.to_owned()),
            _ => None,
        };
        let new_id = SharedString::from(format!("new-session-{key}"));
        let new_hover = group.clone();
        button(
            p,
            // GPUI keeps the visible tooltip alive by element identity during a drop.
            SharedString::from(format!("session-section-{key}-{label}")),
            false,
        )
        .w_full()
        .min_w_0()
        .group(group.clone())
        .h(px(if pinned { 22. } else { 30. }))
        .pl(px(if pinned { 8. } else { 6.5 }))
        .pr(px(7.))
        .gap(px(if pinned { 4. } else { 7. }))
        .justify_start()
        .rounded(px(6.))
        .focus_ring(cx)
        .aria_label(label.clone())
        .aria_expanded(!folded)
        .when(kind != SectionKind::Pinned, |button| {
            let target = match kind {
                SectionKind::Group(name) => Some(name.to_owned()),
                _ => None,
            };
            let hover_target = target.clone();
            let desktop = cx.weak_entity();
            button
                .drag_over::<rows::SessionDrag>(move |s, drag, _, cx| {
                    if desktop.upgrade().is_some_and(|desktop| {
                        desktop
                            .read(cx)
                            .get_session_index_for_group_drop(drag, hover_target.as_deref())
                            .is_some()
                    }) {
                        drag.over_drop_target.set(true);
                        s.bg(rgb(p.selection)).text_color(rgb(p.text))
                    } else {
                        s
                    }
                })
                .on_drop(cx.listener(move |app, drag: &rows::SessionDrag, _, cx| {
                    if let Some(index) =
                        app.get_session_index_for_group_drop(drag, target.as_deref())
                    {
                        app.move_session_to_group(index, target.clone(), cx);
                    }
                }))
        })
        .desktop_tip(Tooltip::text(label))
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .on_click(cx.listener(move |app, _, _, cx| {
            app.navigation.update(|data| {
                if folded {
                    data.collapsed.remove(&key);
                } else {
                    data.collapsed.insert(key.clone());
                }
            });
            cx.notify();
        }))
        .when(!pinned, |b| {
            b.child(
                row()
                    .size(px(16.))
                    .flex_shrink_0()
                    .justify_center()
                    .child(small_icon(
                        if kind == SectionKind::Ungrouped {
                            IconName::Inbox
                        } else {
                            IconName::Folder
                        },
                        p.muted,
                    )),
            )
        })
        .child(
            div()
                .min_w_0()
                .truncate()
                .text_size(px(if pinned { 11. } else { 12.5 }))
                .line_height(px(if pinned { 15.5 } else { 16.25 }))
                .font_weight(FontWeight::MEDIUM)
                .text_color(rgb(if pinned { p.muted } else { p.prose }))
                .child(name),
        )
        .child(
            row()
                .id("section-chevron")
                .flex_shrink_0()
                .when(!folded, |r| {
                    r.opacity(0.).group_hover(group, |s| s.opacity(1.))
                })
                .child(
                    small_icon(
                        if folded {
                            IconName::ChevronRight
                        } else {
                            IconName::ChevronDown
                        },
                        p.muted,
                    )
                    .scale(0.75),
                ),
        )
        .child(div().flex_1())
        .child(status.marks(p, true))
        .child(auxiliary_text(p.muted).child(count.to_string()))
        .when(!pinned && self.can_create_session(), |row| {
            let hint = self
                .session_creation_status()
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    create_in.as_ref().map_or_else(
                        || "新建会话".to_owned(),
                        |name| format!("在「{name}」中新建会话"),
                    )
                });
            row.child(
                button(p, new_id, false)
                    .size(px(18.))
                    .px_0()
                    .rounded(px(5.))
                    .opacity(0.)
                    .group_hover(new_hover, |s| s.opacity(1.))
                    .focus(|s| s.opacity(1.))
                    .aria_label(hint.clone())
                    .desktop_tip(Tooltip::text(hint))
                    .on_mouse_down(MouseButton::Left, |_, w, cx| {
                        w.prevent_default();
                        cx.stop_propagation();
                    })
                    .on_click(cx.listener(move |app, _, w, cx| {
                        cx.stop_propagation();
                        app.create_session_in_group(create_in.clone(), w, cx);
                    }))
                    .child(small_icon(IconName::Plus, p.muted).scale(0.9)),
            )
        })
    }
}
