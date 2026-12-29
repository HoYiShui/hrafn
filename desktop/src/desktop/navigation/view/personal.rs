use super::*;
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use ely_core::{
    buttons::{Button, ButtonVariant},
    primitives::Takeover,
    theme::{Mode, Theme},
};
use std::{
    cell::RefCell,
    f32::consts::TAU,
    time::{Duration, Instant},
};

const DISC: f32 = 36.75;
const RING_GAP: f32 = 2.5;
const RING_WIDTH: f32 = 1.5;
const GROW: Duration = Duration::from_millis(260);
const FRAME: Duration = Duration::from_millis(33);
const IDLE_SLEEP: Duration = Duration::from_secs(15);

struct Motion {
    from: f32,
    to: f32,
    changed_at: Instant,
    awake_at: Instant,
    hovered: bool,
    focused: bool,
    working: bool,
    finished_at: Option<Instant>,
    wake: Option<(Instant, Task<()>)>,
}

impl Motion {
    fn new(active: bool, now: Instant) -> Self {
        let size = if active { DISC * 1.5 } else { DISC };
        Self {
            from: size,
            to: size,
            changed_at: now,
            awake_at: now,
            hovered: false,
            focused: false,
            working: false,
            finished_at: None,
            wake: None,
        }
    }

    fn size(&mut self, active: bool, still: bool, now: Instant) -> (f32, bool) {
        let target = if active { DISC * 1.5 } else { DISC };
        let t = (now.duration_since(self.changed_at).as_secs_f32() / GROW.as_secs_f32()).min(1.);
        let eased = t * t * (3. - 2. * t);
        let size = self.from + (self.to - self.from) * eased;
        if still {
            self.from = target;
            self.to = target;
            return (target, false);
        }
        if self.to != target {
            self.from = size;
            self.to = target;
            self.changed_at = now;
            (size, true)
        } else {
            (size, t < 1. && self.from != self.to)
        }
    }

    fn schedule(&mut self, delay: Option<Duration>, now: Instant, cx: &Context<Desktop>) {
        let Some(delay) = delay else {
            self.wake = None;
            return;
        };
        let due = now + delay;
        if self
            .wake
            .as_ref()
            .is_some_and(|(at, _)| *at > now && *at <= due)
        {
            return;
        }
        let timer = cx.background_executor().timer(delay);
        self.wake = Some((
            due,
            cx.spawn(async move |desktop, cx| {
                timer.await;
                let _ = desktop.update(cx, |_, cx| cx.notify());
            }),
        ));
    }
}

#[derive(Default)]
struct Pose {
    gaze: f32,
    tilt: f32,
    blink: bool,
    smile: bool,
    arc: f32,
}

impl Desktop {
    pub(in crate::desktop) fn reply_avatar(cx: &App) -> Div {
        let dark = cx.global::<Theme>().mode() == Mode::Dark;
        portrait(20., dark, &Pose::default())
    }

    pub(super) fn build_personal_menu(&self, index: usize, cx: &Context<Self>) -> Menu {
        let Some((_, change)) = self.get_personal_main_change(index) else {
            return Menu::new();
        };
        let desktop = cx.weak_entity();
        let (label, icon) = if change.restore.is_some() {
            ("设为主对话", IconName::ArrowLeft)
        } else {
            ("新对话", IconName::SquarePen)
        };
        let mut menu = Menu::new().item(
            MenuItem::new(label)
                .disabled(self.navigation.personal_change_pending)
                .icon(icon)
                .on_click(move |w, cx| {
                    let _ = desktop
                        .update(cx, |app, cx| app.change_personal_main(index, change, w, cx));
                }),
        );
        if change.restore.is_none() {
            let mut history = self.list_personal_history().peekable();
            if history.peek().is_some() {
                let items = history.map(|(past, target)| {
                    let desktop = cx.weak_entity();
                    MenuItem::new(self.navigation_title(past).to_owned()).on_click(move |w, cx| {
                        let _ = desktop.update(cx, |app, cx| {
                            if app.can_open_personal_history(past, target, cx) {
                                app.open_navigation_session(past, w, cx);
                            }
                        });
                    })
                });
                let history = items.fold(Menu::new(), Menu::item);
                menu = menu.item(MenuItem::submenu("历史对话", history).icon(IconName::History));
            }
        }
        menu.separator()
    }

