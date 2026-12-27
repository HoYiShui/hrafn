use super::{
    layout::{button, row},
    *,
};
use crate::api::memory::{Edit, Failure, Fields, Kind, Match, Memory, Origin, Page, Record};

pub(super) struct Panel {
    search: Entity<TextInput>,
    query: String,
    page: Option<Page>,
    records: bool,
    source: Option<Source>,
    memory_scroll: ScrollHandle,
    return_to: Option<Uuid>,
    draft: Option<Draft>,
    deleting: Option<Uuid>,
    pending: Option<Uuid>,
    writing: bool,
    notice: Option<&'static str>,
}

#[derive(Clone, Copy)]
enum Evidence {
    Support,
    Counterexample,
    Correction,
}

impl Evidence {
    fn records(self, item: &Memory) -> &[Record] {
        match self {
            Self::Support => &item.sources,
            Self::Counterexample => &item.counterexamples,
            Self::Correction => item.correction.as_slice(),
        }
    }
}

struct Source {
    memory: Option<(Uuid, Evidence)>,
    event: Uuid,
    session: Option<Uuid>,
    origin: Origin,
    pending: Option<Uuid>,
    original: Option<Record>,
}

struct Draft {
    field: Entity<TextInput>,
    kind: Kind,
    target: Option<(Uuid, u64, String)>,
    sources: Vec<Uuid>,
    counters: Vec<Uuid>,
}

#[derive(Clone, Copy)]
enum Action {
    Close,
    Search,
    Show(bool),
    OpenSource(Uuid, Option<(Uuid, Evidence)>),
    BackFromSource,
    New,
    Edit(Uuid),
    Delete(Uuid),
    Confirm(Uuid),
    Kind(Kind),
    Cite(Uuid, bool),
    Remove(Uuid, bool),
    Cancel,
    Save,
}

fn valid_text(text: &str) -> bool {
    !text.contains('\0') && text.encode_utf16().count() <= 1000
}

impl Panel {
    fn item(&self, id: Uuid) -> Option<&Memory> {
        self.page
            .as_ref()?
            .memories
            .iter()
            .find(|item| item.record_ref == id)
    }

    fn start_draft(
        &mut self,
        item: Option<&Memory>,
        window: &mut Window,
        cx: &mut Context<Desktop>,
    ) {
        let field = cx.new(|cx| {
            let mut input = TextInput::new(window, cx)
                .multi_line(1, 3)
                .placeholder("写下或纠正这条交易记忆");
            if let Some(item) = item {
                input.set_text(&item.text, cx);
            }
            input
        });
        window.focus(&field.read(cx).focus().clone(), cx);
        self.draft = Some(Draft {
            field,
            kind: item.map_or(Kind::Preference, |m| m.kind),
            target: item.map(|m| (m.record_ref, m.revision, self.query.clone())),
            sources: item
                .into_iter()
                .flat_map(|m| &m.sources)
                .map(|r| r.event_ref)
                .collect(),
            counters: item
                .into_iter()
                .flat_map(|m| &m.counterexamples)
                .map(|r| r.event_ref)
                .collect(),
        });
        self.deleting = None;
        self.records = true;
    }

    fn get_source_for_event(
        &self,
        event: Uuid,
        memory: Option<(Uuid, Evidence)>,
    ) -> Option<Source> {
        let page = self.page.as_ref()?;
        let records = match memory {
            None => page.records.as_slice(),
            Some((id, role)) => role.records(self.item(id)?),
        };
        let record = records
            .iter()
            .find(|r| r.event_ref == event && r.has_source_link(page.retrieval))?;
        Some(Source {
            memory,
            event,
            session: record.session_ref,
            origin: record.origin.clone(),
            pending: None,
            original: None,
        })
    }

    fn clear_search_results(&mut self) {
        self.pending = None;
        self.page = None;
        self.source = None;
        self.return_to = None;
        self.memory_scroll = ScrollHandle::new();
        self.deleting = None;
    }

    fn clear_results(&mut self) {
        self.clear_search_results();
        self.draft = None;
    }
}

