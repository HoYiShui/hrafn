use super::*;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::mpsc,
    thread,
    time::Duration,
};

struct Request {
    line: String,
    key: Option<String>,
    body: Value,
}

// None closes the connection after reading the request, before any response bytes.
fn serve_for_tests(responses: Vec<Option<Value>>) -> (Client, mpsc::Receiver<Request>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let client = Client::order_client_for_tests(listener.local_addr().unwrap().port());
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for response in responses {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let mut key = None;
            let mut length = 0;
            for header in reader.by_ref().lines() {
                let header = header.unwrap();
                if header.is_empty() {
                    break;
                }
                let (name, value) = header.split_once(':').unwrap();
                if name.eq_ignore_ascii_case("Idempotency-Key") {
                    key = Some(value.trim().to_owned());
                } else if name.eq_ignore_ascii_case("Content-Length") {
                    length = value.trim().parse().unwrap();
                }
            }
            let mut bytes = vec![0; length];
            reader.read_exact(&mut bytes).unwrap();
            tx.send(Request {
                line: line.trim_end().to_owned(),
                key,
                body: if bytes.is_empty() {
                    Value::Null
                } else {
                    serde_json::from_slice(&bytes).unwrap()
                },
            })
            .unwrap();
            if let Some(response) = response {
                let body = response.to_string();
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        }
    });
    (client, rx)
}

struct Display {
    session: Uuid,
    proposal: Uuid,
    view: Uuid,
    item: Uuid,
}

impl Display {
    fn new() -> Self {
        Self {
            session: Uuid::new_v4(),
            proposal: Uuid::new_v4(),
            view: Uuid::new_v4(),
            item: Uuid::new_v4(),
        }
    }

    fn snapshot(&self, status: &str) -> Value {
        json!({"proposal_ref":self.proposal, "view_ref":self.view, "revision":1,
            "current":true, "text":"模拟订单", "items":[{"item_ref":self.item,
            "kind":"order", "status":status, "intent":{"action":"place", "market":"BTC",
            "side":"buy", "position_effect":"increase"}}]})
    }

    fn read(&self, client: &Client) -> View {
        client
            .get_order_proposal_view(self.session, self.view)
            .unwrap()
    }

    fn assert_reads(&self, requests: &[Request]) {
        for request in requests {
            assert_eq!(
                request.line,
                format!(
                    "GET /v1/sessions/{}/views/{} HTTP/1.1",
                    self.session, self.view
                )
            );
            assert!(request.key.is_none() && request.body.is_null());
        }
    }
}

#[::core::prelude::v1::test]
fn refuses_retained_item_from_replaced_display() {
    check_confirmation_for_tests(true);
}

#[::core::prelude::v1::test]
fn approved_selection_survives_disconnected_refresh_without_resubmission() {
    check_confirmation_for_tests(false);
}

fn check_confirmation_for_tests(replaced: bool) {
    let d = Display::new();
    let mut initial = d.snapshot("proposed");
    initial["actionable_item_refs"] = json!([d.item]);
    let decision = Uuid::new_v4();
    let mut latest = d.snapshot(if replaced { "proposed" } else { "approved" });
    latest["current"] = json!(!replaced);
    let receipt = if replaced {
        json!({"session_ref":d.session, "decision_ref":decision, "state":"refused",
            "reason":"stale_view", "text":"原展示已替换，请从当前展示重新选择。"})
    } else {
        json!({"session_ref":d.session, "decision_ref":decision, "state":"approved",
            "proposal_ref":d.proposal, "view_ref":d.view, "item_refs":[d.item],
            "text":"已批准所选项并登记待办，尚未发送订单。"})
    };
    let mut responses = vec![Some(initial), Some(receipt)];
    if !replaced {
        responses.push(None);
    }
    responses.push(Some(latest));
    let (client, requests) = serve_for_tests(responses);
    let view = d.read(&client);
    assert!(view.can_select(&view.items[0], Decision::Approve));
    let selection = Selection {
        item: d.item,
        ordinal: 1,
        decision: Decision::Approve,
        request: Uuid::new_v4(),
        withdrawal: false,
    };
    let mut panel = Panel {
        id: Uuid::new_v4(),
        index: 0,
        session: d.session,
        event: Uuid::new_v4(),
        access: 0,
        view_ref: d.view,
        view: Some(Ok(view)),
        selection: Some(selection),
        busy: true,
        receipt: None,
        receipts_open: false,
    };
    let result = selection.submit(&client, d.session, d.proposal, d.view);
    panel.apply_confirmation(selection, result);
    assert!(!panel.busy && panel.selection.is_none() && !panel.needs_receipt_retry());
    let (_, Ok(saved)) = panel.receipt.as_ref().unwrap() else {
        panic!("missing receipt")
    };
    assert_eq!(saved.decision_ref, Some(decision));
    if replaced {
        assert_eq!(saved.state, "refused");
        assert!(saved.text.contains("替换"));
    } else {
        assert_eq!(saved.state, "approved");
        assert!(matches!(panel.view, Some(Err(_))));
        panel.view = Some(client.get_order_proposal_view(panel.session, panel.view_ref));
    }
    let view = panel.view.unwrap().unwrap();
    assert_eq!(view.current, !replaced);
    assert!(!view.can_select(view.item(d.item).unwrap(), Decision::Approve));
    let requests: Vec<_> = requests.try_iter().collect();
    assert_eq!(requests.len(), if replaced { 3 } else { 4 });
    d.assert_reads(&requests[..1]);
    d.assert_reads(&requests[2..]);
    let post = &requests[1];
    assert_eq!(
        post.line,
        format!("POST /v1/sessions/{} HTTP/1.1", d.session)
    );
    assert_eq!(post.key, Some(selection.request.to_string()));
    assert_eq!(
        post.body,
        json!({"kind":"record_order_confirmation", "args":{
        "view_ref":d.view, "item_refs":[d.item], "decision":"approve"}})
    );
}

