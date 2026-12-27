use super::markdown::{BlockKind, Document, Line};
use crate::palette::Palette;
use gpui::{prelude::FluentBuilder, *};
use pulldown_cmark::Alignment;
use std::{
    cell::{Cell, RefCell},
    ops::Range,
    rc::Rc,
};

struct Selection {
    text: SharedString,
    anchor: usize,
    head: usize,
    pressed: Option<Point<Pixels>>,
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
        self.pressed = None;
    }

    fn update_text(&mut self, text: SharedString) {
        let end = self.range().end;
        if self.text.get(..end) != text.get(..end) {
            self.clear();
        }
        self.text = text;
    }
}

struct LaidLine {
    layout: TextLayout,
    bytes: Range<usize>,
    bounds: Bounds<Pixels>,
    clip: Bounds<Pixels>,
}

fn index_at(
    lines: &[LaidLine],
    text: &str,
    position: Point<Pixels>,
    nearest: bool,
) -> Option<usize> {
    let line = lines
        .iter()
        .find(|line| line.bounds.contains(&position) && line.clip.contains(&position))
        .or_else(|| {
            nearest
                .then(|| {
                    lines.iter().min_by_key(|line| {
                        let x = (line.bounds.left() - position.x)
                            .max(position.x - line.bounds.right())
                            .max(px(0.));
                        let y = (line.bounds.top() - position.y)
                            .max(position.y - line.bounds.bottom())
                            .max(px(0.));
                        y * 2. + x
                    })
                })
                .flatten()
        })?;
    let at = match line.layout.index_for_position(position) {
        Ok(at) | Err(at) => at.min(line.bytes.len()),
    };
    let mut at = line.bytes.start + at;
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    Some(at)
}

#[derive(Clone, Default)]
pub(super) struct FindMarks {
    pub ranges: Vec<Range<usize>>,
    pub active: Option<Range<usize>>,
    pub reveal: Option<(usize, Rc<Cell<bool>>)>,
}

#[derive(IntoElement)]
pub(super) struct MarkdownText {
    pub id: ElementId,
    pub document: Rc<Document>,
    pub scroll: ListState,
    pub find: FindMarks,
    pub reply: bool,
    pub personal: Option<(WeakEntity<super::Desktop>, uuid::Uuid)>,
}

