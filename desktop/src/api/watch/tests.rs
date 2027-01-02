use super::*;
use serde_json::{Value, json};

fn page_for_tests(
    session: Uuid,
    watches: Vec<Value>,
    follow_up: Vec<Value>,
    cursor: Option<&str>,
) -> WatchPage {
    serde_json::from_value(json!({
        "kind": "session_history_page", "schema_version": 1, "session_ref": session,
        "watches": watches, "follow_up": follow_up, "next_cursor": cursor,
        "context": {"records": [{"kind": "receipt", "content": {"sample": {"status": "stale"}}}], "links": []},
        "events": [{"text": "Session command is not a follow-up"}],
    })).unwrap()
}

fn watch_for_tests(watch_ref: Uuid, revision: u64, status: &str) -> Value {
    json!({"watch_ref": watch_ref, "revision": revision, "kind": "observation",
        "status": status, "trigger": "price_cross", "detail": "缺少新鲜行情，条件未知", "capability_status": "degraded"})
}

fn follow_up_for_tests(
    input: Uuid,
    message: Uuid,
    watch: Uuid,
    seq: u64,
    queued: i64,
    text: &str,
) -> Value {
    json!({"input_ref": input, "message_ref": message, "seq": seq,
        "received_at_ms": seq, "queued_at_ms": queued, "semantic_status": "processed", "delivery": "sent", "text": text,
        "event": {"kind": "market_observation", "slot_ms": 1, "checks": [{"watch_ref": watch,
            "sample": {"status": "current", "observed_at_ms": 2}}]}})
}

#[test]
fn reads_late_follow_ups_from_a_fresh_cursor_chain_without_duplicating_identity() {
    let session = Uuid::new_v4();
    let watch = Uuid::new_v4();
    let late_input = Uuid::new_v4();
    let late = Uuid::new_v4();
    let first = Uuid::new_v4();
    let cursor = format!("opaque.{}", "A".repeat(43));
    let base = format!("/v1/sessions/{session}?limit=100");
    let original = follow_up_for_tests(Uuid::new_v4(), first, watch, 17, 20, "正文\n保留换行");
    let before = read_watch_snapshot(session, true, |_| {
        Ok(page_for_tests(
            session,
            vec![],
            vec![original.clone()],
            None,
        ))
    })
    .unwrap();
    assert_eq!(before.follow_ups.len(), 1);

    let read = || {
        let mut requests = vec![];
        let snapshot = read_watch_snapshot(session, true, |path| {
            requests.push(path.to_owned());
            if path == base {
                Ok(page_for_tests(
                    session,
                    vec![watch_for_tests(watch, 2, "active")],
                    vec![original.clone()],
                    Some(&cursor),
                ))
            } else {
                Ok(page_for_tests(
                    session,
                    vec![watch_for_tests(watch, 1, "pending")],
                    vec![
                        original.clone(),
                        follow_up_for_tests(late_input, late, watch, 4, 30, "正文\n保留换行"),
                    ],
                    None,
                ))
            }
        })
        .unwrap();
        assert_eq!(requests, [base.clone(), format!("{base}&cursor={cursor}")]);
        assert_eq!(snapshot.watches.len(), 1);
        assert_eq!(snapshot.watches[0].status, "active");
        assert_eq!(
            snapshot
                .follow_ups
                .iter()
                .map(|item| item.message_ref)
                .collect::<Vec<_>>(),
            [late, first]
        );
        assert_eq!(snapshot.follow_ups[0].input_ref, late_input);
        assert_eq!(snapshot.follow_ups[0].text, "正文\n保留换行");
    };
    read();
    read();
}

