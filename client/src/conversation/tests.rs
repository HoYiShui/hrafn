use super::*;
use crate::bridge::Client;
use control::*;
use follow::*;
use resource::*;
use serde_json::{Value, json};
use submission::*;

const SESSION: Uuid = Uuid::from_u128(1);
const EVENT: Uuid = Uuid::from_u128(2);
const REQUEST: Uuid = Uuid::from_u128(3);
const NEXT: Uuid = Uuid::from_u128(4);

fn snapshot(observation: u64, state: &str) -> Value {
    json!({"type":"progress","session_ref":SESSION,"event_ref":EVENT,"request_id":REQUEST,
        "observation":observation,"state":state,"progress":{"stage":"processing","tools":[],"reply_ref":EVENT}})
}

fn apply(store: &mut Client, input: &Value) -> Value {
    store.event(input.to_string().as_bytes()).unwrap()
}

#[test]
fn lost_receipt_reopens_and_merges_once_without_clearing_the_next_draft() {
    type Local = (Draft<String, Uuid>, Vec<Submission>);
    let mut draft = Draft::default();
    draft.replace("first".into(), Some("selection".to_owned()));
    draft.set_reply_to(Some(EVENT));
    let sent = Submission::new(REQUEST, "frozen body".into(), Some(draft.revision));
    draft.replace("next".into(), None);
    let saved = serde_json::to_string(&(draft, vec![sent])).unwrap();
    let (mut draft, mut pending): Local = serde_json::from_str(&saved).unwrap();
    assert_eq!(
        list_receipt_queries(SESSION, &pending, &Default::default(), &mut 0),
        [ReceiptQuery {
            session: SESSION,
            request: REQUEST
        }]
    );
    let (accepted, clear) = reconcile_receipt(&mut draft, &mut pending, REQUEST, false).unwrap();
    assert_eq!(accepted.body, "frozen body");
    assert!(!clear);
    assert_eq!(draft.text, "next");
    assert!(reconcile_receipt(&mut draft, &mut pending, REQUEST, false).is_none());
    let id = MessageIdentity {
        origin: "http",
        request_id: REQUEST.to_string(),
        event_ref: EVENT,
        seq: 2,
    };
    let mut rows = Vec::new();
    for n in [0, 2, 1, 0] {
        match merge_history(rows.iter().map(|(id, n)| (Some(id), *n)), &id, n) {
            HistoryMerge::Insert(i) => rows.insert(i, (id.clone(), n)),
            HistoryMerge::Update(i) => rows[i].1 = n,
            HistoryMerge::Ignore => {}
        }
    }
    assert_eq!(rows, [(id, 2)]);
}

#[test]
fn only_an_accepted_matching_revision_clears_an_idle_composer() {
    let mut draft: Draft<String, Uuid> =
        serde_json::from_value(json!({"text":"input","revision":7})).unwrap();
    let sent = Submission::new(REQUEST, "input".into(), Some(7));
    assert!(!draft.clear_if_accepted(&sent, true));
    assert_eq!(draft.text, "input");
    assert!(draft.clear_if_accepted(&sent, false));
    assert!(draft.text.is_empty());
}

