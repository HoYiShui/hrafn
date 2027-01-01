use hrafn_client::annotation::{Annotation, Instrument};
use hrafn_client::chart::{Chart, Input, Layout};
use hrafn_client::workspace::*;
use rusqlite::Connection as Db;
use serde_json::{Value as Json, json};
use uuid::Uuid;

const START: i64 = 1_798_185_600_000;
fn id(n: u128) -> Uuid {
    Uuid::from_u128(0x37ed82a4_4f61_45f0_8c47_000000000000 + n)
}
fn scope(device: &str) -> Scope {
    Scope {
        device: device.into(),
        subject: "operator".into(),
        session_ref: id(1),
    }
}
fn value(price: &str) -> Value {
    Value {
        instrument: Instrument::Eth,
        interval: "1h".into(),
        as_of_ms: START + 7_200_000,
        annotation: Annotation::Horizontal {
            start_ms: START,
            price: price.parse().unwrap(),
        },
        source: Some(Source {
            drawing_ref: id(9),
            revision: 3,
        }),
        submitted: Some(Submitted {
            event_ref: id(4),
            annotation_index: 0,
        }),
    }
}
fn item(n: u128, revision: u64, price: &str) -> Item {
    Item {
        op_id: id(n),
        annotation_ref: id(2),
        revision,
        cursor: revision,
        deleted: false,
        value: Some(value(price)),
    }
}
fn watch() -> Json {
    json!({"watch_ref":id(5),"revision":2,"status":"active","price":"3470.5","name":"ETH 跌破","direction":"below"})
}
fn put(n: u128, price: &str) -> Event {
    Event::Put {
        op_id: id(n),
        annotation_ref: id(2),
        value: value(price),
    }
}
fn reply(r: &mut Runtime, e: Effect, data: Json) -> Option<Effect> {
    r.dispatch(e.response(200, &serde_json::to_vec(&data).unwrap()))
        .unwrap()
}
fn page(r: &mut Runtime, e: Effect, cursor: u64, items: &[Item]) -> Option<Effect> {
    assert!(e.path.contains("/changes?after="));
    reply(
        r,
        e,
        json!({"cursor":cursor,"changes":items,"has_more":false}),
    )
}
fn watches(r: &mut Runtime, e: Effect) {
    assert_eq!(e.method, "GET");
    assert_eq!(
        e.path,
        format!(
            "/v1/sessions/{}/workspace/watches?event_ref={}&annotation_index=0",
            id(1),
            id(4)
        )
    );
    assert_eq!(reply(r, e, json!({"watches":[watch()]})), None);
    assert_eq!(json!(r.view().watches[&id(2)][0]), watch());
}
fn snapshot(r: &mut Runtime, current: Item) -> Effect {
    let get = r.dispatch(Event::Connect).unwrap().unwrap();
    assert!(get.path.ends_with("/workspace"));
    assert!(r.view().visible.is_empty());
    let mut other = item(6, 6, "3470.5");
    other.annotation_ref = id(3);
    other.value.as_mut().unwrap().submitted = None;
    reply(
        r,
        get,
        json!({"cursor":current.cursor,"items":[other,current]}),
    )
    .unwrap()
}
fn seed(r: &mut Runtime) {
    assert_eq!(r.dispatch(Event::Connect).unwrap(), None);
    assert_eq!(r.dispatch(Event::Authorized).unwrap(), None);
    let get = r.dispatch(Event::Connect).unwrap().unwrap();
    assert_eq!(get.path, format!("/v1/sessions/{}/workspace", id(1)));
    let mut other = item(6, 6, "3470.5");
    other.annotation_ref = id(3);
    other.value.as_mut().unwrap().submitted = None;
    let changes = reply(
        r,
        get,
        json!({"cursor":7,"items":[other,item(7,7,"3470.5")]}),
    )
    .unwrap();
    let read = page(r, changes, 7, &[]).unwrap();
    watches(r, read);
    assert!(!r.view().watches.contains_key(&id(3)));
}
struct File(std::path::PathBuf);
impl File {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("workspace-{}.sqlite", Uuid::new_v4())))
    }
    fn open(&self) -> Runtime {
        Runtime::open(&self.0, scope("phone")).unwrap()
    }
    fn db(&self) -> Db {
        Db::open(&self.0).unwrap()
    }
    fn count(&self) -> usize {
        self.db()
            .query_row("SELECT count(*) FROM workspace_pending", [], |r| r.get(0))
            .unwrap()
    }
}
impl Drop for File {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn drag(r: &Runtime) -> Event {
    let mut chart = Chart::default();
    let layout = Layout {
        width: 600.,
        height: 400.,
        start_ms: START,
        end_ms: START + 7_200_000,
        low: "3400".parse().unwrap(),
        high: "3500".parse().unwrap(),
    };
    chart.update(Input::Layout(layout)).unwrap();
    chart
        .update(Input::Line {
            id: id(2).to_string(),
            revision: 7,
            price: "3470.5".parse().unwrap(),
            start_ms: START,
        })
        .unwrap();
    let y = layout.y(3470.5);
    chart
        .update(Input::BeginDrag {
            frame: chart.version,
            x: 300.,
            y,
            tolerance: 5.,
        })
        .unwrap();
    for i in 1..=30 {
        assert!(
            chart
                .update(Input::Drag {
                    x: 300.,
                    y: y + 80. * i as f32 / 30.
                })
                .unwrap()
                .is_none()
        );
        assert!(r.view().pending.is_empty());
    }
    let edit = chart
        .update(Input::EndDrag {
            op_id: id(8).to_string(),
        })
        .unwrap()
        .unwrap();
    let mut changed = r.view().visible[&id(2)].clone();
    assert_eq!(edit.before.annotation, changed.annotation);
    changed.annotation = edit.annotation;
    assert_eq!(changed, value("3450.5"));
    Event::Put {
        op_id: edit.op_id.parse().unwrap(),
        annotation_ref: edit.before.id.parse().unwrap(),
        value: changed,
    }
}

#[test]
fn workspace_c1_commit_before_callback_restart_lost_receipt_and_duplicate_delta() {
    let file = File::new();
    let mut mac = Runtime::open(":memory:", scope("mac")).unwrap();
    seed(&mut mac);
    {
        let mut phone = file.open();
        seed(&mut phone);
        phone.dispatch(Event::Disconnect).unwrap();
        let edit = drag(&phone);
        let mut store = Sqlite::open(&file.0).unwrap();
        let s = scope("phone");
        let mut core = Core::new(s.clone(), id(99), store.load(&s).unwrap());
        assert_eq!(core.update(Event::Authorized).unwrap(), Intent::Idle);
        assert_eq!(core.update(edit).unwrap(), Intent::Persist);
        assert_eq!(core.view().pending[0].status, Status::Unsaved);
        assert_eq!(file.count(), 0);
        store.persist(&s, core.state()).unwrap();
        // Kill before Core::saved().
    }
    assert_eq!(file.count(), 1);
    let mut phone = file.open();
    assert_eq!(phone.dispatch(Event::Connect).unwrap(), None);
    assert!(phone.view().visible.is_empty());
    phone.dispatch(Event::Authorized).unwrap();
    assert_eq!(phone.view().visible[&id(2)], value("3450.5"));
    assert_eq!(phone.view().pending[0].status, Status::Pending);
    let delta = snapshot(&mut phone, item(7, 7, "3470.5"));
    assert!(delta.path.ends_with("after=7"));
    let post = page(&mut phone, delta, 7, &[]).unwrap();
    assert_eq!(post.method, "POST");
    assert!(post.path.ends_with("/workspace/operations"));
    let wire: Json = serde_json::from_str(post.body.as_ref().unwrap()).unwrap();
    assert_eq!(
        wire,
        json!({"kind":"put","op_id":id(8),"annotation_ref":id(2),"expected_revision":7,"value":value("3450.5")})
    );
    let committed = item(8, 8, "3450.5");
    assert_eq!(phone.dispatch(post.failed()).unwrap(), None);
    assert_eq!(phone.view().pending[0].status, Status::Checking);
    let delta = mac.dispatch(Event::Refresh).unwrap().unwrap();
    let read = page(&mut mac, delta, 8, std::slice::from_ref(&committed)).unwrap();
    watches(&mut mac, read);
    assert_eq!(mac.view().visible[&id(2)], value("3450.5"));
    drop(phone);
    let mut phone = file.open();
    phone.dispatch(Event::Authorized).unwrap();
    let receipt = snapshot(&mut phone, committed.clone());
    assert_eq!(receipt.method, "GET");
    assert!(receipt.path.ends_with(&format!("/operations/{}", id(8))));
    let delta = reply(&mut phone, receipt, json!({"item":committed})).unwrap();
    assert_eq!(phone.view().cursor, Some(8));
    let read = page(&mut phone, delta, 8, &[committed.clone(), committed]).unwrap();
    watches(&mut phone, read);
    assert_eq!(file.count(), 0);
    assert_eq!(phone.view().remote, mac.view().remote);
    assert!(phone.view().caught_up);
    assert_eq!(phone.view().cursor, Some(8));
    phone.dispatch(Event::Disconnect).unwrap();
    assert_eq!(phone.dispatch(Event::Undo { op_id: id(10) }).unwrap(), None);
    let v = phone.view();
    assert!(!v.can_undo);
    assert_eq!(v.pending[0].expected_revision, 8);
    assert_eq!(v.pending[0].op_id, id(10));
    assert_eq!(v.visible[&id(2)], value("3470.5"));
    assert_eq!(json!(v.watches[&id(2)][0]), watch());
}

#[test]
fn workspace_c1_second_write_aborts_both_and_retry_is_explicit() {
    let file = File::new();
    let mut r = file.open();
    seed(&mut r);
    r.dispatch(Event::Disconnect).unwrap();
    file.db().execute_batch("CREATE TRIGGER fail_queue BEFORE INSERT ON workspace_pending BEGIN SELECT RAISE(ABORT,'queue failed'); END;").unwrap();
    let edit = drag(&r);
    assert!(matches!(r.dispatch(edit), Err(Error::Database(_))));
    assert_eq!(r.view().pending[0].status, Status::Unsaved);
    assert_eq!(file.count(), 0);
    let mut restarted = file.open();
    restarted.dispatch(Event::Authorized).unwrap();
    assert_eq!(restarted.view().visible[&id(2)], value("3470.5"));
    assert!(restarted.view().pending.is_empty());
    assert!(!restarted.view().can_undo);
    file.db().execute_batch("DROP TRIGGER fail_queue").unwrap();
    assert_eq!(r.dispatch(Event::RetrySave).unwrap(), None);
    assert_eq!(file.count(), 1);
    assert_eq!(r.view().pending[0].status, Status::Pending);
}

#[test]
fn workspace_c1_other_revision_eight_is_not_our_receipt() {
    let file = File::new();
    let mut r = file.open();
    seed(&mut r);
    r.dispatch(Event::Disconnect).unwrap();
    let edit = drag(&r);
    r.dispatch(edit).unwrap();
    drop(r);
    let mut r = file.open();
    r.dispatch(Event::Authorized).unwrap();
    let delta = snapshot(&mut r, item(18, 8, "3460.5"));
    let read = page(&mut r, delta, 8, &[item(18, 8, "3460.5")]).unwrap();
    watches(&mut r, read);
    let v = r.view();
    assert_eq!(v.pending[0].status, Status::Conflict);
    assert!(v.caught_up);
    assert_eq!(v.visible[&id(2)], value("3450.5"));
    assert_eq!(v.remote[&id(2)].value, Some(value("3460.5")));
    drop(r);
    let mut r = file.open();
    r.dispatch(Event::Authorized).unwrap();
    assert_eq!(r.view().pending[0].status, Status::Conflict);
    r.dispatch(Event::KeepLocal {
        annotation_ref: id(2),
        op_id: id(20),
    })
    .unwrap();
    let e = r.view().pending.remove(0);
    assert_eq!((e.op_id, e.expected_revision), (id(20), 8));
}

#[test]
fn workspace_lost_receipt_not_found_requires_readable_snapshot_before_same_body_retry() {
    let file = File::new();
    let mut r = file.open();
    seed(&mut r);
    let post = r.dispatch(put(8, "3450.5")).unwrap().unwrap();
    assert_eq!(r.dispatch(post.cancelled()).unwrap(), None);
    let lookup = snapshot(&mut r, item(7, 7, "3470.5"));
    assert_eq!(lookup.method, "GET");
    assert!(lookup.path.ends_with(&id(8).to_string()));
    let get = r
        .dispatch(lookup.response(404, br#"{"error":{"code":"NOT_FOUND"}}"#))
        .unwrap()
        .unwrap();
    assert!(get.path.ends_with("/workspace"));
    let delta = reply(
        &mut r,
        get,
        json!({"cursor":7,"items":[item(7,7,"3470.5")]}),
    )
    .unwrap();
    let retry = page(&mut r, delta, 7, &[]).unwrap();
    assert_eq!(retry.body, post.body);
    assert_ne!(retry.request_id, post.request_id);
    assert_eq!(r.dispatch(post.response(401, &[])).unwrap(), None);
    assert_eq!(r.view().access, Access::Authorized);
    let delta = r
        .dispatch(
            retry.response(
                409,
                &serde_json::to_vec(
                    &json!({"error":{"code":"REVISION_CONFLICT"},"current":item(88,8,"3490.5")}),
                )
                .unwrap(),
            ),
        )
        .unwrap()
        .unwrap();
    assert_eq!(r.view().pending[0].status, Status::Conflict);
    assert_eq!(r.view().remote[&id(2)].revision, 8);
    let read = page(&mut r, delta, 8, &[item(88, 8, "3490.5")]).unwrap();
    watches(&mut r, read);
    assert_eq!(
        r.dispatch(Event::AcceptRemote {
            annotation_ref: id(2)
        })
        .unwrap(),
        None
    );
    assert_eq!(r.view().visible[&id(2)], value("3490.5"));
    assert_eq!(file.count(), 0);
}

#[test]
fn workspace_queue_checks_identity_and_undo_waits_for_unknown_delete() {
    let file = File::new();
    let mut r = file.open();
    seed(&mut r);
    let delete = r
        .dispatch(Event::Delete {
            op_id: id(8),
            annotation_ref: id(2),
        })
        .unwrap()
        .unwrap();
    let body: Json = serde_json::from_str(delete.body.as_ref().unwrap()).unwrap();
    assert_eq!(
        body,
        json!({"kind":"delete","op_id":id(8),"annotation_ref":id(2),"expected_revision":7})
    );
    assert!(r.dispatch(Event::Undo { op_id: id(10) }).unwrap().is_none());
    assert_eq!(file.count(), 2);
    assert_eq!(json!(r.view().watches[&id(2)][0]), watch());
    assert!(reply(&mut r, delete, json!({"item":item(90,8,"3440.5")})).is_none());
    assert_eq!(r.view().pending[0].status, Status::Checking);
    let mut tombstone = item(8, 8, "3440.5");
    tombstone.deleted = true;
    tombstone.value = None;
    let lookup = snapshot(&mut r, tombstone.clone());
    assert!(lookup.path.ends_with(&id(8).to_string()));
    let changes = reply(&mut r, lookup, json!({"item":tombstone})).unwrap();
    assert_eq!(r.view().pending.len(), 1);
    let compensation = page(&mut r, changes, 8, &[item(7, 7, "3470.5")]).unwrap();
    assert!(r.view().remote[&id(2)].deleted);
    let body: Json = serde_json::from_str(compensation.body.as_ref().unwrap()).unwrap();
    assert_eq!(
        body,
        json!({"kind":"put","op_id":id(10),"annotation_ref":id(2),"expected_revision":8,"value":value("3470.5")})
    );
    let delta = reply(&mut r, compensation, json!({"item":item(10,9,"3470.5")})).unwrap();
    assert_eq!(r.view().cursor, Some(8));
    let read = page(&mut r, delta, 9, &[item(10, 9, "3470.5")]).unwrap();
    watches(&mut r, read);
    assert_eq!(file.count(), 0);
    assert!(!r.view().can_undo);
}

#[test]
fn workspace_gap_rebuild_revoke_and_late_callbacks_never_restore_restricted_content() {
    let file = File::new();
    let mut r = file.open();
    seed(&mut r);
    let refresh = r.dispatch(Event::Refresh).unwrap().unwrap();
    let get = r
        .dispatch(refresh.response(409, br#"{"error":{"code":"CURSOR_GAP"}}"#))
        .unwrap()
        .unwrap();
    assert!(get.path.ends_with("/workspace"));
    assert_eq!(r.view().cursor, Some(7));
    r.dispatch(Event::Revoked).unwrap();
    assert_eq!(r.dispatch(Event::Connect).unwrap(), None);
    assert_eq!(r.view().access, Access::Denied);
    assert!(r.dispatch(put(12, "3450.5")).is_err());
    r.dispatch(Event::Authorized).unwrap();
    assert!(r.view().visible.is_empty());
    let verify = r.dispatch(Event::Connect).unwrap().unwrap();
    assert_ne!(get.request_id, verify.request_id);
    assert_eq!(
        reply(
            &mut r,
            get,
            json!({"cursor":7,"items":[item(7,7,"3470.5")]})
        ),
        None
    );
    assert!(r.view().visible.is_empty());
    let delta = reply(&mut r, verify, json!({"cursor":7,"items":[]})).unwrap();
    assert_eq!(page(&mut r, delta, 7, &[]), None);
    assert!(r.view().visible.is_empty());
    assert!(r.view().watches.is_empty());
    r.dispatch(Event::Suspend).unwrap();
    assert_eq!(r.dispatch(Event::Refresh).unwrap(), None);
    r.dispatch(Event::Resume).unwrap();
    assert_eq!(r.view().access, Access::Unverified);
    assert_eq!(r.dispatch(Event::Connect).unwrap(), None);
    r.dispatch(Event::Authorized).unwrap();
    let get = r.dispatch(Event::Connect).unwrap().unwrap();
    assert!(get.path.ends_with("/workspace"));
    assert_eq!(r.dispatch(get.response(403, &[])).unwrap(), None);
    assert_eq!(r.view().connection, Connection::AwaitingAuthorization);
}

#[test]
fn workspace_source_unavailable_isolates_only_dependent_content_and_keeps_saved_edits() {
    let file = File::new();
    let mut r = file.open();
    seed(&mut r);
    let post = r.dispatch(put(8, "3450.5")).unwrap().unwrap();
    let denied = post.response(404, br#"{"error":{"code":"WORKSPACE_SOURCE_UNAVAILABLE"}}"#);
    assert_eq!(r.dispatch(denied).unwrap(), None);
    assert_eq!(file.count(), 1);
    assert!(!r.view().visible.contains_key(&id(2)));
    assert!(!r.view().remote.contains_key(&id(2)));
    assert!(r.view().visible.contains_key(&id(3)));
    assert!(r.view().pending.is_empty());
    assert!(r.view().watches.is_empty());
    assert!(!r.view().can_undo);
    r.dispatch(Event::Disconnect).unwrap();
    let get = r.dispatch(Event::Connect).unwrap().unwrap();
    assert!(get.path.ends_with("/workspace"));
    let delta = reply(&mut r, get, json!({"cursor":7,"items":[]})).unwrap();
    assert_eq!(page(&mut r, delta, 7, &[]), None);
    assert!(r.view().visible.is_empty());
    assert_eq!(file.count(), 1);
}

#[test]
fn workspace_watch_control_requires_explicit_intent_refresh_and_same_identity() {
    let file = File::new();
    let mut r = file.open();
    seed(&mut r);
    let pause = Event::Control {
        request_id: id(25),
        watch_ref: id(5),
        expected_revision: 2,
        action: Action::Pause,
    };
    let request = r.dispatch(pause.clone()).unwrap().unwrap();
    assert_eq!(request.path, format!("/v1/sessions/{}", id(1)));
    assert_eq!(request.idempotency_key, Some(id(25)));
    let read = r.dispatch(request.failed()).unwrap().unwrap();
    assert!(r.dispatch(pause.clone()).is_err());
    watches(&mut r, read);
    assert!(r.view().can_retry_control);
    assert!(
        r.dispatch(Event::Control {
            request_id: id(26),
            watch_ref: id(5),
            expected_revision: 2,
            action: Action::Pause
        })
        .is_err()
    );
    let retry = r.dispatch(pause.clone()).unwrap().unwrap();
    assert_eq!(retry.body, request.body);
    assert_eq!(retry.idempotency_key, request.idempotency_key);
    let read = reply(
        &mut r,
        retry,
        json!({"state":"paused","watch_ref":id(5),"revision":3}),
    )
    .unwrap();
    assert_eq!(r.view().watches[&id(2)][0].status, "active");
    let mut paused = watch();
    paused["revision"] = json!(3);
    paused["status"] = json!("interrupted");
    assert_eq!(reply(&mut r, read, json!({"watches":[paused]})), None);
    assert!(r.dispatch(pause).is_err());
    let resume = r
        .dispatch(Event::Control {
            request_id: id(26),
            watch_ref: id(5),
            expected_revision: 3,
            action: Action::Resume,
        })
        .unwrap()
        .unwrap();
    assert!(resume.body.unwrap().contains("resume_watch"));
}

#[test]
fn workspace_scope_and_stale_writer_cannot_overwrite_another_queue() {
    let file = File::new();
    let mut r = file.open();
    seed(&mut r);
    let mut stale = file.open();
    stale.dispatch(Event::Authorized).unwrap();
    r.dispatch(Event::Disconnect).unwrap();
    r.dispatch(put(8, "3450.5")).unwrap();
    assert!(matches!(
        stale.dispatch(put(10, "3430.5")),
        Err(Error::ConcurrentWrite)
    ));
    let mut other = Runtime::open(&file.0, scope("mac")).unwrap();
    other.dispatch(Event::Authorized).unwrap();
    assert!(other.view().visible.is_empty());
    assert_eq!(file.count(), 1);
    assert_eq!(
        serde_json::from_value::<Event>(json!("connect")).unwrap(),
        Event::Connect
    );
    assert_eq!(
        serde_json::from_value::<Event>(
            json!({"put":{"op_id":id(8),"annotation_ref":id(2),"value":value("3450.5")}})
        )
        .unwrap(),
        put(8, "3450.5")
    );
    assert_eq!(json!(r.view())["pending"][0]["status"], "pending");
}

#[test]
fn workspace_source_requires_exact_authorized_version_for_the_intended_use() {
    let v = value("3450.5");
    let source = v.source.unwrap();
    let historical = SourceRead::Historical(source);
    assert_eq!(v.source_for_history(historical), SourceStatus::Exact);
    assert_eq!(
        v.source_for_discussion(historical),
        SourceStatus::Unverified
    );
    assert_eq!(
        v.source_for_discussion(SourceRead::Current(source)),
        SourceStatus::Exact
    );
    assert_eq!(
        v.source_for_discussion(SourceRead::Current(Source {
            revision: 4,
            ..source
        })),
        SourceStatus::Changed
    );
    assert_eq!(
        v.source_for_history(SourceRead::Unavailable),
        SourceStatus::Inaccessible
    );
    assert_eq!(v.source, Some(source));
}

#[test]
fn workspace_failed_page_does_not_publish_or_persist_its_cursor() {
    let file = File::new();
    let mut r = file.open();
    r.dispatch(Event::Authorized).unwrap();
    let get = r.dispatch(Event::Connect).unwrap().unwrap();
    let changes = reply(&mut r, get, json!({"items":[],"cursor":0})).unwrap();
    file.db().execute_batch("CREATE TRIGGER fail_page BEFORE UPDATE ON workspace_state BEGIN SELECT RAISE(ABORT,'page failed'); END;").unwrap();
    let page = json!({"cursor":1,"changes":[item(1,1,"3470.5")],"has_more":false});
    assert!(matches!(
        r.dispatch(changes.response(200, page.to_string().as_bytes())),
        Err(Error::Database(_))
    ));
    assert_eq!(r.view().cursor, Some(0));
    assert!(r.view().visible.is_empty());
    assert!(!r.view().caught_up);
    drop(r);
    let mut r = file.open();
    r.dispatch(Event::Authorized).unwrap();
    let get = r.dispatch(Event::Connect).unwrap().unwrap();
    assert!(get.path.ends_with("after=0"));
    let gap = reply(
        &mut r,
        get,
        json!({"cursor":2,"changes":[item(2,2,"3470.5")],"has_more":false}),
    )
    .unwrap();
    assert!(gap.path.ends_with("/workspace"));
    assert_eq!(r.view().cursor, Some(0));
}

#[cfg(all(feature = "commit-probe", unix))]
#[test]
fn workspace_commit_probe_only_aborts_new_matching_edit() {
    use std::os::unix::process::ExitStatusExt;
    const CHILD: &str = "HRAFN_WORKSPACE_PROBE_TEST_PATH";
    if let Some(path) = std::env::var_os(CHILD) {
        let mut r = Runtime::open(path, scope("phone")).unwrap();
        r.dispatch(Event::Authorized).unwrap();
        if r.view().pending.is_empty() {
            r.dispatch(put(8, "3450.5")).unwrap();
            panic!("matching commit did not abort");
        }
        // A different operation and an ordinary snapshot both rewrite the original pending row.
        r.dispatch(put(9, "3440.5")).unwrap();
        let delta = snapshot(&mut r, item(7, 7, "3470.5"));
        assert!(delta.path.ends_with("after=7"));
        return;
    }
    let file = File::new();
    seed(&mut file.open());
    let run = || {
        std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "workspace_commit_probe_only_aborts_new_matching_edit",
            ])
            .env(CHILD, &file.0)
            .env("HRAFN_EXIT_AFTER_COMMIT", id(8).to_string())
            .status()
            .unwrap()
    };
    assert_eq!(run().signal(), Some(6));
    let mut r = file.open();
    r.dispatch(Event::Authorized).unwrap();
    assert_eq!(r.view().pending[0].status, Status::Pending);
    assert_eq!(r.view().pending[0].op_id, id(8));
    assert_eq!(r.view().visible[&id(2)], value("3450.5"));
    assert!(run().success());
    assert_eq!(file.count(), 2);
}
