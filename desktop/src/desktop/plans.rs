use super::{
    layout::{button, row},
    *,
};
use crate::api::plans::{Action, Arrangement, Content, Decision, Draft, History, Snapshot};
use ely_core::primitives::FocusScope;
use gpui::prelude::FluentBuilder;

const SYSTEM: [&str; 3] = ["交易逻辑", "入场与退出条件", "仓位管理"];
const ARRANGEMENT: [&str; 3] = ["本次判断", "资金安排", "风险与中止条件"];

pub(super) struct Panel {
    session: Uuid,
    access: u64,
    request: Uuid,
    result: Option<Result<Snapshot, String>>,
    editor: Option<Editor>,
    compare: Option<Uuid>,
}
struct Editor {
    system: bool,
    fields: [Entity<TextInput>; 3],
    basis: Vec<Uuid>,
    error: &'static str,
}
impl Panel {
    fn current(&self, s: &Session) -> bool {
        !s.is_personal()
            && s.result_poll.access_generation == self.access
            && s.remote.as_ref().is_some_and(|(_, id)| *id == self.session)
    }
}
fn date(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms)
        .map(|t| t.strftime("%Y-%m-%d %H:%M UTC").to_string())
        .unwrap_or_default()
}
fn section(title: impl Into<SharedString>, p: &'static Palette) -> Div {
    div()
        .mt(px(16.))
        .pb(px(8.))
        .font_weight(FontWeight::SEMIBOLD)
        .text_size(px(16.))
        .text_color(rgb(p.text))
        .child(title.into())
}
impl Desktop {
    window_replay_fixture!(
        inspect,
        pub(super) fn inspect_plan_for_replay(&self) -> Option<Uuid> {
            let page = self.plans.as_ref()?.result.as_ref()?.as_ref().ok()?;
            Some(page.view.as_ref()?.view_ref)
        }
    );

    pub(super) fn open_workspace_plan(&mut self, session: Uuid, snapshot: Snapshot) -> bool {
        if self
            .plans
            .as_ref()
            .is_some_and(|panel| panel.editor.is_some() || panel.result.is_none())
        {
            return false;
        }
        self.plans = Some(Panel {
            session,
            access: self.sessions[self.current].result_poll.access_generation,
            request: Uuid::new_v4(),
            result: Some(Ok(snapshot)),
            editor: None,
            compare: None,
        });
        true
    }

