use super::*;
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
    show_recent: bool,
}

impl SectionHeader<'_> {
    pub(super) fn height(&self) -> Pixels {
        px(if self.show_recent { 53. } else { 29. })
    }

    pub(super) fn recent_key(&self) -> Option<String> {
        self.show_recent.then(|| self.key.clone())
    }
}

#[derive(Clone, Copy)]
pub(super) enum RowDepth {
    Plain,
    Child { last: bool },
}

const RECENT_LIMIT: usize = 5;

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
        self.items.iter().filter_map(|item| match item {
            NavigationItem::Session { index, .. } => Some(*index),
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
        if metadata.is_some_and(|entry| entry.pinned) {
            SectionKind::Pinned
        } else if let Some(name) = metadata.and_then(|entry| entry.group.as_deref()) {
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
        // section inherit the existing pin and activity order.
        let mut section_positions = HashMap::new();
        let mut sections: Vec<(SectionKind<'_>, Vec<usize>)> = Vec::new();
        for index in rows {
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
                if let Some(at) = hidden.iter().position(|&index| index == self.current) {
                    rows.push(hidden.remove(at));
                }
            }
            let more = (!folded && !hidden.is_empty()).then(|| NavigationItem::More {
                key: key.clone(),
                hidden: hidden.len(),
            });
            items.push(NavigationItem::Header(SectionHeader {
                kind,
                key,
                folded,
                count,
                show_recent: !folded && expanded && count > RECENT_LIMIT,
                hidden,
            }));
            let len = rows.len();
            items.extend(rows.into_iter().enumerate().map(|(position, index)| {
                NavigationItem::Session {
                    index,
                    depth: RowDepth::Child {
                        last: position + 1 == len,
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
        button(Palette::get(cx), id, false)
            .h(px(24.))
            .ml(px(19.))
            .pl(px(7.))
            .rounded(px(6.))
            .justify_start()
            .text_size(px(12.5))
            .line_height(px(17.5))
            .focus_ring(cx)
            .aria_expanded(expanded)
            .aria_label(label.clone())
            .child(label)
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
            }))
    }

    pub(super) fn navigation_section_header(
        &self,
        header: SectionHeader<'_>,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let p = Palette::get(cx);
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
        let mark = match kind {
            SectionKind::Pinned => IconName::Pin,
            SectionKind::Group(_) if folded => IconName::Folder,
            SectionKind::Group(_) => IconName::FolderOpen,
            SectionKind::Ungrouped => IconName::Inbox,
        };
        button(
            p,
            // GPUI keeps the visible tooltip alive by element identity during a drop.
            SharedString::from(format!("session-section-{key}-{label}")),
            false,
        )
        .w_full()
        .min_w_0()
        .h(px(26.))
        .mt(px(3.))
        .pl(px(5.))
        .pr(px(7.))
        .gap(px(5.))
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
            let highlight = target.clone();
            button
                .drag_over::<rows::SessionDrag>(move |s, drag, _, _| {
                    if drag.group == highlight {
                        s
                    } else {
                        s.bg(rgb(p.accent_fill)).text_color(rgb(p.accent))
                    }
                })
                .on_drop(cx.listener(move |app, drag: &rows::SessionDrag, _, cx| {
                    let Some(index) = app.sessions.iter().position(|s| s.navigation_id == drag.id)
                    else {
                        return;
                    };
                    if !app.sessions[index].is_personal()
                        && !app.is_navigation_revoked(index)
                        && !app.is_session_archived(index)
                        && app
                            .navigation_metadata(index)
                            .and_then(|entry| entry.group.as_ref())
                            != target.as_ref()
                    {
                        app.move_session_to_group(index, target.clone(), cx);
                    }
                }))
        })
        .tooltip(Tooltip::text(label))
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
        .child(small_icon(
            if folded {
                IconName::ChevronRight
            } else {
                IconName::ChevronDown
            },
            p.muted,
        ))
        .child(small_icon(mark, p.muted))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_size(px(13.))
                .line_height(px(18.2))
                .font_weight(FontWeight::NORMAL)
                .text_color(rgb(p.text))
                .when(kind == SectionKind::Pinned, |label| {
                    label
                        .text_size(px(11.))
                        .line_height(px(15.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(rgb(p.muted))
                })
                .child(name),
        )
        .child(status.marks(p, true))
        .child(
            auxiliary_text(p.muted)
                .text_size(px(10.))
                .line_height(px(14.3))
                .font_weight(FontWeight::MEDIUM)
                .flex_shrink_0()
                .child(count.to_string()),
        )
    }
}
