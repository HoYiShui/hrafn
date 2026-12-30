use std::{rc::Rc, time::Duration};

use ely_core::{
    buttons::{Button, ButtonVariant},
    forms::{Input, InputEvent, TextInput},
    i18n,
    primitives::{FocusRing, Icon, IconName},
    theme::{ActiveTheme, ControlSize, IconSize, Radius},
};
use gpui::{prelude::FluentBuilder, *};
use url::Url;

use super::mac::{NativeTab, Page, Profile, Surface, is_web_address};
use crate::{
    desktop::{
        layout::{button, row},
        motion::HoverFade,
        tooltip::{Tooltip, TooltipExt},
    },
    palette::Palette,
};

const MAX_TABS: usize = 16;

// IconButton's tooltip also supplies its AX name. Keep the browser control's
// AX and input behavior on the same element that anchors the shared tooltip.
fn browser_icon_button(
    id: &'static str,
    icon: IconName,
    label: &'static str,
    disabled: bool,
    cx: &App,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    let theme = cx.theme();
    let colors = &theme.colors;
    let button = div()
        .id(id)
        .role(Role::Button)
        .aria_label(label)
        .flex()
        .flex_none()
        .items_center()
        .justify_center()
        .size(theme.control_height(ControlSize::Md))
        .rounded(theme.radius(Radius::Md))
        .bg(transparent_black())
        .border_1()
        .border_color(transparent_black())
        .child(Icon::new(icon).size(IconSize::Sm).color(colors.fg));
    if disabled {
        return button
            .aria_description(i18n::text(cx, "state.unavailable", &[]))
            .a11y_synthetic_children(|nodes| nodes.parent_node().set_disabled())
            .opacity(0.45)
            .cursor_not_allowed()
            .into_any_element();
    }
    let hover_fill = colors.hover;
    let button = button
        .desktop_tip(Tooltip::text(label))
        .cursor_pointer()
        .tab_index(0)
        .active(|style| style.bg(colors.active))
        .focus_ring(cx)
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .on_click(on_click);
    HoverFade {
        id,
        duration: Duration::from_millis(120),
        build: move |progress| button.bg(hover_fill.opacity(progress)),
    }
    .into_any_element()
}

struct Tab {
    id: u64,
    field: Entity<TextInput>,
    address: String,
    opened: bool,
    native: Option<Rc<NativeTab>>,
    page: Page,
    notice: Option<String>,
    error: Option<String>,
}

pub(super) struct Quote {
    pub url: String,
    pub text: String,
}
impl EventEmitter<Quote> for Browser {}

pub(super) struct Browser {
    profile: Option<Profile>,
    tabs: Vec<Tab>,
    active: usize,
    next_id: u64,
    tab_scroll: ScrollHandle,
}

