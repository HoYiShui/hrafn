use super::*;
use std::ops::Range;

// Offsets in Ely are UTF-8 byte boundaries. Keep the rest of the paragraph
// untouched, including text beyond the caret on a partly selected line.
fn list_break(text: &str, selection: Range<usize>) -> Option<(Range<usize>, String)> {
    let before = text.get(..selection.start)?;
    let start = before.rfind('\n').map_or(0, |i| i + 1);
    let line = &before[start..];
    let space = [' ', '\t'];
    let trimmed = line.trim_start_matches(space);
    let indent = &line[..line.len() - trimmed.len()];
    let (marker, tail) = trimmed.split_once(space)?;
    let mut body = tail.trim_start_matches(space);
    let prefix = if matches!(marker, "-" | "*" | "+") {
        if let Some(rest) = ["[ ]", "[x]", "[X]"]
            .into_iter()
            .find_map(|task| body.strip_prefix(task))
            && rest.starts_with(space)
        {
            body = rest.trim_start_matches(space);
            format!("{marker} [ ]")
        } else {
            marker.to_owned()
        }
    } else {
        let sign = marker.chars().last()?;
        if !matches!(sign, '.' | ')') {
            return None;
        }
        let digits = &marker[..marker.len() - 1];
        if !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let next = digits.parse::<u64>().ok()?.checked_add(1)?;
        format!("{next}{sign}")
    };
    let after = text.get(selection.end..)?.split('\n').next()?;
    if selection.is_empty() && body.trim().is_empty() && after.trim().is_empty() {
        return Some((start..selection.end + after.len(), String::new()));
    }
    Some((selection, format!("\n{indent}{prefix} ")))
}

pub(super) fn insert_break(input: &mut TextInput, cx: &mut Context<TextInput>) {
    if input.edits().1 {
        return;
    }
    if let Some((range, text)) = list_break(input.text(), input.selection()) {
        input.select(range, cx);
        input.insert(&text, cx);
    } else {
        input.insert("\n", cx);
    }
}

#[cfg(test)]
mod tests {
    use super::list_break;

    #[test]
    fn continues_indented_lists_and_exits_empty_items_without_replacing_other_lines() {
        for (line, suffix) in [
            ("  - [x] 复核", "\n  - [ ] "),
            ("9. 🐦", "\n10. "),
            ("\t3) 记录", "\n\t4) "),
            ("+ 总结", "\n+ "),
        ] {
            let i = line.len();
            assert_eq!(list_break(line, i..i), Some((i..i, suffix.into())));
        }
        let head = "复盘\n".len();
        let end = head + "- [ ] ".len();
        assert_eq!(
            list_break("复盘\n- [ ] \n其他", end..end),
            Some((head..end, String::new()))
        );
        assert_eq!(list_break("- 复盘", 2..5), Some((2..5, "\n- ".into())));
        for line in [
            "0.5 BTC",
            "-3. 价格",
            "2026-12-28",
            "18446744073709551615. 超长",
        ] {
            assert_eq!(list_break(line, line.len()..line.len()), None);
        }
    }
}
