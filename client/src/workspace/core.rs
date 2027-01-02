use super::http::{Outcome, Request};
use super::store::Undo;
use super::*;
use std::collections::BTreeSet;

#[derive(Debug, PartialEq, Eq)]
pub enum Intent {
    Idle,
    Persist,
    Http(Effect),
}

/// The instance ID comes from the executor. Sequence numbers never restart on reauthorization.
pub struct Core {
    scope: Scope,
    instance: Uuid,
    sequence: u64,
    state: Stored,
    access: Access,
    connection: Connection,
    suspended: bool,
    caught_up: bool,
    snapshot: bool,
    reverify: bool,
    failed_save: bool,
    unsaved_local: Option<Edit>,
    flight: Option<Effect>,
    after_save: Option<Request>,
    dirty: bool,
    watches: BTreeMap<Submitted, Vec<Watch>>,
    reads: BTreeSet<Submitted>,
    retry_control: bool,
}

impl Stored {
    fn has_restricted_sources(&self) -> bool {
        !self.hidden.is_empty()
            || !self.links.is_empty()
            || self.control.is_some()
            || self
                .remote
                .values()
                .filter_map(|i| i.value.as_ref())
                .chain(self.pending.iter().filter_map(|e| e.value.as_ref()))
                .any(|v| v.source.is_some() || v.submitted.is_some())
    }
}

impl Core {
    pub fn new(scope: Scope, instance: Uuid, state: Stored) -> Self {
        Self {
            scope,
            instance,
            state,
            sequence: 0,
            access: Access::Unverified,
            connection: Connection::Offline,
            suspended: false,
            caught_up: false,
            snapshot: false,
            reverify: false,
            failed_save: false,
            unsaved_local: None,
            flight: None,
            after_save: None,
            dirty: false,
            watches: BTreeMap::new(),
            reads: BTreeSet::new(),
            retry_control: false,
        }
    }
    pub fn scope(&self) -> &Scope {
        &self.scope
    }
    pub fn state(&self) -> &Stored {
        &self.state
    }
    pub(super) fn matches_drawing_undo(&self, id: Uuid, restored: Option<Annotation>) -> bool {
        self.access == Access::Authorized
            && !self.reverify
            && !self.blocked(id)
            && self.state.history.last().is_some_and(|entry| {
                entry.annotation_ref == id && entry.before.as_ref().map(|v| v.annotation) == restored
            })
    }
    pub fn view(&self) -> View {
        let allowed = self.access == Access::Authorized;
        let mut view = View {
            access: self.access,
            connection: self.connection,
            suspended: self.suspended,
            cursor: None,
            caught_up: allowed && self.caught_up && !self.dirty,
            remote: BTreeMap::new(),
            visible: BTreeMap::new(),
            pending: Vec::new(),
            watches: BTreeMap::new(),
            can_undo: false,
            undo_count: 0,
            control: None,
            can_retry_control: false,
        };
        if !allowed || self.reverify {
            return view;
        }
        view.control = self.state.control.clone();
        view.can_retry_control = self.retry_control;
        view.cursor = self.state.cursor;
        view.remote = self.state.remote.clone();
        for (&id, item) in &view.remote {
            if let Some(value) = &item.value {
                view.visible.insert(id, value.clone());
            }
        }
        for (&id, value) in &self.state.local {
            if let Some(value) = value {
                view.visible.insert(id, value.clone());
            } else {
                view.visible.remove(&id);
            }
        }
        for (&id, link) in &self.state.links {
            if let Some(watches) = self.watches.get(link) {
                view.watches.insert(id, watches.clone());
            }
        }
        view.pending = self.state.pending.clone();
        view.pending.extend(self.unsaved_local.clone());
        for id in &self.state.hidden {
            view.visible.remove(id);
            view.watches.remove(id);
            view.remote.remove(id);
        }
        view.pending
            .retain(|e| !self.state.hidden.contains(&e.annotation_ref));
        for edit in &mut view.pending {
            if Some(edit.op_id) == self.state.unsaved {
                edit.status = Status::Unsaved;
            }
        }
        view.undo_count = self
            .state
            .history
            .iter()
            .filter(|u| !self.state.hidden.contains(&u.annotation_ref))
            .count();
        view.can_undo = !self.dirty
            && self
                .state
                .history
                .last()
                .is_some_and(|u| !self.blocked(u.annotation_ref));
        view
    }

