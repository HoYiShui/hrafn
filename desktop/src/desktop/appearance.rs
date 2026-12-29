use super::{
    Desktop,
    layout::{choice_button, row},
    state::state_root,
};
use crate::palette::{self, OverlayElevation, Palette};
use ely_core::{
    buttons::{Button, ButtonVariant},
    motion,
    primitives::{Backdrop, FocusScope, give_back, take_focus},
    theme::{ActiveTheme, Mode, Radius, TextSize},
};
use gpui::*;
use serde::{Deserialize, Serialize};
use std::{fs, io, rc::Rc};

const FILE_NAME: &str = "appearance.json";

actions!(hrafn, [OpenAppearance]);

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Appearance {
    Light,
    Dark,
    #[default]
    System,
}

impl Appearance {
    fn native(self) -> Option<WindowAppearance> {
        match self {
            Self::Light => Some(WindowAppearance::Light),
            Self::Dark => Some(WindowAppearance::Dark),
            Self::System => None,
        }
    }
}

#[derive(Default)]
struct Preference {
    choice: Appearance,
    error: Option<String>,
}

impl Global for Preference {}

fn load_appearance() -> io::Result<Appearance> {
    match fs::read(state_root()?.join(FILE_NAME)) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Appearance::default()),
        Err(error) => Err(error),
    }
}

fn save_appearance(choice: Appearance) -> io::Result<()> {
    let dir = state_root()?;
    fs::create_dir_all(&dir)?;
    let temporary = dir.join(format!(".appearance-{}.tmp", uuid::Uuid::new_v4()));
    let result = fs::write(&temporary, serde_json::to_vec(&choice)?)
        .and_then(|()| fs::rename(&temporary, dir.join(FILE_NAME)));
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

pub(crate) fn init(cx: &mut App) {
    let preference = match load_appearance() {
        Ok(choice) => Preference {
            choice,
            error: None,
        },
        Err(error) => Preference {
            error: Some(format!("无法读取外观设置：{error}")),
            ..Preference::default()
        },
    };
    cx.set_window_appearance(preference.choice.native());
    let appearance = preference
        .choice
        .native()
        .unwrap_or_else(|| cx.window_appearance());
    palette::init(Mode::from(appearance), cx);
    cx.set_global(preference);
    #[cfg(target_os = "macos")]
    reduce_motion::init(cx);
    cx.bind_keys([KeyBinding::new("cmd-,", OpenAppearance, None)]);
}

pub(super) fn sync_system_appearance(window: &Window, cx: &mut App) {
    if cx.global::<Preference>().choice == Appearance::System {
        palette::apply_appearance(window.appearance(), cx);
    }
}

fn select_appearance(choice: Appearance, cx: &mut App) {
    let error = save_appearance(choice)
        .err()
        .map(|error| format!("无法保存外观设置：{error}"));
    cx.set_global(Preference { choice, error });
    cx.set_window_appearance(choice.native());
    let appearance = choice.native().unwrap_or_else(|| cx.window_appearance());
    palette::apply_appearance(appearance, cx);
    cx.refresh_windows();
}

impl Desktop {
    pub(super) fn open_appearance(&mut self, cx: &mut Context<Self>) {
        self.appearance_open = true;
        cx.notify();
    }

    pub(super) fn appearance_dialog(&self, cx: &Context<Self>) -> Option<AppearanceDialog> {
        self.appearance_open
            .then(|| AppearanceDialog(cx.weak_entity()))
    }

    #[cfg(feature = "replay-gpu")]
    #[allow(dead_code, reason = "called by the native window replay example")]
    pub(crate) fn assert_appearance_for_tests(
        &self,
        choice: &str,
        mode: &str,
        open: bool,
        window: &Window,
        cx: &App,
    ) {
        let preference = cx.global::<Preference>();
        let native = Mode::from(window.appearance());
        let expected = match mode {
            "light" => Mode::Light,
            "dark" => Mode::Dark,
            "native" => Mode::from(cx.window_appearance()),
            _ => panic!("{mode}"),
        };
        assert_eq!(serde_json::to_value(preference.choice).unwrap(), choice);
        assert_eq!(cx.global::<ely_core::theme::Theme>().mode(), expected);
        assert_eq!(native, expected);
        assert_eq!(self.appearance_open, open);
        assert!(preference.error.is_none(), "{:?}", preference.error);
    }
}

#[derive(IntoElement)]
pub(super) struct AppearanceDialog(WeakEntity<Desktop>);

impl RenderOnce for AppearanceDialog {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let id = ElementId::from("hrafn-appearance");
        let takeover = take_focus((id.clone(), "takeover"), window, cx);
        let focus = takeover.read(cx).focus.clone();
        let first = window.use_keyed_state((id.clone(), "first"), cx, |_, cx| {
            cx.focus_handle().tab_index(0).tab_stop(true)
        });
        if focus.is_focused(window) {
            window.focus(&first.read(cx).clone(), cx);
        }
        let close = Rc::new(move |window: &mut Window, cx: &mut App| {
            give_back(&takeover, window, cx);
            let _ = self.0.update(cx, |app, cx| {
                app.appearance_open = false;
                cx.notify();
            });
        });
        let preference = cx.global::<Preference>();
        let p = Palette::get(cx);
        let theme = cx.theme();
        let choices = [
            ("appearance-light", "浅色", Appearance::Light),
            ("appearance-dark", "深色", Appearance::Dark),
            ("appearance-system", "跟随系统", Appearance::System),
        ];
        let done = close.clone();
        let escape = close.clone();
        let card = div()
            .id(id.clone())
            .w(theme.dialog_width())
            .flex()
            .flex_col()
            .gap_5()
            .p_6()
            .rounded(theme.radius(Radius::Xl))
            .bg(rgb(p.overlay))
            .border_1()
            .border_color(rgb(Palette::overlay_border(cx)))
            .shadow(Palette::overlay_shadows(cx, OverlayElevation::Floating, 1., 1.).to_vec())
            .child(
                div()
                    .text_size(theme.text_size(TextSize::Lg))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("外观"),
            )
            .child(
                row()
                    .gap(px(8.))
                    .children(choices.map(|(key, label, choice)| {
                        let selected = preference.choice == choice;
                        let control = choice_button(p, key, selected)
                            .child(label)
                            .on_click(move |_, _, cx| select_appearance(choice, cx));
                        if choice == Appearance::Light {
                            control.track_focus(first.read(cx))
                        } else {
                            control
                        }
                    })),
            )
            .children(preference.error.as_ref().map(|error| {
                div()
                    .px(px(12.))
                    .py(px(8.))
                    .rounded_md()
                    .bg(rgb(p.error_fill))
                    .text_color(rgb(p.negative))
                    .child(error.clone())
            }))
            .child(
                row().justify_end().child(
                    Button::new("appearance-done", "完成")
                        .variant(ButtonVariant::Ghost)
                        .on_click(move |_, window, cx| done(window, cx)),
                ),
            );
        let arrive =
            Animation::new(motion::duration(motion::BASE, cx)).with_easing(motion::ease_out_cubic);
        Backdrop::new((id.clone(), "scrim"))
            .on_dismiss(move |window, cx| close(window, cx))
            .child(
                div()
                    .on_key_down(move |event, window, cx| {
                        if event.keystroke.key == "escape" {
                            cx.stop_propagation();
                            escape(window, cx);
                        }
                    })
                    .child(
                        FocusScope::new(&focus)
                            .trap()
                            .node((id.clone(), "scope"), Role::Dialog, "外观", None)
                            .child(div().child(card).with_animation(
                                (id.clone(), "in"),
                                arrive,
                                |card, t| card.opacity(t).pt(motion::NUDGE * (1. - t)),
                            )),
                    ),
            )
    }
}

