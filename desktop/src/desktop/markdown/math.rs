//! A selectable linear notation for common research formulas. Reject the whole
//! expression if a command or grouping cannot be represented faithfully.
use pulldown_cmark::{Event, Options, Parser, Tag};
use std::{borrow::Cow, ops::Range};

// A dollar amount can otherwise consume the opening dollar of a later
// formula or code span before Markdown has a chance to recognize the code.
pub(super) fn escape_prices(source: &str, options: Options) -> Cow<'_, str> {
    if !source
        .as_bytes()
        .windows(2)
        .any(|pair| pair[0] == b'$' && pair[1].is_ascii_digit())
    {
        return Cow::Borrowed(source);
    }
    let mut escaped = String::new();
    let mut cursor = 0;
    let mut code = false;
    for (event, range) in Parser::new_ext(source, options - Options::ENABLE_MATH).into_offset_iter()
    {
        match event {
            Event::Start(Tag::CodeBlock(_)) => code = true,
            Event::End(pulldown_cmark::TagEnd::CodeBlock) => code = false,
            Event::Text(_) if !code => {
                for (offset, _) in source[range.clone()].match_indices('$') {
                    let at = range.start + offset;
                    let tail = &source[at + 1..];
                    if !tail.as_bytes().first().is_some_and(u8::is_ascii_digit)
                        || source[..at].ends_with(['$', '\\'])
                    {
                        continue;
                    }
                    if let Some((body, rest)) = tail.split_once('$')
                        && !body.contains(['`', '\n'])
                        && !body.ends_with(char::is_whitespace)
                        && !body.ends_with(['，', '。', '：', '、'])
                        && !rest.as_bytes().first().is_some_and(u8::is_ascii_digit)
                    {
                        continue;
                    }
                    escaped.push_str(&source[cursor..at]);
                    escaped.push('\\');
                    cursor = at;
                }
            }
            _ => (),
        }
    }
    if escaped.is_empty() {
        return Cow::Borrowed(source);
    }
    escaped.push_str(&source[cursor..]);
    Cow::Owned(escaped)
}

// Keep Markdown offsets byte-for-byte compatible with the original so that
// unsupported expressions can fall back to their exact delimiters.
pub(super) fn normalize_delimiters(source: &str, options: Options) -> Cow<'_, str> {
    let mut result = Cow::Borrowed(source);
    if !source.contains(r"\(") && !source.contains(r"\[") {
        return result;
    }
    let protected = Parser::new_ext(source, options)
        .into_offset_iter()
        .filter_map(|(event, range)| {
            matches!(
                event,
                Event::Code(_)
                    | Event::Start(Tag::CodeBlock(_))
                    | Event::InlineMath(_)
                    | Event::DisplayMath(_)
                    | Event::Html(_)
                    | Event::InlineHtml(_)
            )
            .then_some(range)
        });
    let mut start = 0;
    for end in protected.chain(std::iter::once(source.len()..source.len())) {
        let mut pending = None;
        let mut escapes = source[start..end.start].match_indices('\\');
        while let Some((offset, _)) = escapes.next() {
            let at = start + offset;
            match source.as_bytes().get(at + 1) {
                Some(b'\\') => {
                    escapes.next();
                }
                Some(ch @ (b'(' | b'[')) => pending = Some((at, *ch)),
                Some(ch @ (b')' | b']')) => {
                    if let Some((open, left)) = pending.take()
                        && matches!((left, *ch), (b'(', b')') | (b'[', b']'))
                        && at > open + 2
                        && !source[open..at].contains("\n\n")
                    {
                        let (begin, close) = if left == b'(' {
                            ("${", "}$")
                        } else {
                            ("$$", "$$")
                        };
                        result.to_mut().replace_range(open..open + 2, begin);
                        result.to_mut().replace_range(at..at + 2, close);
                    }
                }
                _ => (),
            }
        }
        start = end.end;
    }
    result
}

pub(crate) struct Fraction {
    pub numerator: Range<usize>,
    pub denominator: Range<usize>,
}

pub(super) fn format_formula(input: &str) -> Option<(String, Option<Fraction>)> {
    let mut formula = Formula(input.trim(), None);
    let result = formula.sequence(0)?;
    // An escaped literal underscore must not be interpreted as a script by the stacked view.
    if input.contains(r"\_") {
        formula.1 = None;
    }
    (!result.is_empty()).then_some((result, formula.1))
}

struct Formula<'a>(&'a str, Option<Fraction>);

