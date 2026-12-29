use super::{WorkspaceAction, WorkspaceAuthority, WorkspaceIndicator, WorkspaceTab};
use crate::api::{Interval, MessageResult, MessageState, Receipt, ResultRead};
use serde_json::json;
use uuid::Uuid;

const SESSION: Uuid = Uuid::from_u128(1);
const REQUEST: Uuid = Uuid::from_u128(2);
const EVENT: Uuid = Uuid::from_u128(3);
const ACTION: WorkspaceAction = WorkspaceAction::SetChartInterval {
    interval: Interval::H4,
};

fn build_receipt_for_tests(event: Uuid, epoch: serde_json::Value) -> Receipt {
    serde_json::from_value(json!({
        "schema_version": 1, "kind": "accepted", "scope_ref": SESSION,
        "seq": 1, "event_ref": event, "workspace_epoch": epoch,
    }))
    .unwrap()
}

fn build_result_for_tests(
    event: Uuid,
    epoch: serde_json::Value,
    action: serde_json::Value,
) -> MessageResult {
    serde_json::from_value(json!({
        "schema_version": 1, "kind": "result", "event_ref": event, "state": "reply", "text": "回答",
        "progress": {"stage": "completed", "tools": [], "preview": null},
        "workspace_epoch": epoch, "workspace_action": action,
    }))
    .unwrap()
}

fn build_interval_result_for_tests(event: Uuid, epoch: &str) -> ResultRead {
    ResultRead::Found(Box::new(build_result_for_tests(
        event,
        json!(epoch),
        json!({"kind":"set_chart_interval", "interval":"4h"}),
    )))
}

fn bind_workspace_for_tests(authority: &mut WorkspaceAuthority, request: Uuid, event: Uuid) {
    let mut receipt = build_receipt_for_tests(event, json!("current epoch"));
    authority.bind_receipt_if_current(SESSION, request, &mut receipt);
    assert!(receipt.workspace_epoch.is_none());
}

#[test]
fn only_the_new_request_accepts_the_matching_completed_progress_reply_once() {
    let mut authority = WorkspaceAuthority::default();
    let request = REQUEST.to_string();
    let result = build_interval_result_for_tests(EVENT, "current epoch");
    assert!(
        authority
            .claim_action_if_current(SESSION, &request, EVENT, &result)
            .is_none()
    );
    authority.start_submission(SESSION, REQUEST);
    assert!(authority.get_result_target(SESSION).is_none());
    assert!(
        authority
            .claim_action_if_current(SESSION, &request, EVENT, &result)
            .is_none()
    );
    bind_workspace_for_tests(&mut authority, REQUEST, EVENT);
    assert_eq!(
        authority.get_result_target(SESSION),
        Some((request.clone(), EVENT))
    );
    assert!(authority.get_result_target(EVENT).is_none());

    for (session, request, event) in [
        (EVENT, request.clone(), EVENT),
        (SESSION, EVENT.to_string(), EVENT),
        (SESSION, request.clone(), SESSION),
    ] {
        assert!(
            authority
                .claim_action_if_current(session, &request, event, &result)
                .is_none()
        );
    }
    let old_result = build_interval_result_for_tests(SESSION, "current epoch");
    assert!(
        authority
            .claim_action_if_current(SESSION, &request, EVENT, &old_result)
            .is_none()
    );
    assert!(authority.get_result_target(SESSION).is_none());
    authority.start_submission(SESSION, REQUEST);
    bind_workspace_for_tests(&mut authority, REQUEST, EVENT);
    let (binding, action) = authority
        .claim_action_if_current(SESSION, &request, EVENT, &result)
        .unwrap();
    assert_eq!(action, ACTION);
    assert!(
        authority
            .claim_action_if_current(SESSION, &request, EVENT, &result)
            .is_none()
    );
    assert!(authority.consume_action_if_current(&binding));
    assert!(!authority.consume_action_if_current(&binding));
    bind_workspace_for_tests(&mut authority, REQUEST, EVENT);
    assert!(authority.get_result_target(SESSION).is_none());
}

