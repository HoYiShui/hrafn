use super::strong_text::format_strong_text;
use crate::palette::Palette;
use gpui::*;
use std::ops::Range;

struct Selection {
    source: SharedString,
    text: SharedString,
    strong: Vec<Range<usize>>,
    anchor: usize,
    head: usize,
    dragging: bool,
    focus: FocusHandle,
    _blur: Subscription,
}

impl Selection {
    fn range(&self) -> Range<usize> {
        self.anchor.min(self.head)..self.anchor.max(self.head)
    }

    fn clear(&mut self) {
        self.anchor = 0;
        self.head = 0;
        self.dragging = false;
    }

    fn update_text(&mut self, source: SharedString, bold: bool) {
        if self.source == source {
            return;
        }
        let (text, strong) = if bold {
            format_strong_text(source.clone())
        } else {
            (source.clone(), Vec::new())
        };
        let end = self.range().end;
        if self.text.get(..end) != text.get(..end) || end > text.len() {
            self.clear();
        }
        self.source = source;
        self.text = text;
        self.strong = strong;
    }
}

fn highlights(selection: &Selection, p: &Palette) -> Vec<(Range<usize>, HighlightStyle)> {
    let selected = selection.range();
    let mut edges = Vec::new();
    for range in &selection.strong {
        edges.extend([range.start, range.end]);
    }
    if !selected.is_empty() {
        edges.extend([selected.start, selected.end]);
    }
    edges.sort_unstable();
    edges.dedup();
    let mut strong = selection.strong.iter().peekable();
    edges
        .windows(2)
        .filter_map(|edges| {
            let start = edges[0];
            while strong.peek().is_some_and(|range| range.end <= start) {
                strong.next();
            }
            let bold = strong.peek().is_some_and(|range| range.contains(&start));
            let selected = selected.contains(&start);
            (bold || selected).then_some((
                start..edges[1],
                HighlightStyle {
                    font_weight: bold.then_some(FontWeight::BOLD),
                    background_color: selected.then_some(rgb(p.selection).into()),
                    ..Default::default()
                },
            ))
        })
        .collect()
}

fn index_at(layout: &TextLayout, position: Point<Pixels>) -> usize {
    match layout.index_for_position(position) {
        Ok(index) | Err(index) => index,
    }
}

#[derive(IntoElement)]
pub(super) struct MessageText {
    pub id: ElementId,
    pub text: SharedString,
    pub scroll: ListState,
    pub bold: bool,
}

impl RenderOnce for MessageText {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let state = window.use_keyed_state(self.id.clone(), cx, |window, cx| {
            let focus = cx.focus_handle();
            let blur = cx.on_blur(&focus, window, |s: &mut Selection, _, cx| {
                s.clear();
                cx.notify();
            });
            let (text, strong) = if self.bold {
                format_strong_text(self.text.clone())
            } else {
                (self.text.clone(), Vec::new())
            };
            Selection {
                source: self.text.clone(),
                text,
                strong,
                anchor: 0,
                head: 0,
                dragging: false,
                focus,
                _blur: blur,
            }
        });
        if state.read(cx).source != self.text {
            state.update(cx, |selection, _| {
                selection.update_text(self.text.clone(), self.bold)
            });
        }
        let selection = state.read(cx);
        let focus = selection.focus.clone();
        let display_text = selection.text.clone();
        progress_replay!({
            let selected_text = display_text
                .get(selection.range())
                .unwrap_or_default()
                .to_owned();
        });
        let text = StyledText::new(display_text.clone())
            .with_highlights(highlights(selection, Palette::get(cx)));
        let layout = text.layout().clone();
        let down = state.clone();
        let down_layout = layout.clone();
        let drag = state.clone();
        let up = state.clone();
        let keys = state;
        let paragraph = div()
            .id(self.id)
            .relative()
            .w_full()
            .min_w_0()
            .role(Role::Paragraph)
            .aria_label(display_text.clone())
            .cursor(CursorStyle::IBeam)
            .track_focus(&focus)
            .on_mouse_down(MouseButton::Left, move |event, window, cx| {
                let index = index_at(&down_layout, event.position);
                self.scroll.set_follow_mode(FollowMode::Normal);
                down.update(cx, |selection, cx| {
                    window.focus(&selection.focus, cx);
                    if !event.modifiers.shift {
                        selection.anchor = index;
                    }
                    selection.head = index;
                    selection.dragging = true;
                    window.prevent_default();
                    cx.notify();
                });
            })
            .on_key_down(move |event, _, cx| {
                let stroke = &event.keystroke;
                if !stroke.modifiers.secondary(cx) || stroke.modifiers.alt {
                    return;
                }
                match stroke.key.as_str() {
                    "c" => {
                        let selection = keys.read(cx);
                        if let Some(text) = selection
                            .text
                            .get(selection.range())
                            .filter(|s| !s.is_empty())
                        {
                            cx.write_to_clipboard(ClipboardItem::new_string(text.into()));
                        }
                    }
                    "a" => keys.update(cx, |selection, cx| {
                        selection.anchor = 0;
                        selection.head = selection.text.len();
                        cx.notify();
                    }),
                    _ => return,
                }
                cx.stop_propagation();
            })
            .child(text)
            .child(
                canvas(
                    |_, _, _| (),
                    move |_, _, window, _| {
                        window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                            if phase == DispatchPhase::Bubble
                                && event.dragging()
                                && drag.read(cx).dragging
                            {
                                let index = index_at(&layout, event.position);
                                drag.update(cx, |selection, cx| {
                                    if selection.head != index {
                                        selection.head = index;
                                        cx.notify();
                                    }
                                });
                            }
                        });
                        window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
                            if phase == DispatchPhase::Bubble
                                && event.button == MouseButton::Left
                                && up.read(cx).dragging
                            {
                                up.update(cx, |selection, _| selection.dragging = false);
                            }
                        });
                    },
                )
                .absolute()
                .size_full()
                .top_0()
                .left_0(),
            );
        progress_replay!({
            let paragraph = if self.bold {
                use super::replay::{PaintedKind, paint_probe};
                paragraph
                    .child(paint_probe(PaintedKind::Reply, display_text))
                    .children(
                        (!selected_text.is_empty())
                            .then(|| paint_probe(PaintedKind::Selection, selected_text)),
                    )
            } else {
                paragraph
            };
        });
        paragraph
    }
}