    fn disconnect(&mut self, connection: Connection) {
        self.flight = None;
        self.after_save = None;
        self.caught_up = false;
        self.connection = connection;
        self.retry_control = false;
    }
    fn revoke(&mut self) {
        self.disconnect(Connection::AwaitingAuthorization);
        self.access = Access::Denied;
        self.watches.clear();
        self.reads.clear();
        self.snapshot = true;
        self.reverify = true;
    }
    fn refresh(&mut self) {
        self.connection = Connection::Connecting;
        self.caught_up = false;
        if !self.reverify {
            self.reads.extend(
                self.state
                    .links
                    .iter()
                    .filter(|(id, _)| !self.state.hidden.contains(*id))
                    .map(|(_, s)| *s),
            );
        }
        if let Some(c) = &self.state.control {
            self.reads.insert(c.submitted);
        }
    }
    pub fn update(&mut self, event: Event) -> Result<Intent, Error> {
        // A nil session is the device's standalone chart. It has no HTTP target.
        let local = self.scope.session_ref.is_nil();
        match event {
            Event::Connect | Event::Refresh if local => return Ok(Intent::Idle),
            Event::ReadWatches(_)
            | Event::Control { .. }
            | Event::Link { .. }
            | Event::ImportLocal(_)
                if local =>
            {
                return Err(Error::Unavailable);
            }
            Event::Revoked => self.revoke(),
            Event::Authorized => {
                if self.access != Access::Authorized {
                    self.access = Access::Authorized;
                    if self.connection == Connection::AwaitingAuthorization {
                        self.connection = Connection::Offline;
                    }
                }
            }
            Event::Disconnect => self.disconnect(Connection::Offline),
            Event::Suspend => {
                self.suspended = true;
                self.disconnect(Connection::Offline);
            }
            Event::Resume => {
                self.suspended = false;
                self.disconnect(Connection::Offline);
                if !local {
                    self.access = Access::Unverified;
                }
                self.reverify = !local;
                self.snapshot = true;
                self.watches.clear();
            }
            Event::Connect | Event::Refresh => {
                if self.suspended || self.access != Access::Authorized {
                    return Ok(Intent::Idle);
                }
                if self.flight.is_none() {
                    // A delta can be empty even when an old drawing is no longer readable.
                    if self.connection != Connection::Online && self.state.has_restricted_sources()
                    {
                        self.reverify = true;
                        self.watches.clear();
                    }
                    self.refresh();
                }
            }
            Event::Response(response) => {
                let Some(effect) = self.flight.as_ref() else {
                    return Ok(Intent::Idle);
                };
                let Some(outcome) = response.for_effect(effect) else {
                    return Ok(Intent::Idle);
                };
                let request = self.flight.take().unwrap().request;
                if outcome == Outcome::Denied {
                    self.revoke();
                } else if outcome == Outcome::SourceUnavailable {
                    self.isolate_source(request);
                } else if self.dirty {
                    self.disconnect(Connection::Retry);
                } else {
                    self.apply_response(request, outcome);
                }
            }
            Event::RetrySave
                if self.dirty && self.access == Access::Authorized && !self.suspended =>
            {
                return Ok(Intent::Persist);
            }
            Event::RetrySave => return Ok(Intent::Idle),
            _ if self.access != Access::Authorized
                || self.suspended
                || self.dirty
                || self.reverify =>
            {
                return Err(Error::Unavailable);
            }
            Event::Put {
                op_id,
                annotation_ref,
                value,
            } => {
                if !value.annotation.is_valid_for(value.instrument)
                    || (local && (value.source.is_some() || value.submitted.is_some()))
                {
                    return Err(Error::InvalidEdit);
                }
                self.record_edit(op_id, annotation_ref, Some(value), None)?;
            }
            Event::ImportLocal(edits) => {
                let mut operations = BTreeSet::new();
                for (op, _, value) in &edits {
                    self.validate_id(*op)?;
                    if !operations.insert(*op)
                        || value.source.is_some()
                        || value.submitted.is_some()
                        || !value.annotation.is_valid_for(value.instrument)
                    {
                        return Err(Error::InvalidEdit);
                    }
                }
                for (op, id, value) in edits {
                    // Binding never overwrites a session edit or revives a deleted drawing.
                    if !self.state.local.contains_key(&id)
                        && !self.state.remote.contains_key(&id)
                        && !self.blocked(id)
                    {
                        self.record_edit(op, id, Some(value), None)?;
                    }
                }
            }
            Event::Link {
                op_id,
                annotation_ref,
                submitted,
            } => {
                let mut value = self
                    .view()
                    .visible
                    .remove(&annotation_ref)
                    .ok_or(Error::Unavailable)?;
                if value.submitted != Some(submitted) {
                    value.submitted = Some(submitted);
                    self.record_edit(op_id, annotation_ref, Some(value), None)?;
                    // A receipt advances the revision without adding a user gesture.
                    let link = self.state.history.pop().unwrap();
                    if let Some(previous) = self.state.history.iter_mut().rev().find(|u| {
                        u.annotation_ref == annotation_ref && u.revision + 1 == link.revision
                    }) {
                        previous.revision = link.revision;
                    }
                }
            }
            Event::Delete {
                op_id,
                annotation_ref,
            } => self.record_edit(op_id, annotation_ref, None, None)?,
            Event::Undo { op_id } => {
                let undo = self
                    .state
                    .history
                    .last()
                    .cloned()
                    .ok_or(Error::InvalidEdit)?;
                let mut before = undo.before;
                // Undo restores geometry, while an accepted discussion keeps its identity.
                if let Some(value) = &mut before
                    && let Some(link) = self.state.links.get(&undo.annotation_ref)
                {
                    value.submitted = Some(*link);
                }
                self.record_edit(op_id, undo.annotation_ref, before, Some(undo.revision))?;
            }
            Event::AcceptRemote { annotation_ref } => self.resolve(annotation_ref, None)?,
            Event::KeepLocal {
                annotation_ref,
                op_id,
            } => self.resolve(annotation_ref, Some(op_id))?,
            Event::ReadWatches(link) => {
                self.reads.insert(link);
            }
            Event::Control {
                request_id,
                watch_ref,
                expected_revision,
                action,
            } => {
                if self.connection != Connection::Online || self.flight.is_some() {
                    return Err(Error::Unavailable);
                }
                let submitted = self
                    .watches
                    .iter()
                    .find(|(_, all)| {
                        all.iter().any(|w| {
                            w.watch_ref == watch_ref
                                && w.revision == expected_revision
                                && matches!(
                                    (action, w.status.as_str()),
                                    (Action::Pause, "active")
                                        | (Action::Resume, "paused" | "interrupted")
                                )
                        })
                    })
                    .map(|(s, _)| *s)
                    .ok_or(Error::Unavailable)?;
                let control = Control {
                    request_id,
                    submitted,
                    watch_ref,
                    expected_revision,
                    action,
                };
                if let Some(old) = &self.state.control
                    && (!self.retry_control || *old != control)
                {
                    return Err(Error::Unavailable);
                }
                self.state.control = Some(control);
                self.retry_control = false;
                self.after_save = Some(Request::Control(request_id));
                self.dirty = true;
            }
        }
        if self.failed_save {
            return Ok(Intent::Idle);
        }
        Ok(self.next())
    }