impl RenderOnce for MarkdownText {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let p = Palette::get(cx);
        let state = window.use_keyed_state(self.id.clone(), cx, |window, cx| {
            let focus = cx.focus_handle();
            let blur = cx.on_blur(&focus, window, |s: &mut Selection, _, cx| {
                s.clear();
                cx.notify();
            });
            Selection {
                text: self.document.text.clone(),
                anchor: 0,
                head: 0,
                pressed: None,
                focus,
                _blur: blur,
            }
        });
        if state.read(cx).text != self.document.text {
            state.update(cx, |selection, _| {
                selection.update_text(self.document.text.clone())
            });
        }
        let selection = state.read(cx);
        let selected = selection.range();
        let laid = Rc::new(RefCell::new(Vec::new()));
        let renderer = Lines {
            palette: p,
            text: &self.document.text,
            selected: &selected,
            find: &self.find,
            laid: &laid,
            scroll: &self.scroll,
        };
        let body = div()
            .id(self.id)
            .relative()
            .w_full()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(9.))
            .role(Role::Paragraph)
            .aria_label(self.document.text.clone())
            .cursor(CursorStyle::IBeam)
            .track_focus(&selection.focus)
            .children(self.document.blocks.iter().enumerate().map(|(i, block)| {
                let inner = match &block.kind {
                    BlockKind::Paragraph(line) => renderer.line(line),
                    BlockKind::Formula(line, fraction) => {
                        let panel = div()
                            .w_full()
                            .min_w_0()
                            .rounded(px(6.))
                            .bg(rgb(p.subtle))
                            .px(px(10.))
                            .py(px(5.))
                            .text_size(px(17.))
                            .line_height(px(23.));
                        if let Some(fraction) = fraction {
                            // Keep the same byte coordinates for selection and search as in the linear form.
                            let start = line.spans[0].bytes.start;
                            let top = &fraction.numerator;
                            let bottom = &fraction.denominator;
                            let part = |range| renderer.formula_part(line, range);
                            panel
                                .flex()
                                .items_center()
                                .flex_wrap()
                                .gap(px(4.))
                                .when(start + top.start - 1 > line.bytes.start, |row| {
                                    row.child(part(line.bytes.start..start + top.start - 1))
                                })
                                .child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .min_w_0()
                                        .text_align(TextAlign::Center)
                                        .child(
                                            part(start + top.start..start + top.end)
                                                .border_b_1()
                                                .border_color(rgb(p.text)),
                                        )
                                        .child(part(start + bottom.start..start + bottom.end)),
                                )
                                .when(start + bottom.end + 1 < line.bytes.end, |row| {
                                    row.child(part(start + bottom.end + 1..line.bytes.end))
                                })
                        } else {
                            panel.child(renderer.line(line))
                        }
                    }
                    BlockKind::Heading(level, line) => renderer
                        .line(line)
                        .text_size(px(match level {
                            1 => 24.,
                            2 => 21.,
                            3 => 18.,
                            _ => 16.,
                        }))
                        .line_height(px(if *level < 3 { 30. } else { 25. }))
                        .font_weight(FontWeight::SEMIBOLD),
                    BlockKind::Code(language, line) => div()
                        .w_full()
                        .min_w_0()
                        .rounded(px(8.))
                        .bg(rgb(p.subtle))
                        .border_1()
                        .border_color(rgb(p.border))
                        .px(px(11.))
                        .py(px(8.))
                        .child({
                            let text = self.document.text.clone();
                            let bytes = line.bytes.clone();
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .text_color(rgb(p.muted))
                                .text_size(px(11.))
                                .child(language.clone())
                                .child(
                                    super::conversation_actions::compact_button(
                                        p,
                                        ("copy-code", i),
                                        "复制代码",
                                    )
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| {
                                        cx.stop_propagation()
                                    })
                                    .on_click(
                                        move |_, _, cx| {
                                            super::conversation_actions::copy_text(
                                                cx,
                                                text[bytes.clone()].to_owned(),
                                            );
                                            cx.stop_propagation();
                                        },
                                    ),
                                )
                        })
                        .child(
                            renderer
                                .line(line)
                                .font_family("Menlo")
                                .text_size(px(13.))
                                .line_height(px(20.)),
                        ),
                    BlockKind::Rule => div().h(px(1.)).w_full().bg(rgb(p.border)),
                    BlockKind::Table(alignment, rows) => div().w_full().min_w_0().child(
                        div()
                            .id(("markdown-table", i))
                            .w_full()
                            .overflow_x_scroll()
                            .rounded(px(8.))
                            .border_1()
                            .border_color(rgb(p.border))
                            .child(
                                div()
                                    .w_full()
                                    .min_w(px(alignment.len() as f32 * 96.))
                                    .children(rows.iter().enumerate().map(|(index, cells)| {
                                        div()
                                        .flex()
                                        .w_full()
                                        .when(index > 0, |row| {
                                            row.border_t_1().border_color(rgb(p.border))
                                        })
                                        .when(index == 0, |row| {
                                            row.bg(rgb(p.subtle)).font_weight(FontWeight::SEMIBOLD)
                                        })
                                        .children(cells.iter().enumerate().map(|(column, line)| {
                                            let cell = div().relative();
                                            progress_replay!({
                                                let cell = cell.child(super::replay::paint_probe(
                                                    super::replay::PaintedKind::TableCell,
                                                    self.document.text[line.bytes.clone()]
                                                        .to_owned(),
                                                ));
                                            });
                                            cell.flex_1()
                                                .min_w_0()
                                                .px(px(7.))
                                                .py(px(3.))
                                                .when(column > 0, |cell| {
                                                    cell.border_l_1().border_color(rgb(p.border))
                                                })
                                                .child(
                                                    renderer
                                                        .line(line)
                                                        .text_size(px(13.))
                                                        .line_height(px(20.))
                                                        .text_align(match alignment.get(column) {
                                                            Some(Alignment::Right) => {
                                                                TextAlign::Right
                                                            }
                                                            Some(Alignment::Center) => {
                                                                TextAlign::Center
                                                            }
                                                            _ => TextAlign::Left,
                                                        }),
                                                )
                                        }))
                                    })),
                            ),
                    ),
                };
                div()
                    .w_full()
                    .min_w_0()
                    .pl(px(block.indent as f32 * 12.))
                    .when(block.quote > 0, |outer| {
                        outer
                            .border_l(px((block.quote.min(3) + 1) as f32))
                            .border_color(rgb(p.border_strong))
                            .pl(px(11. + block.indent as f32 * 12.))
                            .text_color(rgb(p.muted))
                    })
                    .child(inner)
            }));
        let down = state.clone();
        let keys = state.clone();
        let mouse = laid.clone();
        let links = self.document.clone();
        let scroll = self.scroll;
        let body = body
            .on_mouse_down(MouseButton::Left, move |event, window, cx| {
                let Some(index) =
                    index_at(&mouse.borrow(), &down.read(cx).text, event.position, false)
                else {
                    return;
                };
                scroll.set_follow_mode(FollowMode::Normal);
                down.update(cx, |selection, cx| {
                    window.focus(&selection.focus, cx);
                    if !event.modifiers.shift {
                        selection.anchor = index;
                    }
                    selection.head = index;
                    selection.pressed = Some(event.position);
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
                            super::conversation_actions::copy_text(cx, text.into());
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
            .child(
                canvas(
                    |_, _, _| (),
                    move |_, _, window, _| {
                        let drag = state.clone();
                        let drag_lines = laid.clone();
                        window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                            let selection = drag.read(cx);
                            if phase == DispatchPhase::Bubble
                                && event.dragging()
                                && selection.pressed.is_some()
                                && let Some(index) = index_at(
                                    &drag_lines.borrow(),
                                    &selection.text,
                                    event.position,
                                    true,
                                )
                                && index != selection.head
                            {
                                drag.update(cx, |selection, cx| {
                                    selection.head = index;
                                    cx.notify();
                                });
                            }
                        });
                        window.on_mouse_event(move |event: &MouseUpEvent, phase, window, cx| {
                            if phase != DispatchPhase::Bubble || event.button != MouseButton::Left {
                                return;
                            }
                            let selection = state.read(cx);
                            let Some(origin) = selection.pressed else {
                                return;
                            };
                            let click = (origin.x - event.position.x).abs() <= px(3.)
                                && (origin.y - event.position.y).abs() <= px(3.);
                            let url = (click
                                && selection.range().is_empty()
                                && !event.modifiers.shift)
                                .then(|| {
                                    index_at(&laid.borrow(), &selection.text, event.position, false)
                                })
                                .flatten()
                                .and_then(|index| link_at(&links, index));
                            state.update(cx, |selection, _| selection.pressed = None);
                            match url.and_then(destination) {
                                Some(Destination::Web(url)) => cx.open_url(url),
                                Some(Destination::Review(link)) => {
                                    if let Some((desktop, message)) = &self.personal {
                                        let _ = desktop.update(cx, |app, cx| {
                                            if self.reply
                                                && app.sessions[app.current]
                                                    .conversation
                                                    .messages
                                                    .iter()
                                                    .any(|m| {
                                                        m.id() == *message
                                                            && m.reply_document().is_some_and(
                                                                |doc| {
                                                                    std::rc::Rc::ptr_eq(
                                                                        &doc, &links,
                                                                    )
                                                                },
                                                            )
                                                    })
                                            {
                                                app.open_review_link(link, window, cx);
                                            }
                                        });
                                    }
                                }
                                Some(Destination::Source(event)) => {
                                    if let Some((desktop, message)) = &self.personal {
                                        let _ = desktop.update(cx, |app, cx| {
                                            app.open_memory_source(
                                                event,
                                                *message,
                                                links.clone(),
                                                self.reply,
                                                window,
                                                cx,
                                            )
                                        });
                                    }
                                }
                                None => {}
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
            let body = if self.reply {
                use super::replay::{PaintedKind, paint_probe};
                body.child(paint_probe(PaintedKind::Reply, self.document.text.clone()))
                    .children(
                        self.document
                            .text
                            .get(selected)
                            .filter(|s| !s.is_empty())
                            .map(|text| paint_probe(PaintedKind::Selection, text.to_owned())),
                    )
            } else {
                body
            };
        } else { let _ = self.reply; });
        body
    }
}

fn link_at(document: &Document, index: usize) -> Option<&str> {
    let line = document.blocks.iter().find_map(|block| match &block.kind {
        BlockKind::Heading(_, line) | BlockKind::Paragraph(line) => {
            line.bytes.contains(&index).then_some(line)
        }
        BlockKind::Table(_, rows) => rows
            .iter()
            .flatten()
            .find(|line| line.bytes.contains(&index)),
        _ => None,
    })?;
    line.spans.iter().find_map(|span| {
        let url = span.style.link.as_deref()?;
        span.bytes.contains(&index).then_some(url)
    })
}

#[derive(Debug, PartialEq)]
enum Destination<'a> {
    Web(&'a str),
    Source(uuid::Uuid),
    Review(super::decision_review::ReviewLink),
}

fn destination(url: &str) -> Option<Destination<'_>> {
    if let Some(link) = super::decision_review::ReviewLink::parse(url) {
        return Some(Destination::Review(link));
    }
    if url.starts_with("https://") || url.starts_with("http://") {
        // Never hand a host-qualified copy of the private lookup to the OS.
        if url
            .split(['?', '#'])
            .next()?
            .ends_with("/v1/personal/memory/source")
            || (url.contains("/v1/sessions/") && url.split(['?', '#']).next()?.ends_with("/review"))
        {
            return None;
        }
        return Some(Destination::Web(url));
    }
    let raw = url.strip_prefix("/v1/personal/memory/source?event_ref=")?;
    let event = uuid::Uuid::parse_str(raw).ok()?;
    (raw.len() == 36 && !event.is_nil()).then_some(Destination::Source(event))
}

struct Lines<'a> {
    palette: &'static Palette,
    text: &'a str,
    selected: &'a Range<usize>,
    find: &'a FindMarks,
    laid: &'a Rc<RefCell<Vec<LaidLine>>>,
    scroll: &'a ListState,
}

impl Lines<'_> {
    fn line(&self, line: &Line) -> Div {
        self.line_range(line, line.bytes.clone())
    }

    // Unicode lacks many script glyphs (notably the f in the risk-free rate).
    // Set the remaining simple scripts on a smaller, shifted baseline.
    fn formula_part(&self, line: &Line, bytes: Range<usize>) -> Div {
        let part = |range| self.line_range(line, range).w_auto();
        let mut row = div().flex().items_center().justify_center().min_w_0();
        let mut cursor = bytes.start;
        for (offset, op) in self.text[bytes.clone()].match_indices(['_', '^']) {
            let marker = bytes.start + offset;
            if marker < cursor {
                continue;
            }
            let tail = &self.text[marker + 1..bytes.end];
            let (script, end) = if let Some(inner) = tail.strip_prefix('(') {
                let Some(close) = inner.find(')') else {
                    continue;
                };
                if inner[..close].contains('(') || close == 0 {
                    continue;
                }
                (marker + 2..marker + 2 + close, marker + 3 + close)
            } else if let Some(ch) = tail.chars().next().filter(|ch| ch.is_alphabetic()) {
                let end = marker + 1 + ch.len_utf8();
                (marker + 1..end, end)
            } else {
                continue;
            };
            if cursor < marker {
                row = row.child(part(cursor..marker));
            }
            row = row.child(
                part(script)
                    .text_size(px(12.))
                    .line_height(px(15.))
                    .top(px(if op == "_" { 4. } else { -4. })),
            );
            cursor = end;
        }
        if cursor == bytes.start {
            return part(bytes);
        }
        if cursor < bytes.end {
            row = row.child(part(cursor..bytes.end));
        }
        row
    }

    fn line_range(&self, line: &Line, bytes: Range<usize>) -> Div {
        let p = self.palette;
        let mut edges = vec![bytes.start, bytes.end];
        let matches = self.find.ranges.as_slice();
        let relevant = &matches[matches.partition_point(|range| range.end <= bytes.start)
            ..matches
                .partition_point(|range| range.start < bytes.end)
                .max(matches.partition_point(|range| range.end <= bytes.start))];
        for range in line
            .spans
            .iter()
            .map(|span| &span.bytes)
            .chain(relevant)
            .chain([self.selected])
        {
            let start = range.start.max(bytes.start);
            let end = range.end.min(bytes.end);
            if start < end {
                edges.extend([start, end]);
            }
        }
        edges.sort_unstable();
        edges.dedup();
        let mut highlights = Vec::new();
        let mut fonts = Vec::new();
        let mut spans = line.spans.iter().peekable();
        let mut found = relevant.iter().peekable();
        for edge in edges.windows(2) {
            let start = edge[0];
            while spans.peek().is_some_and(|span| span.bytes.end <= start) {
                spans.next();
            }
            while found.peek().is_some_and(|range| range.end <= start) {
                found.next();
            }
            let style = spans
                .peek()
                .filter(|span| span.bytes.contains(&start))
                .map(|span| &span.style);
            let range = start - bytes.start..edge[1] - bytes.start;
            let code = style.is_some_and(|s| s.code);
            let link = style.is_some_and(|s| s.link.is_some());
            let background = if self.selected.contains(&start) {
                Some(p.selection)
            } else if self
                .find
                .active
                .as_ref()
                .is_some_and(|r| r.contains(&start))
            {
                Some(p.search_active)
            } else if found.peek().is_some_and(|r| r.contains(&start)) {
                Some(p.search_match)
            } else {
                code.then_some(p.subtle)
            };
            if code {
                fonts.push((range.clone(), "Menlo".into()));
            } else if style.is_some_and(|s| s.math) {
                fonts.push((range.clone(), "Times New Roman".into()));
            }
            if style.is_some() || background.is_some() {
                highlights.push((
                    range,
                    HighlightStyle {
                        color: if link && background.is_none() {
                            Some(rgb(p.accent).into())
                        } else {
                            (code || background.is_some()).then_some(rgb(p.text).into())
                        },
                        font_weight: style
                            .is_some_and(|s| s.strong > 0)
                            .then_some(FontWeight::BOLD),
                        font_style: style
                            .is_some_and(|s| s.italic > 0)
                            .then_some(FontStyle::Italic),
                        underline: link.then_some(UnderlineStyle {
                            thickness: px(1.),
                            color: None,
                            wavy: false,
                        }),
                        strikethrough: style.is_some_and(|s| s.strike > 0).then_some(
                            StrikethroughStyle {
                                thickness: px(1.),
                                color: None,
                            },
                        ),
                        background_color: background.map(|c| rgb(c).into()),
                        ..Default::default()
                    },
                ));
            }
        }
        let text = StyledText::new(self.text[bytes.clone()].to_owned())
            .with_highlights(highlights)
            .with_font_family_overrides(fonts);
        let layout = text.layout().clone();
        let laid = self.laid.clone();
        let scroll = self.scroll.clone();
        let reveal = self
            .find
            .active
            .as_ref()
            .filter(|active| bytes.contains(&active.start))
            .and_then(|active| {
                self.find
                    .reveal
                    .as_ref()
                    .map(|(row, pending)| (*row, active.start - bytes.start, pending.clone()))
            });
        progress_replay!({
            let review_link = line.spans.iter().find_map(|span| {
                (bytes.contains(&span.bytes.start)
                    && span.style.link.as_deref().is_some_and(|url| {
                        matches!(destination(url), Some(Destination::Review(_)))
                    }))
                .then(|| span.bytes.start - bytes.start)
            });
        });
        div().relative().w_full().min_w_0().child(text).child(
            canvas(
                |_, _, _| (),
                move |bounds, _, window, cx| {
                    progress_replay!({
                        if let Some(byte) = review_link
                            && let Some(position) = layout.position_for_index(byte)
                        {
                            crate::window_replay::record_button(
                                "personal-review-link",
                                &[Bounds::new(position, size(px(6.), px(18.)))],
                                window,
                            );
                        }
                    });
                    if let Some((row, byte, pending)) =
                        reveal.filter(|(_, _, pending)| pending.get())
                        && let Some(position) = layout.position_for_index(byte)
                    {
                        cx.defer(move |cx| {
                            if pending.get()
                                && let Some(bounds) = scroll.bounds_for_item(row)
                            {
                                pending.set(false);
                                scroll.scroll_to(ListOffset {
                                    item_ix: row,
                                    offset_in_item: (position.y - bounds.top() - px(18.))
                                        .max(px(0.)),
                                });
                                cx.refresh_windows();
                            }
                        });
                    }
                    laid.borrow_mut().push(LaidLine {
                        layout,
                        bytes,
                        bounds,
                        clip: window.content_mask().bounds,
                    });
                },
            )
            .absolute()
            .size_full()
            .top_0()
            .left_0(),
        )
    }
}

#[cfg(test)]
mod link_tests {
    use super::{Destination, Document, destination, link_at};

    #[test]
    fn routes_only_exact_core_references_in_text_and_tables() {
        let id = uuid::Uuid::new_v4();
        let path = format!("/v1/personal/memory/source?event_ref={id}");
        let doc = Document::parse(&format!(
            "[文字]({path})\n\n|来源|\n|---|\n|[**反例**]({path})|"
        ));
        for label in ["文字", "反例"] {
            let index = doc.text.find(label).unwrap();
            assert_eq!(
                link_at(&doc, index).and_then(destination),
                Some(Destination::Source(id))
            );
            assert_eq!(link_at(&doc, index + label.len()), None);
        }
        for invalid in [
            format!("https://example.com{path}"),
            format!("{path}&event_ref={id}"),
            format!("{path}#"),
            format!("/{path}"),
            path.replace('-', ""),
            path.replace(&id.to_string(), &uuid::Uuid::nil().to_string()),
            "javascript:alert(1)".into(),
            "file:///tmp/source".into(),
        ] {
            assert_eq!(destination(&invalid), None);
        }
        for url in ["https://example.com/path?q=123", "http://localhost:8080/"] {
            assert_eq!(destination(url), Some(Destination::Web(url)));
        }
    }
}