#[test]
fn ordered_json_retired_attempts_and_switched_window() {
    let mut store = Client::default();
    let mut authority = WorkspaceAuthority::default();
    authority.start_submission(SESSION, REQUEST);
    authority.bind_receipt_if_current(SESSION, REQUEST, EVENT, Some("epoch".into()));
    let mut visible = vec![];
    for (n, attempt, revision, text) in [
        (1, NEXT, 15, "A15"),
        (2, NEXT, 12, "A12"),
        (3, SESSION, 1, "B1"),
        (4, NEXT, 16, "A16"),
    ] {
        let mut input = snapshot(n, "pending");
        input["progress"]["preview"] = json!({"attempt":attempt,"revision":revision,"text":text});
        visible.push(apply(&mut store, &input)["preview"]["text"].clone());
    }
    authority.revoke();
    let mut done = snapshot(5, "reply");
    done["text"] = json!("final");
    done["progress"]["stage"] = json!("completed");
    let view = apply(&mut store, &done);
    assert!(view["preview"].is_null());
    visible.push(view["text"].clone());
    visible.dedup();
    assert_eq!(
        visible,
        json!(["A15", "B1", "final"]).as_array().unwrap().clone()
    );
    for n in [2, 6] {
        assert_eq!(apply(&mut store, &snapshot(n, "pending"))["text"], "final");
    }
    assert!(
        authority
            .claim_action_if_current(
                SESSION,
                &REQUEST.to_string(),
                EVENT,
                Some(WorkspaceResult {
                    event_ref: EVENT,
                    state: ReplyState::Reply,
                    hidden: false,
                    stage: Some(ProgressStage::Completed),
                    workspace_epoch: Some("epoch"),
                    workspace_action: Some("open"),
                })
            )
            .is_none()
    );
}

#[test]
fn steer_follows_old_tools_after_no_reply_and_keeps_next_input_independent() {
    let mut store = Client::default();
    let call = Uuid::from_u128(10);
    let turn = Uuid::from_u128(11);
    let mut original = snapshot(1, "pending");
    original["progress"]["turn_ref"] = json!(turn);
    original["progress"]["tools"] = json!([{"tool_call_ref":call,"started_at_ms":1,"status":"running","tool_name":"web_search","label":"检索公开公告与市场事件"}]);
    assert_eq!(
        apply(&mut store, &original)["tools"][0]["status"],
        "running"
    );
    let mut next = snapshot(1, "pending");
    next["event_ref"] = json!(NEXT);
    next["request_id"] = json!("new request");
    next["progress"]["reply_ref"] = json!(NEXT);
    next["progress"]["turn_ref"] = json!(turn);
    assert_eq!(apply(&mut store, &next)["turn_ref"], json!(turn));
    original["state"] = json!("no_reply");
    original["observation"] = json!(2);
    original["progress"]["stage"] = json!("completed");
    original["progress"]["events_pending"] = json!(true);
    let closing = apply(&mut store, &original);
    assert_eq!(closing["should_follow"], true);
    assert_eq!(closing["tools"][0]["status"], "end_unconfirmed");
    original["observation"] = json!(3);
    original["progress"]["events_pending"] = json!(false);
    original["progress"]["tools"][0]["status"] = json!("succeeded");
    let skipped = json!({"seq":3,"at_ms":4,"kind":"tool_skipped","tool_name":"web_fetch","tool_call_ref":Uuid::from_u128(12)});
    original["progress"]["events"] = json!([skipped,{"seq":2,"kind":"tool_finished","at_ms":3,"tool_call_ref":call},{"seq":1,"kind":"steered","at_ms":2,"next_reply_ref":NEXT},skipped]);
    let done = apply(&mut store, &original);
    assert_eq!(done["should_follow"], false);
    assert_eq!(done["events"].as_array().unwrap().len(), 3);
    assert_eq!(done["events"][0]["next_reply_ref"], json!(NEXT));
    assert_eq!(done["events"][2]["kind"], "tool_skipped");
    assert_eq!(done["tools"].as_array().unwrap().len(), 1);
    assert_eq!(done["tools"][0]["status"], "succeeded");
    assert_eq!(apply(&mut store, &next)["state"], "pending");
}

