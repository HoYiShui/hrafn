use super::*;

#[::core::prelude::v1::test]
fn late_start_cannot_replace_another_study_and_reopening_reads_the_original_run() {
    let session = Uuid::new_v4();
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    let run = Uuid::new_v4();
    let other = Uuid::new_v4();
    let path = move |task| format!("/v1/sessions/{session}/studies/{task}/analysis");
    let mut started = None;
    let requests =
        Desktop::run_resource_scenario_for_tests(
            &[(session, "")],
            false,
            move |route, body| {
                let analysis = if route == format!("POST {}", path(a)) {
                    started = Some(body["run_ref"].clone());
                    json!({"run_ref":body["run_ref"],"revision":1,"question":"A","status":"queued"})
                } else if route == format!("GET {}?revision=1", path(a)) {
                    match &started {
                        None => Value::Null,
                        Some(id) => json!({"run_ref":id,"revision":1,"question":"A",
                        "status":"completed","result":{"answer":"A 完成"}}),
                    }
                } else if route == format!("GET {}?revision=1", path(b)) {
                    json!({"run_ref":other,"revision":1,"question":"B",
                    "status":"completed","result":{"answer":"B 完成"}})
                } else {
                    return (400, json!({}));
                };
                (200, json!({"analysis":analysis}))
            },
            |view| {
                view.update(|app, window, cx| {
                    for task in [a, b] {
                        app.sessions[0].studies.items.push(serde_json::from_value(json!({
                        "task_ref":task,"revision":1,"status":"completed","instruments":["BTC"],
                        "interval":"1h","start_ms":1,"end_ms":2,"lookback_days":1,
                        "include_volume":false,"completed_pages":1,"total_pages":1,
                        "summary":"完成","created_at_ms":1,"updated_at_ms":2
                    })).unwrap());
                    }
                    app.open_study_analysis(0, a, 1, window, cx);
                });
                view.update(|app, window, cx| {
                    let panel = app.sessions[0].studies.analysis.as_ref().unwrap();
                    assert!(panel.loaded && panel.run.is_none());
                    app.request_study_analysis(
                        0,
                        Some(Command::Start {
                            run_ref: run,
                            question: "A".into(),
                            expected_run_ref: None,
                        }),
                        cx,
                    );
                    assert!(app.sessions[0].studies.analysis.as_ref().unwrap().writing);
                    // GPUI cannot apply A's completion until this update yields with B open.
                    app.close_study_analysis(window, cx);
                    assert!(!app.sessions[0].studies.analysis_open());
                    app.open_study_analysis(0, b, 1, window, cx);
                    let panel = app.sessions[0].studies.analysis.as_ref().unwrap();
                    assert_eq!(panel.task, b);
                    assert!(panel.request.is_some() && !panel.loaded);
                });
                for (task, expected, answer) in [(b, other, "B 完成"), (a, run, "A 完成")] {
                    view.update(|app, window, cx| {
                        let panel = app.sessions[0].studies.analysis.as_ref().unwrap();
                        assert_eq!(panel.task, task);
                        assert!(panel.loaded && !panel.writing && panel.request.is_none());
                        let result = panel.run.as_ref().unwrap();
                        assert_eq!(result.run_ref, expected);
                        assert_eq!(result.status, Phase::Completed);
                        assert_eq!(result.result.as_ref().unwrap()["answer"], answer);
                        if task == b {
                            app.close_study_analysis(window, cx);
                            app.open_study_analysis(0, a, 1, window, cx);
                            app.poll_study_analysis(0, cx);
                        }
                    });
                }
            },
        );
    assert_eq!(requests.len(), 4);
    assert_eq!(requests[0].0, format!("GET {}?revision=1", path(a)));
    assert_eq!(requests[3].0, requests[0].0);
    assert!(requests[1..3].contains(&(format!("GET {}?revision=1", path(b)), Value::Null)));
    assert!(requests[1..3].contains(&(
        format!("POST {}", path(a)),
        json!({
            "action":"start","revision":1,"run_ref":run,"question":"A","expected_run_ref":null
        })
    )));
}
