use super::*;
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use ely_core::primitives::{Icon, IconName};
mod history;
mod newline;
mod size;
mod stash;
pub(in crate::desktop) use history::{INPUT_HISTORY_LIMIT, InputHistoryItem};
pub(in crate::desktop) use size::{COMPACT as COMPOSER_ROWS, ComposerSize};
pub(in crate::desktop) use stash::PromptStash;

const CARD_GAP: f32 = 4.;
const EDITOR_TOOLBAR_GAP: f32 = 3.;
const EDITOR_FRAME: f32 = 1. + size::GRIP_HEIGHT;

impl Desktop {
    fn can_edit_visible_composer(&self) -> bool {
        let index = self.current;
        let s = &self.sessions[index];
        self.workspace.is_composer_visible()
            && !self.is_shared_personal_archive(index)
            && !self.is_navigation_revoked(index)
            && !self.is_session_navigation_open()
            && !self.is_settings_open()
            && !s.find.is_overlay_open()
            && s.continuity.can_edit()
    }

    pub(super) fn redirect_composer_input(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.focus.is_focused(window) || !self.can_edit_visible_composer() {
            return false;
        }
        let key = &event.keystroke;
        let mods = key.modifiers;
        let text = if mods.secondary(cx) && !mods.alt && !mods.shift && key.key == "v" {
            cx.read_from_clipboard().and_then(|item| item.text())
        } else if !mods.platform && !mods.control {
            key.key_char
                .clone()
                .filter(|text| !text.chars().any(char::is_control))
        } else {
            None
        };
        let Some(text) = text.filter(|text| !text.is_empty()) else {
            return false;
        };
        let field = &self.sessions[self.current].field;
        if field.read(cx).edits().1 {
            return false;
        }
        let end = field.read(cx).committed().len();
        field.update(cx, |field, cx| {
            field.select(end..end, cx);
            field.insert(&text, cx);
        });
        self.focus_composer(window, cx);
        true
    }

    pub(super) fn composer(&self, window: &Window, cx: &Context<Self>) -> Div {
        div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .w_full()
            .children(self.render_prompt_stash(window, cx))
            .child(self.composer_card(window, cx))
    }