impl Browser {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut browser = Self {
            profile: None,
            tabs: Vec::new(),
            active: 0,
            next_id: 0,
            tab_scroll: ScrollHandle::new(),
        };
        browser.add_tab(window, cx);
        browser
    }

    fn add_tab(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.tabs.len() == MAX_TABS {
            return;
        }
        let id = self.next_id;
        self.next_id += 1;
        let field = cx.new(|cx| {
            TextInput::new(window, cx)
                .label("网页地址")
                .placeholder("输入网页地址")
        });
        cx.subscribe_in(&field, window, move |browser, field, event, window, cx| {
            if *event == InputEvent::Submit && browser.tabs[browser.active].id == id {
                let address = field.read(cx).committed().to_owned();
                browser.load(&address, window, cx);
            }
        })
        .detach();
        self.tabs.push(Tab {
            id,
            field,
            address: String::new(),
            opened: false,
            native: None,
            page: Page::default(),
            notice: None,
            error: None,
        });
        self.select_tab(self.tabs.len() - 1, cx);
    }

    pub fn open_url(&mut self, address: &str, window: &mut Window, cx: &mut Context<Self>) {
        match normalize_address(address) {
            Ok(url) => {
                if let Some(index) = self.tabs.iter().position(|tab| tab.address == url) {
                    self.select_tab(index, cx);
                    return;
                }
                if self.tabs[self.active].opened {
                    if self.tabs.len() == MAX_TABS {
                        self.tabs[self.active].notice =
                            Some("标签页已达上限，请先关闭一个标签页".into());
                        cx.notify();
                        return;
                    }
                    self.add_tab(window, cx);
                }
                self.load(&url, window, cx);
            }
            Err(error) => {
                self.tabs[self.active].notice = Some(error.into());
                cx.notify();
            }
        }
    }

    fn load(&mut self, address: &str, window: &mut Window, cx: &mut Context<Self>) {
        let tab = &mut self.tabs[self.active];
        let address = match normalize_address(address) {
            Ok(address) => address,
            Err(error) => {
                tab.notice = Some(error.into());
                cx.notify();
                return;
            }
        };
        tab.opened = true;
        tab.address = address.clone();
        tab.field
            .update(cx, |field, cx| field.set_text(address.clone(), cx));
        tab.notice = None;
        let loaded = (|| {
            let profile = self.profile.get_or_insert_with(Profile::new);
            if tab.native.is_none() {
                tab.native = Some(NativeTab::new(window, profile)?);
            }
            let native = tab.native.as_ref().unwrap();
            native.load(&address)?;
            tab.page = native.page();
            Ok::<_, String>(())
        })();
        tab.error = loaded.err();
        cx.notify();
    }

    fn select_tab(&mut self, index: usize, cx: &mut Context<Self>) {
        if index != self.active {
            if let Some(tab) = self
                .tabs
                .get(self.active)
                .and_then(|tab| tab.native.as_ref())
            {
                tab.hide();
            }
            self.active = index;
        }
        self.tab_scroll.scroll_to_item(index);
        self.update_page(cx);
        cx.notify();
    }

    fn close_tab(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let tab = self.tabs.remove(index);
        if let Some(native) = tab.native {
            native.hide();
        }
        self.active = if index < self.active {
            self.active - 1
        } else {
            self.active.min(self.tabs.len().saturating_sub(1))
        };
        if self.tabs.is_empty() {
            self.add_tab(window, cx);
            self.focus_address(window, cx);
        } else {
            self.select_tab(self.active, cx);
        }
    }

    fn focus_address(&self, window: &mut Window, cx: &mut Context<Self>) {
        let field = self.tabs[self.active].field.read(cx);
        window.focus(&field.focus().clone(), cx);
    }

    fn update_page(&mut self, cx: &mut Context<Self>) {
        let tab = &mut self.tabs[self.active];
        let Some(native) = &tab.native else { return };
        let page = native.page();
        if page == tab.page {
            return;
        }
        let address = match &page.error {
            Some(error) => error.address.as_ref(),
            None => page.location.as_ref(),
        };
        if let Some(location) = address {
            // Keep an in-progress edit when the page changes its URL or title.
            if tab.field.read(cx).committed() == tab.address && tab.address != *location {
                tab.field
                    .update(cx, |field, cx| field.set_text(location.clone(), cx));
            }
            tab.address.clone_from(location);
        }
        if page.location != tab.page.location || page.loading && !tab.page.loading {
            tab.notice = None;
        }
        tab.page = page;
        cx.notify();
    }

    fn reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let tab = &self.tabs[self.active];
        if let Some(native) = &tab.native
            && tab.error.is_none()
            && tab.page.error.is_none()
        {
            native.reload();
            self.update_page(cx);
        } else if !tab.address.is_empty() {
            self.load(&tab.address.clone(), window, cx);
        }
    }

    fn zoom_controls(&self, native: &NativeTab, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let zoom = native.page_zoom_percent();
        let tab_id = self.tabs[self.active].id;
        let control = |id: &'static str, title: &'static str, label: String, target: u16| {
            let target = target.clamp(NativeTab::MIN_ZOOM, NativeTab::MAX_ZOOM);
            button(p, id, false)
                .aria_label(title)
                .desktop_tip(Tooltip::text(title))
                .h(px(24.))
                .px_0()
                .w(px(if id == "browser-zoom-reset" { 44. } else { 24. }))
                .text_size(px(12.))
                .child(label)
                .when(target == zoom, |b| b.opacity(0.6).cursor_default())
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(cx.listener(move |browser, _, _, cx| {
                    let tab = &browser.tabs[browser.active];
                    if tab.id == tab_id
                        && let Some(page) = &tab.native
                        && target != zoom
                    {
                        page.set_page_zoom_percent(target);
                        cx.notify();
                    }
                }))
        };
        row()
            .flex_shrink_0()
            .child(control(
                "browser-zoom-out",
                "缩小网页",
                "−".into(),
                zoom.saturating_sub(25),
            ))
            .child(control(
                "browser-zoom-reset",
                "恢复网页原始大小",
                format!("{zoom}%"),
                100,
            ))
            .child(control(
                "browser-zoom-in",
                "放大网页",
                "+".into(),
                zoom.saturating_add(25),
            ))
    }

    fn quote_selection(&mut self, cx: &mut Context<Self>) {
        let tab = &self.tabs[self.active];
        let Some(native) = tab.native.as_ref() else {
            return;
        };
        let id = tab.id;
        let app = cx.to_async();
        let browser = cx.weak_entity();
        native.read_selection(move |result| {
            app.spawn(async move |cx| {
                let _ = browser.update(cx, |browser, cx| {
                    let tab = &mut browser.tabs[browser.active];
                    if tab.id == id {
                        match result {
                            Ok((url, text)) => cx.emit(Quote { url, text }),
                            Err(error) => {
                                tab.notice = Some(error.into());
                                cx.notify();
                            }
                        }
                    }
                });
            })
            .detach();
        });
    }

    pub fn set_notice(&mut self, notice: &'static str, cx: &mut Context<Self>) {
        self.tabs[self.active].notice = Some(notice.into());
        cx.notify();
    }
}