    fn blocked(&self, id: Uuid) -> bool {
        self.state.hidden.contains(&id)
            || self.state.pending.iter().any(|e| {
                e.annotation_ref == id && matches!(e.status, Status::Conflict | Status::Rejected)
            })
    }
    fn remote_revision(&self, id: Uuid) -> u64 {
        self.state.remote.get(&id).map_or(0, |i| i.revision)
    }
    fn validate_id(&self, op: Uuid) -> Result<(), Error> {
        if self.state.pending.iter().any(|e| e.op_id == op)
            || self.state.remote.values().any(|i| i.op_id == op)
        {
            Err(Error::InvalidEdit)
        } else {
            Ok(())
        }
    }
    fn record_edit(
        &mut self,
        op_id: Uuid,
        id: Uuid,
        value: Option<Value>,
        undo: Option<u64>,
    ) -> Result<(), Error> {
        self.validate_id(op_id)?;
        if self.blocked(id) {
            return Err(Error::Unavailable);
        }
        let prior = self
            .state
            .local
            .get(&id)
            .cloned()
            .unwrap_or_else(|| self.state.remote.get(&id).and_then(|i| i.value.clone()));
        let expected_revision = undo.unwrap_or_else(|| {
            self.state
                .pending
                .iter()
                .rev()
                .find(|e| e.annotation_ref == id)
                .map_or_else(|| self.remote_revision(id), |e| e.expected_revision + 1)
        });
        if undo.is_none() && prior == value {
            return Ok(());
        }
        if undo.is_some() {
            self.state.history.pop();
            if let Some(previous) = self
                .state
                .history
                .iter_mut()
                .rev()
                .find(|h| h.annotation_ref == id)
                && previous.revision + 1 == expected_revision
            {
                previous.revision = expected_revision + 1;
            }
        } else {
            self.state.history.push(Undo {
                annotation_ref: id,
                revision: expected_revision + 1,
                before: prior,
            });
        }
        self.state.local.insert(id, value.clone());
        let edit = Edit {
            op_id,
            annotation_ref: id,
            expected_revision,
            value,
            status: Status::Pending,
        };
        if self.scope.session_ref.is_nil() {
            // Expose a retryable local failure without persisting an outbound operation.
            self.unsaved_local = Some(edit);
        } else {
            self.state.pending.push(edit);
        }
        self.update_link(id);
        self.state.unsaved = Some(op_id);
        self.dirty = true;
        Ok(())
    }
    fn update_link(&mut self, id: Uuid) {
        let value = self
            .state
            .local
            .get(&id)
            .map(Option::as_ref)
            .unwrap_or_else(|| self.state.remote.get(&id).and_then(|i| i.value.as_ref()));
        if let Some(value) = value {
            if let Some(link) = value.submitted {
                self.state.links.insert(id, link);
                if !self.watches.contains_key(&link) {
                    self.reads.insert(link);
                }
            } else {
                self.state.links.remove(&id);
            }
        }
    }
    fn resolve(&mut self, id: Uuid, op: Option<Uuid>) -> Result<(), Error> {
        if self.state.hidden.contains(&id) || !self.blocked(id) {
            return Err(Error::InvalidEdit);
        }
        if let Some(op) = op {
            self.validate_id(op)?;
        }
        let local = self.state.local.remove(&id).unwrap();
        self.state.pending.retain(|e| e.annotation_ref != id);
        self.state.history.retain(|h| h.annotation_ref != id);
        self.state.links.remove(&id);
        self.update_link(id);
        self.dirty = true;
        if let Some(op) = op {
            self.record_edit(op, id, local, None)?;
        }
        Ok(())
    }
    pub(super) fn restore_after_read_failure(&mut self, previous: Stored) {
        self.state = previous;
        self.dirty = false;
        self.failed_save = false;
        self.disconnect(Connection::Retry);
        self.watches.clear();
        self.reads.clear();
        self.reverify = self.state.has_restricted_sources();
    }
    pub fn save_failed(&mut self) {
        self.failed_save = true;
        if self.state.unsaved.is_none() {
            self.disconnect(Connection::Retry);
        }
    }
    pub fn saved(&mut self) -> Intent {
        self.failed_save = false;
        self.state.mark_saved();
        self.dirty = false;
        self.state.unsaved = None;
        self.unsaved_local = None;
        self.next()
    }
    fn issue(&mut self, request: Request) -> Intent {
        self.sequence += 1;
        let effect = Effect::build(
            self.instance,
            self.sequence,
            self.scope.session_ref,
            request,
            &self.state,
        );
        self.flight = Some(effect.clone());
        Intent::Http(effect)
    }
    fn next(&mut self) -> Intent {
        if self.dirty {
            return Intent::Persist;
        }
        if self.suspended
            || self.flight.is_some()
            || self.access != Access::Authorized
            || !matches!(
                self.connection,
                Connection::Connecting | Connection::Reconciling | Connection::Online
            )
        {
            return Intent::Idle;
        }
        if let Some(request) = self.after_save.take() {
            return self.issue(request);
        }
        if self.reverify {
            return self.issue(Request::Snapshot);
        }
        if let Some(e) = self.state.pending.iter().find(|e| {
            e.status == Status::Checking && !self.state.hidden.contains(&e.annotation_ref)
        }) {
            self.connection = Connection::Reconciling;
            return self.issue(Request::Receipt(e.op_id));
        }
        if !self.caught_up {
            self.connection = Connection::Reconciling;
            return self.issue(match self.state.cursor {
                Some(c) if !self.snapshot => Request::Changes(c),
                _ => Request::Snapshot,
            });
        }
        self.connection = Connection::Online;
        let mut seen = BTreeSet::new();
        for i in 0..self.state.pending.len() {
            let e = &self.state.pending[i];
            if self.state.hidden.contains(&e.annotation_ref)
                || !seen.insert(e.annotation_ref)
                || e.status != Status::Pending
            {
                continue;
            }
            let matches = self.remote_revision(e.annotation_ref) == e.expected_revision;
            if matches {
                self.after_save = Some(Request::Submit(e.op_id));
            }
            self.state.pending[i].status = if matches {
                Status::Checking
            } else {
                Status::Conflict
            };
            self.dirty = true;
            return Intent::Persist;
        }
        if let Some(link) = self.reads.pop_first() {
            return self.issue(Request::Watches(link));
        }
        Intent::Idle
    }

