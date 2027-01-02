// Lucide (ISC), matching the native sidebar toolbar's 24-unit viewbox and stroke.
macro_rules! lucide {
    ($body:literal) => {
        concat!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">"#,
            $body,
            "</svg>",
        )
        .as_bytes()
    };
}

pub(super) const TOGGLE: &[u8] = lucide!(
    r#"<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 14v1M9 19v2M9 3v2M9 9v1"/>"#
);
pub(super) const BACK: &[u8] = lucide!(r#"<path d="m15 18-6-6 6-6"/>"#);
pub(super) const FORWARD: &[u8] = lucide!(r#"<path d="m9 18 6-6-6-6"/>"#);
pub(super) const SEARCH: &[u8] =
    lucide!(r#"<path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/>"#);
pub(super) const NEW: &[u8] = lucide!(
    r#"<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>"#
);
