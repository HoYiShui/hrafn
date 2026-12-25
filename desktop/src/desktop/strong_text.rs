use gpui::SharedString;
use pulldown_cmark::{Event, Parser, Tag};
use std::ops::Range;

pub(super) fn format_strong_text(source: SharedString) -> (SharedString, Vec<Range<usize>>) {
    if !source.contains("**") && !source.contains("__") {
        return (source, Vec::new());
    }
    let mut delimiters = Vec::new();
    for (event, range) in Parser::new(&source).into_offset_iter() {
        if matches!(event, Event::Start(Tag::Strong))
            && let Some(markup) = source.get(range.clone())
            && ((markup.starts_with("**") && markup.ends_with("**"))
                || (markup.starts_with("__") && markup.ends_with("__")))
        {
            delimiters.push((range.start, true));
            delimiters.push((range.end - 2, false));
        }
    }
    if delimiters.is_empty() {
        return (source, Vec::new());
    }
    delimiters.sort_unstable();
    let mut text = String::with_capacity(source.len() - delimiters.len() * 2);
    let mut ranges = Vec::new();
    let mut last = 0;
    let mut depth = 0;
    let mut start = 0;
    for (index, opening) in delimiters {
        text.push_str(&source[last..index]);
        if opening {
            if depth == 0 {
                start = text.len();
            }
            depth += 1;
        } else {
            depth -= 1;
            if depth == 0 {
                ranges.push(start..text.len());
            }
        }
        last = index + 2;
    }
    text.push_str(&source[last..]);
    (text.into(), ranges)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn applies_matched_strong_and_preserves_literal_stars() {
        let source: SharedString =
            "约 **712 美元**，__含手续费__。`**代码**`、\\**字面星号、**未完\n\n```\n**原样**\n```"
                .into();
        let (text, ranges) = format_strong_text(source.clone());
        assert_eq!(
            text.as_ref(),
            "约 712 美元，含手续费。`**代码**`、\\**字面星号、**未完\n\n```\n**原样**\n```"
        );
        assert_eq!(
            ranges
                .iter()
                .map(|range| &text[range.clone()])
                .collect::<Vec<_>>(),
            ["712 美元", "含手续费"]
        );
        assert!(source.contains("**712 美元**"));
    }

    #[test]
    fn formats_nested_and_adjacent_strong_with_utf8_ranges() {
        let (text, ranges) = format_strong_text("**甲 __乙__**，**丙**".into());
        assert_eq!(text.as_ref(), "甲 乙，丙");
        assert_eq!(
            ranges
                .iter()
                .map(|range| &text[range.clone()])
                .collect::<Vec<_>>(),
            ["甲 乙", "丙"]
        );
    }
}