    fn isolate_source(&mut self, request: Request) {
        match request {
            Request::Submit(op) | Request::Receipt(op) => {
                if let Some(e) = self.state.pending.iter_mut().find(|e| e.op_id == op) {
                    self.state.hidden.insert(e.annotation_ref);
                    if matches!(request, Request::Submit(_)) {
                        e.status = Status::Rejected;
                    }
                    if let Some(link) = self.state.links.get(&e.annotation_ref) {
                        self.watches.remove(link);
                        self.reads.remove(link);
                    }
                }
            }
            Request::Watches(link) => {
                self.watches.remove(&link);
                self.state.hidden.extend(
                    self.state
                        .links
                        .iter()
                        .filter(|(_, s)| **s == link)
                        .map(|(id, _)| *id),
                );
            }
            Request::Changes(_) => {
                self.reverify = true;
                self.watches.clear();
                return;
            }
            _ => {
                self.revoke();
                return;
            }
        }
        self.dirty = true;
    }

    fn apply_response(&mut self, request: Request, outcome: Outcome) {
        match (request, outcome) {
            (Request::Snapshot, Outcome::Snapshot { cursor, items }) => {
                if self.state.cursor.is_some_and(|c| cursor < c)
                    || items.iter().any(|i| {
                        !valid(i)
                            || i.cursor > cursor
                            || i.revision < self.remote_revision(i.annotation_ref)
                    })
                {
                    self.disconnect(Connection::Retry);
                    return;
                }
                self.state.hidden.extend(self.state.remote.keys().copied());
                for item in &items {
                    self.state.hidden.remove(&item.annotation_ref);
                }
                self.reads.clear();
                self.reverify = false;
                self.state.remote.clear();
                self.state.links.retain(|id, _| {
                    self.state.local.contains_key(id) || !self.state.hidden.contains(id)
                });
                for item in items {
                    self.merge(item);
                }
                self.reads.extend(
                    self.state
                        .links
                        .iter()
                        .filter(|(id, _)| !self.state.hidden.contains(*id))
                        .map(|(_, link)| *link),
                );
                self.state.cursor = Some(cursor);
                self.snapshot = false;
                self.dirty = true;
            }
            (
                Request::Changes(after),
                Outcome::Changes {
                    cursor,
                    changes,
                    has_more,
                },
            ) => {
                let mut last = after;
                for item in &changes {
                    if !valid(item) || item.cursor > last.saturating_add(1) {
                        self.snapshot = true;
                        return;
                    }
                    last = last.max(item.cursor);
                }
                if last != cursor || (has_more && last == after) {
                    self.snapshot = true;
                    return;
                }
                for item in changes {
                    if item.cursor > after {
                        self.merge(item);
                    }
                }
                self.state.cursor = Some(last);
                self.caught_up = !has_more;
                self.dirty = last != after;
            }
            (Request::Changes(_), Outcome::Gap) => self.snapshot = true,
            (Request::Receipt(op) | Request::Submit(op), Outcome::Item(item)) => {
                let Some(index) = self.state.pending.iter().position(|e| e.op_id == op) else {
                    return;
                };
                let edit = &self.state.pending[index];
                if !valid(&item)
                    || item.op_id != op
                    || item.annotation_ref != edit.annotation_ref
                    || item.revision != edit.expected_revision + 1
                    || item.value != edit.value
                {
                    self.disconnect(Connection::Retry);
                    return;
                }
                let id = item.annotation_ref;
                self.state.pending.remove(index);
                if !self.state.pending.iter().any(|e| e.annotation_ref == id) {
                    self.state.local.remove(&id);
                }
                self.merge(item);
                self.update_link(id);
                self.caught_up = false;
                self.dirty = true;
            }
            (Request::Receipt(op), Outcome::Missing) => {
                self.snapshot = true;
                if let Some(e) = self.state.pending.iter_mut().find(|e| e.op_id == op) {
                    e.status = Status::Pending;
                }
                self.caught_up = false;
                self.dirty = true;
            }
            (Request::Submit(op), reason @ (Outcome::Conflict(_) | Outcome::Rejected)) => {
                let e = self
                    .state
                    .pending
                    .iter_mut()
                    .find(|e| e.op_id == op)
                    .unwrap();
                e.status = if reason == Outcome::Rejected {
                    Status::Rejected
                } else {
                    Status::Conflict
                };
                if let Outcome::Conflict(Some(item)) = reason
                    && valid(&item)
                    && item.annotation_ref == e.annotation_ref
                {
                    self.merge(item);
                }
                self.caught_up = false;
                self.dirty = true;
            }
            (Request::Watches(link), Outcome::Watches(all)) => {
                if let Some(c) = &self.state.control
                    && c.submitted == link
                {
                    if all
                        .iter()
                        .any(|w| w.watch_ref == c.watch_ref && w.revision == c.expected_revision)
                    {
                        self.retry_control = true;
                    } else {
                        self.state.control = None;
                        self.dirty = true;
                    }
                }
                self.watches.insert(link, all);
            }
            (Request::Control(_), result) => {
                let c = self.state.control.as_ref().unwrap();
                self.reads.insert(c.submitted);
                if result != Outcome::Unknown {
                    self.state.control = None;
                    self.dirty = true;
                }
            }
            _ => self.disconnect(Connection::Retry),
        }
    }
    fn merge(&mut self, item: Item) {
        let id = item.annotation_ref;
        if self.remote_revision(id) < item.revision {
            self.state.hidden.remove(&id);
            self.state.remote.insert(id, item);
            self.update_link(id);
        }
    }
}

fn valid(item: &Item) -> bool {
    item.revision > 0
        && item.cursor > 0
        && item.deleted == item.value.is_none()
        && item
            .value
            .as_ref()
            .is_none_or(|v| v.annotation.is_valid_for(v.instrument))
}
