use hrafn_client::bridge::Client;
use serde_json::{Value, json};
use std::path::PathBuf;
use uuid::Uuid;

const SESSION: &str = "a8ef8bb0-aac6-4962-bd2c-4ed5efccfcd3";
const EVENT: &str = "475bf27c-046a-4514-af61-55fdf282863c";
const LINE: &str = "80358a3a-8cf0-4c24-92d4-ac2d8c2ad696";

struct File(PathBuf);

impl File {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("ordinary-{}.sqlite", Uuid::new_v4())))
    }

    fn open_local(&self, client: &mut Client) -> Value {
        let result = offline(
            client,
            json!({"type":"workspace_open_local","path":self.0,
            "device":"phone","subject":"operator"}),
        );
        assert_eq!(result["view"]["access"], "authorized");
        result
    }

    fn open_session(&self) -> Client {
        let mut client = Client::default();
        offline(
            &mut client,
            json!({"type":"workspace_open","path":self.0,
            "scope":{"device":"phone","subject":"operator","session_ref":SESSION}}),
        );
        let result = offline(
            &mut client,
            json!({"type":"workspace","event":"authorized"}),
        );
        assert_eq!(result["view"]["access"], "authorized");
        client
    }
}

impl Drop for File {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[track_caller]
fn send(client: &mut Client, input: Value) -> Value {
    let result = client.event(&serde_json::to_vec(&input).unwrap()).unwrap();
    assert!(result["error"].is_null(), "{result}");
    result
}

#[track_caller]
fn offline(client: &mut Client, input: Value) -> Value {
    let result = send(client, input);
    assert!(result["effect"].is_null(), "{result}");
    result
}

#[track_caller]
fn assert_rejected(client: &mut Client, input: Value) {
    if let Ok(result) = client.event(&serde_json::to_vec(&input).unwrap()) {
        assert!(
            result["error"].as_str().is_some_and(|s| !s.is_empty()),
            "{result}"
        );
        assert!(result["effect"].is_null());
    }
}

fn load_chart(client: &mut Client) -> Value {
    let page: Value =
        serde_json::from_str(include_str!("../examples/fixtures/eth-1h.json")).unwrap();
    let candles = offline(
        client,
        json!({"type":"candles","page":page,"width":360,
        "height":400,"scale":3,"generation":1}),
    );
    offline(
        client,
        json!({"type":"layout","width":360,"height":400,"low":"3400","high":"3500",
        "start_ms":candles["layout"]["start_ms"],"end_ms":candles["layout"]["end_ms"]}),
    )
}

fn drag_line(client: &mut Client, frame: &Value) -> Value {
    offline(
        client,
        json!({"type":"begin_drag","frame":frame,"x":180,"y":118,"tolerance":12}),
    );
    let preview = offline(client, json!({"type":"drag","x":180,"y":198}));
    assert_eq!(preview["edited"], false);
    let saved = offline(client, json!({"type":"end_drag","op_id":Uuid::new_v4()}));
    assert_eq!(saved["edited"], true);
    assert_eq!(
        saved["view"]["visible"][LINE]["annotation"]["price"],
        "3450.5"
    );
    saved
}

fn reply(client: &mut Client, result: &Value, body: Value) -> Value {
    let effect = &result["effect"];
    send(
        client,
        json!({"type":"workspace_response","request_id":effect["request_id"],
        "sequence":effect["sequence"],"status":200,"body":body.to_string()}),
    )
}

fn connect_empty_session(client: &mut Client) -> Value {
    let get = send(client, json!({"type":"workspace","event":"connect"}));
    let changes = reply(client, &get, json!({"cursor":0,"items":[]}));
    reply(
        client,
        &changes,
        json!({"cursor":0,"changes":[],"has_more":false}),
    )
}

#[test]
fn local_edits_survive_reopen_and_import_once_into_the_authorized_session() {
    let file = File::new();
    let mut local = Client::default();
    file.open_local(&mut local);
    let layout = load_chart(&mut local);
    let drawn = offline(
        &mut local,
        json!({"type":"draw","frame":layout["frame"],
        "tool":"horizontal_line","id":LINE,"op_id":Uuid::new_v4(),
        "x1":90,"y1":118,"x2":180,"y2":118}),
    );
    let original = &drawn["view"]["visible"][LINE];
    assert_eq!(original["annotation"]["price"], "3470.5");
    drag_line(&mut local, &drawn["frame"]);
    offline(&mut local, json!({"type":"workspace","event":"connect"}));
    drop(local);

    let mut reopened = Client::default();
    let restored = file.open_local(&mut reopened);
    assert_eq!(
        restored["view"]["visible"][LINE]["annotation"]["price"],
        "3450.5"
    );
    let undone = offline(
        &mut reopened,
        json!({"type":"workspace","event":{"undo":{"op_id":Uuid::new_v4()}}}),
    );
    assert_eq!(undone["view"]["visible"][LINE], *original);
    drop(reopened);

    let mut session = file.open_session();
    let import = json!({"type":"workspace_import_local","instrument":"ETH"});
    let first = offline(&mut session, import.clone());
    assert_eq!(first["view"]["visible"][LINE], *original);
    assert_eq!(first["view"]["pending"].as_array().unwrap().len(), 1);
    let retry = offline(&mut session, import);
    assert_eq!(retry["view"]["visible"], first["view"]["visible"]);
    assert_eq!(retry["view"]["pending"], first["view"]["pending"]);
    let sync = connect_empty_session(&mut session);
    assert_eq!(sync["effect"]["method"], "POST");
    let body: Value = serde_json::from_str(sync["effect"]["body"].as_str().unwrap()).unwrap();
    assert_eq!(body["annotation_ref"], LINE);
    assert_eq!(body["value"], *original);
}

#[test]
fn failed_local_save_stays_retryable_without_creating_a_sync_request() {
    let file = File::new();
    let mut board = Client::default();
    file.open_local(&mut board);
    let frame = load_chart(&mut board);
    let db = rusqlite::Connection::open(&file.0).unwrap();
    db.execute_batch("CREATE TRIGGER no_space BEFORE INSERT ON workspace_state BEGIN SELECT RAISE(ABORT,'full'); END").unwrap();
    let id = Uuid::new_v4();
    let input = json!({"type":"draw","frame":frame["frame"],"tool":"horizontal_line","id":LINE,
        "op_id":id,"x1":90,"y1":118,"x2":180,"y2":118});
    let failed = board.event(&serde_json::to_vec(&input).unwrap()).unwrap();
    assert_eq!(failed["error"], "save_failed");
    assert_eq!(failed["view"]["pending"][0]["status"], "unsaved");
    assert_eq!(failed["view"]["pending"][0]["op_id"], json!(id));
    assert!(failed["effect"].is_null());
    db.execute_batch("DROP TRIGGER no_space").unwrap();
    let saved = offline(&mut board, json!({"type":"workspace","event":"retry_save"}));
    assert_eq!(saved["view"]["pending"], json!([]));
    assert_eq!(
        db.query_row("SELECT count(*) FROM workspace_pending", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    drop(board);
    let mut other = Client::default();
    let isolated = offline(
        &mut other,
        json!({"type":"workspace_open_local","path":file.0,"device":"phone","subject":"other"}),
    );
    assert_eq!(isolated["view"]["visible"], json!({}));
    assert_eq!(
        file.open_local(&mut other)["view"]["visible"],
        saved["view"]["visible"]
    );
}

#[test]
fn adjusted_agent_copy_keeps_its_source_and_links_the_original_submission_index() {
    let file = File::new();
    let mut client = file.open_session();
    load_chart(&mut client);
    let drawing = Uuid::new_v4();
    let copy = json!({"type":"workspace_copy_agent","op_id":Uuid::new_v4(),"annotation_ref":LINE,
        "drawing":{"drawing_ref":drawing,"revision":3,"removed":false,"instrument":"ETH",
        "interval":"1h","as_of_ms":1798794000000_i64,"annotation":{"kind":"horizontal_line",
        "start_ms":1798765200000_i64,"price":"3470.5"}}});
    let mut removed = copy.clone();
    removed["drawing"]["removed"] = json!(true);
    assert_rejected(&mut client, removed);
    let mut impersonation = copy.clone();
    impersonation["annotation_ref"] = json!(drawing);
    assert_rejected(&mut client, impersonation);
    let copied = offline(&mut client, copy.clone());
    assert_eq!(copied["view"]["visible"].as_object().unwrap().len(), 1);
    assert_eq!(
        copied["view"]["visible"][LINE]["annotation"],
        copy["drawing"]["annotation"]
    );
    let adjusted = drag_line(&mut client, &copied["frame"]);
    let value = &adjusted["view"]["visible"][LINE];
    assert_eq!(value["source"], json!({"drawing_ref":drawing,"revision":3}));
    for (revision, expected) in [(3, "exact"), (4, "changed")] {
        let status = offline(
            &mut client,
            json!({"type":"workspace_source_status","annotation_ref":LINE,
            "read":{"current":{"drawing_ref":drawing,"revision":revision}}}),
        );
        assert_eq!(status["source_status"], expected);
    }

    let link = json!({"type":"workspace_link","op_id":Uuid::new_v4(),"annotation_ref":LINE,
        "event_ref":EVENT,"annotation_index":1});
    let mut stale = link.clone();
    stale["annotation"] = copy["drawing"]["annotation"].clone();
    assert_eq!(
        client.event(&serde_json::to_vec(&stale).unwrap()),
        Err("stale_annotation")
    );
    let linked = offline(&mut client, link.clone());
    assert_eq!(linked["view"]["undo_count"], adjusted["view"]["undo_count"]);
    assert_eq!(linked["view"]["pending"].as_array().unwrap().len(), 3);
    let mut submitted = value.clone();
    submitted["submitted"] = json!({"event_ref":EVENT,"annotation_index":1});
    assert_eq!(linked["view"]["visible"][LINE], submitted);
    let mut retry = link.clone();
    retry["op_id"] = json!(Uuid::new_v4());
    let repeated = offline(&mut client, retry);
    assert_eq!(repeated["view"]["pending"], linked["view"]["pending"]);
    assert_eq!(repeated["view"]["undo_count"], linked["view"]["undo_count"]);

    // Simulate the server acknowledging each queued write and returning its delta.
    let mut next = connect_empty_session(&mut client);
    for (index, edit) in linked["view"]["pending"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        let cursor = index + 1;
        assert_eq!(next["effect"]["method"], "POST");
        let body: Value = serde_json::from_str(next["effect"]["body"].as_str().unwrap()).unwrap();
        assert_eq!(body["annotation_ref"], LINE);
        assert_eq!(body["op_id"], edit["op_id"]);
        assert_eq!(body["value"], edit["value"]);
        let item = json!({"op_id":body["op_id"],"annotation_ref":LINE,"revision":cursor,
            "cursor":cursor,"deleted":false,"value":body["value"]});
        let delta = reply(&mut client, &next, json!({"item":item}));
        next = reply(
            &mut client,
            &delta,
            json!({"cursor":cursor,"changes":[item],"has_more":false}),
        );
    }
    assert_eq!(
        next["effect"]["path"],
        format!("/v1/sessions/{SESSION}/workspace/watches?event_ref={EVENT}&annotation_index=1")
    );
    let watch = json!({"watch_ref":Uuid::new_v4(),"revision":2,"name":"ETH","status":"active",
        "price":"3470.5","direction":"down"});
    let watched = reply(&mut client, &next, json!({"watches":[watch]}));
    assert_eq!(watched["view"]["watches"][LINE], json!([watch]));
    assert_eq!(watched["view"]["visible"][LINE], submitted);
    let undone = send(
        &mut client,
        json!({"type":"workspace","event":{"undo":{"op_id":Uuid::new_v4()}}}),
    );
    let body: Value = serde_json::from_str(undone["effect"]["body"].as_str().unwrap()).unwrap();
    assert_eq!(body["expected_revision"], 3);
    assert_eq!(body["value"]["annotation"], copy["drawing"]["annotation"]);
    assert_eq!(body["value"]["submitted"], submitted["submitted"]);
    assert_eq!(undone["view"]["watches"][LINE], json!([watch]));
    let denied = offline(&mut client, json!({"type":"workspace","event":"revoked"}));
    assert_eq!(denied["view"]["access"], "denied");
    let mut late = link;
    late["op_id"] = json!(Uuid::new_v4());
    late["annotation_index"] = json!(0);
    assert_rejected(&mut client, late);
}
