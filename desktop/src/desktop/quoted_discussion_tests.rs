use super::{
    Message,
    agent_drawings::{SourcedDrawing, build_watch_layer_hint},
    build_request,
    conversation::Conversation,
    dialogue_reference::get_quote_text,
    state::StateStore,
};
use crate::{
    annotation::{Annotation, Drawings, Instrument},
    api::{ChartContext, ChartKey, DialoguePart, DialogueReference, Discussion, Interval},
};
use serde_json::{Value, json};
use uuid::Uuid;

const CUTOFF: i64 = 1_770_003_600_000;
const VISIBLE: (i64, i64) = (CUTOFF - 3_600_000, CUTOFF);
const PARENT: Uuid = Uuid::from_u128(0x0000_0000_0000_4000_8000_0000_0000_0065);
const DRAWING: Uuid = Uuid::from_u128(0x0000_0000_0000_4000_8000_0000_0000_0066);
const SESSION: Uuid = Uuid::from_u128(103);
const EVENT: Uuid = Uuid::from_u128(104);
const TEXT: &str = "复核本次改线对原判断的影响";

fn line(price: &str) -> Annotation {
    serde_json::from_value(
        json!({"kind": "horizontal_line", "start_ms": CUTOFF - 1_800_000, "price": price}),
    )
    .unwrap()
}

fn build_discussion_for_tests(
    parent: DialogueReference,
    source: Option<Uuid>,
) -> (Discussion, Value) {
    let key = ChartKey::new(Instrument::Eth, Interval::H1);
    let mut drawings = Drawings::default();
    if let Some(drawing_ref) = source {
        drawings.apply_agent_drawing(
            crate::annotation::AgentSource {
                drawing_ref,
                revision: 1,
                original: line("3470.5"),
            },
            line("3450.5"),
            key.instrument,
        );
    } else {
        drawings.add(line("3450.5"));
    }
    let mut discussion = Discussion::new(key, CUTOFF, drawings.snapshot());
    discussion.record_adjustments(&drawings);
    let viewport = ChartContext::new(key, CUTOFF, VISIBLE).unwrap();
    let body = build_request(TEXT, Some(&discussion), Some(&viewport), Some(parent)).unwrap();
    (discussion, body)
}

#[test]
fn watch_layer_references_require_an_unquoted_send_and_a_matching_viewport() {
    let key = ChartKey::new(Instrument::Eth, Interval::H1);
    let viewport = ChartContext::new(key, CUTOFF, VISIBLE).unwrap();
    let drawing = |id, interval, as_of_ms| SourcedDrawing {
        event: EVENT,
        seq: 12,
        snapshot: crate::api::ChartDrawing {
            drawing_ref: id,
            revision: 1,
            interval,
            instrument: key.instrument,
            as_of_ms,
            annotation: line("3470.5"),
            label: "观察线".into(),
            removed: false,
        },
    };
    let drawings = [
        drawing(Uuid::new_v4(), Interval::H1, CUTOFF + 3_600_000),
        drawing(Uuid::new_v4(), Interval::M15, CUTOFF),
        drawing(DRAWING, Interval::H1, CUTOFF),
    ];
    assert!(build_watch_layer_hint(drawings[..2].iter(), &viewport, None).is_none());
    assert_eq!(
        build_watch_layer_hint(drawings.iter(), &viewport, None),
        Some(json!({"message_ref": EVENT, "drawing_refs": [DRAWING]}))
    );
    for part in [DialoguePart::Question, DialoguePart::Reply] {
        let target = DialogueReference {
            event_ref: PARENT,
            part,
        };
        let (discussion, body) = build_discussion_for_tests(target, Some(DRAWING));
        assert!(build_watch_layer_hint(drawings.iter(), &viewport, Some(target)).is_none());
        assert_eq!(body["reply_to"], json!(target));
        assert_eq!(body["discussion"], json!(discussion));
        assert_eq!(body["chart_context"], json!(viewport));
    }
}