    fn list_personal_history(&self) -> impl Iterator<Item = (usize, PersonalMainChange)> + '_ {
        self.list_navigation_sessions(true, "")
            .into_iter()
            .filter_map(|index| {
                let (_, target) = self.get_personal_main_change(index)?;
                target.restore.map(|_| (index, target))
            })
    }

    fn can_open_personal_history(
        &self,
        index: usize,
        target: PersonalMainChange,
        cx: &App,
    ) -> bool {
        self.can_navigate_sessions(cx)
            && self
                .get_personal_main_change(index)
                .is_some_and(|(_, current)| current == target)
    }

    pub(in crate::desktop) fn personal_history_settings(
        &self,
        desktop: WeakEntity<Self>,
        takeover: &Entity<Takeover>,
        cx: &App,
    ) -> Vec<AnyElement> {
        let p = Palette::get(cx);
        let busy = self.navigation.personal_change_pending;
        let mut history = self.list_personal_history().peekable();
        let empty = history.peek().is_none();
        let rows = history.map(|(index, target)| {
            let title = self.navigation_title(index);
            let open = desktop.clone();
            let open_focus = takeover.clone();
            let make_main = desktop.clone();
            let make_main_focus = takeover.clone();
            row()
                .gap(px(8.))
                .py(px(4.))
                .child(div().flex_1().min_w_0().truncate().child(title.to_owned()))
                .child(window_button_probe!(
                    div().flex_shrink_0().child(
                        Button::new(("open", index), "打开")
                            .name(format!("打开{title}"))
                            .size(ControlSize::Sm)
                            .on_click(move |_, w, cx| {
                                let _ = open.update(cx, |app, cx| {
                                    if app.can_open_personal_history(index, target, cx) {
                                        app.close_settings(&open_focus, w, cx);
                                        app.open_navigation_session(index, w, cx);
                                    }
                                });
                            }),
                    ),
                    format!("personal-history-open-{index}")
                ))
                .child(window_button_probe!(
                    div().flex_shrink_0().child(
                        Button::new(("make-main", index), "设为主对话")
                            .name(format!("将{title}设为主对话"))
                            .variant(ButtonVariant::Ghost)
                            .size(ControlSize::Sm)
                            .disabled(busy)
                            .on_click(move |_, w, cx| {
                                let _ = make_main.update(cx, |app, cx| {
                                    if app.change_personal_main(index, target, w, cx) {
                                        app.close_settings(&make_main_focus, w, cx);
                                    }
                                });
                            }),
                    ),
                    format!("personal-history-make-main-{index}")
                ))
        });
        vec![
            div()
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(div().font_weight(FontWeight::SEMIBOLD).child("历史对话"))
                .when(empty, |content| {
                    content.child(div().text_color(rgb(p.muted)).child("暂无历史对话"))
                })
                .child(
                    div()
                        .id("personal-history-list")
                        .max_h(px(288.))
                        .overflow_y_scroll()
                        .children(rows),
                )
                .into_any_element(),
        ]
    }

    pub(super) fn personal_avatar(
        &self,
        index: usize,
        groups: &std::collections::BTreeSet<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let p = sidebar_palette(cx);
        let dark = cx.global::<Theme>().mode() == Mode::Dark;
        let active = self.current == index;
        let status = self.navigation_row_status(index, cx);
        let still = cx.reduce_motion();
        let now = Instant::now();
        let motion = window.use_keyed_state(("personal-avatar-motion", index), cx, |_, _| {
            RefCell::new(Motion::new(active, now))
        });
        let (size, pose) = {
            let mut motion = motion.read(cx).borrow_mut();
            let focused = window.is_window_active();
            if focused && !motion.focused || status.running || motion.working {
                motion.awake_at = now;
            }
            if motion.working && !status.running {
                motion.finished_at = Some(now);
            }
            motion.working = status.running;
            motion.focused = focused;
            let (size, growing) = motion.size(active, still, now);
            if growing {
                window.request_animation_frame();
            }
            let awake =
                motion.hovered || focused && now.duration_since(motion.awake_at) < IDLE_SLEEP;
            let blink_phase = now.duration_since(motion.awake_at).as_secs_f32() % 4.;
            let smile = motion
                .finished_at
                .is_some_and(|at| now.duration_since(at) < Duration::from_millis(2400));
            let pose = if still {
                Pose::default()
            } else if status.running {
                let elapsed = motion.changed_at.elapsed().as_secs_f32();
                Pose {
                    gaze: -1.2,
                    tilt: (elapsed * TAU / 2.6).sin() * 1.4,
                    arc: elapsed / 0.9 % 1.,
                    ..Pose::default()
                }
            } else {
                Pose {
                    blink: awake && (1.5..1.64).contains(&blink_phase),
                    smile,
                    ..Pose::default()
                }
            };
            let delay = if still {
                None
            } else if status.running {
                Some(FRAME)
            } else if pose.blink {
                Some(Duration::from_secs_f32(1.64 - blink_phase))
            } else if awake {
                let next_blink = if blink_phase < 1.5 {
                    1.5 - blink_phase
                } else {
                    5.5 - blink_phase
                };
                Some(Duration::from_secs_f32(next_blink.min(if smile {
                    0.15
                } else {
                    4.
                })))
            } else if smile {
                Some(Duration::from_millis(150))
            } else {
                None
            };
            motion.schedule(delay, now, cx);
            (size, pose)
        };

        let name = self.navigation_title(index);
        let mut label = name.to_owned();
        status.append_labels(&mut label);
        let group = "personal-avatar-card";
        let focus = window.use_keyed_state(("personal-avatar-focus", index), cx, |_, cx| {
            cx.focus_handle().tab_stop(true)
        });
        let menu = self.session_menu(index, false, false, groups, cx);
        let more_focus =
            window.use_keyed_state(("personal-avatar-more-focus", index), cx, |_, cx| {
                cx.focus_handle().tab_stop(true)
            });
        let ring_size = size + 2. * (RING_GAP + RING_WIDTH);
        let border = rgb(p.border);
        let selected = rgb(p.text).opacity(0.85);
        let show_more = focus.read(cx).is_focused(window) || more_focus.read(cx).is_focused(window);
        let trigger = button(p, ("session-more", index), false)
            .size(px(22.))
            .px_0()
            .rounded(px(5.))
            .focus_ring(cx)
            .track_focus(more_focus.read(cx))
            .aria_label(format!("{name}的操作"))
            .desktop_tip(Tooltip::text("更多操作"))
            .when(!show_more, |b| {
                b.opacity(0.)
                    .group_hover(group, |s| s.opacity(1.))
                    .focus(|s| s.opacity(1.))
            })
            .on_mouse_down(MouseButton::Left, |_, w, _| w.prevent_default())
            .child(small_icon(IconName::Ellipsis, p.muted));
        let more = menu_under(
            ("session-actions", index).into(),
            &menu,
            move |toggle| {
                trigger
                    .occlude()
                    .on_click(move |event, w, cx| {
                        cx.stop_propagation();
                        toggle(event, w, cx);
                    })
                    .into_any_element()
            },
            window,
            cx,
        );
        let avatar = row()
            .relative()
            .group(group)
            .h(px(ring_size + 8.))
            .justify_center()
            .child(
                window_button_probe!(row(), "personal-session")
                    .id(("personal-avatar-open", index))
                    .size_full()
                    .justify_center()
                    .role(Role::Button)
                    .aria_label(label.clone())
                    .aria_selected(active)
                    .tab_index(0)
                    .track_focus(focus.read(cx))
                    .cursor_pointer()
                    .desktop_tip(Tooltip::text(label))
                    .focus_visible(move |s| {
                        s.shadow(vec![
                            BoxShadow::new(px(0.), px(0.), rgb(p.focus).into())
                                .spread_radius(px(1.)),
                        ])
                    })
                    .rounded(px(12.))
                    .on_hover(cx.listener(move |_, hovered, _, cx| {
                        motion.update(cx, |motion, _| {
                            let motion = motion.get_mut();
                            motion.hovered = *hovered;
                            if *hovered {
                                motion.awake_at = Instant::now();
                            }
                        });
                        cx.notify();
                    }))
                    .on_mouse_down(MouseButton::Left, |_, w, _| w.prevent_default())
                    .on_click(cx.listener(move |app, _, window, cx| {
                        if app.personal == Some(index)
                            && !app.is_navigation_revoked(index)
                            && app.current != index
                        {
                            app.open_navigation_session(index, window, cx);
                        }
                    }))
                    .child(
                        row()
                            .relative()
                            .size(px(ring_size))
                            .justify_center()
                            .rounded_full()
                            .when(active || status.running, |d| {
                                d.bg(if status.running && !still {
                                    border
                                } else {
                                    selected
                                })
                            })
                            .when(!active && !status.running, |d| {
                                d.group_hover(group, move |s| s.bg(border))
                            })
                            .child(
                                row()
                                    .justify_center()
                                    .rounded_full()
                                    .size(px(ring_size - 2. * RING_WIDTH))
                                    .bg(rgb(p.sidebar))
                                    .child(portrait(size, dark, &pose)),
                            )
                            .when(status.running && !still, |d| {
                                d.child(working_arc(pose.arc, selected))
                            }),
                    ),
            )
            .child(row().absolute().left(px(2.)).top_0().bottom_0().child(more))
            .when(
                status.running && still || !status.running && !active && status.unread > 0,
                |d| {
                    d.child(row().absolute().right(px(9.75)).top_0().bottom_0().child(
                        if status.running {
                            small_icon(IconName::Clock, p.muted).into_any_element()
                        } else {
                            div()
                                .size(px(6.))
                                .rounded_full()
                                .bg(rgb(if status.awaiting { p.warning } else { p.accent }))
                                .into_any_element()
                        },
                    ))
                },
            );
        div()
            .flex_shrink_0()
            .pt(px(3.))
            .pb(px(6.5))
            .child(ContextMenu::new(("personal-avatar-context", index), menu).child(avatar))
    }
}

