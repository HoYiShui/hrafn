//! Only verified trading sessions own a runtime. Chart notifications include pointer
//! motion, so compare committed geometry by drawing ID before enqueuing an edit.
use super::*;
use crate::annotation::{AgentSource, Drawings};
use hrafn_client::workspace::{
    Access, Connection, Event, Runtime, Scope, Source, Status, Submitted, Value, View,
};
use hrafn_client::workspace::{SourceRead, SourceStatus};
use std::collections::BTreeMap;

mod notice;
#[cfg(test)]
mod tests;

type Marks = BTreeMap<Uuid, Annotation>;

struct ChartBaseline {
    marks: Marks,
    undo_generation: u64,
}

impl ChartBaseline {
    fn from_chart(chart: &Chart) -> Self {
        Self {
            marks: marks(&chart.drawings),
            undo_generation: chart.drawing_undo_generation,
        }
    }

    fn get_workspace_edit(&self, current: &Self, runtime: &Runtime, edit: Event) -> (Uuid, Event) {
        let (op_id, id) = match &edit {
            Event::Put {
                op_id,
                annotation_ref,
                ..
            }
            | Event::Delete {
                op_id,
                annotation_ref,
            } => (*op_id, *annotation_ref),
            _ => unreachable!("completed chart edits only produce put or delete"),
        };
        if self.undo_generation != current.undo_generation
            && runtime.matches_drawing_undo(id, current.marks.get(&id).copied())
        {
            return (id, Event::Undo { op_id });
        }
        (id, edit)
    }
}

impl state::WorkspaceReceipt {
    fn matches_drawing(&self, current: &Value) -> bool {
        self.annotation == Some(current.annotation)
    }
}

#[derive(Default)]
pub(super) struct WorkspaceSync {
    runtime: Option<Runtime>,
    view: Option<View>,
    charts: HashMap<EntityId, ChartBaseline>,
    pub(super) known: std::collections::BTreeSet<Uuid>,
    submitted: HashMap<Uuid, Submitted>,
    error: Option<&'static str>,
    focus: Option<Uuid>,
}

impl WorkspaceSync {
    pub(super) fn revoke(&mut self) {
        if let Some(runtime) = &mut self.runtime {
            let _ = runtime.dispatch(Event::Revoked);
        }
        *self = Self::default();
    }
}

impl Desktop {
    // Called when either draft loading or verified session history completes.
    pub(super) fn refresh_workspace(&mut self, index: usize, cx: &mut Context<Self>) {
        let session = &self.sessions[index];
        let Some((client, session_ref)) = &session.remote else {
            return;
        };
        if !session.ready
            || session.is_personal()
            || self.is_navigation_revoked(index)
            || session.continuity.online().is_none()
        {
            return;
        }
        if session.workspace_sync.runtime.is_some() {
            if session
                .workspace_sync
                .view
                .as_ref()
                .is_some_and(|v| v.access == Access::Denied)
            {
                self.sessions[index].workspace_sync.error = None;
                self.dispatch_workspace(index, Event::Authorized, cx);
            }
            self.dispatch_workspace(index, Event::Refresh, cx);
            self.project_workspace(index, cx);
            return;
        }
        let scope = Scope {
            device: "desktop".into(),
            subject: client.workspace_subject(),
            session_ref: *session_ref,
        };
        let runtime = state_root()
            .ok()
            .and_then(|root| Runtime::open(root.join("workspace.sqlite"), scope).ok());
        let known = session
            .continuity
            .online()
            .unwrap()
            .data
            .workspace_ids
            .clone();
        let sync = &mut self.sessions[index].workspace_sync;
        sync.known = known;
        let Some(runtime) = runtime else {
            sync.error = Some("无法打开本地工作区");
            return;
        };
        sync.runtime = Some(runtime);
        sync.error = None;
        self.dispatch_workspace(index, Event::Authorized, cx);
        self.dispatch_workspace(index, Event::Connect, cx);
        self.sync_workspace_drawings(index, cx);
    }