#[test]
fn quoted_discussion_restores_both_sources_and_reconciles_a_single_history_row() {
    for part in [DialoguePart::Question, DialoguePart::Reply] {
        for source in [None, Some(DRAWING)] {
            let parent = DialogueReference {
                event_ref: PARENT,
                part,
            };
            let (discussion, mut body) = build_discussion_for_tests(parent, source);
            if let Some(source) = source {
                assert_ne!(source, parent.event_ref);
                assert_eq!(
                    body["discussion"]["adjustments"],
                    json!([{"annotation_index":0,"drawing_ref":source,"revision":1}])
                );
                body["watch_layer"] =
                    json!({"message_ref": Uuid::new_v4(), "drawing_refs": [source]});
            } else {
                assert!(body["discussion"].get("adjustments").is_none());
            }
            assert_eq!(body["reply_to"], json!(parent));
            assert!(body.get("audience").is_none());
            assert!(body.get("discussion_only").is_none());

            let root = tempfile::tempdir().unwrap();
            let (store, mut state) = StateStore::open(root.path(), 18000, SESSION).unwrap();
            state.draft.replace(TEXT.into(), Some(discussion.clone()));
            state.draft.set_reply_to(Some(parent));
            let pending = state.queue_submission(body.to_string()).unwrap();
            store.save(1, &state).unwrap();
            drop(store);
            let (store, mut state) = StateStore::open(root.path(), 18000, SESSION).unwrap();
            assert_eq!(state.draft.reply_to, Some(parent));
            assert_eq!(state.draft.discussion.as_ref(), Some(&discussion));
            assert_eq!(state.pending[0], pending);
            assert!(state.pending[0].message().is_quoted_discussion());

            let mut row = body;
            row.as_object_mut().unwrap().remove("watch_layer");
            row["session_ref"] = json!(SESSION);
            row["event_ref"] = json!(EVENT);
            row["seq"] = json!(42);
            row["request_id"] = json!(pending.request_id);
            row["result"] = json!({"state":"reply", "text":"已复核"});
            let mut history = Conversation::default();
            let mut revoked = row.clone();
            revoked.as_object_mut().unwrap().remove("reply_to");
            history.merge(Message::from_history(
                serde_json::from_value(revoked.clone()).unwrap(),
                1,
            ));
            assert!(!history.contains_submission(&pending));
            history.merge(Message::from_history(
                serde_json::from_value(row).unwrap(),
                2,
            ));
            assert!(history.contains_submission(&pending));
            let message = &history.messages[0];
            assert_eq!(message.id(), EVENT);
            assert_eq!(message.reply_to, Some(parent));
            assert_eq!(message.discussion.as_ref(), Some(&discussion));
            assert_eq!(message.submitted_viewport, Some(VISIBLE));
            assert!(
                state
                    .reconcile_receipt(pending.request_id, false)
                    .unwrap()
                    .1
            );
            store.save(2, &state).unwrap();
            assert!(state.draft.reply_to.is_none() && state.draft.discussion.is_none());
            assert!(state.pending.is_empty());

            history.merge(Message::from_history(
                serde_json::from_value(revoked).unwrap(),
                3,
            ));
            assert_eq!(history.messages.len(), 1);
            assert_eq!(history.messages[0].reply_to, None);
            assert_eq!(history.messages[0].discussion.as_ref(), Some(&discussion));
        }
    }
}

#[test]
fn quoted_discussion_rejection_preserves_the_editable_draft_and_original_request() {
    let parent = DialogueReference {
        event_ref: PARENT,
        part: DialoguePart::Reply,
    };
    let (discussion, mut body) = build_discussion_for_tests(parent, Some(DRAWING));
    body["watch_layer"] = json!({"message_ref": Uuid::new_v4(), "drawing_refs": [DRAWING]});
    let root = tempfile::tempdir().unwrap();
    let (store, mut state) = StateStore::open(root.path(), 18000, SESSION).unwrap();
    state.draft.replace(TEXT.into(), Some(discussion.clone()));
    state.draft.set_reply_to(Some(parent));
    let original = state.queue_submission(body.to_string()).unwrap();
    state.set_rejection(
        original.request_id,
        Some("Core 拒绝组合（HTTP 400）".into()),
    );
    store.save(1, &state).unwrap();
    drop(store);

    let (_, mut restored) = StateStore::open(root.path(), 18000, SESSION).unwrap();
    let pending = restored.pending_draft().unwrap();
    assert_eq!(pending.request_id, original.request_id);
    assert_eq!(pending.body, original.body);
    assert!(pending.message().watch_layer.is_some());
    assert!(pending.rejection.as_deref().unwrap().contains("HTTP 400"));
    assert_eq!(restored.pending.len(), 1);
    assert_eq!(restored.draft.text, TEXT);
    assert_eq!(restored.draft.reply_to, Some(parent));
    assert_eq!(restored.draft.discussion.as_ref(), Some(&discussion));
    assert!(
        restored
            .draft
            .replace("补充复核收盘价".into(), Some(discussion.clone()))
    );
    let (_, mut edited_body) = build_discussion_for_tests(parent, Some(DRAWING));
    edited_body["text"] = json!(restored.draft.text);
    let edited = restored.queue_submission(edited_body.to_string()).unwrap();
    assert_ne!(edited.request_id, original.request_id);
    assert_eq!(restored.pending[0].body, original.body);
    assert!(edited.message().watch_layer.is_none());
    assert_eq!(edited.message().reply_to, Some(parent));
    assert_eq!(edited.message().discussion.as_ref(), Some(&discussion));
    assert!(
        !restored
            .reconcile_receipt(original.request_id, false)
            .unwrap()
            .1
    );
    assert_eq!(restored.draft.reply_to, Some(parent));
    assert_eq!(restored.draft.discussion.as_ref(), Some(&discussion));
}

#[test]
fn only_a_visible_delivered_telegram_turn_offers_a_structured_quote() {
    for (origin, delivery, reply, allowed_question, allowed_reply) in [
        ("telegram", "sent", "原答", true, true),
        ("telegram", "pending", "原答", false, false),
        (
            "telegram",
            "sent",
            "当前无法查看这条回复。请重新查询。",
            true,
            false,
        ),
        ("http", "sent", "私有 HTTP 原答", false, false),
    ] {
        let message = Message::from_history(
            serde_json::from_value(json!({
                "session_ref": SESSION, "event_ref": PARENT, "seq": 1,
                "request_id": format!("tg-{PARENT}"), "origin": origin, "text": "原问",
                "result": {"state": "reply", "text": reply, "delivery": {"status": delivery}}
            }))
            .unwrap(),
            1,
        );
        assert_eq!(
            get_quote_text(&message, DialoguePart::Question).is_some(),
            allowed_question
        );
        assert_eq!(
            get_quote_text(&message, DialoguePart::Reply).is_some(),
            allowed_reply
        );
    }
}
