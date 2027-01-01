use super::*;
use hrafn_client::workspace::Item;

const START: i64 = 1_798_185_600_000;

fn line(price: &str) -> Annotation {
    Annotation::Horizontal {
        start_ms: START,
        price: price.parse().unwrap(),
    }
}

fn seed() -> (Runtime, Uuid, Uuid) {
    let mut runtime = Runtime::open(
        ":memory:",
        Scope {
            device: "desktop".into(),
            subject: "fixture".into(),
            session_ref: Uuid::new_v4(),
        },
    )
    .unwrap();
    let linked = Uuid::new_v4();
    let other = Uuid::new_v4();
    let submitted = Submitted {
        event_ref: Uuid::new_v4(),
        annotation_index: 1,
    };
    let item = |annotation_ref, cursor| Item {
        op_id: Uuid::new_v4(),
        annotation_ref,
        revision: cursor,
        cursor,
        deleted: false,
        value: Some(Value {
            instrument: Instrument::Eth,
            interval: "1h".into(),
            as_of_ms: START + 7_200_000,
            annotation: line("3470.5"),
            source: None,
            submitted: (annotation_ref == linked).then_some(submitted),
        }),
    };
    runtime.dispatch(Event::Authorized).unwrap();
    let get = runtime.dispatch(Event::Connect).unwrap().unwrap();
    let snapshot = json!({"cursor":7,"items":[item(other,6),item(linked,7)]});
    let delta = runtime
        .dispatch(get.response(200, snapshot.to_string().as_bytes()))
        .unwrap()
        .unwrap();
    let watch = runtime
        .dispatch(delta.response(200, br#"{"cursor":7,"changes":[],"has_more":false}"#))
        .unwrap()
        .unwrap();
    assert!(watch.path.ends_with(&format!(
        "/watches?event_ref={}&annotation_index=1",
        submitted.event_ref
    )));
    let body = json!({"watches":[{"name":"ETH","watch_ref":Uuid::new_v4(),"revision":2,"direction":"below","price":"3470.5","status":"active"}]});
    assert!(
        runtime
            .dispatch(watch.response(200, body.to_string().as_bytes()))
            .unwrap()
            .is_none()
    );
    (runtime, linked, other)
}

#[::core::prelude::v1::test]
fn recovered_receipt_matches_only_the_frozen_attachment() {
    let (runtime, linked, _) = seed();
    let mut current = runtime.view().visible[&linked].clone();
    let submitted = current.submitted.take().unwrap();
    let legacy: state::WorkspaceReceipt = serde_json::from_value(json!(submitted)).unwrap();
    assert!(!legacy.matches_drawing(&current));
    let frozen = state::WorkspaceReceipt {
        submitted,
        annotation: Some(current.annotation),
    };
    let reopened: state::WorkspaceReceipt = serde_json::from_value(json!(frozen)).unwrap();
    assert_eq!(reopened.submitted.annotation_index, 1);
    assert!(reopened.matches_drawing(&current));
    current.annotation = line("3460");
    assert!(!reopened.matches_drawing(&current));
}

#[::core::prelude::v1::test]
fn first_remote_line_without_an_agent_source_survives_refresh() {
    let (runtime, linked, other) = seed();
    let mut view = runtime.view();
    view.visible.remove(&other);
    let known = [linked].into_iter().collect();
    let key = ChartKey::new(Instrument::Eth, Interval::H1);
    let mut drawings = Drawings::default();
    let conversation = Conversation::default();
    assert!(project_drawings(
        &mut drawings,
        key,
        &view,
        &known,
        &conversation
    ));
    assert_eq!(drawings.drawing_id(0), Some(linked));
    assert_eq!(drawings.agent_source(0), None);
    assert!(drawings.attached.is_empty());
    view.visible.get_mut(&linked).unwrap().annotation = line("3450.5");
    assert!(project_drawings(
        &mut drawings,
        key,
        &view,
        &known,
        &conversation
    ));
    assert_eq!(drawings.marks, vec![line("3450.5")]);
    assert_eq!(drawings.drawing_id(0), Some(linked));
    assert!(!project_drawings(
        &mut drawings,
        key,
        &view,
        &known,
        &conversation
    ));
}

#[::core::prelude::v1::test]
fn projects_equal_lines_without_echo_and_only_edits_the_linked_id() {
    let (mut runtime, linked, other) = seed();
    let key = ChartKey::new(Instrument::Eth, Interval::H1);
    let mut d = Drawings::default();
    let view = runtime.view();
    let known = view.remote.keys().copied().collect();
    let conversation = Conversation::default();
    assert!(project_drawings(&mut d, key, &view, &known, &conversation));
    let before = marks(&d);
    assert_eq!(before.len(), 2);
    assert!(d.attached.is_empty());
    assert!(!project_drawings(&mut d, key, &view, &known, &conversation));
    assert!(completed_edits(&before, &marks(&d), &d, key, START, &view).is_empty());
    assert!(!view.watches.contains_key(&other));
    let index = d.drawing_index(linked).unwrap();
    assert!(d.replace(index, line("3460"), key.instrument));
    let edited = marks(&d);
    // A live refresh advances the page cutoff without changing the submitted discussion.
    let mut events = completed_edits(&before, &edited, &d, key, START + 9_491_000, &view);
    let Event::Put { value, .. } = &events[0] else {
        panic!("expected edit")
    };
    assert_eq!(value.annotation, line("3460"));
    assert_eq!(value.as_of_ms, START + 7_200_000);
    assert_eq!(events.len(), 1);
    let submit = runtime.dispatch(events.pop().unwrap()).unwrap().unwrap();
    assert!(submit.path.ends_with("/workspace/operations"));
    let payload: serde_json::Value = serde_json::from_str(submit.body.as_deref().unwrap()).unwrap();
    assert_eq!(payload["annotation_ref"], json!(linked));
    assert_eq!(payload["expected_revision"], 7);
    assert_eq!(payload["value"]["annotation"]["price"], "3460");
    assert_eq!(payload["value"]["as_of_ms"], START + 7_200_000);
    assert_eq!(
        payload["value"]["submitted"],
        json!(view.visible[&linked].submitted)
    );
    assert_eq!(payload["value"]["submitted"]["annotation_index"], 1);
    assert_eq!(
        runtime.view().watches[&linked][0].price.to_string(),
        "3470.5"
    );
    d.remove(index);
    let removed = marks(&d);
    let events = completed_edits(
        &edited,
        &removed,
        &d,
        key,
        START + 7_200_000,
        &runtime.view(),
    );
    assert!(
        matches!(events.as_slice(),[Event::Delete{annotation_ref,..}] if *annotation_ref==linked)
    );
    runtime.dispatch(events[0].clone()).unwrap();
    d.undo();
    let undo = completed_edits(
        &removed,
        &marks(&d),
        &d,
        key,
        START + 7_200_000,
        &runtime.view(),
    );
    assert!(matches!(undo.as_slice(),[Event::Put{annotation_ref,..}] if *annotation_ref==linked));
    assert_eq!(marks(&d), edited);
}

#[::core::prelude::v1::test]
fn two_chart_undos_keep_four_operations_but_consume_both_workspace_edits() {
    let (mut runtime, linked, other) = seed();
    let key = ChartKey::new(Instrument::Eth, Interval::H1);
    let mut chart = Chart::new(Vec::new(), START);
    chart.instrument = key.instrument;
    let view = runtime.view();
    let known = view.remote.keys().copied().collect();
    project_drawings(
        &mut chart.drawings,
        key,
        &view,
        &known,
        &Conversation::default(),
    );
    let mut previous = ChartBaseline::from_chart(&chart);
    let mut ids = std::collections::BTreeSet::new();
    for (id, price, depth) in [
        (linked, Some("3450.5"), 1),
        (other, Some("3480"), 2),
        (other, None, 1),
        (linked, None, 0),
    ] {
        if let Some(price) = price {
            let index = chart.drawings.drawing_index(id).unwrap();
            assert!(chart.drawings.replace(index, line(price), key.instrument));
        } else {
            chart.undo();
        }
        let current = ChartBaseline::from_chart(&chart);
        let mut edits = completed_edits(
            &previous.marks,
            &current.marks,
            &chart.drawings,
            key,
            START,
            &runtime.view(),
        );
        assert_eq!(edits.len(), 1);
        let edit = edits.pop().unwrap();
        if price.is_none() {
            // Identical coordinates reached by a fresh drag still constitute a new edit.
            let drag = ChartBaseline {
                marks: current.marks.clone(),
                undo_generation: previous.undo_generation,
            };
            assert!(matches!(
                previous.get_workspace_edit(&drag, &runtime, edit.clone()).1,
                Event::Put { .. }
            ));
            assert!(!runtime.matches_drawing_undo(
                if id == linked { other } else { linked },
                Some(line("3470.5"))
            ));
        }
        let (target, event) = previous.get_workspace_edit(&current, &runtime, edit);
        assert_eq!(target, id);
        assert_eq!(matches!(event, Event::Undo { .. }), price.is_none());
        runtime.dispatch(event).unwrap();
        let view = runtime.view();
        assert_eq!(view.undo_count, depth);
        assert_eq!(view.can_undo, depth != 0);
        assert_eq!(chart.can_undo(), depth != 0);
        let op = view.pending.last().unwrap();
        assert!(ids.insert(op.op_id));
        assert_eq!(op.annotation_ref, id);
        assert_eq!(op.value.as_ref().unwrap().submitted.is_some(), id == linked);
        assert_eq!(view.visible[&id].annotation, current.marks[&id]);
        previous = current;
    }
    assert_eq!(ids.len(), 4);
    assert_eq!(runtime.view().pending.len(), 4);
    assert!(matches!(
        runtime.dispatch(Event::Undo {
            op_id: Uuid::new_v4()
        }),
        Err(hrafn_client::workspace::Error::InvalidEdit)
    ));
    assert_eq!(runtime.view().pending.len(), 4);
}

#[::core::prelude::v1::test]
fn revoked_projection_drops_only_workspace_ids_and_ignores_late_delta() {
    let (mut runtime, linked, _) = seed();
    let key = ChartKey::new(Instrument::Eth, Interval::H1);
    let mut d = Drawings::default();
    d.add(line("3470.5"));
    let local = marks(&d);
    let conversation = Conversation::default();
    let known = runtime.view().remote.keys().copied().collect();
    assert!(project_drawings(
        &mut d,
        key,
        &runtime.view(),
        &known,
        &conversation
    ));
    let effect = runtime.dispatch(Event::Refresh).unwrap().unwrap();
    runtime.dispatch(Event::Revoked).unwrap();
    runtime
        .dispatch(effect.response(200, br#"{"cursor":7,"changes":[],"has_more":false}"#))
        .unwrap();
    assert!(project_drawings(
        &mut d,
        key,
        &runtime.view(),
        &known,
        &conversation
    ));
    assert_eq!(marks(&d), local);
    assert!(d.drawing_index(linked).is_none());
    assert!(runtime.view().watches.is_empty());
    assert!(!d.can_undo());
}