impl Formula<'_> {
    fn take(&mut self) -> Option<char> {
        let ch = self.0.chars().next()?;
        self.0 = &self.0[ch.len_utf8()..];
        Some(ch)
    }

    fn sequence(&mut self, depth: usize) -> Option<String> {
        let mut text = String::new();
        while !self.0.is_empty() {
            if self.0.starts_with('}') {
                self.take();
                return (depth > 0).then_some(text);
            }
            text.push_str(&self.atom(depth, text.len())?);
        }
        (depth == 0).then_some(text)
    }

    fn argument(&mut self, depth: usize) -> Option<String> {
        self.0 = self.0.trim_start();
        let value = self.atom(depth + 1, 0)?;
        (!value.is_empty()).then_some(value)
    }

    fn atom(&mut self, depth: usize, offset: usize) -> Option<String> {
        if depth > 32 {
            return None;
        }
        match self.take()? {
            '{' => self.sequence(depth + 1),
            '}' | '&' => None,
            op @ ('_' | '^') => {
                let value = self.argument(depth)?;
                let alphabet = if op == '_' {
                    "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ"
                } else {
                    "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵉʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛˣ"
                };
                let script = value
                    .chars()
                    .map(|ch| {
                        alphabet
                            .chars()
                            .nth("0123456789+-=()aehijklmnoprstuvx".find(ch)?)
                    })
                    .collect::<Option<String>>();
                Some(script.unwrap_or_else(|| {
                    if value.chars().count() == 1 {
                        format!("{op}{value}")
                    } else {
                        format!("{op}({value})")
                    }
                }))
            }
            '\\' => {
                let len = self.0.bytes().take_while(u8::is_ascii_alphabetic).count();
                if len == 0 {
                    return Some(match self.take()? {
                        '\\' => "\n".into(),
                        ',' | ';' | ':' | ' ' => " ".into(),
                        '!' => String::new(),
                        ch @ ('%' | '$' | '_' | '{' | '}' | '|') => ch.into(),
                        _ => return None,
                    });
                }
                let (name, rest) = self.0.split_at(len);
                self.0 = rest;
                Some(
                    match name {
                        "frac" | "dfrac" | "tfrac" => {
                            let top = self.argument(depth)?;
                            let bottom = self.argument(depth)?;
                            let fraction = format!("({top}) / ({bottom})");
                            if depth == 0 && self.1.is_none() {
                                let numerator = offset + 1..offset + 1 + top.len();
                                let end = offset + fraction.len() - 1;
                                self.1 = Some(Fraction {
                                    numerator,
                                    denominator: end - bottom.len()..end,
                                });
                            }
                            return Some(fraction);
                        }
                        "sqrt" if !rest.trim_start().starts_with('[') => {
                            return Some(format!("√({})", self.argument(depth)?));
                        }
                        "mathrm" | "text" | "operatorname" | "mathbf" => {
                            return self.argument(depth);
                        }
                        "mathbb" => {
                            return Some(
                                match self.argument(depth)?.as_str() {
                                    "E" => "𝔼",
                                    "R" => "ℝ",
                                    "P" => "ℙ",
                                    _ => return None,
                                }
                                .into(),
                            );
                        }
                        "bar" | "hat" | "overline" => {
                            let value = self.argument(depth)?;
                            if value.chars().count() != 1 {
                                return None;
                            }
                            return Some(value + if name == "hat" { "\u{302}" } else { "\u{304}" });
                        }
                        "left" | "right" => "",
                        "quad" | "qquad" => "  ",
                        "max" | "min" | "log" | "ln" | "exp" | "lim" => name,
                        "alpha" => "α",
                        "beta" => "β",
                        "gamma" => "γ",
                        "delta" => "δ",
                        "Delta" => "Δ",
                        "mu" => "μ",
                        "sigma" => "σ",
                        "Sigma" => "Σ",
                        "rho" => "ρ",
                        "epsilon" => "ε",
                        "lambda" => "λ",
                        "pi" => "π",
                        "theta" => "θ",
                        "tau" => "τ",
                        "times" => "×",
                        "cdot" => "·",
                        "pm" => "±",
                        "div" => "÷",
                        "le" | "leq" => "≤",
                        "ge" | "geq" => "≥",
                        "neq" => "≠",
                        "approx" => "≈",
                        "sum" => "∑",
                        "prod" => "∏",
                        "infty" => "∞",
                        "to" | "rightarrow" => "→",
                        _ => return None,
                    }
                    .into(),
                )
            }
            ch => Some(ch.into()),
        }
    }
}
