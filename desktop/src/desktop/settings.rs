use super::{Desktop, appearance, layout::row};
use crate::palette::{OverlayElevation, Palette};
use ely_core::{
    buttons::{Button, ButtonVariant},
    motion,
    primitives::{Backdrop, FocusScope, Takeover, give_back, take_focus},
    theme::{ActiveTheme, Radius, TextSize},
};
use gpui::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum SettingsPage {
    Appearance,
    PersonalHistory,
}

impl Desktop {
    pub(super) fn open_settings(&mut self, page: SettingsPage, cx: &mut Context<Self>) {
        self.settings_page = Some(page);
        cx.notify();
    }

    pub(super) fn close_settings(
        &mut self,
        takeover: &Entity<Takeover>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        give_back(takeover, window, cx);
        self.settings_page = None;
        cx.notify();
    }

    pub(super) fn is_settings_open(&self) -> bool {
        self.settings_page.is_some()
    }

    pub(super) fn settings_dialog(&self, cx: &Context<Self>) -> Option<SettingsDialog> {
        Some(SettingsDialog(self.settings_page?, cx.entity()))
    }
}

#[derive(IntoElement)]
pub(super) struct SettingsDialog(SettingsPage, Entity<Desktop>);

impl RenderOnce for SettingsDialog {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let (id, title, done_id) = match self.0 {
            SettingsPage::Appearance => ("hrafn-appearance", "外观", "appearance-done"),
            SettingsPage::PersonalHistory => {
                ("personal-settings", "个人助手", "personal-settings-done")
            }
        };
        let id = ElementId::from(id);
        let takeover = take_focus((id.clone(), "takeover"), window, cx);
        let focus = takeover.read(cx).focus.clone();
        let first = window.use_keyed_state((id.clone(), "first"), cx, |_, cx| {
            cx.focus_handle().tab_index(0).tab_stop(true)
        });
        let first = first.read(cx).clone();
        if focus.is_focused(window) {
            window.focus(&first, cx);
        }
        let close = {
            let desktop = self.1.downgrade();
            let takeover = takeover.clone();
            move |window: &mut Window, cx: &mut App| {
                let _ = desktop.update(cx, |app, cx| app.close_settings(&takeover, window, cx));
            }
        };
        let done = close.clone();
        let escape = close.clone();
        let mut done_button = Button::new(done_id, "完成")
            .variant(ButtonVariant::Ghost)
            .on_click(move |_, window, cx| done(window, cx));
        let content = match self.0 {
            SettingsPage::Appearance => appearance::appearance_controls(&first, cx),
            SettingsPage::PersonalHistory => {
                done_button = done_button.focus_handle(&first);
                self.1
                    .read(cx)
                    .personal_history_settings(self.1.downgrade(), &takeover, cx)
            }
        };
        let p = Palette::get(cx);
        let theme = cx.theme();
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
            .shadow(Palette::overlay_shadows(
                cx,
                OverlayElevation::Floating,
                1.,
                1.,
            ))
            .child(
                div()
                    .text_size(theme.text_size(TextSize::Lg))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(title),
            )
            .children(content)
            .child(row().justify_end().child(done_button));
        let arrive =
            Animation::new(motion::duration(motion::BASE, cx)).with_easing(motion::ease_out_cubic);
        Backdrop::new((id.clone(), "scrim"))
            .on_dismiss(close)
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
                            .node((id.clone(), "scope"), Role::Dialog, title, None)
                            .child(div().child(card).with_animation(
                                (id.clone(), "in"),
                                arrive,
                                |card, t| card.opacity(t).pt(motion::NUDGE * (1. - t)),
                            )),
                    ),
            )
    }
}