    pub(super) fn open_plans(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.cancel_chart_interaction(cx);
        if !self.is_opening_workspace_dock() {
            window.focus(&self.focus, cx);
        }
        self.request_plans(Action::Load, cx);
    }
    fn request_plans(&mut self, action: Action, cx: &mut Context<Self>) {
        let s = &self.sessions[self.current];
        let Some((client, session)) = s.remote.clone() else {
            return;
        };
        if s.is_personal()
            || self
                .plans
                .as_ref()
                .is_some_and(|p| !p.current(s) || p.result.is_none())
        {
            return;
        }
        let request = Uuid::new_v4();
        self.plans = Some(Panel {
            session,
            access: s.result_poll.access_generation,
            request,
            result: None,
            editor: None,
            compare: None,
        });
        cx.notify();
        let task =
            cx.background_spawn(async move { client.apply_plan_action(session, request, action) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                if let Some(panel) = app.plans.as_mut()
                    && panel.request == request
                    && panel.current(&app.sessions[app.current])
                {
                    panel.result = Some(result);
                    cx.notify();
                }
            });
        })
        .detach();
    }
    fn edit_plan(&mut self, system: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(panel) = self.plans.as_mut() else {
            return;
        };
        let Some(Ok(snapshot)) = &mut panel.result else {
            return;
        };
        let content = if system {
            snapshot
                .history
                .current()
                .map(|v| v.content.clone())
                .unwrap_or_default()
        } else {
            Content::default()
        };
        let fields = content.fields().map(|text| {
            cx.new(|cx| {
                let mut f = TextInput::new(window, cx);
                f.set_text(text, cx);
                f
            })
        });
        panel.editor = Some(Editor {
            system,
            fields,
            basis: vec![],
            error: "",
        });
        snapshot.message.clear();
        cx.notify();
    }
    fn present_plan(&mut self, cx: &mut Context<Self>) {
        let Some(panel) = self.plans.as_mut() else {
            return;
        };
        let (Some(editor), Some(Ok(snapshot))) = (&mut panel.editor, &panel.result) else {
            return;
        };
        let base = snapshot.history.version_ref;
        let values = editor
            .fields
            .each_ref()
            .map(|f| f.read(cx).committed().to_string());
        if values.iter().any(|s| {
            s.trim().is_empty() || s.encode_utf16().count() > 300 || s.contains(['\n', '\r'])
        }) {
            editor.error = "请填写全部三项，每项限单行 300 个 UTF-16 单位。";
            cx.notify();
            return;
        }
        let [a, b, c] = values;
        let draft = if editor.system {
            if base.is_some() && !(1..=10).contains(&editor.basis.len()) {
                editor.error = "修订须选取本会话 1 至 10 个已结束轮次。";
                cx.notify();
                return;
            }
            Draft::SystemVersion {
                content: Content {
                    trading_logic: a,
                    entry_exit_conditions: b,
                    position_management: c,
                },
                completed_episode_refs: editor.basis.clone(),
            }
        } else {
            Draft::Arrangement {
                arrangement: Arrangement {
                    judgment: a,
                    capital: b,
                    risk: c,
                },
            }
        };
        self.request_plans(Action::Present(draft, base), cx);
    }
    fn close_plans(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.take_over_workspace(cx);
        self.plans = None;
        self.sessions[self.current].dock.tab = dock::Tab::Chart;
        window.focus(&self.focus, cx);
        cx.notify();
    }
    pub(super) fn render_plans(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let panel = self.plans.as_ref()?;
        if !panel.current(&self.sessions[self.current]) {
            self.plans = None;
            return None;
        }
        let p = Palette::get(cx);
        let header = row()
            .group("plans-header")
            .pl(px(92.))
            .pr(px(20.))
            .h(px(56.))
            .flex_shrink_0()
            .gap(px(12.))
            .border_b_1()
            .border_color(rgb(p.border))
            .child(
                div()
                    .text_size(px(18.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("交易系统与计划"),
            )
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .text_color(rgb(p.muted))
                    .child(self.navigation_title(self.current).to_owned()),
            )
            .when(panel.result.is_some() && panel.editor.is_none(), |bar| {
                bar.child(
                    button(p, "plans-refresh", false)
                        .when(matches!(&panel.result, Some(Ok(_))), |b| {
                            b.opacity(0.)
                                .group_hover("plans-header", |s| s.opacity(1.))
                                .focus(|s| s.opacity(1.))
                        })
                        .child("刷新")
                        .on_click(cx.listener(|app, _, _, cx| app.request_plans(Action::Load, cx))),
                )
            })
            .child(
                button(p, "plans-close", false)
                    .child("返回会话")
                    .on_click(cx.listener(|app, _, w, cx| app.close_plans(w, cx))),
            );
        let mut content = div()
            .id(format!(
                "plans-{}-{}",
                panel.request,
                panel.editor.is_some()
            ))
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .px(px(32.))
            .py(px(16.))
            .child(div().text_color(rgb(p.muted)).child(
                "需你明确确认 · 系统修订只适用于后续轮次，已有轮次保留原版本。确认计划不授权交易。",
            ));
        content = match &panel.result {
            None => content.child(section("正在与 Core 核对…", p)),
            Some(Err(e)) => content
                .child(section(e.clone(), p))
                .child("请刷新核对实际状态，结果未核实前请勿重复提交。"),
            Some(Ok(snapshot)) => {
                let h = &snapshot.history;
                if let Some(editor) = &panel.editor {
                    content.child(Self::plan_editor(editor, h, cx))
                } else if let Some(view) = &snapshot.view {
                    let plan = h.plans.iter().find(|v| v.view_ref == view.view_ref)?;
                    let id = view.view_ref;
                    let mut controls = row().gap(px(12.)).flex_wrap().child(
                        button(p, "plan-back", false).child("返回计划").on_click(
                            cx.listener(|app, _, _, cx| app.request_plans(Action::Load, cx)),
                        ),
                    );
                    let title = if plan.stale(h.version_ref) {
                        "已过期 · 系统版本已变化，不能确认"
                    } else if !view.actionable() || !plan.pending() {
                        "历史展示 · 已处理或被替换"
                    } else {
                        for (key, label, d) in [
                            ("plan-defer", "暂缓", Decision::Defer),
                            ("plan-reject", "拒绝", Decision::Reject),
                            ("plan-approve", "确认以上全部内容", Decision::Approve),
                        ] {
                            controls = controls.child(
                                button(p, key, key == "plan-approve").child(label).on_click(
                                    cx.listener(move |app, _, _, cx| {
                                        app.request_plans(Action::Decide(id, d), cx)
                                    }),
                                ),
                            );
                        }
                        "待你确认 · 请逐项核对原展示"
                    };
                    if let Some(after) = view.system_content()
                        && let Some(before) = h
                            .versions
                            .iter()
                            .find(|v| Some(v.version_ref) == plan.previous_version_ref)
                    {
                        content =
                            content.child(section(format!("相对 v{} 的修订", before.revision), p));
                        if before.content == *after {
                            content = content.child("三项内容均未变化");
                        }
                        for (i, (old, new)) in before
                            .content
                            .fields()
                            .into_iter()
                            .zip(after.fields())
                            .enumerate()
                        {
                            if old != new {
                                content = content.child(
                                    div()
                                        .py(px(4.))
                                        .child(SYSTEM[i])
                                        .child(
                                            div()
                                                .text_color(rgb(p.muted))
                                                .child(format!("原文   {old}")),
                                        )
                                        .child(
                                            div()
                                                .text_color(rgb(p.accent))
                                                .child(format!("修订   {new}")),
                                        ),
                                );
                            }
                        }
                    }
                    content
                        .child(section(title, p))
                        .child(
                            div()
                                .py(px(16.))
                                .line_height(px(24.))
                                .child(view.text.clone()),
                        )
                        .child(controls)
                } else {
                    if !snapshot.message.is_empty() {
                        content = content.child(section(snapshot.message.clone(), p));
                    }
                    content.child(Self::plan_overview(h, panel.compare, cx))
                }
            }
        };
        let body = div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(p.background))
            .text_color(rgb(p.text))
            .font_family("Geist")
            .text_sm()
            .child(header)
            .child(content);
        Some(
            div()
                .size_full()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|app, _, _, cx| app.take_over_workspace(cx)),
                )
                .on_key_down(cx.listener(|app, e: &KeyDownEvent, w, cx| {
                    if e.keystroke.key == "escape" {
                        app.close_plans(w, cx);
                        cx.stop_propagation();
                    }
                }))
                .child(FocusScope::new(&self.focus).root().size_full().child(body))
                .into_any_element(),
        )
    }
    fn plan_editor(editor: &Editor, h: &History, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let labels = if editor.system { SYSTEM } else { ARRANGEMENT };
        let mut body = div().child(section(
            if editor.system {
                "系统草稿"
            } else {
                "本次安排 · 只记录在当前会话"
            },
            p,
        ));
        for (i, label) in labels.iter().enumerate() {
            body = body.child(
                row()
                    .py(px(8.))
                    .child(div().w(px(144.)).child(*label))
                    .child(
                        window_button_probe!(div(), format!("plan-field-{i}"))
                            .flex_1()
                            .min_w_0()
                            .child(editor.fields[i].clone()),
                    ),
            );
        }
        if editor.system && h.version_ref.is_some() {
            body = body.child(section("修订依据 · 选择 1 至 10 个已结束轮次", p));
            let mut list = row().flex_wrap().gap(px(8.));
            let mut count = 0;
            for e in h.episodes.iter().rev().filter(|e| e.status == "ended") {
                let id = e.episode_ref;
                let revision = h
                    .versions
                    .iter()
                    .find(|v| v.version_ref == e.pinned_version_ref)
                    .map(|v| format!("v{}", v.revision))
                    .unwrap_or_default();
                let label = format!(
                    "{} · {} · {}",
                    date(e.finished_at_ms.unwrap_or_default()),
                    revision,
                    &id.to_string()[..8]
                );
                list = list.child(
                    button(p, format!("plan-basis-{count}"), editor.basis.contains(&id))
                        .child(label)
                        .on_click(cx.listener(move |app, _, _, cx| {
                            if let Some(ed) = app.plans.as_mut().and_then(|p| p.editor.as_mut()) {
                                if ed.basis.contains(&id) {
                                    ed.basis.retain(|r| *r != id)
                                } else {
                                    ed.basis.push(id)
                                }
                                ed.error = "";
                                cx.notify();
                            }
                        })),
                );
                count += 1;
            }
            if count == 0 {
                body = body.child("暂无已结束轮次，可先编辑，暂不能提交修订。")
            }
            body = body.child(list);
        }
        body.when(!editor.error.is_empty(), |body| {
            body.child(section(editor.error, p).text_color(rgb(p.warning)))
        })
        .child(
            row()
                .mt(px(16.))
                .gap(px(12.))
                .child(
                    button(p, "plan-cancel", false)
                        .child("取消编辑")
                        .on_click(cx.listener(|app, _, _, cx| {
                            if let Some(panel) = &mut app.plans {
                                panel.editor = None;
                                cx.notify();
                            }
                        })),
                )
                .child(
                    button(p, "plan-present", true)
                        .child("生成待确认提案")
                        .on_click(cx.listener(|app, _, _, cx| app.present_plan(cx))),
                ),
        )
    }
    fn plan_overview(h: &History, compare: Option<Uuid>, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let current = h.current();
        let mut body = div().child(
            row()
                .mt(px(20.))
                .gap(px(12.))
                .flex_wrap()
                .child(
                    div().font_weight(FontWeight::SEMIBOLD).child(
                        current
                            .map(|v| format!("当前系统 · v{}", v.revision))
                            .unwrap_or_else(|| "尚未确认交易系统".into()),
                    ),
                )
                .child(
                    button(p, "plan-edit", true)
                        .child(if current.is_some() {
                            "修订系统"
                        } else {
                            "起草系统"
                        })
                        .on_click(cx.listener(|app, _, w, cx| app.edit_plan(true, w, cx))),
                )
                .child(
                    button(p, "plan-arrange", false)
                        .child("起草本次安排")
                        .on_click(cx.listener(|app, _, w, cx| app.edit_plan(false, w, cx))),
                ),
        );
        if let Some(v) = current {
            let old = h.versions.iter().find(|o| Some(o.version_ref) == compare);
            if h.versions.len() > 1 {
                let mut tabs = row()
                    .flex_wrap()
                    .mt(px(16.))
                    .gap(px(8.))
                    .child("与当前版本对比");
                for other in h
                    .versions
                    .iter()
                    .rev()
                    .filter(|o| o.version_ref != v.version_ref)
                {
                    let id = other.version_ref;
                    tabs = tabs.child(
                        button(
                            p,
                            format!("plan-compare-{}", other.revision),
                            compare == Some(id),
                        )
                        .child(format!("v{}", other.revision))
                        .on_click(cx.listener(move |app, _, _, cx| {
                            if let Some(panel) = &mut app.plans {
                                panel.compare = (panel.compare != Some(id)).then_some(id);
                                cx.notify();
                            }
                        })),
                    );
                }
                body = body.child(tabs);
            }
            for (i, text) in v.content.fields().iter().enumerate() {
                let mut field = div().line_height(px(24.)).child(section(SYSTEM[i], p));
                if let Some(o) = old {
                    let before = o.content.fields()[i];
                    if before != *text {
                        field = field
                            .child(
                                div()
                                    .text_color(rgb(p.muted))
                                    .child(format!("v{}   {before}", o.revision)),
                            )
                            .child(
                                div()
                                    .text_color(rgb(p.accent))
                                    .child(format!("v{}   {text}", v.revision)),
                            );
                    } else {
                        field = field.child(format!("未变   {text}"))
                    }
                } else {
                    field = field.child(text.to_string());
                }
                body = body.child(field);
            }
        }
        body = body.child(section("提案与决定", p));
        if h.plans.is_empty() {
            body = body.child("本会话暂无系统或安排提案。")
        }
        for (i, plan) in h.plans.iter().enumerate() {
            let id = plan.view_ref;
            let state = if plan.stale(h.version_ref) {
                "已过期 · 版本冲突"
            } else {
                match plan.status.as_str() {
                    "proposed" => "待你确认",
                    "deferred" => "已暂缓",
                    "completed" => "已确认",
                    "rejected" => "已拒绝",
                    _ => "不可确认",
                }
            };
            let kind = if plan.kind == "system_version" {
                "交易系统"
            } else {
                "本次安排"
            };
            body = body.child(
                row()
                    .py(px(4.))
                    .flex_wrap()
                    .gap(px(12.))
                    .child(
                        button(p, format!("plan-view-{i}"), false)
                            .child(format!("{kind} · {state}"))
                            .on_click(cx.listener(move |app, _, _, cx| {
                                app.request_plans(Action::Open(id), cx)
                            })),
                    )
                    .child(div().text_color(rgb(p.muted)).child(format!(
                        "{} · {}",
                        date(plan.created_at_ms),
                        &id.to_string()[..8]
                    ))),
            );
        }
        body
    }
}