fn portrait(size: f32, dark: bool, pose: &Pose) -> Div {
    let unit = size / 64.;
    let disc = if dark { 0x2d2d33 } else { 0xe9e9ee };
    let bubble = if dark { 0xdadbe1 } else { 0x36363f };
    let eye = if dark { 0x353540 } else { 0xf3f2f6 };
    div()
        .relative()
        .size(px(size))
        .rounded_full()
        .overflow_hidden()
        .bg(rgb(disc))
        .child(
            div()
                .absolute()
                .size_full()
                .top(px(pose.tilt * unit))
                .child(glyph(
                    include_bytes!("../../../../assets/personal-avatar.svg"),
                    size,
                    bubble,
                ))
                .children([22., 37.].into_iter().map(|x| {
                    div()
                        .absolute()
                        .left(px(x * unit))
                        .top(px((28. + pose.gaze) * unit))
                        .w(px(4.6 * unit))
                        .h(px(if pose.blink { 1.5 } else { 6. } * unit))
                        .rounded_full()
                        .bg(rgb(eye))
                }))
                .when(pose.smile, |face| {
                    face.child(
                        div()
                            .absolute()
                            .left(px(26. * unit))
                            .top(px(37. * unit))
                            .w(px(12. * unit))
                            .h(px(5. * unit))
                            .rounded_b(px(6. * unit))
                            .bg(rgb(eye)),
                    )
                }),
        )
}

fn working_arc(turn: f32, color: Rgba) -> impl IntoElement {
    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let center = bounds.center();
            let radius = (bounds.size.width - px(RING_WIDTH)) / 2.;
            let mut arc = PathBuilder::stroke(px(RING_WIDTH));
            for step in 0..=24 {
                let angle = TAU * (turn + step as f32 / 72.);
                let at = center + point(radius * angle.cos(), radius * angle.sin());
                if step == 0 {
                    arc.move_to(at);
                } else {
                    arc.line_to(at);
                }
            }
            if let Ok(path) = arc.build() {
                window.paint_path(path, color);
            }
        },
    )
    .absolute()
    .inset_0()
}