impl Render for Browser {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.update_page(cx);
        if self.tabs[self.active].native.is_some() {
            // Chrome reads WebKit's current state, including same-document navigation.
            // The element lease cancels this timer when the Browser leaves the frame.
            let browser = cx.weak_entity();
            window.use_keyed_state(
                ("browser-page-observer", cx.entity_id()),
                cx,
                move |_, cx| {
                    cx.spawn(async move |_, cx| {
                        let timer = cx.background_executor().clone();
                        loop {
                            timer.timer(Duration::from_millis(180)).await;
                            if browser
                                .update(cx, |browser, cx| browser.update_page(cx))
                                .is_err()
                            {
                                break;
                            }
                        }
                    })
                },
            );
        }
        let p = Palette::get(cx);
        let tab = &self.tabs[self.active];
        let error = tab
            .error
            .as_ref()
            .or(tab.page.error.as_ref().map(|error| &error.message));
        let surface = tab.native.as_ref().filter(|_| error.is_none());
        let reload = tab.opened;
        let can_quote = surface.is_some() && tab.page.location.is_some();
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(p.background))
            .text_color(rgb(p.text))
            .child(
                row()
                    .flex_shrink_0()
                    .px_2()
                    .gap_1()
                    .border_b_1()
                    .border_color(rgb(p.border))
                    .child(
                        row()
                            .id("browser-tabs")
                            .flex_1()
                            .min_w_0()
                            .gap_1()
                            .overflow_x_scroll()
                            .track_scroll(&self.tab_scroll)
                            .children(self.tabs.iter().enumerate().map(|(index, tab)| {
                                let active = index == self.active;
                                let label = if !tab.page.title.is_empty() {
                                    tab.page.title.clone()
                                } else if tab.address.is_empty() {
                                    "新标签页".into()
                                } else {
                                    tab.address.clone()
                                };
                                row()
                                    .flex_shrink_0()
                                    .child(
                                        button(p, ("browser-select-tab", tab.id as usize), active)
                                            .max_w(px(180.))
                                            .aria_label(label.clone())
                                            .child(div().min_w_0().truncate().child(label))
                                            .on_click(cx.listener(move |browser, _, _, cx| {
                                                browser.select_tab(index, cx)
                                            })),
                                    )
                                    .child(
                                        button(p, ("browser-close-tab", tab.id as usize), false)
                                            .aria_label("关闭标签页")
                                            .child("×")
                                            .on_click(cx.listener(
                                                move |browser, _, window, cx| {
                                                    browser.close_tab(index, window, cx)
                                                },
                                            )),
                                    )
                            })),
                    )
                    .child(browser_icon_button(
                        "browser-new-tab",
                        IconName::Plus,
                        "新标签页",
                        self.tabs.len() >= MAX_TABS,
                        cx,
                        cx.listener(|browser, _, window, cx| {
                            browser.add_tab(window, cx);
                            browser.focus_address(window, cx);
                        }),
                    ))
                    .when_some(surface, |bar, native| {
                        bar.child(div().w(px(1.)).h(px(14.)).bg(rgb(p.border)))
                            .child(self.zoom_controls(native, cx))
                    }),
            )
            .child(
                row()
                    .flex_shrink_0()
                    .min_w_0()
                    .px_2()
                    .py_1()
                    .gap_1()
                    .border_b_1()
                    .border_color(rgb(p.border))
                    .child(browser_icon_button(
                        "browser-back",
                        IconName::ArrowLeft,
                        "后退",
                        !tab.page.back,
                        cx,
                        cx.listener(|browser, _, _, cx| {
                            if let Some(native) = &browser.tabs[browser.active].native {
                                native.go_back();
                            }
                            browser.update_page(cx);
                        }),
                    ))
                    .child(browser_icon_button(
                        "browser-forward",
                        IconName::ArrowRight,
                        "前进",
                        !tab.page.forward,
                        cx,
                        cx.listener(|browser, _, _, cx| {
                            if let Some(native) = &browser.tabs[browser.active].native {
                                native.go_forward();
                            }
                            browser.update_page(cx);
                        }),
                    ))
                    .child({
                        let refresh = browser_icon_button(
                            "browser-reload",
                            IconName::RefreshCw,
                            "刷新",
                            !reload,
                            cx,
                            cx.listener(|browser, _, window, cx| browser.reload(window, cx)),
                        );
                        progress_replay!({
                            window_button_probe!(div().flex_shrink_0(), "browser-reload").child(refresh)
                        } else {
                            refresh
                        })
                    })
                    .child(
                        window_button_probe!(div().flex_1().min_w_0(), "browser-address")
                            .child(Input::new(&tab.field)),
                    )
                    .child(
                        button(p, "browser-go", false)
                            .child("打开")
                            .on_click(cx.listener(|browser, _, window, cx| {
                                let address = browser.tabs[browser.active]
                                    .field
                                    .read(cx)
                                    .committed()
                                    .to_owned();
                                browser.load(&address, window, cx);
                            })),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .when_some(surface.cloned(), |wrapper, native| {
                                wrapper.on_children_prepainted(move |children, _window, _| {
                                    progress_replay!({
                                        if can_quote {
                                            crate::window_replay::record_button(
                                                "browser-quote-selection",
                                                &children,
                                                _window,
                                            );
                                        }
                                    });
                                    native
                                        .quote_bounds
                                        .set(children.first().copied().filter(|_| can_quote));
                                })
                            })
                            .child(
                                Button::new("browser-quote-selection", "引用选区")
                                    .variant(ButtonVariant::Ghost)
                                    .disabled(!can_quote)
                                    .on_click(
                                        cx.listener(|browser, _, _, cx| {
                                            browser.quote_selection(cx)
                                        }),
                                    ),
                            ),
                    ),
            )
            .when(tab.page.loading || tab.notice.is_some(), |panel| {
                panel.child(
                    div()
                        .id("browser-status")
                        .role(Role::Status)
                        .flex_shrink_0()
                        .px_3()
                        .py_1()
                        .text_size(px(12.))
                        .text_color(rgb(p.muted))
                        .child(tab.notice.clone().unwrap_or_else(|| "正在载入网页…".into())),
                )
            })
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .overflow_hidden()
                    .children(surface.map(|native| Surface {
                        id: ("browser-page", tab.id as usize).into(),
                        tab: native.clone(),
                    }))
                    .when(surface.is_none(), |body| {
                        body.flex()
                            .flex_col()
                            .items_center()
                            .justify_center()
                            .px_4()
                            .gap_2()
                            .when_some(error, |body, error| {
                                body.child(div().text_color(rgb(p.negative)).child("无法载入网页"))
                                    .child(
                                        div()
                                            .text_sm()
                                            .text_color(rgb(p.muted))
                                            .child(error.clone()),
                                    )
                                    .child(
                                        button(p, "browser-retry", false).child("重试").on_click(
                                            cx.listener(|browser, _, window, cx| {
                                                browser.reload(window, cx)
                                            }),
                                        ),
                                    )
                            })
                    }),
            )
    }
}

fn normalize_address(value: &str) -> Result<String, &'static str> {
    let value = value.trim();
    if value.is_empty()
        || value.contains(|c: char| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return Err("请输入有效的网页地址");
    }
    let address = if value.contains("://") {
        value.to_owned()
    } else {
        format!("https://{value}")
    };
    if !is_web_address(&address) {
        return Err("仅支持 HTTP 和 HTTPS 网页地址");
    }
    Ok(Url::parse(&address).unwrap().into())
}

#[cfg(test)]
mod tests {
    use super::normalize_address;

    #[test]
    fn browser_address_accepts_only_web_urls_without_credentials() {
        assert_eq!(
            normalize_address(" example.org/path "),
            Ok("https://example.org/path".into())
        );
        assert_eq!(
            normalize_address("http://127.0.0.1:1988/"),
            Ok("http://127.0.0.1:1988/".into())
        );
        assert_eq!(
            normalize_address("localhost:1988"),
            Ok("https://localhost:1988/".into())
        );
        for address in [
            "file:///tmp/page",
            "javascript:alert(1)",
            "mailto:a@b",
            "https://user:pass@host/",
            "example.org\n/test",
        ] {
            assert!(normalize_address(address).is_err(), "{address}");
        }
    }
}