#[cfg(target_os = "macos")]
mod reduce_motion {
    use block2::RcBlock;
    use ely_core::theme::{ActiveTheme, Theme};
    use gpui::{App, Global};
    use objc2::{msg_send, rc::Retained, runtime::AnyObject};
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSOperationQueue, NSString};
    use std::ptr::NonNull;

    struct Observer {
        center: Retained<NSNotificationCenter>,
        token: Retained<AnyObject>,
    }

    impl Global for Observer {}

    impl Drop for Observer {
        fn drop(&mut self) {
            // The token belongs to this notification center.
            unsafe { self.center.removeObserver(&self.token) };
        }
    }

    fn sync(cx: &mut App) {
        let workspace = NSWorkspace::sharedWorkspace();
        // AppKit exposes this BOOL property on the shared workspace.
        let reduced: bool =
            unsafe { msg_send![&*workspace, accessibilityDisplayShouldReduceMotion] };
        if cx.theme().reduced_motion != reduced {
            Theme::update(cx, |theme| theme.reduced_motion = reduced);
        }
    }

    pub(super) fn init(cx: &mut App) {
        sync(cx);
        let app = cx.to_async();
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        let name =
            NSString::from_str("NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification");
        let callback = RcBlock::new(move |_: NonNull<NSNotification>| {
            app.spawn(async move |cx| cx.update(sync)).detach();
        });
        // The main operation queue keeps the callback on GPUI's foreground thread.
        let token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(&name),
                None,
                Some(&NSOperationQueue::mainQueue()),
                &callback,
            )
        };
        cx.set_global(Observer {
            center,
            token: token.into(),
        });
    }
}
