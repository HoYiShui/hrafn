use super::*;

#[::core::prelude::v1::test]
fn in_flight_directory_cannot_swallow_a_main_refresh() {
    let old = Uuid::new_v4();
    let new = Uuid::new_v4();
    let mut count = 0;
    let requests = Desktop::run_resource_scenario_for_tests(
        &[(old, "旧稿"), (new, "新稿")],
        true,
        move |route, _| match route {
            "GET /v1/sessions?navigation=1" => {
                count += 1;
                let (main, archive) = if count == 1 { (old, new) } else { (new, old) };
                (
                    200,
                    json!({"schema_version":1,"sessions":[],"personal":{"session_ref":main,"name":"主会话"},
                    "personal_archives":[{"session_ref":archive,"name":"旧会话"}]}),
                )
            }
            path if path.starts_with("GET /v1/personal/messages?") => (
                200,
                json!({
                    "schema_version":1,"session_ref":new,"name":"主会话","messages":[]
                }),
            ),
            _ => (400, json!({})),
        },
        |view| {
            view.update(|app, window, cx| {
                app.refresh_navigation_sessions(window, cx);
                assert!(app.discovery_loading);
                app.refresh_main_session(window, cx);
            });
            view.update(|app, _, cx| {
                assert_eq!(app.personal, Some(1));
                assert_eq!(app.current, 1);
                app.flush_drafts(cx);
            });
        },
    );
    assert_eq!(
        requests
            .iter()
            .filter(|(route, _)| route == "GET /v1/sessions?navigation=1")
            .count(),
        2
    );
    assert!(requests.iter().all(|(route, _)| route.starts_with("GET ")));
}

#[::core::prelude::v1::test]
fn archive_conflict_refreshes_main_without_moving_the_old_draft() {
    let old = Uuid::new_v4();
    let new = Uuid::new_v4();
    let requests = Desktop::run_resource_scenario_for_tests(
        &[(old, "旧会话未发"), (new, "新会话未发")],
        true,
        move |route, _| match route {
            "POST /v1/personal/main" => (409, json!({})),
            "GET /v1/sessions?navigation=1" => (
                200,
                json!({
                    "schema_version":1, "sessions":[], "personal":{"session_ref":new,"name":"主会话"},
                    "personal_archives":[{"session_ref":old,"name":"旧会话"}]
                }),
            ),
            path if path.starts_with("GET /v1/personal/messages?") => (
                200,
                json!({
                    "schema_version":1,"session_ref":new,"name":"主会话","messages":[]
                }),
            ),
            _ => (400, json!({})),
        },
        |view| {
            view.update(|app, window, cx| {
                let change = app.get_personal_main_change(0).unwrap().1;
                assert_eq!(change.archive, old);
                assert!(app.change_personal_main(0, change, window, cx));
                assert!(!app.change_personal_main(0, change, window, cx));
            });
            view.update(|app, window, cx| {
                assert!(
                    app.navigation
                        .personal_change_error
                        .as_deref()
                        .unwrap()
                        .contains("另一端")
                );
                assert_eq!(app.personal, Some(1));
                assert_eq!(app.current, 1);
                assert!(app.is_shared_personal_archive(0));
                assert!(!app.change_personal_main(
                    0,
                    PersonalMainChange {
                        archive: old,
                        restore: None
                    },
                    window,
                    cx
                ));
                app.flush_drafts(cx);
                for (session, (id, text)) in app
                    .sessions
                    .iter()
                    .zip([(old, "旧会话未发"), (new, "新会话未发")])
                {
                    assert_eq!(session.remote.as_ref().unwrap().1, id);
                    assert_eq!(session.field.read(cx).committed(), text);
                    assert_eq!(session.continuity.draft().unwrap().data.draft.text, text);
                }
            });
        },
    );
    let requests: Vec<_> = requests
        .into_iter()
        .filter(|(route, _)| route != "GET /v1/personal/today")
        .collect();
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[0],
        ("POST /v1/personal/main".into(), json!({"archive":old}))
    );
    assert_eq!(requests[1].0, "GET /v1/sessions?navigation=1");
    assert!(requests[2].0.starts_with("GET /v1/personal/messages?"));
    assert!(requests[2].0.ends_with(&format!("&conversation={new}")));
}
