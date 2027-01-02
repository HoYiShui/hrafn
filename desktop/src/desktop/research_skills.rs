use super::{
    layout::{button, row},
    *,
};
use crate::api::{
    MessageState, ResultProtocol, ResultRead,
    research_skills::{CurrentSkill, SavedSkill, SkillDraft, SkillSaveError},
};
use ely_core::primitives::FocusScope;
use pulldown_cmark::{CodeBlockKind, Event, Parser, Tag, TagEnd};

fn get_skill_draft(text: &str) -> Option<SkillDraft> {
    if !text.contains("\"expected_version\"") || !text.contains("\"instructions\"") {
        return None;
    }
    let mut depth = 0;
    let mut code = None;
    let mut draft = None;
    for event in Parser::new(text) {
        match event {
            Event::Start(tag) => {
                if depth == 0
                    && matches!(tag, Tag::CodeBlock(CodeBlockKind::Fenced(info)) if info.as_ref() == "json")
                {
                    code = Some(String::new());
                }
                depth += 1;
            }
            Event::Text(text) if let Some(code) = &mut code => code.push_str(&text),
            Event::End(tag) => {
                depth -= 1;
                if tag == TagEnd::CodeBlock
                    && let Some(candidate) =
                        code.take().and_then(|json| SkillDraft::from_json(&json))
                    && draft.replace(candidate).is_some()
                {
                    return None;
                }
            }
            _ => {}
        }
    }
    draft
}

fn get_message_skill_draft(message: &Message) -> Option<SkillDraft> {
    match &message.state {
        MessageState::Reply { text, .. }
            if message.http_identity().is_some() && !message.has_hidden_reply() =>
        {
            get_skill_draft(text)
        }
        _ => None,
    }
}

pub(super) struct Panel {
    id: Uuid,
    index: usize,
    session: Uuid,
    access: u64,
    event: Uuid,
    source_request: String,
    draft: SkillDraft,
    state: State,
}

enum State {
    Preview,
    Saving,
    Unconfirmed(String),
    Rejected(String),
    ReadingCurrent,
    Conflict(Result<Option<CurrentSkill>, String>),
    Saved(SavedSkill),
}

impl Panel {
    fn is_current(&self, app: &Desktop) -> bool {
        let session = &app.sessions[self.index];
        self.index == app.current
            && session.ready
            && session.result_poll.access_generation == self.access
            && session
                .remote
                .as_ref()
                .is_some_and(|(client, id)| !client.personal && *id == self.session)
            && session.conversation.messages.iter().any(|message| {
                message.id() == self.event
                    && message
                        .http_identity()
                        .is_some_and(|id| id.request_id == self.source_request)
                    && get_message_skill_draft(message).as_ref() == Some(&self.draft)
            })
    }
}