#[test]
fn stop_race_reads_original_result_and_limits_recovery_to_the_offered_input() {
    for (receipt, state) in [
        ("inactive", ReplyState::Reply),
        ("stopped", ReplyState::Stopped),
    ] {
        let mut control = GenerationStop::default();
        let mut client = Client::default();
        let mut input = snapshot(1, "pending");
        input["progress"]["can_stop"] = json!(true);
        input["progress"]["tools"] = json!([{
            "tool_call_ref":NEXT,"started_at_ms":1,"status":"succeeded",
            "tool_name":"get_candles","label":"查询 K 线"
        }]);
        assert_eq!(apply(&mut client, &input)["can_stop"], true);
        assert!(!control.start_if_current(NEXT, EVENT));
        assert!(control.start_if_current(EVENT, EVENT));
        assert!(!control.start_if_current(EVENT, EVENT));
        assert!(!control.finish_if_current(NEXT, None));
        let stop: StopReceipt = serde_json::from_value(json!({
            "schema_version":1,"kind":"stop_generation","session_ref":SESSION,
            "request_id":REQUEST,"event_ref":EVENT,"state":receipt
        }))
        .unwrap();
        let outcome = stop.verify(SESSION, &REQUEST.to_string(), EVENT).unwrap();
        assert!(control.finish_if_current(EVENT, None));
        input["observation"] = json!(2);
        input["state"] = json!(state);
        input["progress"]["stage"] = json!(if state == ReplyState::Reply {
            "completed"
        } else {
            "stopped"
        });
        if state == ReplyState::Reply {
            input["text"] = json!("committed");
        }
        let result = apply(&mut client, &input);
        assert_eq!(result["can_stop"], false);
        assert_eq!(result["tools"].as_array().unwrap().len(), 1);
        assert_eq!(result["tools"][0]["status"], "succeeded");
        assert_eq!(
            apply(&mut client, &snapshot(3, "pending"))["state"],
            json!(state)
        );
        match outcome {
            StopState::Inactive => assert_eq!(result["text"], "committed"),
            StopState::Stopped => {
                assert!(!state.can_apply(2, ReplyState::Reply, Observation::Result(3)));
                let offer: TextRecoveryOffer =
                    serde_json::from_value(json!({"kind":"finish_text","input_ref":EVENT}))
                        .unwrap();
                assert!(offer.get_action(NEXT).is_none());
                let action = offer.get_action(EVENT).unwrap();
                assert!(
                    TextRecoveryReceipt::Finished {
                        finished_input_ref: EVENT
                    }
                    .verify(action)
                    .unwrap()
                );
                assert!(
                    TextRecoveryReceipt::Withdrawn {
                        withdrawn_input_ref: EVENT
                    }
                    .verify(action)
                    .is_err()
                );
            }
        }
        assert!(!state.can_apply(2, ReplyState::Pending, Observation::History(3)));
    }
}

#[test]
fn revoked_sources_and_closed_panels_ignore_old_results() {
    let mut store = Client::default();
    let mut reply = snapshot(1, "reply");
    reply["text"] = json!("restricted");
    apply(&mut store, &reply);
    apply(&mut store, &snapshot(2, "unavailable"));
    assert!(apply(&mut store, &reply)["text"].is_null());
    let read = ResourceRead {
        scope: (SESSION, 1),
        request: REQUEST,
    };
    assert!(!read.is_current(Some((SESSION, 2)), Some(REQUEST)));
    assert!(!read.is_current(Some((SESSION, 1)), None));
    assert!(!read.is_current(Some((NEXT, 1)), Some(EVENT)));
    // A → B → A restores the scope, but only the reopened panel owns this request.
    let reopened = ResourceRead {
        scope: read.scope,
        request: Uuid::from_u128(5),
    };
    assert!(!read.is_current(Some(reopened.scope), Some(reopened.request)));
    assert!(reopened.is_current(Some(reopened.scope), Some(reopened.request)));
    assert_eq!(
        get_reference_in_history([EVENT].iter(), |_| false, |_| true, |_| true),
        ReferenceRead::MissingSource
    );
    let mut pending = None;
    assert_eq!(
        PendingStart::start(&mut pending, None, "question", REQUEST),
        REQUEST
    );
    assert_eq!(
        PendingStart::reconcile(&mut pending, None),
        Some(AnalysisResult::Unconfirmed)
    );
    assert_eq!(
        PendingStart::start(&mut pending, None, "question", NEXT),
        REQUEST
    );
    assert_eq!(
        PendingStart::reconcile(&mut pending, Some(REQUEST)),
        Some(AnalysisResult::Found)
    );
    assert!(pending.is_none());
}