    fn composer_card(&self, window: &Window, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let s = &self.sessions[self.current];
        let field = s.field.read(cx);
        let expanded = s.composer_size.expanded;
        let tall = s.composer_size.viewport().size.height >= px(66.);
        // Ely subtracts a snapped caret width before wrapping. Borrow that
        // space from the card's outer padding and keep the button clear.
        let caret = window.pixel_snap(cx.theme().caret_width().to_pixels(window.rem_size()));
        let expand_size = px(21.);
        let mut composer = div()
            .group("composer-card")
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|app, _, window, cx| {
                    if !window.default_prevented()
                        && app.sessions[app.current].continuity.can_edit()
                    {
                        app.focus_composer(window, cx);
                        window.prevent_default();
                    }
                }),
            )
            .relative()
            .flex_shrink_0()
            .w_full()
            .border_1()
            .rounded(px(18.875))
            .px(px(6.))
            .pb(px(3.225))
            .bg(rgb(p.surface))
            .flex()
            .flex_col()
            .gap(px(CARD_GAP))
            .border_color(rgb(if field.focus().is_focused(window) {
                p.border_strong
            } else {
                p.border
            }))
            .when(
                s.continuity.can_edit()
                    && !self.is_shared_personal_archive(self.current)
                    && matches!(
                        s.attachment,
                        attachment::Attachment::Empty | attachment::Attachment::Failed(_)
                    ),
                |card| {
                    card.drag_over::<ExternalPaths>(move |d, _, _, _| {
                        d.bg(rgb(p.accent_fill)).border_color(rgb(p.accent))
                    })
                    .on_drop(cx.listener(Self::drop_attachment))
                },
            )
            .when(expanded, |card| {
                card.child(div().h(px(size::GRIP_HEIGHT)).flex_shrink_0())
            })
            .when(!expanded, |card| card.child(self.composer_grip(p, cx)));
        let index = self.current;
        let discussion = s.draft_discussion(cx);
        let reference = s.draft_reference();
        let quoted_discussion_block = reference
            .filter(|_| discussion.is_some())
            .and_then(|target| s.get_quoted_discussion_block(target));
        if let Some(target) = reference {
            composer = composer.child(self.render_draft_reference(target, p, cx));
        }
        if let Some(reason) = quoted_discussion_block {
            composer = composer.child(div().text_color(rgb(p.negative)).child(reason));
        }
        if let Some(discussion) = &discussion {
            let mut strip = row()
                .id(("attachments", index))
                .gap(px(8.))
                .flex_wrap()
                .max_h(px(148.))
                .overflow_y_scroll()
                .w_full();
            for (i, &mark) in discussion.annotations.iter().enumerate() {
                strip = strip.child(
                    row()
                        .gap(px(8.))
                        .max_w_full()
                        .min_w_0()
                        .pl(px(12.))
                        .rounded(px(8.))
                        .bg(rgb(p.subtle))
                        .child(glyph(
                            include_bytes!("../../../assets/candles.svg"),
                            16.,
                            p.accent,
                        ))
                        .child(
                            if discussion
                                .adjustments
                                .iter()
                                .any(|a| a.annotation_index == i)
                            {
                                // A local copy survives revocation for editing. Only a
                                // readable reply can supply the original for comparison.
                                match s.conversation.original_annotation(discussion, i) {
                                    Some(original) => {
                                        adjustment_label(p, mark, Some(original), true)
                                    }
                                    None => row()
                                        .flex_wrap()
                                        .gap(px(4.))
                                        .child("原版暂不可用 · 我的标注")
                                        .child(attachment_levels(p, mark)),
                                }
                            } else {
                                attachment_levels(p, mark)
                            }
                            .min_w_0()
                            .flex_shrink(1.)
                            .whitespace_normal(),
                        )
                        .child(
                            button(p, ("detach", i), false)
                                .desktop_tip(Tooltip::text("移除附件，保留图上标注"))
                                .bg(rgb(p.subtle))
                                .px(px(4.))
                                .child(icon(p, include_bytes!("../../../assets/x.svg")))
                                .on_click(cx.listener(move |app, _, _, cx| {
                                    app.detach_draft_mark(index, i, cx)
                                })),
                        ),
                );
            }
            composer = composer.child(
                row()
                    .min_w_0()
                    .items_start()
                    .gap(px(8.))
                    .child(
                        div()
                            .mt(px(8.))
                            .flex_shrink_0()
                            .text_size(px(14.))
                            .text_color(rgb(p.muted))
                            .child(format!(
                                "{} {} · {}",
                                discussion.instrument,
                                discussion.interval,
                                discussion.annotations.len()
                            )),
                    )
                    .child(strip.min_w_0().flex_1()),
            );
            if s.remote.is_some() {
                composer = composer.child(
                    div()
                        .text_color(rgb(p.muted))
                        .child(cutoff_label(discussion.as_of_ms)),
                );
            }
        }
        let state = s.continuity.online();
        if let Some(state) = state.filter(|state| !state.data.pending.is_empty()) {
            let mut pending_list = div()
                .id("pending-submissions")
                .max_h(px(100.))
                .overflow_y_scroll();
            for pending in &state.data.pending {
                let request = pending.request_id;
                let sending = state.sending.contains(&request);
                let submitted = pending.message();
                let send_error = pending
                    .rejection
                    .as_ref()
                    .or_else(|| state.send_errors.get(&request));
                let quoted_discussion = submitted.is_quoted_discussion();
                let mut receipt_status = match send_error {
                    Some(error) => format!("{error} · 请求 {request}"),
                    None => format!("请求 {request}"),
                };
                if submitted.watch_layer.is_some() {
                    receipt_status.push_str("\n原发送含 Watch 图层引用，Agent 是否采用尚未核实");
                }
                let status = match (
                    submitted.discussion_only && submitted.attachment.is_none(),
                    sending,
                    pending.rejection.is_some(),
                ) {
                    (true, true, _) => "正在提交重答",
                    (true, false, true) => "重答请求被拒绝",
                    (true, false, false) => "重答收件待核实",
                    (false, true, _) => "发送中",
                    (false, false, true) => "发送被拒绝",
                    (false, false, false) => "收件待核实",
                };
                let status = if submitted.reply_to.is_some() {
                    format!("私下追问 · {status}")
                } else {
                    status.to_owned()
                };
                pending_list = pending_list.child(
                    row()
                        .gap(px(8.))
                        .text_color(rgb(p.muted))
                        .child(div().whitespace_nowrap().child(status))
                        .child(div().flex_1().min_w_0().truncate().child(
                            match (submitted.attachment, send_error) {
                                (Some(file), _) => {
                                    format!("全文 · {} · {} 行", file.name, file.line_count)
                                }
                                (_, Some(error)) if submitted.discussion_only => error.clone(),
                                _ => submitted.text,
                            },
                        ))
                        .when(!sending && s.ready, |r| {
                            let retry = button(p, request, false).aria_label("重试原发送");
                            progress_replay!({
                                let retry = retry.relative().child(super::replay::paint_probe(
                                    super::replay::PaintedKind::ChatControl,
                                    "重试原发送",
                                ));
                            });
                            r.child(
                                retry
                                    .desktop_tip(Tooltip::text(receipt_status))
                                    .child("重试原发送")
                                    .on_mouse_down(MouseButton::Left, |_, window, _| {
                                        window.prevent_default()
                                    })
                                    .on_click(cx.listener(move |app, _, _, cx| {
                                        app.retry_submission(index, request, cx)
                                    })),
                            )
                        }),
                );
                if quoted_discussion && let Some(error) = &pending.rejection {
                    pending_list = pending_list.child(
                        div()
                            .text_color(rgb(p.negative))
                            .child(format!("{error} 原发送内容已保留。")),
                    );
                }
            }
            composer = composer.child(pending_list);
        }
        if let Continuity::Unavailable(error) = &s.continuity {
            composer = composer.child(
                row()
                    .gap(px(8.))
                    .text_color(rgb(p.muted))
                    .child(div().flex_1().child(error.clone()))
                    .child(
                        button(p, "reload-draft", false)
                            .child("重试读取")
                            .on_click(cx.listener(move |app, _, _, cx| app.load_draft(index, cx))),
                    ),
            );
        }
        let over_limit = discussion
            .as_ref()
            .is_some_and(|d| d.annotations.len() > MAX_ATTACHED);
        let blocked = if self.is_shared_personal_archive(index) {
            Some("将此会话恢复为主会话后即可发送草稿")
        } else if quoted_discussion_block.is_some() {
            quoted_discussion_block
        } else if over_limit {
            Some(ATTACHMENT_LIMIT)
        } else if !s.ready || !s.continuity.can_edit() {
            Some("会话尚未就绪")
        } else if !s.history_recheck.can_send(s.ready) {
            Some("正在重新核实会话消息")
        } else if let Some(pending) = state.and_then(|state| state.data.pending_draft()) {
            if pending.rejection.is_some() && pending.message().is_quoted_discussion() {
                Some("草稿可继续编辑，也可重试原发送")
            } else {
                Some("正在核实上一条发送的收件状态")
            }
        } else if field.edits().1 {
            Some("请先确认输入法候选文字")
        } else if s.attachment.is_full() && discussion.is_some() {
            Some("全文附件和图表标注须分开发送")
        } else if !s.attachment.can_send(field.committed()) {
            Some("请完成或移除当前附件")
        } else if discussion.is_none()
            && field.committed().trim().is_empty()
            && matches!(s.attachment, attachment::Attachment::Empty)
        {
            Some("输入消息后即可发送")
        } else {
            None
        };
        let ready = blocked.is_none();
        let stop = self.generation_stop_button(cx);
        let show_send = ready || stop.is_none();
        let send_button = base_button("send")
            .role(Role::Button)
            .aria_label("发送消息")
            .size(px(26.))
            .px_0()
            .rounded_full()
            .when_some(blocked, |b, reason| {
                b.aria_label(format!("暂不可发送 · {reason}"))
                    .a11y_synthetic_children(|nodes| nodes.parent_node().set_disabled())
            })
            .bg(rgb(if ready { p.accent } else { p.subtle }))
            .child(glyph(
                include_bytes!("../../../assets/composer-send.svg"),
                16.,
                if ready { p.on_accent } else { p.muted },
            ))
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .when(!ready, |b| b.cursor(CursorStyle::Arrow))
            .when(ready, |b| {
                b.tab_index(0)
                    .focus_ring(cx)
                    .hover(move |s| s.opacity(0.85))
                    .active(|s| s.opacity(0.7))
                    .on_click(cx.listener(move |app, _, window, cx| {
                        if index == app.current {
                            app.send(window, cx);
                        }
                    }))
            });
        let send_button = if ready {
            window_button_probe!(row().child(send_button), "composer-send-enabled")
        } else {
            row().child(send_button)
        };
        let status = if self.is_shared_personal_archive(index) {
            "设为主对话后可发送"
        } else if over_limit {
            ATTACHMENT_LIMIT
        } else if s.remote.is_none() && !self.workspace.sidebar_visible() {
            "离线示例"
        } else if s.remote.is_none() {
            "仅本地"
        } else if matches!(s.continuity, Continuity::Unloaded | Continuity::Loading) {
            "正在恢复草稿"
        } else if discussion.is_some() {
            "仅讨论"
        } else {
            ""
        };
        progress_replay!({
            use super::replay::{PaintedKind, paint_probe};
            composer = composer.child(paint_probe(PaintedKind::Composer, ""));
        });
        let error = s
            .continuity
            .draft()
            .and_then(|state| state.saving_error.as_ref())
            .or(s.error.as_ref().filter(|e| e.as_str() != ATTACHMENT_LIMIT));
        composer
            .children(self.attachment_preview(cx))
            .children(self.message_action_notice().map(|notice| {
                div()
                    .text_size(px(14.))
                    .text_color(rgb(p.muted))
                    .child(notice)
            }))
            .child(
                div()
                    .relative()
                    .w_full()
                    .pl(px(3.8))
                    .pr(expand_size - caret)
                    .mt(px(-CARD_GAP))
                    .mb(px(EDITOR_TOOLBAR_GAP - CARD_GAP))
                    .text_size(px(12.5))
                    .line_height(px(size::REFERENCE_LINE))
                    .on_key_down(cx.listener(|app, event: &KeyDownEvent, window, cx| {
                        let s = &app.sessions[app.current];
                        let field = s.field.read(cx);
                        if field.edits().1
                            || !field.focus().is_focused(window)
                            || s.find.is_overlay_open()
                        {
                            return;
                        }
                        let key = &event.keystroke;
                        if cfg!(target_os = "macos")
                            && key.modifiers
                                == (Modifiers {
                                    platform: true,
                                    ..Modifiers::default()
                                })
                            && app.can_edit_visible_composer()
                        {
                            let edge = match key.key.as_str() {
                                "up" => Some(0),
                                "down" => Some(field.committed().len()),
                                _ => None,
                            };
                            if let Some(edge) = edge {
                                s.field.update(cx, |input, cx| input.select(edge..edge, cx));
                                window.prevent_default();
                                cx.stop_propagation();
                                return;
                            }
                        }
                        if key.key == "escape" && key.modifiers == Modifiers::default() {
                            let expanded = s.composer_size.expanded;
                            if event.is_held || app.close_stash_menu(cx) {
                                cx.stop_propagation();
                            } else if expanded {
                                app.toggle_composer_size(window, cx);
                                cx.stop_propagation();
                            } else if app.can_edit_visible_composer()
                                && app.stop_current_generation(window, cx)
                            {
                                cx.stop_propagation();
                            }
                        }
                    }))
                    .capture_action(cx.listener(|app, _: &ely_core::forms::Up, window, cx| {
                        if app.move_stash_selection(true, cx) {
                            cx.stop_propagation();
                        } else {
                            app.browse_input_history(true, window, cx);
                        }
                    }))
                    .capture_action(cx.listener(|app, _: &ely_core::forms::Down, window, cx| {
                        if app.move_stash_selection(false, cx) {
                            cx.stop_propagation();
                        } else {
                            app.browse_input_history(false, window, cx);
                        }
                    }))
                    .capture_action(cx.listener(|app, _: &Enter, window, cx| {
                        // Let the platform finish its marked text. Ely would otherwise
                        // turn a forwarded Enter into a committed line break.
                        cx.stop_propagation();
                        let s = &app.sessions[app.current];
                        if s.field.read(cx).edits().1 {
                            return;
                        }
                        if app.restore_selected_prompt(window, cx) {
                            return;
                        }
                        let s = &app.sessions[app.current];
                        if s.composer_size.expanded {
                            s.field.update(cx, newline::insert_break);
                        } else {
                            app.send(window, cx);
                        }
                    }))
                    .capture_action(cx.listener(|app, _: &ely_core::forms::Newline, _, cx| {
                        cx.stop_propagation();
                        let s = &app.sessions[app.current];
                        if s.continuity.can_edit() {
                            s.field.update(cx, newline::insert_break);
                        }
                    }))
                    .capture_action(cx.listener(|app, _: &Submit, window, cx| {
                        cx.stop_propagation();
                        if app.sessions[app.current].composer_size.expanded {
                            app.send(window, cx);
                        }
                    }))
                    .child(s.composer_size.editor_viewport(&s.field))
                    .when(s.continuity.can_edit(), |editor| {
                        editor.child(
                            button(p, "composer-expand", false)
                                .absolute()
                                .right(-caret)
                                .top(px(5.))
                                .size(expand_size)
                                .px_0()
                                .rounded(px(5.))
                                .aria_expanded(expanded)
                                .aria_label(if expanded {
                                    "收起输入框"
                                } else {
                                    "展开输入框"
                                })
                                .when(expanded, |b| {
                                    b.desktop_tip(Tooltip::with_meta("收起输入框", "Esc"))
                                })
                                .when(!expanded, |b| b.desktop_tip(Tooltip::text("展开输入框")))
                                .when(!expanded && !tall, |b| {
                                    b.opacity(0.)
                                        .group_hover("composer-card", |s| s.opacity(1.))
                                        .focus_visible(|s| s.opacity(1.))
                                })
                                .child(glyph(
                                    if expanded {
                                        include_bytes!("../../../assets/composer-collapse.svg")
                                    } else {
                                        include_bytes!("../../../assets/composer-expand.svg")
                                    },
                                    13.,
                                    p.muted,
                                ))
                                .on_mouse_down(MouseButton::Left, |_, window, _| {
                                    window.prevent_default()
                                })
                                .on_click(cx.listener(move |app, _, window, cx| {
                                    if index == app.current {
                                        app.toggle_composer_size(window, cx);
                                    }
                                })),
                        )
                    }),
            )
            .child(
                row()
                    // Keep the editor's 6 pt inset, but give the toolbar 3.3 / 4.9 pt.
                    .ml(px(3.3 - 6.))
                    .mr(px(4.9 - 6.))
                    .gap(px(3.2))
                    .h(px(29.3))
                    .text_size(px(12.))
                    .line_height(px(18.))
                    .text_color(rgb(p.muted))
                    .child(self.attachment_button(cx))
                    .when(self.can_use_prompt_stash(cx), |bar| {
                        let label = if field.committed().trim().is_empty() {
                            "恢复暂存文字"
                        } else {
                            "暂存输入文字"
                        };
                        bar.child(
                            button(p, "composer-stash", false)
                                .size(px(26.))
                                .px_0()
                                .focus_ring(cx)
                                .aria_label(label)
                                .desktop_tip(Tooltip::with_meta(label, "⌘S"))
                                .child(
                                    Icon::new(IconName::Archive)
                                        .size(IconSize::Sm)
                                        .color(rgb(p.muted)),
                                )
                                .on_mouse_down(MouseButton::Left, |_, w, _| w.prevent_default())
                                .on_click(cx.listener(move |app, _, window, cx| {
                                    if app.current == index {
                                        app.toggle_prompt_stash(window, cx);
                                    }
                                })),
                        )
                    })
                    .when(!self.is_navigation_revoked(index), |bar| {
                        bar.child(
                            button(p, "composer-questions", s.find.show_questions)
                                .size(px(26.))
                                .px_0()
                                .focus_ring(cx)
                                .aria_label("历史问题")
                                .aria_expanded(s.find.show_questions)
                                .desktop_tip(Tooltip::text("历史问题"))
                                .child(
                                    Icon::new(IconName::History)
                                        .size(IconSize::Sm)
                                        .color(rgb(p.muted)),
                                )
                                .on_mouse_down(MouseButton::Left, |_, w, _| w.prevent_default())
                                .on_click(cx.listener(move |app, _, window, cx| {
                                    if app.current == index && !app.is_navigation_revoked(index) {
                                        app.toggle_question_history(window, cx);
                                    }
                                })),
                        )
                    })
                    .child(
                        div()
                            .id("draft-hint")
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .when_some(error, |slot, reason| {
                                slot.text_color(rgb(p.negative))
                                    .desktop_tip(Tooltip::text(reason.clone()))
                                    .child(reason.clone())
                            }),
                    )
                    .when(expanded && error.is_none(), |bar| {
                        bar.child(div().min_w_0().truncate().child("⌘↵ 发送"))
                    })
                    .when(!status.is_empty(), |bar| {
                        bar.child(
                            div()
                                .min_w_0()
                                .truncate()
                                .when(over_limit, |s| s.text_color(rgb(p.negative)))
                                .child(status),
                        )
                    })
                    .children(stop)
                    .when(show_send, |bar| {
                        bar.child(
                            div()
                                .id(if expanded {
                                    "send-expanded-hint"
                                } else {
                                    "send-hint"
                                })
                                .map(|b| match blocked {
                                    Some(reason) => b.desktop_tip(Tooltip::text(reason)),
                                    None if expanded => {
                                        b.desktop_tip(Tooltip::with_meta("发送消息", "⌘↵"))
                                    }
                                    None => b,
                                })
                                .child(send_button),
                        )
                    }),
            )
    }
}
