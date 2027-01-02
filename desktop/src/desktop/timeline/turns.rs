use super::*;
use crate::palette::OverlayElevation;
use workspace::{TURN_RAIL_RESERVE, TURN_RAIL_WIDTH};

const MAX_HEIGHT: f32 = 320.;
const STEP: f32 = 10.;
const MIN_STEP: f32 = 4.;
const TRACK_INSET: Pixels = px(8.);
const CARD_GAP: Pixels = px(6.);

// A marker always targets the original question, including chart-only questions.
fn get_turn_question(message: &Message) -> Option<&str> {
    message
        .text
        .as_deref()
        .filter(|text| !text.trim().is_empty())
        .or_else(|| message.discussion.as_ref().map(|_| "图表标注"))
}

// Keep both ends and the current turn reachable when even the dense rail is full.
fn marker_indices(count: usize, current: usize, capacity: usize) -> Vec<usize> {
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
    fn set_turn_preview(&mut self, id: Option<Uuid>, cx: &mut Context<Self>) {
        if self.turn_preview != id {
            self.turn_preview = id;
            cx.notify();
        }
    }

    pub(super) fn turn_rail(
        &mut self,
        desktop: &Entity<Desktop>,
        cx: &Context<Self>,
    ) -> Option<AnyElement> {
        let index = self.session;
        let app = desktop.read(cx);
        let session = &app.sessions[index];
        if app.current != index
            || app.is_navigation_revoked(index)
            || session.history_error.is_some()
        {
            self.turn_preview = None;
            return None;
        }
        let messages = &session.conversation.messages;
        let mut visible = 0;
        let mut turns = Vec::new();
        for (row, message) in messages.iter().enumerate() {
            if matches!(&message.state, MessageState::Reply { text, .. }
                if !message.has_hidden_reply() && !text.is_empty())
            {
                visible += 1;
            }
            if let Some(question) = get_turn_question(message) {
                visible += 1;
                turns.push((row, message.id(), question.len()));
            }
        }
        if visible <= 5 || turns.len() < 3 {
            self.turn_preview = None;
            return None;
        }
        let scroll = &session.conversation.scroll;
        let viewport = scroll.viewport_bounds();
        let offset = scroll.logical_scroll_top();
        let following = scroll.is_following_tail();
        let current_row = if following {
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
            .position(|&(row, id, _)| {
                !following
                    && app.is_question_target(index, id)
                    && scroll
                        .bounds_for_item(row)
                        .is_some_and(|b| b.bottom() > viewport.top() && b.top() < viewport.bottom())
            })
            .unwrap_or_else(|| {
                turns
                    .partition_point(|&(row, _, _)| row <= current_row)
                    .saturating_sub(1)
            });
        let preview = self.turn_preview.and_then(|id| {
            let &(row, _, _) = turns.iter().find(|&&(_, turn_id, _)| turn_id == id)?;
            let question = get_turn_question(&messages[row])?;
            let text = SharedString::from(question.chars().take(480).collect::<String>());
            let message = &messages[row];
            let excerpt = match &message.state {
                MessageState::Reply { .. } if !message.has_hidden_reply() => {
                    message.reply_document().and_then(|doc| {
                        let compact = doc.text.chars().take(360).collect::<String>();
                        let compact = compact.split_whitespace().collect::<Vec<_>>().join(" ");
                        (!compact.is_empty()).then_some(compact)
                    })
                }
                _ => None,
            };
            Some((id, (text, excerpt)))
        });
        let preview_id = preview.as_ref().map(|(id, _)| *id);
        self.turn_preview = preview_id;
        let min = turns.iter().map(|&(_, _, len)| len).min().unwrap_or(0);
        let max = turns.iter().map(|&(_, _, len)| len).max().unwrap_or(0);
        let timeline = cx.weak_entity();
        let desktop = desktop.downgrade();
        let p = Palette::get(cx);
        let shadows = Palette::overlay_shadows(cx, OverlayElevation::Floating, 1., 1.);
        Some(
            canvas(
                move |bounds, window, cx| {
                    let height = f32::from(bounds.size.height - TRACK_INSET * 2.).min(MAX_HEIGHT);
                    let capacity = (height / MIN_STEP) as usize;
                    if capacity < 3 || bounds.size.width <= TURN_RAIL_RESERVE + px(90.) {
                        return None;
                    }
                    let markers = marker_indices(turns.len(), current, capacity);
                    let step = px((height / markers.len() as f32).min(STEP));
                    let track_height = step * markers.len() as f32;
                    let track = Bounds::new(
                        point(
                            bounds.right() - TURN_RAIL_RESERVE,
                            bounds.center().y - track_height / 2.,
                        ),
                        size(TURN_RAIL_WIDTH, track_height),
                    );
                    let mut marks = div().w(track.size.width).flex().flex_col();
                    let mut preview_anchor = None;
                    for (slot, i) in markers.into_iter().enumerate() {
                        let (row, id, length) = turns[i];
                        let hovered = preview.as_ref().is_some_and(|(active, _)| *active == id);
                        if hovered {
                            preview_anchor = Some(track.top() + step * (slot as f32 + 0.5));
                        }
                        let highlighted = hovered || i == current;
                        let color = if highlighted { p.text } else { p.muted };
                        let alpha = if hovered {
                            1.
                        } else if highlighted {
                            0.72
                        } else {
                            0.65
                        };
                        let width = if min == max {
                            15.
                        } else {
                            10. + 5. * (length - min) as f32 / (max - min) as f32
                        };
                        let hover = timeline.clone();
                        marks = marks.child(
                            window_button_probe!(div(), format!("turn-{row}"))
                                .id(("turn", row))
                                .role(Role::Button)
                                .aria_label(format!("定位到第 {} 轮", i + 1))
                                .w_full()
                                .h(step)
                                .flex()
                                .items_center()
                                .justify_end()
                                .cursor_pointer()
                                .on_mouse_move(move |event, _, cx| {
                                    if event.pressed_button.is_none() {
                                        let _ = hover.update(cx, |timeline, cx| {
                                            timeline.set_turn_preview(Some(id), cx);
                                        });
                                    }
                                })
                                .on_mouse_down(MouseButton::Left, |_, w, _| w.prevent_default())
                                .on_click(build_turn_jump(&timeline, &desktop, index, id))
                                .child(
                                    div()
                                        .w(px(if highlighted { width } else { width * 0.74 }))
                                        .h(px(if highlighted { 2. } else { 1.5 }))
                                        .rounded_full()
                                        .bg(rgb(color).alpha(alpha)),
                                ),
                        );
                    }
                    let mut marks = marks.into_any_element();
                    marks.layout_as_root(
                        size(AvailableSpace::MaxContent, AvailableSpace::MaxContent),
                        window,
                        cx,
                    );
                    marks.prepaint_at(track.origin, window, cx);
                    let card = preview.zip(preview_anchor).and_then(
                        |((id, (question, excerpt)), anchor)| {
                            let width =
                                px(260.).min(track.left() - bounds.left() - CARD_GAP - TRACK_INSET);
                            let mut card = window_button_probe!(div(), "turn-preview")
                                .id("turn-preview")
                                .role(Role::Button)
                                .aria_label("定位到这条消息")
                                .w(width)
                                .max_h(bounds.size.height - TRACK_INSET * 2.)
                                .overflow_hidden()
                                .rounded(px(13.))
                                .border_1()
                                .border_color(rgb(p.border_strong))
                                .bg(rgb(p.overlay))
                                .shadow(shadows)
                                .px(px(11.))
                                .py(px(9.))
                                .text_color(rgb(p.text))
                                .text_size(px(13.))
                                .line_height(px(17.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .cursor_pointer()
                                .occlude()
                                .hover(|card| card.border_color(rgb(p.focus)))
                                .on_mouse_down(MouseButton::Left, |_, w, _| w.prevent_default())
                                .on_click(build_turn_jump(&timeline, &desktop, index, id))
                                .child(div().line_clamp(2).child(question))
                                .children(excerpt.map(|text| {
                                    div()
                                        .mt(px(5.))
                                        .text_color(rgb(p.muted))
                                        .text_size(px(12.))
                                        .font_weight(FontWeight::NORMAL)
                                        .line_height(px(17.))
                                        .line_clamp(3)
                                        .child(text)
                                }))
                                .into_any_element();
                            let extent = card.layout_as_root(
                                size(AvailableSpace::MaxContent, AvailableSpace::MaxContent),
                                window,
                                cx,
                            );
                            let top = (anchor - extent.height / 2.)
                                .max(bounds.top() + TRACK_INSET)
                                .min(bounds.bottom() - TRACK_INSET - extent.height);
                            let origin = point(track.left() - CARD_GAP - extent.width, top);
                            // The gap is part of the hover corridor, while clicks still hit the card or marker only.
                            let hover_region =
                                Bounds::new(origin, size(extent.width + CARD_GAP, extent.height));
                            let pointer = window.mouse_position();
                            if !track.contains(&pointer) && !hover_region.contains(&pointer) {
                                return None;
                            }
                            card.prepaint_at(origin, window, cx);
                            Some((card, hover_region))
                        },
                    );
                    Some((marks, track, card))
                },
                {
                    let timeline = cx.weak_entity();
                    type Rail = (
                        AnyElement,
                        Bounds<Pixels>,
                        Option<(AnyElement, Bounds<Pixels>)>,
                    );
                    move |_, rail: Option<Rail>, window, cx| {
                        let card = rail.and_then(|(mut marks, track, card)| {
                            marks.paint(window, cx);
                            card.map(|(card, region)| (card, track, region))
                        });
                        let Some((mut card, track, hover_region)) = card else {
                            if let Some(id) = preview_id {
                                cx.defer(move |cx| {
                                    let _ = timeline.update(cx, |timeline, cx| {
                                        if timeline.turn_preview == Some(id) {
                                            timeline.set_turn_preview(None, cx);
                                        }
                                    });
                                });
                            }
                            return;
                        };
                        card.paint(window, cx);
                        let hover = timeline.clone();
                        window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                            if phase.capture()
                                && !track.contains(&event.position)
                                && !hover_region.contains(&event.position)
                            {
                                let _ = hover
                                    .update(cx, |timeline, cx| timeline.set_turn_preview(None, cx));
                            }
                        });
                        let hover = timeline.clone();
                        window.on_mouse_event(move |_: &MouseExitEvent, phase, _, cx| {
                            if phase.capture() {
                                let _ = hover
                                    .update(cx, |timeline, cx| timeline.set_turn_preview(None, cx));
                            }
                        });
                    }
                },
            )
            .absolute()
            .inset_0()
            .into_any_element(),
        )
    }
}

fn build_turn_jump(
    timeline: &WeakEntity<Timeline>,
    desktop: &WeakEntity<Desktop>,
    index: usize,
    id: Uuid,
) -> impl Fn(&ClickEvent, &mut Window, &mut App) + use<> {
    let timeline = timeline.clone();
    let desktop = desktop.clone();
    move |_, _, cx| {
        let _ = timeline.update(cx, |timeline, cx| timeline.set_turn_preview(None, cx));
        let _ = desktop.update(cx, |desktop, cx| {
            if desktop.current == index
                && !desktop.is_navigation_revoked(index)
                && desktop.sessions[index].history_error.is_none()
                && desktop.sessions[index]
                    .conversation
                    .messages
                    .iter()
                    .any(|m| m.id() == id && get_turn_question(m).is_some())
            {
                desktop.jump_question(id, cx);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::marker_indices;
    #[test]
    fn samples_the_whole_history_without_losing_the_active_turn() {
        for capacity in [3, 32, 80] {
            for count in [3, 32, 33, 400, 1000] {
                for current in 0..count {
                    let marks = marker_indices(count, current, capacity);
                    assert_eq!(marks.len(), count.min(capacity));
                    assert_eq!(marks.first(), Some(&0));
                    assert_eq!(marks.last(), Some(&(count - 1)));
                    assert!(marks.contains(&current));
                    assert!(marks.windows(2).all(|pair| pair[0] < pair[1]));
                }
            }
        }
    }
}
