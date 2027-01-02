use super::Client;
use crate::chart::{Edit, Input, Mark};
use crate::workspace::{self as ws, Access, Effect, Event, Runtime, Scope};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Deserialize)]
pub(super) struct AgentDrawing {
    drawing_ref: Uuid,
    revision: u64,
    instrument: crate::annotation::Instrument,
    interval: String,
    as_of_ms: i64,
    annotation: crate::annotation::Annotation,
    removed: bool,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum Host {
    WorkspaceOpen {
        path: String,
        scope: Scope,
    },
    WorkspaceOpenLocal {
        path: String,
        device: String,
        subject: String,
    },
    WorkspaceImportLocal {
        instrument: crate::annotation::Instrument,
    },
    WorkspaceCopyAgent {
        op_id: Uuid,
        annotation_ref: Uuid,
        drawing: AgentDrawing,
    },
    WorkspaceSourceStatus {
        annotation_ref: Uuid,
        read: ws::SourceRead,
    },
    WorkspaceLink {
        op_id: Uuid,
        annotation_ref: Uuid,
        event_ref: Uuid,
        annotation_index: u32,
        annotation: Option<crate::annotation::Annotation>,
    },
    Workspace {
        event: Event,
    },
    WorkspaceResponse {
        request_id: Uuid,
        sequence: u64,
        status: u16,
        #[serde(default)]
        body: String,
    },
}
impl Client {
    pub(super) fn dispatch_host(&mut self, host: Host) -> Result<Value, &'static str> {
        let event = match host {
            Host::WorkspaceOpen { path, scope } => {
                self.open_workspace(path, scope, false)?;
                return self.projection(None, None);
            }
            Host::WorkspaceOpenLocal {
                path,
                device,
                subject,
            } => {
                self.open_workspace(
                    path,
                    Scope {
                        device,
                        subject,
                        session_ref: Uuid::nil(),
                    },
                    true,
                )?;
                Event::Authorized
            }
            Host::WorkspaceImportLocal { instrument } => self
                .workspace
                .as_mut()
                .ok_or("missing_workspace")?
                .load_local_drawings(instrument)
                .map_err(|e| match e {
                    ws::Error::Unavailable => "unavailable",
                    _ => "storage_read_failed",
                })?,
            Host::WorkspaceCopyAgent {
                op_id,
                annotation_ref,
                drawing,
            } => {
                let view = self.workspace.as_ref().ok_or("missing_workspace")?.view();
                if drawing.removed
                    || drawing.revision == 0
                    || drawing.drawing_ref.is_nil()
                    || drawing.drawing_ref == annotation_ref
                    || annotation_ref.is_nil()
                    || !matches!(drawing.interval.as_str(), "15m" | "1h" | "4h" | "1d")
                    || view.remote.contains_key(&annotation_ref)
                    || view.visible.contains_key(&annotation_ref)
                    || view
                        .pending
                        .iter()
                        .any(|e| e.annotation_ref == annotation_ref)
                {
                    return Err("invalid_source");
                }
                Event::Put {
                    op_id,
                    annotation_ref,
                    value: ws::Value {
                        instrument: drawing.instrument,
                        interval: drawing.interval,
                        as_of_ms: drawing.as_of_ms,
                        annotation: drawing.annotation,
                        source: Some(ws::Source {
                            drawing_ref: drawing.drawing_ref,
                            revision: drawing.revision,
                        }),
                        submitted: None,
                    },
                }
            }
            Host::WorkspaceSourceStatus {
                annotation_ref,
                read,
            } => {
                let view = self.workspace.as_ref().ok_or("missing_workspace")?.view();
                let value = view.visible.get(&annotation_ref).ok_or("unavailable")?;
                return Ok(json!({"source_status":value.source_for_discussion(read)}));
            }
            Host::WorkspaceLink {
                op_id,
                annotation_ref,
                event_ref,
                annotation_index,
                annotation,
            } => {
                let submitted = ws::Submitted {
                    event_ref,
                    annotation_index,
                };
                let view = self.workspace.as_ref().ok_or("missing_workspace")?.view();
                let current = view.visible.get(&annotation_ref).ok_or("unavailable")?;
                if current.submitted != Some(submitted)
                    && annotation.is_some_and(|a| a != current.annotation)
                {
                    return Err("stale_annotation");
                }
                Event::Link {
                    op_id,
                    annotation_ref,
                    submitted,
                }
            }
            Host::Workspace { event } => {
                if matches!(event, Event::Response(_)) {
                    return Err("use_workspace_response");
                }
                if matches!(
                    event,
                    Event::Disconnect | Event::Suspend | Event::Resume | Event::Revoked
                ) {
                    self.flight = None;
                }
                event
            }
            Host::WorkspaceResponse {
                request_id,
                sequence,
                status,
                body,
            } => {
                let valid = self
                    .flight
                    .as_ref()
                    .is_some_and(|e| e.request_id == request_id && e.sequence == sequence);
                if !valid {
                    return Err("stale_response");
                }
                self.flight
                    .take()
                    .unwrap()
                    .response(status, body.as_bytes())
            }
        };
        self.dispatch_workspace(event)
    }
    fn open_workspace(
        &mut self,
        path: String,
        scope: Scope,
        local: bool,
    ) -> Result<(), &'static str> {
        self.invalidate();
        self.workspace = None;
        if scope.session_ref.is_nil() != local
            || scope.device.is_empty()
            || scope.subject.is_empty()
        {
            return Err("invalid_scope");
        }
        self.workspace = Some(Runtime::open(path, scope).map_err(|_| "storage_open_failed")?);
        Ok(())
    }
    fn invalidate(&mut self) {
        self.flight = None;
        self.progress = Default::default();
        self.epoch += 1;
        self.chart.clear_marks();
    }
    pub(super) fn projection(
        &mut self,
        effect: Option<Effect>,
        error: Option<&'static str>,
    ) -> Result<Value, &'static str> {
        let view = self.workspace.as_ref().ok_or("missing_workspace")?.view();
        if view.access != Access::Authorized {
            self.invalidate()
        } else if let Some(instrument) = self.chart.series.instrument {
            let items = view
                .visible
                .iter()
                .filter(|(_, v)| v.instrument == instrument)
                .map(|(id, v)| Mark {
                    id: id.to_string(),
                    revision: view.remote.get(id).map_or(0, |m| m.revision),
                    annotation: v.annotation,
                })
                .collect::<Vec<_>>();
            if items != self.chart.items {
                self.chart.update(Input::Marks { instrument, items })?;
            }
        }
        if let Some(e) = &effect {
            self.flight = Some(e.clone());
        }
        Ok(
            json!({"epoch":self.epoch,"frame":self.chart.version,"view":view,"effect":effect,"error":error}),
        )
    }
    fn dispatch_workspace(&mut self, event: Event) -> Result<Value, &'static str> {
        match self
            .workspace
            .as_mut()
            .ok_or("missing_workspace")?
            .dispatch(event)
        {
            Ok(effect) => self.projection(effect, None),
            Err(e) => self.projection(
                None,
                Some(match e {
                    ws::Error::InvalidEdit => "invalid_edit",
                    ws::Error::Unavailable => "unavailable",
                    ws::Error::ConcurrentWrite => "concurrent_write",
                    _ => "save_failed",
                }),
            ),
        }
    }
    pub(super) fn persist_edit(&mut self, edit: &Edit) -> Result<Value, &'static str> {
        let op_id = Uuid::parse_str(&edit.op_id).map_err(|_| "invalid_operation")?;
        let annotation_ref =
            Uuid::parse_str(&edit.before.id).map_err(|_| "invalid_annotation_id")?;
        let view = self.workspace.as_ref().ok_or("missing_workspace")?.view();
        let mut value = if let Some(v) = view.visible.get(&annotation_ref) {
            if v.annotation != edit.before.annotation
                || view
                    .remote
                    .get(&annotation_ref)
                    .map_or(0, |item| item.revision)
                    != edit.before.revision
            {
                return Err("stale_annotation");
            }
            v.clone()
        } else {
            let s = &self.chart.series;
            if edit.before.revision != 0 {
                return Err("missing_source");
            }
            let interval = match s.interval_ms {
                900000 => "15m",
                3600000 => "1h",
                14400000 => "4h",
                86400000 => "1d",
                _ => return Err("missing_market"),
            };
            ws::Value {
                instrument: s.instrument.ok_or("missing_market")?,
                interval: interval.into(),
                as_of_ms: s.cutoff_ms,
                annotation: edit.annotation,
                source: None,
                submitted: None,
            }
        };
        value.annotation = edit.annotation;
        self.dispatch_workspace(Event::Put {
            op_id,
            annotation_ref,
            value,
        })
    }
}