#[test]
fn conflict_reads_current_without_resubmitting_or_changing_selection() {
    use operation::{PersonalMainChange, SaveError, SaveState};
    let mut state: SaveState<u64, String> = SaveState::Preview;
    assert_eq!(state.start_save_if_allowed(), Some(false));
    assert!(state.start_save_if_allowed().is_none());
    state = SaveState::from_receipt(Err(SaveError::Unconfirmed("timeout".into())));
    assert_eq!(state.start_save_if_allowed(), Some(true));
    state = SaveState::from_receipt(Err(SaveError::VersionConflict));
    assert_eq!(state, SaveState::ReadingCurrent);
    state = SaveState::Conflict(Ok(Some("remote".into())));
    assert!(state.start_save_if_allowed().is_none());
    let change = PersonalMainChange {
        archive: SESSION,
        restore: Some(NEXT),
    };
    assert!(change.can_select(Some(change), 1, 1, true));
    assert!(!change.can_select(Some(change), 1, 1, false));
    assert!(!change.can_select(Some(change), 1, 2, true));
    assert!(!change.can_select(
        Some(PersonalMainChange {
            archive: EVENT,
            ..change
        }),
        1,
        1,
        true
    ));
}

#[test]
fn lost_creation_receipt_reuses_request_then_discovers_returned_session() {
    use operation::{Creation, Request, SessionCreationError};
    let mut creation = Creation::Pending {
        request: Request::Create(REQUEST),
        open_from: Some(1),
    };
    assert_eq!(creation.apply_receipt(EVENT, Ok(SESSION)), None);
    assert_eq!(
        creation.apply_receipt(REQUEST, Err(SessionCreationError::Retry("timeout"))),
        None
    );
    assert_eq!(creation.retry_request(), Some(Request::Create(REQUEST)));
    creation = Creation::Pending {
        request: creation.retry_request().unwrap(),
        open_from: None,
    };
    assert_eq!(creation.apply_receipt(REQUEST, Ok(NEXT)), Some(NEXT));
    assert_eq!(creation.apply_receipt(REQUEST, Ok(SESSION)), None);
    assert!(matches!(
        creation,
        Creation::Pending {
            request: Request::Discover(NEXT),
            open_from: None
        }
    ));
}

#[test]
fn polling_prioritizes_follow_and_keeps_only_unfinished_log_tails() {
    let messages = [
        ("tail", NEXT, false, false),
        ("live", EVENT, true, false),
        ("done", SESSION, false, true),
    ];
    let workspace = ("live".to_owned(), EVENT);
    let requests = list_result_queries(&messages, &mut 0, Some(&workspace), |m| Some(*m));
    assert_eq!(requests, [workspace, ("tail".to_owned(), NEXT)]);
}

#[test]
fn mismatched_turn_and_delayed_snapshots_cannot_clear_a_newer_preview() {
    let mut store = Client::default();
    let mut input = snapshot(3, "pending");
    input["progress"]["turn_ref"] = json!(SESSION);
    input["progress"]["preview"] = json!({"attempt":EVENT,"revision":1,"text":"visible"});
    apply(&mut store, &input);
    let mut wrong = snapshot(4, "pending");
    wrong["progress"]["turn_ref"] = json!(NEXT);
    assert_eq!(
        store.event(wrong.to_string().as_bytes()),
        Err("wrong_reply")
    );
    assert_eq!(
        apply(&mut store, &snapshot(2, "pending"))["preview"]["text"],
        "visible"
    );
    assert!(apply(&mut store, &snapshot(5, "pending"))["preview"].is_null());
}