#[test]
fn take_over_and_a_new_input_independently_invalidate_a_late_market_commit() {
    for new_input in [false, true] {
        let mut authority = WorkspaceAuthority::default();
        authority.start_submission(SESSION, REQUEST);
        bind_workspace_for_tests(&mut authority, REQUEST, EVENT);
        let result = build_interval_result_for_tests(EVENT, "current epoch");
        let (binding, _) = authority
            .claim_action_if_current(SESSION, &REQUEST.to_string(), EVENT, &result)
            .unwrap();
        if new_input {
            authority.start_submission(SESSION, EVENT);
            bind_workspace_for_tests(&mut authority, EVENT, REQUEST);
        } else {
            assert!(authority.revoke());
        }
        assert!(!authority.consume_action_if_current(&binding));
        assert!(authority.get_result_target(SESSION).is_some() == new_input);
    }
}

#[test]
fn a_nonmatching_or_revoked_epoch_cannot_be_replaced_by_an_old_result() {
    let mut authority = WorkspaceAuthority::default();
    let request = REQUEST.to_string();
    authority.start_submission(SESSION, REQUEST);
    bind_workspace_for_tests(&mut authority, REQUEST, EVENT);
    let stale = build_interval_result_for_tests(EVENT, "old epoch");
    assert!(
        authority
            .claim_action_if_current(SESSION, &request, EVENT, &stale)
            .is_none()
    );
    let matching = build_interval_result_for_tests(EVENT, "current epoch");
    assert!(
        authority
            .claim_action_if_current(SESSION, &request, EVENT, &matching)
            .is_none()
    );

    authority.start_submission(SESSION, REQUEST);
    assert!(authority.revoke());
    bind_workspace_for_tests(&mut authority, REQUEST, EVENT);
    assert!(
        authority
            .claim_action_if_current(SESSION, &request, EVENT, &matching)
            .is_none()
    );
}

#[test]
fn record_actions_require_current_authority_before_and_after_reading() {
    for wire in [
        json!({"kind":"open_watch","watch_ref":EVENT,"expected_revision":2}),
        json!({"kind":"open_plan","view_ref":EVENT}),
        json!({"kind":"open_decision_review","episode_ref":EVENT,"as_of_ms":45}),
    ] {
        let mut forged = wire.clone();
        forged["session_ref"] = json!(REQUEST);
        assert!(
            build_result_for_tests(EVENT, json!("current epoch"), forged)
                .workspace_action
                .is_none()
        );
        for scenario in ["current", "expired", "takeover", "new_request"] {
            let mut authority = WorkspaceAuthority::default();
            authority.start_submission(SESSION, REQUEST);
            bind_workspace_for_tests(&mut authority, REQUEST, EVENT);
            let epoch = if scenario == "expired" {
                "previous"
            } else {
                "current epoch"
            };
            let read = ResultRead::Found(Box::new(build_result_for_tests(
                EVENT,
                json!(epoch),
                wire.clone(),
            )));
            let request = REQUEST.to_string();
            assert!(
                authority
                    .claim_action_if_current(EVENT, &request, EVENT, &read)
                    .is_none()
            );
            let claim = authority.claim_action_if_current(SESSION, &request, EVENT, &read);
            if scenario == "expired" {
                assert!(claim.is_none());
                continue;
            }
            let (binding, _) = claim.unwrap();
            match scenario {
                "takeover" => assert!(authority.revoke()),
                "new_request" => authority.start_submission(SESSION, EVENT),
                _ => {}
            }
            assert_eq!(
                authority.consume_action_if_current(&binding),
                scenario == "current"
            );
            assert!(!authority.consume_action_if_current(&binding));
        }
    }
}

