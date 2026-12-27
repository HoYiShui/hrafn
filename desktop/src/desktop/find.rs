use super::{
    conversation::Conversation,
    layout::{button, row},
    markdown_view::FindMarks,
    *,
};
use ely_core::forms::{Cancel, Enter, Newline};
use gpui::prelude::FluentBuilder;
use std::{cell::Cell, ops::Range, rc::Rc};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Part {
    Question,
    Reply,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Hit {
    id: Uuid,
    part: Part,
    bytes: Range<usize>,
}

pub(super) struct ConversationFind {
    pub field: Entity<TextInput>,
    pub open: bool,
    pub resume_focus: bool,
    previous_focus: Option<FocusHandle>,
    show_questions: bool,
    question: Option<Uuid>,
    query: String,
    revision: u64,
    hits: Vec<Hit>,
    ranges: HashMap<(Uuid, Part), Vec<Range<usize>>>,
    active: Option<usize>,
    reveal: Option<Rc<Cell<bool>>>,
}

impl ConversationFind {
    pub fn new(index: usize, window: &mut Window, cx: &mut Context<Desktop>) -> Self {
        let field = cx.new(|cx| TextInput::new(window, cx).placeholder("查找本会话"));
        cx.subscribe(&field, move |app, _, _: &InputEvent, cx| {
            if app.current == index && app.sessions[index].find.open {
                app.update_find(true, cx);
            }
        })
        .detach();
        Self {
            field,
            open: false,
            resume_focus: false,
            previous_focus: None,
            show_questions: false,
            question: None,
            query: String::new(),
            revision: 0,
            hits: Vec::new(),
            ranges: HashMap::new(),
            active: None,
            reveal: None,
        }
    }

    fn cancel_reveal(&mut self) {
        if let Some(reveal) = self.reveal.take() {
            reveal.set(false);
        }
    }

    pub(super) fn clear_question_target(&mut self, event: Uuid) {
        if self.question == Some(event) {
            self.question = None;
        }
    }

    pub fn revoke_access(&mut self) {
        self.cancel_reveal();
        self.ranges.clear();
        self.hits.clear();
        self.active = None;
        self.question = None;
        self.show_questions = false;
    }

    pub fn marks(&self, id: Uuid, part: Part, row: usize) -> FindMarks {
        if !self.open {
            return FindMarks::default();
        }
        let active = self
            .active
            .and_then(|index| self.hits.get(index))
            .filter(|hit| hit.id == id && hit.part == part);
        FindMarks {
            ranges: self.ranges.get(&(id, part)).cloned().unwrap_or_default(),
            active: active.map(|hit| hit.bytes.clone()),
            reveal: active
                .and(self.reveal.as_ref())
                .map(|reveal| (row, reveal.clone())),
        }
    }

    fn rebuild(&mut self, conversation: &Conversation, query: &str) -> bool {
        let query_changed = self.query != query;
        if !query_changed && self.revision == conversation.content_revision {
            return false;
        }
        let previous = if query_changed {
            None
        } else {
            self.active.and_then(|index| self.hits.get(index)).cloned()
        };
        if query_changed {
            self.cancel_reveal();
        }
        self.query = query.into();
        self.revision = conversation.content_revision;
        self.hits.clear();
        self.ranges.clear();
        let needle = fold(query);
        if !needle.is_empty() {
            for message in &conversation.messages {
                let id = message.id();
                for (part, document) in [
                    (Part::Question, message.question_document()),
                    (Part::Reply, message.reply_document()),
                ] {
                    let Some(document) = document else {
                        continue;
                    };
                    let ranges = match_ranges(&document.text, &needle);
                    if !ranges.is_empty() {
                        self.hits.extend(ranges.iter().cloned().map(|bytes| Hit {
                            id,
                            part,
                            bytes,
                        }));
                        self.ranges.insert((id, part), ranges);
                    }
                }
            }
        }
        self.active = previous.as_ref().and_then(|previous| {
            self.hits
                .iter()
                .position(|hit| hit == previous)
                .or_else(|| {
                    self.hits
                        .iter()
                        .position(|hit| hit.id == previous.id && hit.part == previous.part)
                })
        });
        if previous.is_some() && self.active.is_none() {
            self.cancel_reveal();
        }
        query_changed
    }

    fn reveal_hit(&mut self, index: usize, conversation: &Conversation) {
        let Some(hit) = self.hits.get(index) else {
            return;
        };
        let Some(row) = conversation
            .messages
            .iter()
            .position(|message| message.id() == hit.id)
        else {
            return;
        };
        self.cancel_reveal();
        self.active = Some(index);
        self.question = None;
        self.reveal = Some(Rc::new(Cell::new(true)));
        scroll_to_row(&conversation.scroll, row);
    }
}

fn scroll_to_row(scroll: &ListState, row: usize) {
    scroll.set_follow_mode(FollowMode::Normal);
    scroll.scroll_to(ListOffset {
        item_ix: row,
        offset_in_item: px(0.),
    });
}

fn fold_char(ch: char) -> char {
    match ch {
        '‘' | '’' => '\'',
        '“' | '”' => '"',
        _ => ch,
    }
}

pub(super) fn fold(text: &str) -> String {
    text.chars()
        .map(fold_char)
        .flat_map(char::to_lowercase)
        .collect()
}

fn match_ranges(text: &str, needle: &str) -> Vec<Range<usize>> {
    if text.is_ascii() {
        return text
            .to_ascii_lowercase()
            .match_indices(needle)
            .map(|(start, m)| start..start + m.len())
            .collect();
    }
    let mut folded = String::with_capacity(text.len());
    let mut offsets = Vec::new();
    for (index, ch) in text.char_indices() {
        offsets.push((folded.len(), index));
        folded.extend(fold_char(ch).to_lowercase());
    }
    offsets.push((folded.len(), text.len()));
    let mut result: Vec<Range<usize>> = Vec::new();
    for (start, m) in folded.match_indices(needle) {
        let from = offsets.partition_point(|&(offset, _)| offset <= start) - 1;
        let to = offsets.partition_point(|&(offset, _)| offset < start + m.len());
        let bytes = offsets[from].1..offsets[to].1;
        if result.last().is_none_or(|last| last.end <= bytes.start) {
            result.push(bytes);
        }
    }
    result
}

impl Desktop {
    pub(super) fn update_find(&mut self, jump_on_query: bool, cx: &mut Context<Self>) {
        let index = self.current;
        let session = &mut self.sessions[index];
        if !session.find.open {
            return;
        }
        let query = session.find.field.read(cx).committed().trim().to_owned();
        let changed = session.find.rebuild(&session.conversation, &query);
        if jump_on_query && changed {
            let top_row = session.conversation.scroll.logical_scroll_top().item_ix;
            let closest = session
                .conversation
                .messages
                .iter()
                .skip(top_row)
                .find_map(|message| {
                    session
                        .find
                        .hits
                        .iter()
                        .position(|hit| hit.id == message.id())
                })
                .unwrap_or(0);
            session.find.reveal_hit(closest, &session.conversation);
            self.invalidate_timeline(index, cx);
            cx.notify();
        }
    }

    fn open_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.workspace.is_chart_focused() {
            self.return_to_chat(window, cx);
        }
        if self.workspace.layout(window.viewport_size().width) == Layout::Single(Pane::Chart) {
            self.select_pane(Pane::Chat, cx);
        }
        let find = &mut self.sessions[self.current].find;
        if !find.open {
            find.previous_focus = window.focused(cx);
        }
        find.open = true;
        find.show_questions = false;
        window.focus(&find.field.read(cx).focus().clone(), cx);
        self.update_find(false, cx);
        self.invalidate_timeline(self.current, cx);
        cx.notify();
    }

    fn close_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let session = &mut self.sessions[self.current];
        session.find.open = false;
        session.find.cancel_reveal();
        if session.find.field.read(cx).focus().is_focused(window) {
            let focus = session
                .find
                .previous_focus
                .take()
                .filter(|focus| !focus.is_focused(window));
            let focus = focus.as_ref().unwrap_or(&self.focus);
            window.focus(focus, cx);
        }
        self.invalidate_timeline(self.current, cx);
        cx.notify();
    }

    fn step_find(&mut self, backwards: bool, cx: &mut Context<Self>) {
        self.update_find(false, cx);
        let index = self.current;
        let session = &mut self.sessions[index];
        let count = session.find.hits.len();
        if count == 0 {
            return;
        }
        let next = match (session.find.active, backwards) {
            (None, false) => 0,
            (None | Some(0), true) => count - 1,
            (Some(at), true) => at - 1,
            (Some(at), false) => (at + 1) % count,
        };
        session.find.reveal_hit(next, &session.conversation);
        self.invalidate_timeline(index, cx);
        cx.notify();
    }

    pub(super) fn conversation_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let stroke = &event.keystroke;
        if stroke.key == "escape" && self.sessions[self.current].find.open {
            self.close_find(window, cx);
            cx.stop_propagation();
            return;
        }
        if !stroke.modifiers.secondary(cx) || stroke.modifiers.alt || stroke.modifiers.shift {
            return;
        }
        match stroke.key.as_str() {
            "f" => self.open_find(window, cx),
            "l" if self.workspace.is_composer_visible() => self.focus_composer(window, cx),
            _ => return,
        }
        cx.stop_propagation();
    }

    pub(super) fn focus_composer(&self, window: &mut Window, cx: &mut Context<Self>) {
        let focus = self.sessions[self.current].field.read(cx).focus().clone();
        window.focus(&focus, cx);
    }

    pub(super) fn jump_question(&mut self, id: Uuid, cx: &mut Context<Self>) {
        let session = &mut self.sessions[self.current];
        if let Some(row) = session
            .conversation
            .messages
            .iter()
            .position(|message| message.id() == id)
        {
            session.find.cancel_reveal();
            session.find.active = None;
            session.find.question = Some(id);
            session.find.show_questions = false;
            scroll_to_row(&session.conversation.scroll, row);
            self.invalidate_timeline(self.current, cx);
            cx.notify();
        }
    }

    pub(super) fn is_question_target(&self, index: usize, id: Uuid) -> bool {
        self.sessions[index].find.question == Some(id)
    }

    pub(super) fn conversation_controls(&self, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let session = &self.sessions[self.current];
        let find = &session.find;
        let mut controls = div().w_full().min_w_0().flex_shrink_0();
        let mut toolbar = row().justify_end().gap(px(4.)).flex_wrap();
        if self.source.open.is_some() {
            toolbar = toolbar.child(
                find_button(p, "source-back", "返回 Personal", "返回 Personal")
                    .on_click(cx.listener(|app, _, window, cx| app.back_from_source(window, cx))),
            );
        } else if let Some(notice) = self.source.notice {
            toolbar = toolbar.child(
                div()
                    .text_size(px(12.))
                    .text_color(rgb(p.muted))
                    .child(notice),
            );
        }
        controls = controls.child(if find.open {
            let status = if find.query.is_empty() {
                String::new()
            } else if find.hits.is_empty() {
                "无匹配".into()
            } else {
                format!("{} / {}", find.active.map_or(0, |i| i + 1), find.hits.len())
            };
            row()
                .min_w_0()
                .gap(px(4.))
                .px(px(6.))
                .rounded(px(8.))
                .border_1()
                .border_color(rgb(p.border))
                .bg(rgb(p.surface))
                .child(
                    div()
                        .min_w(px(64.))
                        .flex_1()
                        .child(find.field.clone())
                        .capture_action(cx.listener(|app, _: &Enter, _, cx| {
                            cx.stop_propagation();
                            app.step_find(false, cx);
                        }))
                        .capture_action(cx.listener(|app, _: &Newline, _, cx| {
                            cx.stop_propagation();
                            app.step_find(true, cx);
                        }))
                        .capture_action(cx.listener(|app, _: &Cancel, window, cx| {
                            cx.stop_propagation();
                            app.close_find(window, cx);
                        })),
                )
                .child(
                    div()
                        .text_size(px(11.))
                        .flex_shrink_0()
                        .text_color(rgb(p.muted))
                        .child(status),
                )
                .child(
                    find_button(p, "find-prev", "↑", "上一个匹配")
                        .on_click(cx.listener(|app, _, _, cx| app.step_find(true, cx))),
                )
                .child(
                    find_button(p, "find-next", "↓", "下一个匹配")
                        .on_click(cx.listener(|app, _, _, cx| app.step_find(false, cx))),
                )
                .child(
                    find_button(p, "find-close", "×", "关闭查找")
                        .on_click(cx.listener(|app, _, window, cx| app.close_find(window, cx))),
                )
        } else {
            toolbar
                .child(
                    find_button(p, "question-history", "历史问题", "跳到历史问题")
                        .aria_expanded(find.show_questions)
                        .on_click(cx.listener(|app, _, _, cx| {
                            let find = &mut app.sessions[app.current].find;
                            find.show_questions = !find.show_questions;
                            cx.notify();
                        })),
                )
                .child(
                    find_button(p, "find-open", "查找", "查找本会话 · ⌘F")
                        .on_click(cx.listener(|app, _, window, cx| app.open_find(window, cx))),
                )
        });
        if find.show_questions {
            let mut questions = div()
                .id("question-history-list")
                .mt(px(3.))
                .max_h(px(148.))
                .w_full()
                .min_w_0()
                .overflow_y_scroll()
                .rounded(px(8.))
                .border_1()
                .border_color(rgb(p.border))
                .bg(rgb(p.surface));
            let mut count = 0;
            for message in session.conversation.messages.iter().rev() {
                let label = match (message.text.as_deref(), message.discussion.is_some()) {
                    (Some(text), _) if !text.trim().is_empty() => {
                        text.split_whitespace().collect::<Vec<_>>().join(" ")
                    }
                    (_, true) => "图表标注".into(),
                    _ => continue,
                };
                let id = message.id();
                count += 1;
                questions = questions.child(
                    find_button(
                        p,
                        (
                            ElementId::from("jump-question"),
                            SharedString::from(id.to_string()),
                        ),
                        "",
                        "跳到这条问题",
                    )
                    .w_full()
                    .min_w_0()
                    .justify_start()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_color(rgb(p.text))
                            .child(label),
                    )
                    .on_click(cx.listener(move |app, _, _, cx| app.jump_question(id, cx))),
                );
            }
            if count == 0 {
                questions = questions.child(
                    div()
                        .px(px(8.))
                        .py(px(6.))
                        .text_color(rgb(p.muted))
                        .child("暂无可跳转的问题"),
                );
            }
            controls = controls.child(questions);
        }
        if find.open && !find.query.is_empty() && session.conversation.next_before.is_some() {
            controls = controls.child(
                div()
                    .px(px(6.))
                    .text_size(px(11.))
                    .text_color(rgb(p.muted))
                    .child("已查找当前加载的消息"),
            );
        }
        controls
    }
}

fn find_button(
    p: &'static Palette,
    id: impl Into<ElementId>,
    label: &'static str,
    name: &'static str,
) -> Stateful<Div> {
    let control = button(p, id, false)
        .relative()
        .h(px(27.))
        .px(px(6.))
        .flex_shrink_0()
        .text_size(px(12.))
        .text_color(rgb(p.accent))
        .role(Role::Button)
        .aria_label(name)
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .when(!label.is_empty(), |b| b.child(label));
    progress_replay!({
        let control = control.child(super::replay::paint_probe(
            super::replay::PaintedKind::ChatControl,
            name,
        ));
    });
    control
}

#[cfg(test)]
mod tests {
    use super::match_ranges;

    #[test]
    fn maps_folded_unicode_to_original_bytes() {
        let text = "‘甲’ Btc BTC İ";
        for (needle, expected) in [
            ("'甲'", vec!["‘甲’"]),
            ("btc", vec!["Btc", "BTC"]),
            ("i", vec!["İ"]),
        ] {
            assert_eq!(
                match_ranges(text, needle)
                    .into_iter()
                    .map(|range| &text[range])
                    .collect::<Vec<_>>(),
                expected
            );
        }
    }
}