#[test]
fn collects_execution_notices_through_the_last_notice_page() {
    let session = Uuid::new_v4();
    let first = Uuid::new_v4();
    let later = Uuid::new_v4();
    let item = Uuid::new_v4();
    let cursor = format!("opaque.{}", "A".repeat(43));
    let unread_cursor = format!("next.{}", "B".repeat(43));
    let notice = |message_ref, kind, created_at_ms| {
        json!({"message_ref":message_ref, "item_ref":item, "attempt_ref":Uuid::new_v4(),
            "kind":kind, "created_at_ms":created_at_ms, "acceptance":"accepted",
            "order_status":"partially_filled", "filled_quantity":"0.00000000000000000031",
            "remaining_quantity":"1.20", "protection":"not_requested", "text":"核对结果"})
    };
    let mut reads = 0;
    let snapshot = read_watch_snapshot(session, true, |path| {
        reads += 1;
        match reads {
            1 => {
                let mut page = page_for_tests(session, vec![], vec![], Some(&cursor));
                page.execution_notifications = vec![notice(first, "order_update", 10)];
                Ok(page)
            }
            2 => {
                assert!(path.ends_with(&cursor));
                let mut page = page_for_tests(session, vec![], vec![], Some(&unread_cursor));
                page.execution_notifications = vec![
                    notice(first, "order_update", 10),
                    notice(later, "order_update", 20),
                    json!({"future_row_shape": true}),
                ];
                page.episodes.push(json!({"legacy_episode": true}));
                Ok(page)
            }
            _ => panic!("read past execution notifications"),
        }
    })
    .unwrap();
    assert_eq!(reads, 2);
    let rows = snapshot.execution_notifications;
    assert_eq!(
        rows.iter().map(|row| row.message_ref).collect::<Vec<_>>(),
        [later, first]
    );
    assert_eq!(rows[0].item_ref, item);
    assert_eq!(
        rows[0].filled_quantity.as_deref(),
        Some("0.00000000000000000031")
    );
    assert_eq!(rows[0].remaining_quantity.as_deref(), Some("1.20"));

    let background = read_watch_snapshot(session, false, |path| {
        assert!(!path.contains("cursor="));
        let mut page = page_for_tests(session, vec![], vec![], Some(&cursor));
        page.execution_notifications = vec![notice(first, "order_update", 10)];
        Ok(page)
    })
    .unwrap();
    assert!(background.execution_notifications.is_empty());
}

#[test]
fn only_published_market_follow_ups_supply_valid_chart_lines() {
    let session = Uuid::new_v4();
    let make = |seq, kind, delivery| {
        let mut reply = follow_up_for_tests(
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            seq,
            1,
            "收盘",
        );
        reply["event"]["kind"] = json!(kind);
        reply["delivery"] = json!(delivery);
        reply["chart_drawings"] = json!([{"bad":true}, {
            "drawing_ref":Uuid::new_v4(), "label":"成交收盘", "as_of_ms":1798249500000_i64,
            "instrument":"SOL", "interval":"15m", "revision":1, "removed":false,
            "annotation":{"kind":"horizontal_line", "start_ms":1798248600000_i64, "price":"61.421"}
        }]);
        reply
    };
    let snapshot = read_watch_snapshot(session, true, |_| {
        Ok(page_for_tests(
            session,
            vec![],
            vec![
                make(4, "market_observation", "sent"),
                make(3, "market_observation", "cancelled"),
                make(2, "discussion_timer", "sent"),
                make(1, "market_observation", "queued"),
            ],
            None,
        ))
    })
    .unwrap();
    assert_eq!(snapshot.follow_ups.len(), 4);
    assert_eq!(snapshot.follow_ups[0].chart_drawings.len(), 1);
    assert!(
        snapshot.follow_ups[1..]
            .iter()
            .all(|row| row.chart_drawings.is_empty())
    );
}

#[test]
fn silent_and_stale_observations_have_no_follow_up_body() {
    let session = Uuid::new_v4();
    let watch = Uuid::new_v4();
    let snapshot = read_watch_snapshot(session, true, |_| {
        Ok(page_for_tests(
            session,
            vec![watch_for_tests(watch, 2, "active")],
            vec![follow_up_for_tests(
                Uuid::new_v4(),
                Uuid::new_v4(),
                watch,
                1,
                1,
                "\n ",
            )],
            None,
        ))
    })
    .unwrap();
    assert!(snapshot.follow_ups.is_empty());
    assert_eq!(snapshot.watches[0].watch_ref, watch);
    assert_eq!(
        snapshot.watches[0].capability_status.as_deref(),
        Some("degraded")
    );
}

#[test]
fn rejects_cross_session_pages_and_repeated_or_unsafe_cursors() {
    let session = Uuid::new_v4();
    let other = Uuid::new_v4();
    let cursor = format!("opaque.{}", "A".repeat(43));
    let mut page_count = 0;
    let result = read_watch_snapshot(session, true, |_| {
        page_count += 1;
        let response_session = if page_count == 1 { session } else { other };
        Ok(page_for_tests(
            response_session,
            vec![],
            vec![],
            Some(&cursor),
        ))
    });
    assert!(result.is_err());
    assert_eq!(page_count, 2);
    let mut page_count = 0;
    let result = read_watch_snapshot(session, true, |_| {
        page_count += 1;
        Ok(page_for_tests(session, vec![], vec![], Some(&cursor)))
    });
    assert!(result.is_err());
    assert_eq!(page_count, 2);
    assert!(!is_cursor(&format!("query&limit=1.{}", "A".repeat(43))));
}
