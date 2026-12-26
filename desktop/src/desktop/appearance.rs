use super::{
    Desktop,
    layout::{button, row},
    state::state_root,
};
use crate::palette::{self, Palette};
use ely_core::{
    buttons::{Button, ButtonVariant},
    overlays::Dialog,
    theme::Mode,
};
use gpui::*;
use serde::{Deserialize, Serialize};
use std::{fs, io};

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

    pub(super) fn appearance_dialog(&self, cx: &Context<Self>) -> Option<Dialog> {
        if !self.appearance_open {
            return None;
        }
        let preference = cx.global::<Preference>();
        let p = Palette::get(cx);
        let desktop = cx.entity().downgrade();
        let choices = [
            ("appearance-light", "浅色", Appearance::Light),
            ("appearance-dark", "深色", Appearance::Dark),
            ("appearance-system", "跟随系统", Appearance::System),
        ];
        Some(
            Dialog::new("hrafn-appearance", "外观", move |_, cx| {
                let _ = desktop.update(cx, |app, cx| {
                    app.appearance_open = false;
                    cx.notify();
                });
            })
            .detail("应用于整个工作区")
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(10.))
                    .child(
                        row()
                            .gap(px(8.))
                            .children(choices.map(|(id, label, choice)| {
                                let selected = preference.choice == choice;
                                button(p, id, selected)
                                    .aria_selected(selected)
                                    .border_1()
                                    .border_color(rgb(if selected { p.focus } else { p.border }))
                                    .child(label)
                                    .on_click(move |_, _, cx| select_appearance(choice, cx))
                            })),
                    )
                    .children(preference.error.as_ref().map(|error| {
                        div()
                            .px(px(10.))
                            .py(px(8.))
                            .rounded_md()
                            .bg(rgb(p.error_fill))
                            .text_color(rgb(p.negative))
                            .child(error.clone())
                    })),
            )
            .action(|close| {
                Button::new("appearance-done", "完成 · Esc")
                    .variant(ButtonVariant::Ghost)
                    .on_click(move |_, window, cx| close(window, cx))
            }),
        )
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