    fn dispatch_workspace(&mut self, index: usize, event: Event, cx: &mut Context<Self>) {
        if self.is_navigation_revoked(index) {
            return;
        }
        let session = &mut self.sessions[index];
        if !session.ready {
            return;
        }
        let Some((client, session_ref)) = session.remote.clone() else {
            return;
        };
        let generation = session.result_poll.access_generation;
        let sync = &mut session.workspace_sync;
        let Some(runtime) = &mut sync.runtime else {
            return;
        };
        let retry = matches!(event, Event::RetrySave);
        let result = runtime.dispatch(event);
        let view = runtime.view();
        if view.access == Access::Denied {
            // A workspace denial (including an unavailable workspace route) cannot
            // establish that the separately authorized conversation was revoked.
            sync.submitted.clear();
            sync.focus = None;
            sync.view = Some(view);
            sync.error = Some("工作区不可访问");
            cx.notify();
            return;
        }
        sync.known.extend(view.remote.keys().copied());
        sync.known
            .extend(view.pending.iter().map(|e| e.annotation_ref));
        for (&id, value) in &view.visible {
            if let Some(link) = value.submitted {
                sync.submitted.insert(id, link);
            } else {
                sync.submitted.remove(&id);
            }
        }
        sync.view = Some(view);
        cx.notify();
        let effect = match result {
            Ok(effect) => {
                if retry {
                    sync.error = None;
                }
                effect
            }
            Err(_) => {
                sync.error = Some("工作区修改未保存");
                return;
            }
        };
        let Some(effect) = effect else { return };
        let task = cx.background_spawn(async move { client.execute_workspace_effect(effect) });
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let Some(s) = app.sessions.get(index) else {
                    return;
                };
                if !s.ready
                    || s.result_poll.access_generation != generation
                    || s.remote.as_ref().map(|r| r.1) != Some(session_ref)
                {
                    return;
                }
                // Capture any local release before applying the new remote revision.
                app.sync_workspace_drawings(index, cx);
                app.dispatch_workspace(index, response, cx);
                app.restore_workspace_receipts(index, cx);
                app.project_workspace(index, cx);
            });
        })
        .detach();
    }

    pub(super) fn sync_workspace_drawings(&mut self, index: usize, cx: &mut Context<Self>) {
        let session = &self.sessions[index];
        if session.workspace_sync.view.is_none() || !session.ready {
            return;
        }
        let charts = session.workspace_charts(cx);
        self.sessions[index]
            .workspace_sync
            .charts
            .retain(|id, _| charts.iter().any(|e| e.entity_id() == *id));
        for entity in charts {
            let chart = entity.read(cx);
            let Some(key) = chart.market_key() else {
                continue;
            };
            let sync = &self.sessions[index].workspace_sync;
            let Some(previous) = sync.charts.get(&entity.entity_id()) else {
                self.project_workspace_chart(index, entity, cx);
                continue;
            };
            let current = ChartBaseline::from_chart(chart);
            if previous.marks == current.marks
                && previous.undo_generation == current.undo_generation
            {
                continue;
            }
            let Some(view) = &sync.view else { return };
            let edits = completed_edits(
                &previous.marks,
                &current.marks,
                &chart.drawings,
                key,
                chart.as_of_ms,
                view,
            );
            // Advance even on style-only undo so its intent cannot leak to the next drag.
            let sync = &mut self.sessions[index].workspace_sync;
            let previous = sync.charts.insert(entity.entity_id(), current).unwrap();
            for mut edit in edits {
                if let Event::Put {
                    annotation_ref,
                    value,
                    ..
                } = &mut edit
                {
                    value.submitted = self.sessions[index]
                        .workspace_sync
                        .submitted
                        .get(annotation_ref)
                        .copied();
                }
                let sync = &mut self.sessions[index].workspace_sync;
                let Some(runtime) = &sync.runtime else { return };
                let (id, edit) =
                    previous.get_workspace_edit(&sync.charts[&entity.entity_id()], runtime, edit);
                sync.focus = Some(id);
                self.dispatch_workspace(index, edit, cx);
            }
        }
    }

    fn project_workspace(&mut self, index: usize, cx: &mut Context<Self>) {
        for chart in self.sessions[index].workspace_charts(cx) {
            self.project_workspace_chart(index, chart, cx);
        }
    }

    fn project_workspace_chart(
        &mut self,
        index: usize,
        entity: Entity<Chart>,
        cx: &mut Context<Self>,
    ) {
        let session = &mut self.sessions[index];
        let Some(view) = &session.workspace_sync.view else {
            return;
        };
        let Some(key) = entity.read(cx).market_key() else {
            return;
        };
        let baseline = entity.update(cx, |chart, cx| {
            if project_drawings(
                &mut chart.drawings,
                key,
                view,
                &session.workspace_sync.known,
                &session.conversation,
            ) {
                chart.cancel();
                cx.notify();
            }
            ChartBaseline::from_chart(chart)
        });
        session
            .workspace_sync
            .charts
            .insert(entity.entity_id(), baseline);
    }

    // History may confirm a message while SQLite is reopening or the runtime
    // is rechecking a restricted source. Only link visible, authorized IDs.
    fn restore_workspace_receipts(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some(state) = self.sessions[index].continuity.online() else {
            return;
        };
        let mut applied = Vec::new();
        for (annotation_ref, receipt) in state.data.workspace_receipts.clone() {
            let sync = &self.sessions[index].workspace_sync;
            let Some(view) = &sync.view else { return };
            let Some(value) = view.visible.get(&annotation_ref) else {
                continue;
            };
            if view.pending.iter().any(|e| {
                e.annotation_ref == annotation_ref
                    && matches!(
                        e.status,
                        Status::Unsaved | Status::Conflict | Status::Rejected
                    )
            }) {
                continue;
            }
            if value.submitted != Some(receipt.submitted) {
                if !receipt.matches_drawing(value) {
                    self.sessions[index].error =
                        Some("消息已受理，标注已变化或无法核对，未关联原消息。".into());
                    applied.push(annotation_ref);
                    cx.notify();
                    continue;
                }
                self.dispatch_workspace(
                    index,
                    Event::Link {
                        op_id: Uuid::new_v4(),
                        annotation_ref,
                        submitted: receipt.submitted,
                    },
                    cx,
                );
            }
            if self.sessions[index].workspace_sync.error.is_none() {
                applied.push(annotation_ref);
            }
        }
        if !applied.is_empty() {
            self.clear_workspace_receipts(index, &applied, cx);
        }
    }

    pub(super) fn link_workspace_attachments(
        &mut self,
        index: usize,
        event_ref: Uuid,
        pending: &state::PendingSend,
        ids: Vec<Uuid>,
        cx: &mut Context<Self>,
    ) {
        let Some(discussion) = pending.message().discussion else {
            return;
        };
        let Some(key) = discussion.supported_key() else {
            return;
        };
        if ids.len() != discussion.annotations.len() {
            return;
        }
        for (i, annotation_ref) in ids.into_iter().enumerate() {
            let sync = &mut self.sessions[index].workspace_sync;
            sync.focus = Some(annotation_ref);
            // Only seed legacy local drawings. A deleted or restricted runtime
            // drawing must never be resurrected from an old message.
            if sync.known.contains(&annotation_ref) || sync.view.is_none() {
                continue;
            }
            let value = Value {
                instrument: key.instrument,
                interval: key.interval.label().into(),
                as_of_ms: discussion.as_of_ms,
                annotation: discussion.annotations[i],
                source: discussion
                    .adjustments
                    .iter()
                    .find(|a| a.annotation_index == i)
                    .map(|a| Source {
                        drawing_ref: a.drawing_ref,
                        revision: a.revision,
                    }),
                submitted: Some(Submitted {
                    event_ref,
                    annotation_index: i as u32,
                }),
            };
            self.dispatch_workspace(
                index,
                Event::Put {
                    op_id: Uuid::new_v4(),
                    annotation_ref,
                    value,
                },
                cx,
            );
        }
        self.restore_workspace_receipts(index, cx);
    }
}