#[test]
fn research_actions_require_bound_receipts_and_lose_authority_during_refresh() {
    let source = Uuid::from_u128(4);
    let call = Uuid::from_u128(5);
    let request = REQUEST.to_string();
    for kind in ["open_research_report", "open_browser_page"] {
        let wire = json!({"kind":kind,"source_input_ref":source,"seq":7,"tool_call_ref":call});
        let read = ResultRead::Found(Box::new(build_result_for_tests(
            EVENT,
            json!("current epoch"),
            wire.clone(),
        )));
        for invalid in [
            json!({"kind":kind,"source_input_ref":source,"url":"https://example.org"}),
            json!({"kind":kind,"source_input_ref":source,"seq":0,"tool_call_ref":call}),
            json!({"kind":kind,"source_input_ref":source,"seq":7,"tool_call_ref":call,"url":"https://example.org"}),
        ] {
            assert!(
                build_result_for_tests(EVENT, json!("current epoch"), invalid)
                    .workspace_action
                    .is_none()
            );
        }
        for scenario in ["current", "takeover", "new_request"] {
            let mut authority = WorkspaceAuthority::default();
            authority.start_submission(SESSION, REQUEST);
            bind_workspace_for_tests(&mut authority, REQUEST, EVENT);
            assert!(
                authority
                    .claim_action_if_current(source, &request, EVENT, &read)
                    .is_none()
            );
            let (binding, action) = authority
                .claim_action_if_current(SESSION, &request, EVENT, &read)
                .unwrap();
            let target = match action {
                WorkspaceAction::OpenResearchReport(target) if kind == "open_research_report" => {
                    target
                }
                WorkspaceAction::OpenBrowserPage(target) if kind == "open_browser_page" => target,
                _ => panic!("wrong destination"),
            };
            assert_eq!(
                (target.source_input_ref, target.seq, target.tool_call_ref),
                (source, 7, call)
            );
            match scenario {
                "takeover" => assert!(authority.revoke()),
                "new_request" => authority.start_submission(SESSION, source),
                _ => {}
            }
            assert_eq!(
                authority.consume_action_if_current(&binding),
                scenario == "current"
            );
            assert!(!authority.consume_action_if_current(&binding));
            assert!(
                authority
                    .claim_action_if_current(SESSION, &request, EVENT, &read)
                    .is_none()
            );
        }
    }
}

#[test]
fn valid_workspace_actions_parse_and_malformed_extensions_leave_the_reply_visible() {
    let epoch = json!("current epoch");
    for (wire, expected) in [
        (
            json!({"kind":"set_chart_instrument", "instrument":"ETH"}),
            WorkspaceAction::SetChartInstrument {
                instrument: crate::annotation::Instrument::Eth,
            },
        ),
        (
            json!({"kind":"open_workspace", "tab":"side_chat"}),
            WorkspaceAction::OpenWorkspace {
                tab: WorkspaceTab::SideChat,
            },
        ),
        (
            json!({"kind":"set_chart_viewport", "start_ms":10, "end_ms":20}),
            WorkspaceAction::SetChartViewport {
                start_ms: 10,
                end_ms: 20,
            },
        ),
        (
            json!({"kind":"set_indicator", "indicator":"volume", "enabled":false}),
            WorkspaceAction::SetIndicator {
                indicator: WorkspaceIndicator::Volume,
                enabled: false,
            },
        ),
    ] {
        assert_eq!(
            build_result_for_tests(EVENT, epoch.clone(), wire).workspace_action,
            Some(expected)
        );
    }
    for action in [
        json!({"kind":"open_workspace", "tab":"orders"}),
        json!({"kind":"set_chart_instrument", "instrument":"XYZ"}),
        json!({"kind":"set_chart_interval", "interval":"1m"}),
        json!({"kind":"set_chart_viewport", "start_ms":20, "end_ms":10}),
        json!({"kind":"set_chart_viewport", "start_ms":10, "end_ms":i64::MAX}),
        json!({"kind":"set_indicator", "indicator":"ema", "enabled":"true"}),
        json!({"kind":"unknown"}),
    ] {
        let result = build_result_for_tests(EVENT, json!(42), action);
        assert_eq!(result.workspace_action, None);
        assert_eq!(result.workspace_epoch, None);
        assert!(matches!(result.state, MessageState::Reply { text, .. } if text == "回答"));
    }
}
