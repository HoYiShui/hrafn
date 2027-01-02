use super::*;

#[::core::prelude::v1::test]
fn stale_skill_save_keeps_local_input_and_reads_current_once() {
    let session = Uuid::new_v4();
    let event = Uuid::new_v4();
    let draft = json!({"action":"save", "skill":"trend", "expected_version":2,
        "summary":"本地摘要", "instructions":"本地编辑\n第二步"});
    let text = format!("```json\n{draft}\n```");
    let reply = json!({"schema_version":1,"kind":"result","event_ref":event,
        "state":"reply","text":text,"delivery":{"status":"sent"}});
    let requests = Desktop::run_resource_scenario_for_tests(
        &[(session, "")],
        false,
        move |route, _| match route {
            "POST /v1/research-skills" => (409, json!({"error":{"code":"REVISION_CONFLICT"}})),
            "GET /v1/research-skills?skill=trend" => (
                200,
                json!({
                "schema_version":1,"research_tool":"load_skill","skill":"trend",
                "version":3,"instructions":"另一端已保存"}),
            ),
            _ => (200, reply.clone()),
        },
        |view| {
            let id = view.update(|app, window, cx| {
                let wire = serde_json::from_value(json!({
                    "session_ref":session, "event_ref":event, "seq":1, "origin":"http",
                    "request_id":"skill-source", "text":"整理方法",
                    "result":{"state":"reply", "text":text, "delivery":{"status":"sent"}}
                }))
                .unwrap();
                app.sessions[0]
                    .conversation
                    .merge(Message::from_history(wire, 1));
                app.open_research_skill_preview(0, event, window, cx);
                let id = app.research_skill.as_ref().unwrap().id;
                app.apply_research_skill(id, cx);
                app.apply_research_skill(id, cx);
                id
            });
            view.update(|app, _, cx| {
                app.apply_research_skill(id, cx);
                let panel = app.research_skill_panel(id).unwrap();
                assert_eq!(serde_json::to_value(&panel.draft).unwrap(), draft);
                let State::Conflict(Ok(Some(current))) = &panel.state else {
                    panic!("expected the current skill after a version conflict");
                };
                assert_eq!(current.version, 3);
                assert_eq!(current.instructions, "另一端已保存");
            });
        },
    );
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[0].0,
        format!("GET /v1/results/skill-source?scope=session:{session}")
    );
    assert_eq!(requests[1], ("POST /v1/research-skills".into(), draft));
    assert_eq!(requests[2].0, "GET /v1/research-skills?skill=trend");
}