impl Session {
    pub(super) fn workspace_source_changed(&self, cx: &App) -> bool {
        let Some(view) = &self.workspace_sync.view else {
            return false;
        };
        let Some(chart) = self.draft_chart(cx) else {
            return false;
        };
        let chart = chart.read(cx);
        let Some(key) = chart.market_key() else {
            return false;
        };
        chart.drawings.attached.iter().any(|&i| {
            let Some(id) = chart.drawings.drawing_id(i) else {
                return false;
            };
            let Some(value) = view.visible.get(&id) else {
                return false;
            };
            let Some(source) = value.source else {
                return false;
            };
            let current = self.conversation.chart_drawings().find(|d| {
                d.snapshot.chart_key() == key
                    && d.snapshot.drawing_ref == source.drawing_ref
                    && self.conversation.source_row(d).is_some()
            });
            let read = current.map_or(SourceRead::Unverified, |d| {
                SourceRead::Current(Source {
                    drawing_ref: d.snapshot.drawing_ref,
                    revision: d.snapshot.revision,
                })
            });
            value.source_for_discussion(read) == SourceStatus::Changed
        })
    }

    fn workspace_charts(&self, cx: &App) -> Vec<Entity<Chart>> {
        let mut charts = Vec::new();
        for chart in self
            .chart
            .iter()
            .chain(self.companion_chart(cx))
            .chain(self.draft_chart(cx))
        {
            if !charts.contains(chart) {
                charts.push(chart.clone());
            }
        }
        charts
    }