impl Desktop {
    pub(super) fn render_research_skill_entry(
        &self,
        index: usize,
        message: &Message,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<AnyElement> {
        let session = &self.sessions[index];
        if !session.ready || session.is_personal() || session.remote.is_none() {
            return None;
        }
        get_message_skill_draft(message)?;
        let event = message.id();
        let desktop = desktop.downgrade();
        Some(
            row()
                .child(
                    button(p, format!("skill-preview-{event}"), false)
                        .child("预览研究 Skill 草稿")
                        .on_click(move |_, window, cx| {
                            let _ = desktop.update(cx, |app, cx| {
                                app.open_research_skill_preview(index, event, window, cx)
                            });
                        }),
                )
                .into_any_element(),
        )
    }

    fn open_research_skill_preview(
        &mut self,
        index: usize,
        event: Uuid,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let session = &self.sessions[index];
        let Some((_, session_ref)) = &session.remote else {
            return;
        };
        let Some(message) = session
            .conversation
            .messages
            .iter()
            .find(|m| m.id() == event)
        else {
            return;
        };
        let (Some(source), Some(draft)) =
            (message.http_identity(), get_message_skill_draft(message))
        else {
            return;
        };
        let panel = Panel {
            id: Uuid::new_v4(),
            index,
            session: *session_ref,
            access: session.result_poll.access_generation,
            event,
            source_request: source.request_id.clone(),
            draft,
            state: State::Preview,
        };
        if self.research_skill.is_some() || !panel.is_current(self) {
            return;
        }
        self.cancel_chart_interaction(cx);
        window.focus(&self.focus, cx);
        self.research_skill = Some(panel);
        cx.notify();
    }

    fn research_skill_panel(&mut self, id: Uuid) -> Option<&mut Panel> {
        self.research_skill
            .as_ref()
            .filter(|p| p.id == id && p.is_current(self))?;
        self.research_skill.as_mut()
    }

    fn apply_research_skill(&mut self, id: Uuid, cx: &mut Context<Self>) {
        let Some((client, session)) = self.sessions[self.current].remote.clone() else {
            return;
        };
        let Some(panel) = self
            .research_skill_panel(id)
            .filter(|p| matches!(p.state, State::Preview | State::Unconfirmed(_)))
        else {
            return;
        };
        let source_request = panel.source_request.clone();
        let event = panel.event;
        let draft = panel.draft.clone();
        let request_id = draft.request_id(session, event);
        let retry = matches!(panel.state, State::Unconfirmed(_));
        panel.state = State::Saving;
        cx.notify();
        let task = cx.background_spawn(async move {
            let source = client.get_session_result(
                session,
                &source_request,
                &mut ResultProtocol::Legacy,
            );
            match source {
                Ok(ResultRead::Found(result)) if result.event_ref == event => {
                    if !matches!(result.state, MessageState::Reply { ref text, .. }
                        if !result.state.is_hidden_reply() && get_skill_draft(text).as_ref() == Some(&draft))
                    {
                        let notice = "原回复已变化，请返回会话重新查看";
                        return State::Rejected(if retry {
                            format!("先前保存结果待确认 · {notice}")
                        } else {
                            notice.into()
                        });
                    }
                }
                Err(error) => {
                    return State::Unconfirmed(format!("暂时无法复核原回复 · {error}"));
                }
                _ => {
                    let notice = "当前无法读取原回复，请返回会话核对访问权限".into();
                    return if retry {
                        State::Unconfirmed(notice)
                    } else {
                        State::Rejected(notice)
                    };
                }
            }
            match client.apply_research_skill(&draft, &request_id) {
                Ok(receipt) => State::Saved(receipt),
                Err(SkillSaveError::Unconfirmed(error)) => State::Unconfirmed(error),
                Err(SkillSaveError::Rejected(error)) => State::Rejected(error),
                Err(SkillSaveError::VersionConflict) => {
                    State::Conflict(client.get_research_skill(&draft.skill))
                }
            }
        });
        cx.spawn(async move |this, cx| {
            let state = task.await;
            let _ = this.update(cx, |app, cx| {
                if let Some(panel) = app.research_skill_panel(id) {
                    panel.state = state;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn read_current_research_skill(&mut self, id: Uuid, cx: &mut Context<Self>) {
        let Some((client, _)) = self.sessions[self.current].remote.clone() else {
            return;
        };
        let Some(panel) = self
            .research_skill_panel(id)
            .filter(|p| matches!(p.state, State::Conflict(Err(_))))
        else {
            return;
        };
        let skill = panel.draft.skill.clone();
        panel.state = State::ReadingCurrent;
        cx.notify();
        let task = cx.background_spawn(async move { client.get_research_skill(&skill) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                if let Some(panel) = app.research_skill_panel(id) {
                    panel.state = State::Conflict(result);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn close_research_skill_preview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self
            .research_skill
            .as_ref()
            .is_some_and(|p| !matches!(p.state, State::Saving))
        {
            self.research_skill = None;
            window.focus(&self.focus, cx);
            cx.notify();
        }
    }

    pub(super) fn render_research_skill(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let panel = self.research_skill.as_ref()?;
        if !panel.is_current(self) {
            self.research_skill = None;
            return None;
        }
        let p = Palette::get(cx);
        let id = panel.id;
        let draft = &panel.draft;
        let expected = draft.expected_version;
        let preview = matches!(panel.state, State::Preview);
        let section = |label: SharedString, text: String| {
            div()
                .flex()
                .flex_col()
                .gap(px(4.))
                .child(div().text_color(rgb(p.muted)).child(label))
                .child(div().text_size(px(16.)).line_height(px(24.)).child(text))
        };
        let mut content = div()
            .id("skill-content")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .px(px(24.))
            .py(px(20.));
        let mut details = div()
            .mx_auto()
            .max_w(px(720.))
            .flex()
            .flex_col()
            .gap(px(24.));
        let mut footer = row()
            .justify_between()
            .flex_wrap()
            .gap(px(8.))
            .px(px(24.))
            .py(px(16.))
            .flex_shrink_0();
        let (status, action) = match &panel.state {
            State::Preview => (
                "确认后可在这个 Core 的交易会话中复用。保存只登记研究方法。".into(),
                Some(("skill-confirm", "确认保存 Skill")),
            ),
            State::Saving => ("正在复核原回复及提交确认…".into(), None),
            State::Unconfirmed(error) => (
                format!("保存结果待确认 · {error}。重试将沿用本次确认的内容和请求编号。"),
                Some(("skill-retry", "重试同一次保存")),
            ),
            State::Rejected(error) => (format!("无法提交保存 · {error}"), None),
            State::ReadingCurrent => ("版本冲突 · 正在读取当前版本…".into(), None),
            State::Conflict(Ok(Some(current))) => {
                details = details.child(section(
                    format!("Core 当前正文 · v{}", current.version).into(),
                    current.instructions.clone(),
                ));
                (
                    format!(
                        "版本冲突 · Core 当前为 v{}。请核对正文，再在会话中拟一份新草稿。",
                        current.version
                    ),
                    None,
                )
            }
            State::Conflict(Ok(None)) => (
                "版本冲突 · Core 当前没有可读正文。请在会话中重新核对 Skill 名称和版本。".into(),
                None,
            ),
            State::Conflict(Err(error)) => (format!("版本冲突 · 读取当前版本失败 · {error}"), None),
            State::Saved(receipt) => {
                details = details.child(section(
                    "保存回执 · 请求编号".into(),
                    receipt.request_id.clone(),
                ));
                (
                    format!("已确认保存 v{} · 已核对 Core 回执", receipt.version),
                    None,
                )
            }
        };
        content = content.child(
            div()
                .mx_auto()
                .max_w(px(720.))
                .flex()
                .flex_col()
                .gap(px(24.))
                .child(section(
                    "来源 · 本机会话".into(),
                    self.navigation_title(panel.index).to_owned(),
                ))
                .child(section("Skill 名称".into(), draft.skill.clone()))
                .child(section(
                    "草稿版本".into(),
                    if expected == 0 {
                        "创建 v1 · 预期版本 0".into()
                    } else {
                        format!("基于 v{expected} · 保存为 v{}", expected + 1)
                    },
                ))
                .child(section("摘要".into(), draft.summary.clone()))
                .child(section("方法正文".into(), draft.instructions.clone()))
                .child(details),
        );
        footer = footer.child(
            div()
                .flex_1()
                .min_w(px(210.))
                .text_color(rgb(p.muted))
                .child(status),
        );
        if let Some((control, label)) = action {
            footer = footer.child(
                button(p, control, true)
                    .child(label)
                    .on_click(cx.listener(move |app, _, _, cx| app.apply_research_skill(id, cx))),
            );
        }
        if matches!(panel.state, State::Conflict(Err(_))) {
            footer = footer.child(
                button(p, "skill-read-current", false)
                    .child("重读当前版本")
                    .on_click(
                        cx.listener(move |app, _, _, cx| app.read_current_research_skill(id, cx)),
                    ),
            );
        }
        if !matches!(panel.state, State::Saving) {
            footer = footer.child(
                button(p, "skill-close", false)
                    .child(if preview { "取消" } else { "返回原会话" })
                    .on_click(cx.listener(|app, _, window, cx| {
                        app.close_research_skill_preview(window, cx)
                    })),
            );
        }
        Some(
            div()
                .size_full()
                .on_key_down(cx.listener(|app, e: &KeyDownEvent, window, cx| {
                    if e.keystroke.key == "escape" {
                        app.close_research_skill_preview(window, cx);
                        cx.stop_propagation();
                    }
                }))
                .child(
                    FocusScope::new(&self.focus).root().size_full().child(
                        div()
                            .size_full()
                            .flex()
                            .flex_col()
                            .bg(rgb(p.background))
                            .text_color(rgb(p.text))
                            .font_family("Geist")
                            .text_size(px(14.))
                            .line_height(px(20.))
                            .child(
                                row()
                                    .h(px(56.))
                                    .flex_shrink_0()
                                    .pl(px(96.))
                                    .text_size(px(18.))
                                    .line_height(px(24.))
                                    .child(
                                        div()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .child("研究 Skill 草稿"),
                                    ),
                            )
                            .child(content)
                            .child(footer),
                    ),
                )
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::{SkillDraft, Uuid, get_skill_draft};

    const VALID: &str = r#"{"action":"save","skill":"test","expected_version":0,"summary":"摘要","instructions":"方法\n下一步"}"#;

    #[test]
    fn accepts_only_one_top_level_save_draft() {
        let block = format!("```json\n{VALID}\n```");
        assert_eq!(
            get_skill_draft(&block).unwrap().instructions,
            "方法\n下一步"
        );
        assert!(get_skill_draft(&format!("{block}\n\n{block}")).is_none());
        assert!(get_skill_draft(&format!("> ```json\n> {VALID}\n> ```")).is_none());
        assert!(get_skill_draft(VALID).is_none());
        for body in [
            VALID.replace("save", "disable"),
            VALID.replace("\"摘要\"", "\" \""),
            VALID.replace("\"skill\":", "\"skill\":\"other\",\"skill\":"),
            VALID.replace("\"action\":", "\"permissions\":[],\"action\":"),
        ] {
            assert!(get_skill_draft(&format!("```json\n{body}\n```")).is_none());
        }
    }

    #[test]
    fn request_id_is_stable_for_source_and_body() {
        let draft = SkillDraft::from_json(VALID).unwrap();
        let session = Uuid::new_v4();
        let event = Uuid::new_v4();
        let request = draft.request_id(session, event);
        assert!(request.len() <= 128);
        assert_eq!(request, draft.request_id(session, event));
        assert_ne!(request, draft.request_id(session, Uuid::new_v4()));
        let revised = SkillDraft::from_json(&VALID.replace(":0,", ":1,")).unwrap();
        assert_ne!(request, revised.request_id(session, event));
    }
}
