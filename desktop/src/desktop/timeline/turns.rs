use super::*;
use crate::desktop::tooltip::{Tooltip, TooltipExt};

const MAX_HEIGHT: f32 = 320.;
const STEP: f32 = 10.;

// A Core history row may hold both sides of one turn. Never count a hidden
// response or display its contents in a preview, even when still cached.
fn turn_size(message: &conversation::Message) -> (usize, usize) {
    let question = message.text.as_deref().unwrap_or_default();
    let reply = match &message.state {
        MessageState::Reply { text, .. } if !message.has_hidden_reply() => text.as_str(),
        _ => "",
    };
    let parts = usize::from(!question.is_empty() || message.discussion.is_some())
        + usize::from(!reply.is_empty());
    (parts, question.len() + reply.len())
}

// Keep both ends and the current turn reachable even in a very long thread.
// The complete list remains available in question history.
fn marker_indices(count: usize, current: usize) -> Vec<usize> {
    let capacity = (MAX_HEIGHT / STEP) as usize;
    if count <= capacity {
        return (0..count).collect();
    }
    let mut markers: Vec<_> = (0..capacity)
        .map(|i| i * (count - 1) / (capacity - 1))
        .collect();
    if let Err(insert) = markers.binary_search(&current) {
        let before = insert - 1;
        let nearest = if insert + 1 == capacity
            || (before > 0 && current - markers[before] <= markers[insert] - current)
        {
            before
        } else {
            insert
        };
        markers[nearest] = current;
    }
    markers
}

impl Timeline {
    pub(super) fn turn_rail(&self, desktop: &Entity<Desktop>, cx: &Context<Self>) -> Option<Div> {
        let index = self.session;
        let session = &desktop.read(cx).sessions[index];
        let messages = &session.conversation.messages;
        if messages.len() < 3 || session.history_error.is_some() {
            return None;
        }
        let mut visible = 0;
        let mut min = usize::MAX;
        let mut max = 0;
        let mut turns = Vec::new();
        for (row, message) in messages.iter().enumerate() {
            let (parts, length) = turn_size(message);
            if parts == 0 {
                continue;
            }
            visible += parts;
            min = min.min(length);
            max = max.max(length);
            turns.push((row, length));
        }
        if visible <= 5 {
            return None;
        }
        let p = Palette::get(cx);
        let scroll = &session.conversation.scroll;
        let viewport = scroll.viewport_bounds();
        let offset = scroll.logical_scroll_top();
        let current_row = if scroll.is_following_tail() {
            messages.len() - 1
        } else if offset.item_ix == 0 && offset.offset_in_item <= px(4.) {
            0
        } else {
            let y = viewport.top() + viewport.size.height * 0.25;
            (offset.item_ix..messages.len())
                .take_while(|i| scroll.bounds_for_item(*i).is_some_and(|b| b.top() <= y))
                .last()
                .unwrap_or(offset.item_ix)
        };
        let current = turns
            .iter()
            .position(|(row, _)| {
                desktop
                    .read(cx)
                    .is_question_target(index, messages[*row].id())
                    && !scroll.is_following_tail()
                    && scroll
                        .bounds_for_item(*row)
                        .is_some_and(|b| b.bottom() > viewport.top() && b.top() < viewport.bottom())
            })
            .unwrap_or_else(|| {
                turns
                    .partition_point(|(row, _)| *row <= current_row)
                    .saturating_sub(1)
            });
        let mut marks = div().flex().flex_col().max_h_full().overflow_hidden();
        for i in marker_indices(turns.len(), current) {
            let (row, length) = turns[i];
            let m = &messages[row];
            let id = m.id();
            let width = if min == max {
                15.
            } else {
                9. + 10. * (length - min) as f32 / (max - min) as f32
            };
            let app = desktop.downgrade();
            let tip_app = app.clone();
            let mark = window_button_probe!(div(), format!("turn-{row}"))
                .id(("turn", row))
                .role(Role::Button)
                .aria_label(format!("定位到第 {} 轮", i + 1))
                .w(px(22.))
                .h(px(STEP))
                .flex()
                .items_center()
                .justify_end()
                .cursor_pointer()
                .opacity(if current == i { 1. } else { 0.45 })
                .hover(|s| s.opacity(1.).bg(rgb(p.accent_fill)))
                .desktop_tip(Tooltip::dynamic(move |_: &mut Window, cx: &mut App| {
                    let preview = tip_app.upgrade().and_then(|app| {
                        let desktop = app.read(cx);
                        let s = desktop.sessions.get(index)?;
                        if desktop.current != index || s.history_error.is_some() {
                            return None;
                        }
                        let m = s.conversation.messages.get(row).filter(|m| m.id() == id)?;
                        let title = m
                            .text
                            .as_deref()
                            .filter(|t| !t.is_empty())
                            .unwrap_or("图表标注");
                        let excerpt = title.chars().take(120).collect::<String>();
                        Some(format!(
                            "第 {} 轮 · {}",
                            i + 1,
                            excerpt.split_whitespace().collect::<Vec<_>>().join(" ")
                        ))
                    });
                    preview.unwrap_or_else(|| "内容已变化".to_owned())
                }))
                .on_mouse_down(MouseButton::Left, |_, w, _| w.prevent_default())
                .on_click(move |_, _, cx| {
                    let _ = app.update(cx, |desktop, cx| {
                        if desktop.current == index && !desktop.is_navigation_revoked(index) {
                            desktop.jump_question(id, cx);
                        }
                    });
                })
                .child(
                    div()
                        .w(px(width))
                        .h(px(2.))
                        .rounded_full()
                        .bg(rgb(if i == current { p.text } else { p.muted })),
                );
            marks = marks.child(mark);
        }
        Some(
            div()
                .absolute()
                .top(px(12.))
                .bottom(px(12.))
                .right(px(-20.))
                .w(px(22.))
                .flex()
                .flex_col()
                .justify_center()
                .child(marks),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::marker_indices;
    #[test]
    fn samples_the_whole_history_without_losing_the_active_turn() {
        for count in [3, 32, 33, 400, 1000] {
            for current in 0..count {
                let marks = marker_indices(count, current);
                assert_eq!(marks.len(), count.min(32));
                assert_eq!(marks.first(), Some(&0));
                assert_eq!(marks.last(), Some(&(count - 1)));
                assert!(marks.contains(&current));
                assert!(marks.windows(2).all(|pair| pair[0] < pair[1]));
            }
        }
    }
}
