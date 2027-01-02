#[cfg(target_os = "macos")]
use std::cell::OnceCell;

#[cfg(target_os = "macos")]
use gpui::{AppContext, Entity};
use gpui::{Context, Div, ParentElement, Styled, Window, div};

use super::Desktop;

#[cfg(target_os = "macos")]
mod mac;

#[cfg(target_os = "macos")]
mod view;

#[cfg(target_os = "macos")]
use view::Browser;

#[derive(Default)]
pub(super) struct SessionBrowser {
    #[cfg(target_os = "macos")]
    view: OnceCell<Entity<Browser>>,
}

impl Desktop {
    pub(super) fn browser_panel(&self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let panel = div().size_full().min_w_0().min_h_0();
        #[cfg(target_os = "macos")]
        {
            let session = &self.sessions[self.current];
            if self.is_settings_open() || self.navigation.has_overlay() || session.watch.open {
                return panel;
            }
            panel.child(self.browser_view(window, cx))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (window, cx);
            panel.child("内置浏览器仅支持 macOS")
        }
    }

    pub(super) fn open_browser_url(
        &mut self,
        url: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        #[cfg(target_os = "macos")]
        self.browser_view(window, cx)
            .update(cx, |browser, cx| browser.open_url(&url, window, cx));
        #[cfg(not(target_os = "macos"))]
        let _ = (url, window, cx);
    }

    #[cfg(target_os = "macos")]
    fn browser_view(&self, window: &mut Window, cx: &mut Context<Self>) -> Entity<Browser> {
        let index = self.current;
        self.sessions[index]
            .browser
            .view
            .get_or_init(|| {
                let browser = cx.new(|cx| Browser::new(window, cx));
                cx.subscribe(&browser, move |app, browser, quote: &view::Quote, cx| {
                    if app.current == index {
                        let notice = app.append_browser_selection(quote, cx);
                        browser.update(cx, |browser, cx| browser.set_notice(notice, cx));
                    }
                })
                .detach();
                browser
            })
            .clone()
    }

    #[cfg(target_os = "macos")]
    fn append_browser_selection(
        &mut self,
        quote: &view::Quote,
        cx: &mut Context<Self>,
    ) -> &'static str {
        let session = &self.sessions[self.current];
        let field = session.field.read(cx);
        if !session.ready
            || self.is_shared_personal_archive(self.current)
            || !session.continuity.can_edit()
            || field.is_disabled()
            || field.edits().1
        {
            return "当前草稿不可编辑，未加入引用";
        }
        let draft = field.committed();
        let Some(selection) = build_browser_quote(draft, quote) else {
            return "当前草稿接近长度上限，无法加入引用";
        };
        let end = draft.len();
        session.field.update(cx, |field, cx| {
            field.select(end..end, cx);
            field.insert(&selection, cx);
        });
        "已引用到当前草稿"
    }
}

#[cfg(target_os = "macos")]
fn build_browser_quote(draft: &str, quote: &view::Quote) -> Option<String> {
    let source = format!("> 来源 {}\n", quote.url);
    let available = super::attachment::LIMIT
        .checked_sub(draft.encode_utf16().count())?
        .checked_sub(source.encode_utf16().count())?;
    let mut selection = super::conversation_actions::build_quote(
        &quote.text,
        "网页选区",
        !draft.is_empty(),
        available,
    )?;
    selection.insert_str(selection.len() - 1, &source);
    Some(selection)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::{build_browser_quote, view::Quote};

    #[test]
    fn webpage_quote_preserves_source_within_draft_budget() {
        let quote = Quote {
            url: "https://example.org/page".into(),
            text: "一行\n📉 二行\n".repeat(900),
        };
        let draft = "📈".repeat(1970);
        let selection = build_browser_quote(&draft, &quote).unwrap();
        assert!(selection.starts_with("\n\n> 引用网页选区（仅作上下文）\n> 一行\n> 📉 二行"));
        assert!(selection.contains("引用已截短"));
        assert!(selection.ends_with("> 来源 https://example.org/page\n\n"));
        assert!((draft + &selection).encode_utf16().count() <= 4096);
        assert!(build_browser_quote(&"x".repeat(4096), &quote).is_none());
    }
}
