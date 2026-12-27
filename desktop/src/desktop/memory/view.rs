use super::*;
use gpui::prelude::FluentBuilder;

fn label(kind: Kind) -> &'static str {
    match kind {
        Kind::Preference => "偏好",
        Kind::Judgment => "判断",
        Kind::Inference => "推断 · 待核实",
    }
}

fn memory_input(field: &Entity<TextInput>, cx: &App) -> Div {
    let p = Palette::get(cx);
    div()
        .rounded(px(6.))
        .border_1()
        .border_color(rgb(p.border))
        .bg(rgb(p.surface))
        .px(px(7.))
        .py(px(4.))
        .child(field.clone())
}

fn memory_matches(matches: &[Match], p: &Palette) -> Div {
    let mut marks = row().flex_wrap().gap(px(4.));
    for reason in matches {
        let (label, color) = match reason {
            Match::Literal => ("字面命中", p.accent),
            Match::Semantic => ("语义命中", p.accent),
            Match::Source => ("来源命中", p.muted),
            Match::Counterexample => ("反例命中", p.warning),
        };
        marks = marks.child(
            div()
                .px(px(5.))
                .rounded(px(4.))
                .border_1()
                .border_color(rgb(color))
                .text_size(px(11.))
                .text_color(rgb(color))
                .child(label),
        );
    }
    marks
}

impl Desktop {
    fn memory_control(
        &self,
        id: impl Into<ElementId>,
        text: impl Into<SharedString>,
        chosen: bool,
        action: Action,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let index = self.current;
        button(Palette::get(cx), id, chosen)
            .h(px(26.))
            .child(text.into())
            .on_click(cx.listener(move |app, _, window, cx| {
                if app.current == index && app.personal == Some(index) {
                    app.apply_memory_action(action, window, cx);
                }
            }))
    }

    fn memory_record(&self, record: &Record, role: &str, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let origin = match record.origin {
            Origin::Http => "HTTP",
            Origin::Telegram => "Telegram",
        };
        let scope = match record.session_ref {
            Some(id) => self
                .overview_source(id)
                .map(|i| self.navigation_title(i).to_owned())
                .unwrap_or_else(|| format!("交易会话 · {:.8}", id.to_string())),
            None => "个人助手".into(),
        };
        let time = jiff::Timestamp::from_millisecond(record.received_at_ms)
            .map(|t| {
                t.to_zoned(jiff::tz::TimeZone::system())
                    .strftime("%Y-%m-%d %H:%M")
                    .to_string()
            })
            .unwrap_or_default();
        let partial = if record.partial { " · 节选" } else { "" };
        div()
            .mt(px(4.))
            .pl(px(8.))
            .border_l_2()
            .border_color(rgb(if role == "反例" {
                p.warning
            } else {
                p.border_strong
            }))
            .child(
                div()
                    .text_color(rgb(p.muted))
                    .text_size(px(12.))
                    .child(format!("{role} · {scope} · {origin} · {time}{partial}")),
            )
            .when(!record.matches.is_empty(), |d| {
                d.child(memory_matches(&record.matches, p))
            })
            .child(
                div()
                    .when(role != "完整原话", |d| d.line_clamp(2))
                    .child(record.text.clone()),
            )
    }

    fn memory_editor(&self, d: &Draft, cx: &Context<Self>) -> Div {
        let mut bar = row().flex_wrap().gap(px(2.));
        for (i, kind) in [Kind::Preference, Kind::Judgment, Kind::Inference]
            .into_iter()
            .enumerate()
        {
            bar = bar.child(self.memory_control(
                format!("memory-kind-{i}"),
                label(kind),
                d.kind == kind,
                Action::Kind(kind),
                cx,
            ));
        }
        bar = bar
            .child(div().flex_1())
            .child(self.memory_control("memory-cancel", "取消", false, Action::Cancel, cx))
            .child(self.memory_control(
                "memory-save",
                if d.target.is_some() {
                    "保存修改"
                } else {
                    "保存"
                },
                true,
                Action::Save,
                cx,
            ));
        let mut refs = row().flex_wrap().gap(px(2.));
        for (counter, items, role) in [(false, &d.sources, "来源"), (true, &d.counters, "反例")]
        {
            for id in items {
                refs = refs.child(self.memory_control(
                    format!("memory-remove-{counter}-{id}"),
                    format!("{role} {:.6} ×", id.to_string()),
                    true,
                    Action::Remove(*id, counter),
                    cx,
                ));
            }
        }
        div()
            .child(bar)
            .child(memory_input(&d.field, cx))
            .child(refs)
    }