    pub(super) fn workspace_attachment_ids(
        &self,
        pending: &state::PendingSend,
        cx: &App,
    ) -> Option<Vec<Uuid>> {
        let discussion = pending.message().discussion?;
        let chart = self.draft_chart(cx)?.read(cx);
        if chart.market_key()? != discussion.supported_key()?
            || chart.drawings.snapshot() != discussion.annotations
        {
            return None;
        }
        chart
            .drawings
            .attached
            .iter()
            .map(|&i| chart.drawings.drawing_id(i))
            .collect()
    }
}

fn marks(drawings: &Drawings) -> Marks {
    drawings
        .marks
        .iter()
        .enumerate()
        .filter_map(|(i, &mark)| {
            if drawings.is_text(i) {
                return None;
            }
            Some((drawings.drawing_id(i)?, mark))
        })
        .collect()
}

fn completed_edits(
    before: &Marks,
    after: &Marks,
    drawings: &Drawings,
    key: ChartKey,
    as_of_ms: i64,
    view: &View,
) -> Vec<Event> {
    let mut edits = Vec::new();
    for (&id, &annotation) in after {
        if before.get(&id) == Some(&annotation) {
            continue;
        }
        let previous = view.visible.get(&id);
        let source = drawings
            .drawing_index(id)
            .and_then(|i| drawings.agent_source(i))
            .map(|s| Source {
                drawing_ref: s.drawing_ref,
                revision: s.revision,
            });
        let value = Value {
            instrument: key.instrument,
            interval: previous.map_or_else(|| key.interval.label().into(), |v| v.interval.clone()),
            as_of_ms: previous.map_or(as_of_ms, |v| v.as_of_ms),
            annotation,
            source: source.or_else(|| previous.and_then(|v| v.source)),
            submitted: previous.and_then(|v| v.submitted),
        };
        edits.push(Event::Put {
            op_id: Uuid::new_v4(),
            annotation_ref: id,
            value,
        });
    }
    for &id in before.keys() {
        if !after.contains_key(&id) {
            edits.push(Event::Delete {
                op_id: Uuid::new_v4(),
                annotation_ref: id,
            });
        }
    }
    edits
}

fn project_drawings(
    d: &mut Drawings,
    key: ChartKey,
    view: &View,
    known: &std::collections::BTreeSet<Uuid>,
    conversation: &Conversation,
) -> bool {
    let belongs = |v: &Value| v.instrument == key.instrument && v.interval == key.interval.label();
    let mut changed = false;
    for i in (0..d.marks.len()).rev() {
        let Some(id) = d.drawing_id(i) else { continue };
        if !known.contains(&id) {
            continue;
        }
        if !view.visible.get(&id).is_some_and(belongs) {
            d.remove(i);
            changed = true;
        }
    }
    for (&id, v) in &view.visible {
        if !belongs(v) {
            continue;
        }
        let source = v.source.and_then(|s| {
            let (_, original) = conversation.drawing_revision(key, s.drawing_ref, s.revision)?;
            Some(AgentSource {
                drawing_ref: s.drawing_ref,
                revision: s.revision,
                original: original.annotation,
            })
        });
        changed |= d.apply_workspace_drawing(id, v.annotation, source);
    }
    if changed {
        // Whole-chart undo snapshots predate this projection and would roll back
        // unrelated remote changes. Runtime undo retains its revision checks.
        let next = std::mem::take(&mut d.presentation);
        d.restore_presentation(next, Default::default());
    }
    changed
}