impl Desktop {
    pub(super) fn memory_button(&self, cx: &Context<Self>) -> Stateful<Div> {
        let index = self.current;
        button(Palette::get(cx), "personal-memory", true)
            .h(px(28.))
            .child("记忆  ›")
            .on_click(cx.listener(move |app, _, window, cx| {
                if app.current != index || app.personal != Some(index) {
                    return;
                }
                let search =
                    cx.new(|cx| TextInput::new(window, cx).placeholder("跨会话搜索原文和记忆"));
                cx.subscribe_in(
                    &search,
                    window,
                    |app, field, event: &InputEvent, window, cx| {
                        let Some(panel) = &mut app.sessions[app.current].memory else {
                            return;
                        };
                        if panel.search != *field || panel.writing {
                            return;
                        }
                        match event {
                            InputEvent::Submit => {
                                app.apply_memory_action(Action::Search, window, cx)
                            }
                            InputEvent::Changed
                                if field.read(cx).committed().trim() != panel.query =>
                            {
                                panel.clear_search_results();
                                panel.notice = None;
                                cx.notify();
                            }
                            _ => {}
                        }
                    },
                )
                .detach();
                window.focus(&search.read(cx).focus().clone(), cx);
                app.sessions[index].memory = Some(Panel {
                    search,
                    query: String::new(),
                    page: None,
                    records: false,
                    source: None,
                    memory_scroll: ScrollHandle::new(),
                    return_to: None,
                    draft: None,
                    deleting: None,
                    pending: None,
                    writing: false,
                    notice: None,
                });
                app.request_memory(None, window, cx);
            }))
    }

    window_replay_fixture!(
        inspect,
        #[cfg(feature = "progress-replay")]
        pub(crate) fn inspect_memory_for_replay(&self, cx: &App) -> Option<serde_json::Value> {
            let panel = self.sessions[self.current].memory.as_ref()?;
            Some(json!({
                "input": panel.search.read(cx).committed(),
                "query": panel.query,
                "page": panel.page.as_ref().map(|page| json!({
                    "retrieval": page.retrieval,
                    "coverage": page.coverage,
                    "records": page.records.iter().map(|r| (r.event_ref, &r.matches)).collect::<Vec<_>>(),
                    "quotes": page.records.iter().map(|r| (r.event_ref, &r.text, r.partial)).collect::<Vec<_>>(),
                    "memories": page.memories.iter().map(|m| (m.record_ref, &m.matches)).collect::<Vec<_>>(),
                })),
                "source": panel.source.as_ref().and_then(|s| s.original.as_ref()).map(|r| json!({
                    "text": r.text,
                    "session_ref": r.session_ref,
                })),
            }))
        }
    );

    pub(super) fn poll_memory(&mut self, window: &Window, cx: &mut Context<Self>) {
        if self.sessions[self.current]
            .memory
            .as_ref()
            .is_some_and(|m| m.pending.is_none() && m.page.is_some())
        {
            self.request_memory(None, window, cx);
        }
    }

