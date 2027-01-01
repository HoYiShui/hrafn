use super::*;
use crate::desktop::layout::{button, row};
use std::time::{Duration, Instant};

#[cfg(all(test, feature = "replay-gpu"))]
mod tests;

progress_replay!({
    #[cfg(all(test, feature = "replay-gpu"))]
    mod conflict_tests;
});

const LIFETIME: Duration = Duration::from_secs(4);

#[derive(Default)]
pub(super) struct ArchiveNotices {
    items: Vec<(String, Instant)>,
    hover: Option<Instant>,
    wake: Option<Task<()>>,
}

impl Desktop {
    pub(in crate::desktop) fn archive_shortcut(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let key = &event.keystroke;
        if key.key != "backspace"
            || !key.modifiers.secondary(cx)
            || !key.modifiers.shift
            || key.modifiers.alt
            || self.sessions[self.current].is_personal()
            || self.is_session_navigation_open()
            || self.is_settings_open()
            || !self.can_navigate_sessions(cx)
            || self.sessions[self.current].find.is_overlay_open()
        {
            return false;
        }
        if !event.is_held {
            self.set_session_archived(
                self.current,
                !self.is_session_archived(self.current),
                window,
                cx,
            );
        }
        true
    }

    pub(super) fn update_archive_notices(
        &mut self,
        index: usize,
        archived: bool,
        cx: &mut Context<Self>,
    ) {
        let id = &self.sessions[index].navigation_id;
        let notices = &mut self.navigation.notices;
        notices.items.retain(|(key, _)| key != id);
        if archived {
            notices.items.push((
                id.clone(),
                notices.hover.unwrap_or_else(Instant::now) + LIFETIME,
            ));
        }
        self.schedule_archive_expiry(cx);
    }

    fn schedule_archive_expiry(&mut self, cx: &mut Context<Self>) {
        let notices = &mut self.navigation.notices;
        notices.wake = None;
        if notices.items.is_empty() {
            notices.hover = None;
        } else if notices.hover.is_none() {
            let delay = notices.items[0].1.saturating_duration_since(Instant::now());
            let timer = cx.background_executor().timer(delay);
            notices.wake = Some(cx.spawn(async move |desktop, cx| {
                timer.await;
                let _ = desktop.update(cx, |app, cx| {
                    let now = Instant::now();
                    app.navigation.notices.items.retain(|(_, end)| *end > now);
                    app.schedule_archive_expiry(cx);
                    cx.notify();
                });
            }));
        }
    }

    pub(super) fn archive_overlay(
        &self,
        window: &Window,
        cx: &Context<Self>,
    ) -> Option<AnyElement> {
        let notices = &self.navigation.notices;
        let p = Palette::get(cx);
        let expanded = notices.hover.is_some();
        let mut stack = div()
            .id("archive-notices")
            .occlude()
            .absolute()
            .top(px(24.))
            .left((window.viewport_size().width - px(356.)) * 0.5)
            .w(px(356.))
            .flex()
            .flex_col()
            .gap(px(14.))
            .on_hover(cx.listener(|app, hovered, _, cx| {
                let notices = &mut app.navigation.notices;
                if *hovered {
                    notices.hover.get_or_insert_with(Instant::now);
                } else if let Some(start) = notices.hover.take() {
                    let pause = start.elapsed();
                    for (_, end) in &mut notices.items {
                        *end += pause;
                    }
                }
                app.schedule_archive_expiry(cx);
                cx.notify();
            }));
        let mut count = 0;
        for (id, _) in notices.items.iter().rev() {
            let Some(index) = self.sessions.iter().position(|s| s.navigation_id == *id) else {
                continue;
            };
            if self.is_navigation_revoked(index) || !self.is_session_archived(index) {
                continue;
            }
            let id = id.clone();
            let action = if count == 0 {
                "undo-archive"
            } else if count == 1 {
                "undo-archive-second"
            } else {
                "undo-archive-third"
            };
            let card = row()
                .w_full()
                .justify_between()
                .bg(rgb(p.surface))
                .border_1()
                .border_color(rgb(p.border))
                .rounded(px(10.))
                .shadow_md()
                .px(px(16.))
                .h(px(56.))
                .text_size(px(13.))
                .child("已归档到本机")
                .child(
                    button(p, action, false)
                        .aria_label("撤销归档")
                        .child("撤销")
                        .on_click(cx.listener(move |app, _, window, cx| {
                            if let Some(index) =
                                app.sessions.iter().position(|s| s.navigation_id == id)
                            {
                                app.set_session_archived(index, false, window, cx);
                            }
                        })),
                );
            stack = stack.child(card);
            count += 1;
            if !expanded || count == 3 {
                break;
            }
        }
        (count > 0).then(|| deferred(stack).with_priority(2).into_any_element())
    }
}