#[::core::prelude::v1::test]
fn reads_original_testnet_execution_as_unknown_then_partial_without_writes() {
    let d = Display::new();
    let attempt = Uuid::new_v4();
    let mut unknown = d.snapshot("executing");
    unknown["items"][0]["execution"] = json!({"network":"TESTNET", "attempt_ref":attempt,
        "state":"unknown", "orders":[{"role":"parent", "status":"unknown"}]});
    let mut partial = d.snapshot("completed");
    partial["items"][0]["execution"] = json!({"network":"TESTNET", "attempt_ref":attempt,
        "state":"succeeded", "history_complete":false, "orders":[
            {"role":"parent", "status":"partially_filled", "verified_fill_quantity":"0.0003"},
            {"role":"take_profit", "status":"open", "verified_fill_quantity":"0"}]});
    let mut conflict = partial.clone();
    conflict["items"][0]["execution"]["state"] = json!("conflict");
    let (client, requests) = serve_for_tests(vec![Some(unknown), Some(partial), Some(conflict)]);
    for expected in [
        "结果未知 · 待核对",
        "部分成交 · 已核实成交 0.0003",
        "结果未知 · 待核对 · 已核实成交 0.0003",
    ] {
        let view = d.read(&client);
        let item = view.item(d.item).unwrap();
        assert_eq!(item_status(&view, item), expected);
        assert!(!view.can_select(item, Decision::Approve));
    }
    let requests: Vec<_> = requests.try_iter().collect();
    assert_eq!(requests.len(), 3);
    d.assert_reads(&requests);
}

#[::core::prelude::v1::test]
fn distinguishes_completed_task_and_uncertain_cancel_from_filled_parent() {
    let d = Display::new();
    let mut snapshot = d.snapshot("completed");
    let label = |snapshot: &Value| {
        let view: View = serde_json::from_value(snapshot.clone()).unwrap();
        item_status(&view, view.item(d.item).unwrap())
    };
    assert_eq!(label(&snapshot), "待办已完成 · 订单状态见执行通知");
    snapshot["items"][0]["execution"] = json!({"network":"TESTNET", "attempt_ref":Uuid::new_v4(),
        "state":"succeeded", "orders":[{"role":"parent", "status":"filled", "verified_fill_quantity":"0.001"}]});
    assert_eq!(label(&snapshot), "全部成交 · 已核实成交 0.001");
    snapshot["items"][0]["intent"] = json!({"action":"cancel", "order_ref":Uuid::new_v4()});
    snapshot["items"][0]["status"] = json!("executing");
    snapshot["items"][0]["execution"] = json!({"network":"TESTNET", "attempt_ref":Uuid::new_v4(),
        "state":"unknown", "orders":[{"role":"parent", "status":"cancelled"}]});
    assert_eq!(label(&snapshot), "结果未知 · 待核对");
}