    pub(super) fn poll_recall_source(&mut self, window: &Window, cx: &mut Context<Self>) {
        let index = self.current;
        if self.personal != Some(index) {
            return;
        }
        let session = &mut self.sessions[index];
        let Some((client, _)) = session.remote.clone() else {
            return;
        };
        let Some(source) = session.memory.as_mut().and_then(|m| m.source.as_mut()) else {
            return;
        };
        if source.pending.is_some() {
            return;
        }
        let ticket = Uuid::new_v4();
        let event = source.event;
        source.pending = Some(ticket);
        let task = cx.background_spawn(async move { client.memory_source(event) });
        cx.spawn_in(window, async move |this, cx| {
            let result = task.await;
            let _ = this.update_in(cx, |app, window, cx| {
                if app.current != index || app.personal != Some(index) {
                    return;
                }
                let Some(panel) = &mut app.sessions[index].memory else {
                    return;
                };
                let Some(source) = panel.source.as_mut().filter(|s| s.pending == Some(ticket))
                else {
                    return;
                };
                if let Some(record) =
                    result.filter(|r| r.session_ref == source.session && r.origin == source.origin)
                {
                    source.pending = None;
                    source.original = Some(record);
                } else {
                    panel.clear_results();
                    panel.notice = Some("原话已失效或暂时无法访问。");
                    app.request_memory(None, window, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn request_memory(&mut self, edit: Option<Edit>, window: &Window, cx: &mut Context<Self>) {
        let index = self.current;
        let session = &mut self.sessions[index];
        if self.personal != Some(index) || !session.ready || session.history_error.is_some() {
            return;
        }
        let Some((client, _)) = session.remote.clone() else {
            return;
        };
        let Some(panel) = &mut session.memory else {
            return;
        };
        let ticket = Uuid::new_v4();
        panel.pending = Some(ticket);
        panel.writing = edit.is_some();
        let query = panel.query.clone();
        let target = panel.draft.as_ref().and_then(|d| d.target.clone());
        cx.notify();
        let task = cx.background_spawn(async move {
            if let Some(edit) = edit {
                let deleted = matches!(edit, Edit::Delete { .. });
                let (success, refresh_failed) = match client.record_memory(edit) {
                    Ok(()) if deleted => ("已删除记忆", "记忆已删除，列表刷新失败，请重新搜索。"),
                    Ok(()) => ("已保存记忆", "记忆已保存，列表刷新失败，请重新搜索。"),
                    Err(Failure::Conflict) => (
                        "版本冲突，已刷新。请核对最新记忆后再操作。",
                        "版本冲突，列表刷新失败，请重新搜索。",
                    ),
                    Err(error) => return Err(error),
                };
                let page = client.list_memory("").ok();
                let notice = if page.is_some() {
                    success
                } else {
                    refresh_failed
                };
                return Ok((page, Some(notice)));
            }
            let page = client.list_memory(&query)?;
            // The active search may no longer include the item being corrected.
            // Recheck its original result before retaining the editor across a refresh.
            let mut changed = false;
            if let Some((id, revision, original)) = target {
                let other;
                let source = if original == query {
                    &page
                } else {
                    other = client.list_memory(&original)?;
                    &other
                };
                changed = !source
                    .memories
                    .iter()
                    .any(|m| m.record_ref == id && m.revision == revision);
            }
            Ok((
                Some(page),
                changed.then_some("原记忆已变化或不可用，请重新选择。"),
            ))
        });
        cx.spawn_in(window, async move |this, cx| {
            let result = task.await;
            let _ = this.update_in(cx, |app, _, cx| {
                if app.current != index || app.personal != Some(index) {
                    return;
                }
                let Some(m) = &mut app.sessions[index].memory else {
                    return;
                };
                if m.pending != Some(ticket) {
                    return;
                }
                m.pending = None;
                let writing = std::mem::take(&mut m.writing);
                match result {
                    Ok((page, notice)) => {
                        if notice.is_some() {
                            m.clear_results();
                            m.records = false;
                            m.notice = notice;
                        }
                        if writing {
                            m.query.clear();
                            m.search.update(cx, |field, cx| field.set_text("", cx));
                        }
                        let returning = m.page.is_none();
                        m.page = page;
                        if let Some(id) = m.return_to {
                            if let Some(index) = m.page.as_ref().and_then(|p| {
                                p.memories.iter().position(|item| item.record_ref == id)
                            }) {
                                if returning {
                                    m.memory_scroll.scroll_to_top_of_item(index);
                                }
                            } else {
                                m.return_to = None;
                                m.notice = Some("原版本已不在当前结果中，请重新核对。");
                            }
                        }
                        m.deleting = m.deleting.filter(|id| m.item(*id).is_some());
                    }
                    Err(error) => {
                        m.clear_results();
                        m.notice = Some(match error {
                            Failure::Denied => "记忆或来源不可访问，已收回内容。",
                            Failure::Invalid => "请检查文字长度和引用后重试。",
                            _ if writing => "保存结果未知，请重新搜索核对。",
                            _ => "读取失败，请重新搜索。",
                        });
                    }
                }
                if writing {
                    // Revalidate earlier replies that may have quoted the previous revision.
                    app.load_history(index, None, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn apply_memory_action(&mut self, action: Action, window: &mut Window, cx: &mut Context<Self>) {
        use self::Action::*;
        let slot = &mut self.sessions[self.current].memory;
        let Some(m) = slot else { return };
        if m.writing {
            return;
        }
        cx.notify();
        m.notice = None;
        match action {
            Close => {
                *slot = None;
            }
            Search => {
                let field = m.search.read(cx);
                if field.edits().1 {
                    return;
                }
                let query = field.committed().trim();
                if !valid_text(query) {
                    m.notice = Some("搜索内容过长或含无效字符");
                    return;
                }
                m.query = query.to_owned();
                m.records = m.draft.is_some() || !query.is_empty();
                m.clear_search_results();
                self.request_memory(None, window, cx);
            }
            OpenSource(event, memory) => {
                if let Some(source) = m.get_source_for_event(event, memory) {
                    m.source = Some(source);
                    self.poll_recall_source(window, cx);
                }
            }
            BackFromSource => {
                let target = m.source.as_ref().and_then(|s| s.memory);
                m.clear_search_results();
                m.return_to = target.map(|(id, _)| id);
                window.focus(&m.search.read(cx).focus().clone(), cx);
                self.request_memory(None, window, cx);
            }
            Show(records) => {
                m.records = records;
                m.deleting = None;
            }
            New => m.start_draft(None, window, cx),
            Edit(id) => {
                if let Some(item) = m.item(id).cloned() {
                    m.start_draft(Some(&item), window, cx);
                }
            }
            Delete(id) => m.deleting = Some(id),
            Confirm(id) if m.deleting == Some(id) => {
                let Some(item) = m.item(id) else { return };
                let edit = crate::api::memory::Edit::Delete {
                    record_ref: id,
                    expected_revision: item.revision,
                };
                self.request_memory(Some(edit), window, cx);
            }
            Confirm(_) => (),
            Cancel => {
                m.records = false;
                m.draft = None;
                m.deleting = None;
            }
            Kind(kind) => {
                if let Some(d) = &mut m.draft {
                    d.kind = kind;
                }
            }
            Cite(id, counter) | Remove(id, counter) => {
                if matches!(action, Cite(..)) {
                    if !m
                        .page
                        .as_ref()
                        .is_some_and(|p| p.records.iter().any(|r| r.event_ref == id))
                    {
                        return;
                    }
                    if m.draft.is_none() {
                        m.start_draft(None, window, cx);
                    }
                }
                let Some(d) = &mut m.draft else { return };
                let refs = if counter {
                    &mut d.counters
                } else {
                    &mut d.sources
                };
                if matches!(action, Remove(..)) {
                    refs.retain(|r| *r != id);
                } else if !refs.contains(&id) {
                    if refs.len() == 4 {
                        m.notice = Some("来源和反例各最多 4 条");
                    } else {
                        refs.push(id);
                    }
                }
            }
            Save => {
                let Some(d) = &m.draft else { return };
                let input = d.field.read(cx);
                if input.edits().1 {
                    return;
                }
                let text = input.committed().trim();
                if text.is_empty() || !valid_text(text) {
                    m.notice = Some("请输入有效记忆，最多 1000 个 UTF-16 单元");
                    return;
                }
                let fields = Fields {
                    kind: d.kind,
                    text: text.to_owned(),
                    source_refs: d.sources.clone(),
                    counterexample_refs: d.counters.clone(),
                };
                let edit = match d.target {
                    Some((record_ref, expected_revision, _)) => crate::api::memory::Edit::Replace {
                        record_ref,
                        expected_revision,
                        fields,
                    },
                    None => crate::api::memory::Edit::Create(fields),
                };
                self.request_memory(Some(edit), window, cx);
            }
        }
    }
}

mod view;
