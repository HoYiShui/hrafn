use super::markdown::{Block, BlockKind, Document, Line};
use crate::palette::Palette;
use gpui::{prelude::FluentBuilder, *};
use pulldown_cmark::Alignment;
use std::{
    cell::{Cell, RefCell},
    ops::Range,
    rc::Rc,
};

// An isolated numbered section in a plain-text answer has no Markdown tag.
// Keep the source and all UTF-8 positions intact for copy, links and find.
fn is_section_title(block: &Block, text: &str) -> bool {
    match &block.kind {
        BlockKind::Heading(..) => true,
        BlockKind::Paragraph(line) if block.indent == 0 && block.quote == 0 => {
            let value = &text[line.bytes.clone()];
            value.len() <= 96
                && value.split_once('、').is_some_and(|(number, title)| {
                    !number.is_empty()
                        && number.chars().count() <= 3
                        && number.chars().all(|c| "一二三四五六七八九十".contains(c))
                        && !title.trim().is_empty()
                        && !title.contains(['。', '，', '；', '！', '？', '、', '\n'])
                })
        }
        _ => false,
    }
}

const REPLY_SIZE: f32 = 15.;

fn block_spacing(previous: Option<&Block>, block: &Block, text: &str, reply: bool) -> f32 {
    let Some(previous) = previous else { return 0. };
    if is_section_title(block, text) {
        20.
    } else if is_section_title(previous, text) {
        6.
    } else if block.indent > 0 && previous.indent > 0 && block.quote == previous.quote {
        3.5
    } else if reply {
        REPLY_SIZE * 0.85
    } else {
        6.5
    }
}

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
    pub origin: (WeakEntity<super::Desktop>, uuid::Uuid),
    pub watch: bool,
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
            .text_size(px(if self.reply { REPLY_SIZE } else { 13. }))
            .line_height(px(if self.reply { REPLY_SIZE * 1.7 } else { 18.2 }))
            .text_color(rgb(if self.reply { p.prose } else { p.text }))
            .role(Role::Paragraph)
            .aria_label(self.document.text.clone())
            .cursor(CursorStyle::IBeam)
            .track_focus(&selection.focus)
            .children(self.document.blocks.iter().enumerate().map(|(i, block)| {
                let previous = i.checked_sub(1).map(|j| &self.document.blocks[j]);
                let gap = block_spacing(previous, block, &self.document.text, self.reply);
                let inner = match &block.kind {
                    BlockKind::Paragraph(line) => renderer.paragraph(line).when(
                        is_section_title(block, &self.document.text),
                        |title| {
                            title
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_size(px(15.))
                                .line_height(px(22.))
                                .text_color(rgb(p.text))
                        },
                    ),
                    BlockKind::Formula(line, fraction) => {
                        let panel = div()
                            .w_full()
                            .min_w_0()
                            .rounded(px(8.))
                            .bg(rgb(p.subtle))
                            .px(px(12.))
                            .py(px(8.))
                            .text_size(px(16.))
                            .line_height(px(24.));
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
                            1 => 19.,
                            2 => 17.,
                            _ => 15.,
                        }))
                        .line_height(px(match level {
                            1 => 26.,
                            2 => 24.,
                            _ => 22.,
                        }))
                        .text_color(rgb(p.text))
                        .font_weight(FontWeight::SEMIBOLD),
                    BlockKind::Code(language, line) => div()
                        .w_full()
                        .min_w_0()
                        .rounded(px(8.))
                        .bg(rgb(p.subtle))
                        .border_1()
                        .border_color(rgb(p.border))
                        .px(px(12.))
                        .py(px(8.))
                        .child({
                            let text = self.document.text.clone();
                            let bytes = line.bytes.clone();
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .text_color(rgb(p.muted))
                                .text_size(px(12.))
                                .child(
                                    div()
                                        .min_w_0()
                                        .max_w(px(144.))
                                        .truncate()
                                        .child(language.clone()),
                                )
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
                                .text_size(px(12.5))
                                .line_height(px(20.)),
                        ),
                    BlockKind::Rule => div().h(px(1.)).w_full().bg(rgb(p.border)),
                    BlockKind::Table(alignment, rows) => div().w_full().min_w_0().child(
                        div()
                            .id(("markdown-table", i))
                            .w_full()
                            .overflow_x_scroll()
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
                                            row.text_color(rgb(p.muted))
                                                .font_weight(FontWeight::MEDIUM)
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
                                            cell.flex_1().min_w_0().px(px(8.)).py(px(5.)).child(
                                                renderer
                                                    .line(line)
                                                    .text_size(px(if index == 0 {
                                                        12.
                                                    } else {
                                                        13.
                                                    }))
                                                    .line_height(px(19.))
                                                    .text_align(match alignment.get(column) {
                                                        Some(Alignment::Right) => TextAlign::Right,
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
                    .mt(px(gap))
                    .when(
                        matches!(block.kind, BlockKind::Paragraph(_) | BlockKind::Heading(..)),
                        |b| b.max_w(px(704.)),
                    )
                    .pl(px(block.indent as f32 * 12.))
                    .when(block.quote > 0, |outer| {
                        outer
                            .border_l(px((block.quote.min(3) + 1) as f32))
                            .border_color(rgb(p.border_strong))
                            .pl(px(12. + block.indent as f32 * 12.))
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
                            let Some(target) = url.and_then(destination) else {
                                return;
                            };
                            let (desktop, message) = &self.origin;
                            let _ = desktop.update(cx, |app, cx| {
                                let session = &app.sessions[app.current];
                                if app.is_navigation_revoked(app.current) {
                                    return;
                                }
                                let visible = if self.watch {
                                    session.watch.shows_published_reply(*message, &links.text)
                                } else {
                                    session
                                        .conversation
                                        .messages
                                        .iter()
                                        .find(|m| m.id() == *message)
                                        .and_then(|m| {
                                            if self.reply {
                                                m.reply_document()
                                            } else {
                                                m.question_document()
                                            }
                                        })
                                        .is_some_and(|doc| Rc::ptr_eq(&doc, &links))
                                };
                                if !visible {
                                    return;
                                }
                                let personal = !self.watch && app.personal == Some(app.current);
                                match target {
                                    Destination::Web(url) => {
                                        app.open_dock(super::dock::Tab::Browser, window, cx);
                                        app.open_browser_url(url.to_owned(), window, cx);
                                    }
                                    Destination::Review(link) if personal && self.reply => {
                                        app.open_review_link(link, window, cx)
                                    }
                                    Destination::Source(event) if personal => {
                                        app.open_memory_source(
                                            event,
                                            *message,
                                            links.clone(),
                                            self.reply,
                                            window,
                                            cx,
                                        );
                                    }
                                    _ => {}
                                }
                            });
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
        self.line_range(line, line.bytes.clone(), false)
    }

    fn paragraph(&self, line: &Line) -> Div {
        self.line_range(line, line.bytes.clone(), true)
    }

    // Unicode lacks many script glyphs (notably the f in the risk-free rate).
    // Set the remaining simple scripts on a smaller, shifted baseline.
    fn formula_part(&self, line: &Line, bytes: Range<usize>) -> Div {
        let part = |range| self.line_range(line, range, false).w_auto();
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
                    .text_size(px(14.))
                    .line_height(px(20.))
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

    fn line_range(&self, line: &Line, bytes: Range<usize>, inline_labels: bool) -> Div {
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
        let mut labels = Vec::new();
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
            let mut background = if self.selected.contains(&start) {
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
                code.then_some(p.inline_fill)
            };
            if code {
                fonts.push((range.clone(), "Menlo".into()));
            } else if style.is_some_and(|s| s.math) {
                fonts.push((range.clone(), "Times New Roman".into()));
            }
            if style.is_some() || background.is_some() {
                let color = if link && background.is_none() {
                    Some(rgb(p.accent).into())
                } else if code && background == Some(p.inline_fill) {
                    let token = &self.text[start..edge[1]];
                    if inline_labels
                        && !link
                        && token.len() <= 32
                        && token.bytes().all(|b| b.is_ascii_graphic())
                        && style.is_some_and(|s| s.strong + s.italic + s.strike == 0)
                        && spans
                            .peek()
                            .is_some_and(|span| span.bytes == (start..edge[1]))
                    {
                        labels.push((range.start, SharedString::from(token.to_owned())));
                        background = None;
                        Some(transparent_black())
                    } else {
                        Some(rgb(p.inline_code).into())
                    }
                } else {
                    (background.is_some() || style.is_some_and(|s| s.strong > 0))
                        .then_some(rgb(p.text).into())
                };
                highlights.push((
                    range,
                    HighlightStyle {
                        color,
                        font_weight: style
                            .is_some_and(|s| s.strong > 0)
                            .then_some(FontWeight::SEMIBOLD),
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
            let visible_links: Vec<_> = line
                .spans
                .iter()
                .filter_map(|span| {
                    if !bytes.contains(&span.bytes.start) {
                        return None;
                    }
                    let name = match destination(span.style.link.as_deref()?)? {
                        Destination::Review(_) => "personal-review-link",
                        Destination::Web(_) => "markdown-web-link",
                        Destination::Source(_) => return None,
                    };
                    Some((name, span.bytes.start - bytes.start))
                })
                .collect();
        });
        div().relative().w_full().min_w_0().child(text).child(
            canvas(
                |_, _, _| (),
                move |bounds, _, window, cx| {
                    progress_replay!({
                        for (name, byte) in visible_links {
                            if let Some(position) = layout.position_for_index(byte) {
                                crate::window_replay::record_button(
                                    name,
                                    &[Bounds::new(position, size(px(6.), px(18.)))],
                                    window,
                                );
                            }
                        }
                    });
                    for (start, label) in labels {
                        paint_inline_code(&layout, start, &label, p, window, cx);
                    }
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

// GPUI uses one size per StyledText. Keep its original advances for hit testing
// and wrapping, then use the saved width for inset mono text. Only simple ASCII
// code spans take this path, so every byte is a valid break position.
fn paint_inline_code(
    layout: &TextLayout,
    start: usize,
    label: &str,
    p: &Palette,
    window: &mut Window,
    cx: &mut App,
) {
    let height = layout.line_height();
    let mut from = 0;
    while from < label.len() {
        let Some(origin) = layout.position_for_index(start + from) else {
            break;
        };
        let to = (from + 1..label.len())
            .find(|&i| {
                layout
                    .position_for_index(start + i)
                    .is_some_and(|pos| pos.y != origin.y)
            })
            .unwrap_or(label.len());
        let run = TextRun {
            len: to - from,
            font: font("Menlo"),
            color: rgb(p.inline_code).into(),
            ..Default::default()
        };
        let line = window.text_system().shape_line(
            label[from..to].to_owned().into(),
            px(12.5),
            &[run],
            None,
        );
        let width = layout
            .position_for_index(start + to)
            .filter(|end| end.y == origin.y)
            .map_or(line.width, |end| end.x - origin.x);
        let inset = ((width - line.width) / 2.).max(px(0.));
        let pos = origin + point(inset, px(0.));
        let pad = inset.min(px(4.));
        let bounds = Bounds::new(
            pos + point(-pad, (height - px(18.)) / 2.),
            size(line.width + pad * 2., px(18.)),
        );
        window.paint_quad(fill(bounds, rgb(p.inline_fill)).corner_radii(px(4.)));
        let _ = line.paint(pos, height, TextAlign::Left, None, window, cx);
        from = to;
    }
}

#[cfg(test)]
mod typography_tests {
    use super::{Document, block_spacing};

    #[test]
    fn sections_and_lists_keep_their_reading_rhythm() {
        let doc = Document::parse(
            "引言\n\n五、研究假说\n\n记录 **BTC** `risk.limit`\n\n- 成本\n- 滑点\n\n## 结论\n\n一、二、三。\n\n> 二、原文",
        );
        let gaps: Vec<_> = doc
            .blocks
            .iter()
            .enumerate()
            .map(|(i, b)| {
                block_spacing(i.checked_sub(1).map(|j| &doc.blocks[j]), b, &doc.text, true)
            })
            .collect();
        assert_eq!(gaps, [0., 20., 6., 12.75, 3.5, 20., 6., 12.75]);
        assert!(doc.text.contains("记录 BTC risk.limit"));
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
