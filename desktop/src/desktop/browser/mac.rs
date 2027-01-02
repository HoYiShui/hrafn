//! Main-thread WebKit views and their GPUI mount lifetime.

use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

use block2::{DynBlock, RcBlock};
use gpui::{
    App, Bounds, DispatchPhase, Element, ElementId, GlobalElementId, InspectorElementId, LayoutId,
    MouseDownEvent, Pixels, Style, Window, px, relative, size,
};
use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, define_class,
    rc::Retained,
    runtime::{AnyObject, ProtocolObject},
};
use objc2_app_kit::NSView;
use objc2_foundation::{
    NSError, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString, NSURL,
    NSURLErrorCancelled, NSURLErrorDomain, NSURLErrorFailingURLErrorKey, NSURLRequest,
};
use objc2_web_kit::{
    WKContentWorld, WKNavigation, WKNavigationAction, WKNavigationActionPolicy,
    WKNavigationDelegate, WKWebView, WKWebViewConfiguration, WKWebsiteDataStore,
};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use url::Url;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Page {
    pub location: Option<String>,
    pub title: String,
    pub loading: bool,
    pub back: bool,
    pub forward: bool,
    pub error: Option<LoadError>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct LoadError {
    pub address: Option<String>,
    pub message: String,
}

#[derive(Default)]
struct Navigation {
    current: Option<Retained<WKNavigation>>,
    error: Option<LoadError>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = RefCell<Navigation>]
    struct NavigationDelegate;

    unsafe impl NSObjectProtocol for NavigationDelegate {}

    #[allow(non_snake_case)]
    unsafe impl WKNavigationDelegate for NavigationDelegate {
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        fn webView_decidePolicyForNavigationAction_decisionHandler(
            &self,
            _: &WKWebView,
            action: &WKNavigationAction,
            decide: &DynBlock<dyn Fn(WKNavigationActionPolicy)>,
        ) {
            let frame = unsafe { action.targetFrame() };
            let address = unsafe { action.request().URL() }.and_then(|url| url.absoluteString());
            let allowed = frame.is_some_and(|frame| {
                address.is_some_and(|address| {
                    let address = address.to_string();
                    is_web_address(&address)
                        || (!unsafe { frame.isMainFrame() } && address == "about:blank")
                })
            });
            // Some WebKit policy defaults can hand URLs off to another app.
            // Always decide here, including for new windows and download links.
            decide.call((if allowed && !unsafe { action.shouldPerformDownload() } {
                WKNavigationActionPolicy::Allow
            } else {
                WKNavigationActionPolicy::Cancel
            },));
        }

        #[unsafe(method(webView:didStartProvisionalNavigation:))]
        fn webView_didStartProvisionalNavigation(&self, _: &WKWebView, nav: Option<&WKNavigation>) {
            self.ivars().replace(Navigation {
                // Retain WebKit's navigation for identity checks on later callbacks.
                current: nav.and_then(|nav| unsafe { Retained::retain(std::ptr::from_ref(nav).cast_mut()) }),
                error: None,
            });
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn webView_didFailProvisionalNavigation_withError(
            &self,
            _: &WKWebView,
            nav: Option<&WKNavigation>,
            error: &NSError,
        ) {
            self.record_failure(nav, error);
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        fn webView_didFailNavigation_withError(
            &self,
            _: &WKWebView,
            nav: Option<&WKNavigation>,
            error: &NSError,
        ) {
            self.record_failure(nav, error);
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn webViewWebContentProcessDidTerminate(&self, _: &WKWebView) {
            self.ivars().borrow_mut().error = Some(LoadError {
                address: None,
                message: "网页进程已退出，请刷新重试".into(),
            });
        }
    }
);

impl NavigationDelegate {
    fn record_failure(&self, nav: Option<&WKNavigation>, error: &NSError) {
        let mut state = self.ivars().borrow_mut();
        if !same_navigation(state.current.as_deref(), nav)
            || (error.code() == NSURLErrorCancelled
                && &*error.domain() == unsafe { NSURLErrorDomain })
        {
            return;
        }
        let address = error
            .userInfo()
            .objectForKey(unsafe { NSURLErrorFailingURLErrorKey })
            .and_then(|value| value.downcast::<NSURL>().ok())
            .and_then(|url| url.absoluteString())
            .map(|value| value.to_string())
            .filter(|address| is_web_address(address));
        state.error = Some(LoadError {
            address,
            message: error.localizedDescription().to_string(),
        });
    }
}

fn same_navigation(a: Option<&WKNavigation>, b: Option<&WKNavigation>) -> bool {
    a.map(std::ptr::from_ref) == b.map(std::ptr::from_ref)
}

pub(super) fn is_web_address(address: &str) -> bool {
    Url::parse(address).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
    })
}

pub(super) struct Profile(Retained<WKWebsiteDataStore>);

impl Profile {
    pub fn new() -> Self {
        let mtm = MainThreadMarker::new().expect("WebKit runs on the main thread");
        Self(unsafe { WKWebsiteDataStore::nonPersistentDataStore(mtm) })
    }
}

pub(super) struct NativeTab {
    view: Retained<WKWebView>,
    parent: Retained<NSView>,
    delegate: Retained<NavigationDelegate>,
    pub(super) quote_bounds: Cell<Option<Bounds<Pixels>>>,
}

impl NativeTab {
    pub fn new(window: &Window, profile: &Profile) -> Result<Rc<Self>, String> {
        let mtm = MainThreadMarker::new().ok_or("无法在后台线程打开网页")?;
        let handle = HasWindowHandle::window_handle(window).map_err(|error| error.to_string())?;
        let RawWindowHandle::AppKit(handle) = handle.as_raw() else {
            return Err("当前窗口无法承载原生网页".into());
        };
        // The AppKit handle is a live NSView borrowed from this GPUI window.
        let parent = unsafe { Retained::<NSView>::retain(handle.ns_view.as_ptr().cast()) }
            .ok_or("找不到网页的宿主视图")?;
        let delegate: Retained<NavigationDelegate> = unsafe {
            objc2::msg_send![
                super(NavigationDelegate::alloc(mtm).set_ivars(RefCell::default())),
                init
            ]
        };
        let view = unsafe {
            let config = WKWebViewConfiguration::new(mtm);
            config.setWebsiteDataStore(&profile.0);
            config
                .preferences()
                .setJavaScriptCanOpenWindowsAutomatically(false);
            let view = WKWebView::initWithFrame_configuration(
                WKWebView::alloc(mtm),
                NSRect::default(),
                &config,
            );
            view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            view
        };
        view.setHidden(true);
        parent.addSubview(&view);
        Ok(Rc::new(Self {
            view,
            parent,
            delegate,
            quote_bounds: Cell::new(None),
        }))
    }

    pub fn load(&self, address: &str) -> Result<(), String> {
        if !is_web_address(address) {
            return Err("仅支持 HTTP 和 HTTPS 网页地址".into());
        }
        let url = NSURL::URLWithString(&NSString::from_str(address)).ok_or("网页地址无效")?;
        let request = NSURLRequest::requestWithURL(&url);
        self.start_navigation(unsafe { self.view.loadRequest(&request) });
        Ok(())
    }

    pub fn go_back(&self) {
        self.start_navigation(unsafe { self.view.goBack() });
    }

    pub fn go_forward(&self) {
        self.start_navigation(unsafe { self.view.goForward() });
    }

    pub const MIN_ZOOM: u16 = 50;
    pub const MAX_ZOOM: u16 = 200;

    pub fn page_zoom_percent(&self) -> u16 {
        (unsafe { self.view.pageZoom() } * 100.).round() as u16
    }

    pub fn set_page_zoom_percent(&self, percent: u16) {
        let percent = percent.clamp(Self::MIN_ZOOM, Self::MAX_ZOOM);
        // WebKit reflows the document without changing the GPUI surface bounds.
        unsafe { self.view.setPageZoom(f64::from(percent) / 100.) };
    }

    pub fn reload(&self) {
        self.start_navigation(unsafe { self.view.reload() });
    }

    fn start_navigation(&self, current: Option<Retained<WKNavigation>>) {
        if current.is_some() {
            self.delegate.ivars().replace(Navigation {
                current,
                error: None,
            });
        }
    }

    pub fn page(&self) -> Page {
        unsafe {
            Page {
                location: self.location(),
                title: self
                    .view
                    .title()
                    .map_or_else(String::new, |s| s.to_string()),
                loading: self.view.isLoading(),
                back: self.view.canGoBack(),
                forward: self.view.canGoForward(),
                error: self.delegate.ivars().borrow().error.clone(),
            }
        }
    }

    fn location(&self) -> Option<String> {
        unsafe { self.view.URL() }
            .and_then(|url| url.absoluteString())
            .map(|url| url.to_string())
            .filter(|url| is_web_address(url))
    }

    pub fn read_selection(
        self: &Rc<Self>,
        done: impl FnOnce(Result<(String, String), &'static str>) + 'static,
    ) {
        let Some(location) = self.location() else {
            done(Err("当前没有可引用的网页"));
            return;
        };
        let navigation = self.delegate.ivars().borrow().current.clone();
        let tab = Rc::downgrade(self);
        let done = RefCell::new(Some(done));
        self.evaluate(
            // JS slices UTF-16 units. Drop unpaired surrogates before bridging to NSString.
            // With the Unicode flag, valid pairs match a single scalar outside this range.
            r"(window.getSelection()?.toString() ?? '').slice(0, 4096).replace(/[\uD800-\uDFFF]/gu, '')",
            move |result| {
                let Some(done) = done.borrow_mut().take() else {
                    return;
                };
                let Some(tab) = tab.upgrade().filter(|tab| {
                    !tab.view.isHidden()
                        && tab.location().as_deref() == Some(location.as_str())
                        && same_navigation(
                            tab.delegate.ivars().borrow().current.as_deref(),
                            navigation.as_deref(),
                        )
                }) else {
                    return;
                };
                let _ = tab;
                done(result.and_then(|text| {
                    let text = text.trim().replace('\0', "");
                    if text.is_empty() {
                        Err("请先在网页中选中文字")
                    } else {
                        Ok((location.clone(), text))
                    }
                }));
            },
        );
    }

    fn evaluate(&self, script: &str, done: impl Fn(Result<String, &'static str>) + 'static) {
        let block = RcBlock::new(move |value: *mut AnyObject, error: *mut NSError| {
            let text = if error.is_null() {
                unsafe { value.as_ref() }
                    .and_then(|value| value.downcast_ref::<NSString>())
                    .map(|value| value.to_string())
            } else {
                None
            };
            done(text.ok_or("暂时无法读取网页选区"));
        });
        // There is no message handler registered with the page. Only host-owned
        // code runs in the isolated world, on the top document, after a user gesture.
        unsafe {
            self.view
                .evaluateJavaScript_inFrame_inContentWorld_completionHandler(
                    &NSString::from_str(script),
                    None,
                    &WKContentWorld::defaultClientWorld(self.view.mtm()),
                    Some(&block),
                );
        }
    }

    fn present(&self, bounds: Bounds<Pixels>) {
        let parent = self.parent.bounds();
        let x = f32::from(bounds.origin.x) as f64;
        let top = f32::from(bounds.origin.y) as f64;
        let w = f32::from(bounds.size.width) as f64;
        let h = f32::from(bounds.size.height) as f64;
        let y = if self.parent.isFlipped() {
            top
        } else {
            parent.size.height - top - h
        };
        let frame = NSRect::new(
            NSPoint::new(parent.origin.x + x, parent.origin.y + y),
            NSSize::new(w, h),
        );
        if self.view.frame() != frame {
            self.view.setFrame(frame);
        }
        self.view.setHidden(false);
    }

    pub fn hide(&self) {
        self.restore_parent_focus();
        self.view.setHidden(true);
    }

    fn restore_parent_focus(&self) {
        let Some(window) = self.parent.window() else {
            return;
        };
        let Some(responder) = window.firstResponder() else {
            return;
        };
        if responder
            .downcast_ref::<NSView>()
            .is_some_and(|view| view.isDescendantOf(&self.view))
        {
            window.makeFirstResponder(Some(&self.parent));
        }
    }
}

impl Drop for NativeTab {
    fn drop(&mut self) {
        self.hide();
        self.view.removeFromSuperview();
    }
}

/// The tab owns WebKit state, while the rendered element owns on-screen access.
struct Mount(Rc<NativeTab>);

impl Drop for Mount {
    fn drop(&mut self) {
        self.0.hide();
    }
}

pub(super) struct Surface {
    pub id: ElementId,
    pub tab: Rc<NativeTab>,
}

impl Element for Surface {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        Some(self.id.clone())
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        let style = Style {
            size: size(relative(1.).into(), relative(1.).into()),
            ..Style::default()
        };
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        id: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        _: &mut App,
    ) {
        // A plain element state drops with the outgoing frame, before presentation.
        window.with_element_state(id.expect("browser surface has an id"), |mount, window| {
            let mount = mount.unwrap_or_else(|| Mount(self.tab.clone()));
            let visible = bounds.intersect(&window.content_mask().bounds);
            if visible.size.width > px(0.) && visible.size.height > px(0.) {
                mount.0.present(visible);
            } else {
                mount.0.hide();
            }
            ((), mount)
        });
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut (),
        _: &mut (),
        window: &mut Window,
        _: &mut App,
    ) {
        let tab = self.tab.clone();
        window.on_mouse_event(move |event: &MouseDownEvent, phase, _, _| {
            // WebKit clears the selection on blur. Let an explicit quote click
            // read it first. All other clicks still return input to GPUI.
            if phase == DispatchPhase::Capture
                && !(event.button == gpui::MouseButton::Left
                    && tab
                        .quote_bounds
                        .get()
                        .is_some_and(|bounds| bounds.contains(&event.position)))
            {
                tab.restore_parent_focus();
            }
        });
    }
}
