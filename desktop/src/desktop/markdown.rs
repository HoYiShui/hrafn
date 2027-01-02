mod math;

use gpui::SharedString;
use pulldown_cmark::{Alignment, CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use std::{cell::RefCell, ops::Range, rc::Rc};

#[derive(Default)]
pub(super) struct DocumentCache(RefCell<Option<Rc<Document>>>);

impl DocumentCache {
    pub fn get(&self, source: &str) -> Rc<Document> {
        let mut cache = self.0.borrow_mut();
        if let Some(document) = cache.as_ref().filter(|doc| doc.source.as_ref() == source) {
            return document.clone();
        }
        let document = Rc::new(Document::parse(source));
        *cache = Some(document.clone());
        document
    }
}

#[derive(Default)]
pub(super) struct Document {
    pub source: SharedString,
    pub text: SharedString,
    pub blocks: Vec<Block>,
}

pub(super) struct Block {
    pub quote: usize,
    pub indent: usize,
    pub kind: BlockKind,
}

pub(super) enum BlockKind {
    Paragraph(Line),
    Formula(Line, Option<math::Fraction>),
    Heading(u8, Line),
    Code(String, Line),
    Table(Vec<Alignment>, Vec<Vec<Line>>),
    Rule,
}

#[derive(Default)]
pub(super) struct Line {
    pub bytes: Range<usize>,
    pub spans: Vec<Span>,
}

#[derive(Clone, Default, PartialEq, Eq)]
pub(super) struct Inline {
    pub strong: u32,
    pub italic: u32,
    pub strike: u32,
    pub code: bool,
    pub math: bool,
    pub link: Option<SharedString>,
}

pub(super) struct Span {
    pub bytes: Range<usize>,
    pub style: Inline,
}

#[derive(Default)]
struct Builder {
    text: String,
    blocks: Vec<Block>,
    line: Option<Line>,
    inline: Inline,
    quote: usize,
    lists: Vec<Option<u64>>,
    marker: Option<String>,
    code: Option<String>,
    table: Option<(Vec<Alignment>, Vec<Vec<Line>>)>,
}

impl Document {
    pub fn parse(source: &str) -> Self {
        let options = Options::ENABLE_TABLES
            | Options::ENABLE_STRIKETHROUGH
            | Options::ENABLE_TASKLISTS
            | Options::ENABLE_MATH;
        let mut doc = Builder::default();
        let escaped = math::escape_prices(source, options);
        let markdown = math::normalize_delimiters(&escaped, options);
        let mut events = Parser::new_ext(&markdown, options)
            .into_offset_iter()
            .peekable();
        while let Some((event, range)) = events.next() {
            match event {
                Event::Start(Tag::BlockQuote(_)) => doc.quote += 1,
                Event::End(TagEnd::BlockQuote(_)) => doc.quote -= 1,
                Event::Start(Tag::List(next)) => {
                    if doc.line.is_some() || doc.marker.is_some() {
                        doc.finish(BlockKind::Paragraph);
                    }
                    doc.lists.push(next);
                }
                Event::End(TagEnd::List(_)) => {
                    doc.lists.pop();
                }
                Event::Start(Tag::Item) => {
                    doc.marker = Some(match doc.lists.last_mut().and_then(Option::as_mut) {
                        Some(number) => {
                            let marker = format!("{number}. ");
                            *number = number.saturating_add(1);
                            marker
                        }
                        None => "• ".into(),
                    });
                }
                Event::End(TagEnd::Item) => {
                    if doc.marker.is_some() || doc.line.is_some() {
                        doc.finish(BlockKind::Paragraph);
                    }
                }
                Event::End(TagEnd::Paragraph) if doc.line.is_some() => {
                    doc.finish(BlockKind::Paragraph)
                }
                Event::End(TagEnd::Heading(level)) => {
                    doc.finish(|line| BlockKind::Heading(level as u8, line))
                }
                Event::Start(Tag::CodeBlock(kind)) => {
                    doc.code = Some(match kind {
                        CodeBlockKind::Fenced(info) => {
                            info.split_whitespace().next().unwrap_or_default().into()
                        }
                        CodeBlockKind::Indented => String::new(),
                    });
                }
                Event::End(TagEnd::CodeBlock) => {
                    let language = doc.code.take().unwrap_or_default();
                    if doc.text.ends_with('\n')
                        && doc.line.as_ref().is_some_and(|line| !line.bytes.is_empty())
                    {
                        doc.text.pop();
                        doc.line.as_mut().unwrap().bytes.end -= 1;
                    }
                    doc.finish(|line| BlockKind::Code(language, line));
                }
                Event::Start(Tag::Table(alignment)) => doc.table = Some((alignment, Vec::new())),
                Event::Start(Tag::TableHead | Tag::TableRow) => {
                    if let Some((_, rows)) = &mut doc.table {
                        rows.push(Vec::new());
                    }
                }
                Event::Start(Tag::TableCell) => {
                    let has_previous_cell = doc
                        .table
                        .as_ref()
                        .and_then(|(_, rows)| rows.last())
                        .is_some_and(|row| !row.is_empty());
                    doc.start(if has_previous_cell { "\t" } else { "\n" });
                }
                Event::End(TagEnd::TableCell) => {
                    let line = doc.line.take().unwrap_or_default();
                    if let Some(row) = doc.table.as_mut().and_then(|(_, rows)| rows.last_mut()) {
                        row.push(line);
                    }
                }
                Event::End(TagEnd::Table) => {
                    if let Some((alignment, rows)) = doc.table.take() {
                        doc.push(BlockKind::Table(alignment, rows));
                    }
                }
                Event::Start(Tag::Strong) => doc.inline.strong += 1,
                Event::End(TagEnd::Strong) => doc.inline.strong -= 1,
                Event::Start(Tag::Emphasis) => doc.inline.italic += 1,
                Event::End(TagEnd::Emphasis) => doc.inline.italic -= 1,
                Event::Start(Tag::Strikethrough) => doc.inline.strike += 1,
                Event::End(TagEnd::Strikethrough) => doc.inline.strike -= 1,
                Event::Start(Tag::Link { dest_url, .. }) => {
                    doc.inline.link = Some(dest_url.to_string().into())
                }
                Event::End(TagEnd::Link) => doc.inline.link = None,
                Event::InlineMath(ref text) | Event::DisplayMath(ref text) => {
                    let display = matches!(event, Event::DisplayMath(_)) && doc.table.is_none();
                    if display && doc.line.is_some() {
                        doc.finish(BlockKind::Paragraph);
                    }
                    let (rendered, fraction) = math::format_formula(text)
                        .unwrap_or_else(|| (escaped[range].to_owned(), None));
                    doc.inline.math = true;
                    doc.append(&rendered);
                    doc.inline.math = false;
                    if display {
                        doc.finish(|line| BlockKind::Formula(line, fraction));
                    }
                }
                Event::Code(text) => {
                    doc.inline.code = true;
                    doc.append(&text);
                    doc.inline.code = false;
                }
                Event::Html(text) => {
                    for line in text.split_inclusive('\n') {
                        let trimmed = line.trim();
                        if matches!(trimmed, "<details>" | "</details>") {
                            continue;
                        }
                        if let Some(title) = trimmed
                            .strip_prefix("<summary>")
                            .and_then(|t| t.strip_suffix("</summary>"))
                        {
                            doc.inline.strong += 1;
                            doc.append(title);
                            doc.inline.strong -= 1;
                            doc.finish(BlockKind::Paragraph);
                        } else {
                            doc.append(line);
                        }
                    }
                }
                Event::Text(text) | Event::InlineHtml(text) => doc.append(&text),
                Event::End(TagEnd::HtmlBlock) => doc.finish(BlockKind::Paragraph),
                Event::SoftBreak | Event::HardBreak => {
                    if doc.table.is_some()
                        || (doc.line.is_some()
                            && !matches!(events.peek(), Some((Event::DisplayMath(_), _))))
                    {
                        doc.append("\n");
                    }
                }
                Event::Rule => {
                    doc.append("────────");
                    doc.finish(|_| BlockKind::Rule);
                }
                Event::TaskListMarker(checked) => {
                    doc.marker = None;
                    doc.append(if checked { "☑ " } else { "☐ " });
                }
                _ => (),
            }
        }
        if doc.line.is_some() {
            doc.finish(BlockKind::Paragraph);
        }
        if doc.text.is_empty() && !source.is_empty() && doc.blocks.is_empty() {
            doc.append(source);
            doc.finish(BlockKind::Paragraph);
        }
        Self {
            source: source.to_owned().into(),
            text: doc.text.into(),
            blocks: doc.blocks,
        }
    }
}

impl Builder {
    fn start(&mut self, separator: &str) {
        if !self.text.is_empty() {
            self.text.push_str(separator);
        }
        let start = self.text.len();
        self.line = Some(Line {
            bytes: start..start,
            spans: Vec::new(),
        });
    }

    fn append(&mut self, text: &str) {
        if self.line.is_none() {
            self.start(if self.lists.is_empty() { "\n\n" } else { "\n" });
        }
        if let Some(marker) = self.marker.take() {
            self.text.push_str(&marker);
        }
        let start = self.text.len();
        self.text.push_str(text);
        let end = self.text.len();
        let line = self.line.as_mut().unwrap();
        line.bytes.end = end;
        if start != end && self.inline != Inline::default() {
            if let Some(span) = line
                .spans
                .last_mut()
                .filter(|span| span.bytes.end == start && span.style == self.inline)
            {
                span.bytes.end = end;
            } else {
                line.spans.push(Span {
                    bytes: start..end,
                    style: self.inline.clone(),
                });
            }
        }
    }

    fn finish(&mut self, kind: impl FnOnce(Line) -> BlockKind) {
        if self.marker.is_some() || self.line.is_none() {
            self.append("");
        }
        let line = self.line.take().unwrap();
        self.push(kind(line));
    }

    fn push(&mut self, kind: BlockKind) {
        self.blocks.push(Block {
            quote: self.quote,
            indent: self.lists.len().min(5),
            kind,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_source_index_readable_and_preserves_quoted_html() {
        let raw = "<details>\n<summary>原始记录索引</summary>\n\n- **来源** `abc`\n\n</details>";
        let doc = Document::parse(raw);
        assert_eq!(doc.source.as_ref(), raw);
        assert!(!doc.text.contains('<'));
        assert!(doc.text.contains("原始记录索引") && doc.text.contains("来源 abc"));
        let code = Document::parse("```html\n<details>\n<summary>标题</summary>\n</details>\n```");
        assert!(code.text.contains("<summary>标题</summary>"));
    }

    #[test]
    fn keeps_selectable_text_in_visual_order_and_utf8_spans() {
        let doc = Document::parse(
            "# 标题\n\n> **粗 _斜_** ~~删~~ `**代码**`\n\n3. 第一项\n   - 子项\n\n| 左 | 右 |\n| --- | ---: |\n| [报告](https://example.com/) | 12 |\n\n```rs\nlet x = 1;\n```",
        );
        assert_eq!(
            doc.text.as_ref(),
            "标题\n\n粗 斜 删 **代码**\n3. 第一项\n• 子项\n左\t右\n报告\t12\n\nlet x = 1;"
        );
        let BlockKind::Paragraph(line) = &doc.blocks[1].kind else {
            panic!("quote")
        };
        assert_eq!(doc.blocks[1].quote, 1);
        assert!(line.spans.iter().any(|s| s.style.strong == 1
            && s.style.italic == 1
            && &doc.text[s.bytes.clone()] == "斜"));
        let BlockKind::Table(alignment, rows) = &doc.blocks[4].kind else {
            panic!("table")
        };
        assert_eq!(alignment, &[Alignment::None, Alignment::Right]);
        assert_eq!(
            rows[1][0].spans[0].style.link.as_deref(),
            Some("https://example.com/")
        );
    }

    #[test]
    fn separates_display_formulas_and_keeps_source_for_copy() {
        let source = r"收益 $r_t = 12.5\%$ 与 \(\sigma^2\)
$$
\text{Sharpe} = \frac{\bar{r}-r_f}{\sigma_r}\sqrt{252}
$$
\[D_t = 1 - \frac{P_t}{\max_{s\le t} P_s}\]
结束";
        let doc = Document::parse(source);
        assert_eq!(doc.source.as_ref(), source);
        assert_eq!(doc.blocks.len(), 4, "{}", doc.text);
        assert!(
            doc.text.starts_with("收益 rₜ = 12.5% 与 σ²\n\nSharpe"),
            "{}",
            doc.text
        );
        for (block, top, bottom) in [(1, "r̄-r_f", "σᵣ"), (2, "Pₜ", "max_(s≤ t) Pₛ")] {
            let BlockKind::Formula(line, Some(fraction)) = &doc.blocks[block].kind else {
                panic!("{}", doc.text)
            };
            let text = &doc.text[line.bytes.clone()];
            assert_eq!(&text[fraction.numerator.clone()], top);
            assert_eq!(&text[fraction.denominator.clone()], bottom);
        }
    }

    #[test]
    fn preserves_money_code_and_unsupported_math() {
        let source = r"$10–$20 和 $1,200 到 $2,000，`$x^2$` 与 `\(r_t\)`

```
\[x^2\]
```

$\unknown{r_t}$ 和 \(\bad{x}\) 与 $\frac{1}$";
        let doc = Document::parse(source);
        assert_eq!(
            doc.text.as_ref(),
            source.replace('`', "").replace("\n\n\n", "\n\n")
        );
        assert_eq!(
            Document::parse(r"尚未写完 $\sqrt{252").text.as_ref(),
            r"尚未写完 $\sqrt{252"
        );
    }

    #[test]
    fn keeps_streaming_text_and_unclosed_fences_visible() {
        let doc = Document::parse("约 **712 美元**，先核对。\n下一行 **未完\n\n```sql\nselect 1");
        assert_eq!(
            doc.text.as_ref(),
            "约 712 美元，先核对。\n下一行 **未完\n\nselect 1"
        );
        let BlockKind::Code(language, _) = &doc.blocks[1].kind else {
            panic!("code")
        };
        assert_eq!(language, "sql");
    }
}