    pub(in crate::desktop) fn memory_panel(&self, body: Div, m: &Panel, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let mut header = row().gap(px(4.));
        if m.writing {
            return body.p(px(10.)).child("正在保存记忆…");
        }
        if m.source.is_some() {
            header = header.child(self.memory_control(
                "memory-source-back",
                "‹ 返回搜索结果",
                false,
                Action::BackFromSource,
                cx,
            ));
        } else if m.draft.is_none() {
            header = header
                .child(self.memory_control(
                    "memory-list",
                    "记忆",
                    !m.records,
                    Action::Show(false),
                    cx,
                ))
                .child(self.memory_control(
                    "memory-records",
                    "原文",
                    m.records,
                    Action::Show(true),
                    cx,
                ))
                .child(self.memory_control("memory-new", "＋ 添加", false, Action::New, cx));
        } else {
            header = header.child("编辑记忆 · 可从搜索结果引用原文");
        }
        header = header.child(div().flex_1()).child(self.memory_control(
            "memory-close",
            "关闭",
            false,
            Action::Close,
            cx,
        ));
        let search = row()
            .gap(px(4.))
            .child(memory_input(&m.search, cx).flex_1().min_w(px(60.)))
            .child(self.memory_control("memory-search", "搜索", true, Action::Search, cx));
        let mut body = body
            .bg(rgb(p.subtle))
            .px(px(9.))
            .py(px(6.))
            .gap(px(4.))
            .child(header)
            .child(search);
        if let Some(msg) = m.notice {
            body = body.child(div().text_color(rgb(p.accent)).child(msg));
        }
        if let Some(source) = &m.source {
            return body.child(if let Some(original) = &source.original {
                div()
                    .id("memory-source-text")
                    .max_h(px(310.))
                    .overflow_y_scroll()
                    .rounded(px(6.))
                    .bg(rgb(p.surface))
                    .p(px(8.))
                    .child(self.memory_record(original, "完整原话", cx))
            } else {
                div().id("memory-source-loading").child("正在核对原话…")
            });
        }
        if let Some(d) = &m.draft {
            body = body.child(self.memory_editor(d, cx));
        }
        let Some(page) = &m.page else {
            return if m.pending.is_some() {
                body.child("正在读取…")
            } else {
                body
            };
        };
        if !m.query.is_empty() {
            let retrieval = match page.retrieval {
                Some(Retrieval::LiteralAndSentenceEmbedding) => "字面与语义检索",
                Some(Retrieval::Literal) => "字面检索 · 语义服务暂不可用",
                None => "旧版 Core · 记忆搜索",
            };
            body = body.child(
                div()
                    .text_size(px(12.))
                    .text_color(rgb(p.muted))
                    .child(retrieval),
            );
        }
        let mut list = div()
            .id(if m.records {
                "memory-hits"
            } else {
                "memory-items"
            })
            .max_h(px(if m.draft.is_some() { 146. } else { 240. }))
            .overflow_y_scroll();
        if m.records {
            if page.records.is_empty() {
                list = list.child("未找到可读取的原文");
            }
            for record in &page.records {
                let id = record.event_ref;
                let mut actions = row().flex_wrap().gap(px(4.));
                if record.has_source_link(page.retrieval) {
                    actions = actions.child(self.memory_control(
                        format!("memory-source-{id}"),
                        "打开完整原话",
                        false,
                        Action::OpenSource(id),
                        cx,
                    ));
                }
                for (counter, text) in [(false, "引用来源"), (true, "作为反例")] {
                    let selected = m.draft.as_ref().is_some_and(|d| {
                        if counter {
                            d.counters.contains(&id)
                        } else {
                            d.sources.contains(&id)
                        }
                    });
                    actions = actions.child(self.memory_control(
                        format!("memory-cite-{counter}-{id}"),
                        text,
                        selected,
                        Action::Cite(id, counter),
                        cx,
                    ));
                }
                list = list.child(
                    div()
                        .pb(px(6.))
                        .child(self.memory_record(record, "原文", cx))
                        .child(actions),
                );
            }
        } else {
            if page.memories.is_empty() {
                list = list.child("未找到可读取的记忆");
            }
            for item in &page.memories {
                let id = item.record_ref;
                let mut bar = row()
                    .gap(px(3.))
                    .child(div().text_color(rgb(p.accent)).child(format!(
                        "{} · v{}",
                        label(item.kind),
                        item.revision
                    )))
                    .child(div().flex_1());
                if m.deleting == Some(id) {
                    bar = bar
                        .child(self.memory_control(
                            "memory-keep",
                            "取消",
                            false,
                            Action::Cancel,
                            cx,
                        ))
                        .child(self.memory_control(
                            "memory-confirm",
                            "确认删除",
                            true,
                            Action::Confirm(id),
                            cx,
                        ));
                } else {
                    bar = bar
                        .child(self.memory_control(
                            format!("memory-edit-{id}"),
                            "编辑",
                            false,
                            Action::Edit(id),
                            cx,
                        ))
                        .child(self.memory_control(
                            format!("memory-delete-{id}"),
                            "删除",
                            false,
                            Action::Delete(id),
                            cx,
                        ));
                }
                let mut card = div()
                    .mb(px(6.))
                    .bg(rgb(p.surface))
                    .rounded(px(6.))
                    .p(px(8.))
                    .child(bar)
                    .when(!item.matches.is_empty(), |d| {
                        d.child(memory_matches(&item.matches, p))
                    })
                    .child(item.text.clone());
                for (counter, role, items) in [
                    ("correction", "纠正原话", item.correction.as_slice()),
                    ("false", "来源", item.sources.as_slice()),
                    ("true", "反例", item.counterexamples.as_slice()),
                ] {
                    for record in items {
                        let event = record.event_ref;
                        card = card.child(self.memory_record(record, role, cx));
                        if record.has_source_link(page.retrieval) {
                            card = card.child(self.memory_control(
                                format!("memory-source-{id}-{counter}-{event}"),
                                "打开完整原话",
                                false,
                                Action::OpenSource(event),
                                cx,
                            ));
                        }
                    }
                }
                list = list.child(card);
            }
        }
        if page.more {
            list = list.child("还有匹配内容，请缩小搜索范围。");
        }
        body.child(list)
    }
}
