import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { build_session_model_tools } from "../../src/agent/prompt/session-tools.js";
import { get_session_tool_args_json } from "../../src/contracts/conversation.js";
import { workspace_action, type WorkspaceAction } from "../../src/contracts/workspace-action.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, start_agent_for_tests } from "../scenarios/core-fixture.js";
import { start_model_for_tests, tool } from "../scenarios/watch-model-fixture.js";

const instrument = { kind: "set_chart_instrument", instrument: "ETH" } as const;
const interval = { kind: "set_chart_interval", interval: "4h" } as const;
const open = { kind: "open_workspace", tab: "research" } as const;
const viewport = { kind: "set_chart_viewport", start_ms: 1_800_000_000_000, end_ms: 1_800_086_400_000 } as const;
const indicator = { kind: "set_indicator", indicator: "ema", enabled: false } as const;
const message = "将图表切到请求的位置。";
const done = (action: WorkspaceAction) => ({ kind: "done", basis: "The active input requests a workspace change", outcome: {
  kind: "reply", reply: { content: message }, workflow: { workspace_action: action },
} });
const completion = (action: WorkspaceAction) => tool("finish", "record_input_processing", done(action));

const receipt_schema = z.looseObject({ event_ref: z.uuid(), workspace_epoch: z.uuidv4().optional() });
const result_schema = z.looseObject({ event_ref: z.uuid(), state: z.string(), text: z.string().optional(),
  workspace_epoch: z.uuidv4().optional(), workspace_action: workspace_action.optional(),
  progress: z.object({ stage: z.string(), tools: z.array(z.unknown()) }) });

function assert_no_action(body: unknown) {
  assert.doesNotMatch(JSON.stringify(body), /"workspace_(epoch|action)"\s*:/);
}

test("record actions bind the original session, Watch revision and authorized episode cutoff", { timeout: 35_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start(tools);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  async function post(path: string, body: object) {
    const response = await app.api(`/v1/sessions${path}`, { method: "POST", id: randomUUID(), body });
    assert.equal(response.status, 200);
    return response.json();
  }
  const create = async (name: string) => z.object({ session_ref: z.uuid() }).parse(await post("", { name })).session_ref;
  const session = await create("Record navigation");
  const other = await create("Unrelated");
  const plan = z.object({ approve: z.looseObject({ args: z.looseObject({ view_ref: z.uuid() }) }) }).parse(
    await post(`/${session}`, { kind: "system_version", content: {
      trading_logic: "趋势", entry_exit_conditions: "等待", position_management: "分批",
    } }));
  await post(`/${session}`, plan.approve);
  const view_ref = plan.approve.args.view_ref;
  const arrangement = z.object({ approve: z.object({ args: z.object({ view_ref: z.uuid() }) }) }).parse(
    await post(`/${session}`, { kind: "arrangement", arrangement: { judgment: "等待", capital: "保留", risk: "暂停" } }));
  const arrangement_ref = arrangement.approve.args.view_ref;
  const [watch_ref, episode_ref, record] = [randomUUID(), randomUUID(), randomUUID()];
  const at = Date.now();
  db.prepare(`INSERT INTO watches (id,session_id,system_id,pinned_version_id,kind,intent_json,scope_json,registration_json,
    capability_status,status,schema_version,created_at,finished_at) SELECT ?,id,system_id,default_version_id,'observation','{}','{}','{}',
    'available','completed',1,?,? FROM trading_sessions WHERE id=?`).run(watch_ref, at, at, session);
  db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'attribution',?,'{}','synthetic',1,'{}',1,?)`).run(record, session, at);
  db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
    SELECT ?,id,system_id,default_version_id,'ongoing',?,? FROM trading_sessions WHERE id=?`).run(episode_ref, record, at, session);
  await start_agent_for_tests(t, { ...tools, ...model.env, HRAFN_DB_PATH: app.db });
  const result = (id: string, ref = session) => app.api(`/v1/results/${id}?scope=session:${ref}&progress=1`);
  const actions = [{ kind: "open_watch", watch_ref, expected_revision: 1 }, { kind: "open_plan", view_ref },
    { kind: "open_decision_review", episode_ref }] as const;
  let turn = 0;
  for (const action of [...actions, actions[1], { kind: "open_plan", view_ref: arrangement_ref } as const]) {
    assert.equal(workspace_action.safeParse({ ...action, session_ref: other }).success, false);
    const arrangement = action.kind === "open_plan" && action.view_ref === arrangement_ref;
    const id = arrangement ? "arrangement" : turn === actions.length ? "repeat-plan" : action.kind;
    const text = action.kind === "open_plan" ? arrangement ? "打开最新安排"
      : "在工作区打开这个会话当前已生效的交易系统计划详情，定位到具体记录，别打开空白列表。"
      : `打开记录 ${JSON.stringify(action)}`;
    const receipt = receipt_schema.parse(await (await app.api(`/v1/messages?scope=session:${session}`, {
      method: "POST", id, body: { text },
    })).json());
    const request = await model.next(turn++);
    assert.match(JSON.stringify(request.body.tools), new RegExp(action.kind));
    if (action.kind === "open_plan") {
      const payload = JSON.parse(z.string().parse(request.body.messages[0]?.content));
      const plans = z.array(z.object({ view_ref: z.uuid(), kind: z.string(), current_system: z.boolean() }))
        .parse(payload.context.workspace_plans);
      assert.deepEqual(plans, [
        { view_ref: arrangement_ref, kind: "arrangement", current_system: false },
        { view_ref, kind: "system_version", current_system: true },
      ]);
      const target = plans.find(plan => arrangement ? plan.kind === "arrangement" : plan.current_system);
      assert.ok(target);
      request.send([completion({ kind: "open_plan", view_ref: target.view_ref })]);
    } else request.send([completion(action)]);
    const read = async () => z.looseObject({ progress: z.object({ stage: z.string() }) })
      .parse(await (await result(id)).json());
    let reply = await read();
    const deadline = performance.now() + 5000;
    while (reply.progress.stage !== "completed" && performance.now() < deadline) {
      assert.notEqual(reply.progress.stage, "failed");
      await delay(20);
      reply = await read();
    }
    assert.equal(reply.progress.stage, "completed");
    assert.deepEqual(db.prepare("SELECT revision,status FROM watches WHERE id=?").get(watch_ref)?.revision, 1);
    assert.equal(db.prepare("SELECT processing_json->>'$.workspace_action.kind' kind FROM inbox_events WHERE id=?")
      .get(receipt.event_ref)?.kind, action.kind);
    assert.equal(reply.workspace_epoch, receipt.workspace_epoch, action.kind);
    const cutoff = db.prepare("SELECT received_at FROM inbox_events WHERE id=?").get(receipt.event_ref)?.received_at;
    assert.deepEqual(reply.workspace_action, action.kind === "open_decision_review" ? { ...action, as_of_ms: cutoff } : action);
    assert.equal((await result(id, other)).status, 404);
  }
  const foreign = receipt_schema.parse(await (await app.api(`/v1/messages?scope=session:${other}`, {
    method: "POST", id: "foreign", body: { text: "打开计划" },
  })).json());
  const unrelated = await model.next(turn);
  assert.doesNotMatch(JSON.stringify(unrelated.body.messages), /workspace_plans/);
  const { get_workspace_target } = await import("../../src/context/dialogue-web-sources.js");
  for (const action of actions) {
    assert.equal(get_workspace_target(db, other, foreign.event_ref, JSON.stringify(unrelated.body), action), undefined);
  }
  unrelated.send([{ type: "text", text: "本会话没有计划。" }], "end_turn");
  db.prepare("UPDATE watches SET revision=revision+1 WHERE id=?").run(watch_ref);
  assert_no_action(await (await result("open_watch")).json());
  db.prepare("UPDATE trading_sessions SET status='archived',archived_at=max(created_at,?) WHERE id=?").run(Date.now(), session);
  for (const action of actions) assert.equal((await result(action.kind)).status, 404);
});

test("research actions bind a delivered HTTP reply and its exact WebFetch receipt", { timeout: 35_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start({ ...tools, NODE_OPTIONS: "--import=./tests/scenarios/public-research-transport.mjs",
    HRAFN_TEST_RESEARCH_BODY: "Synthetic research evidence." }, "src/bootstrap/role-process.ts");
  await start_agent_for_tests(t, { ...tools, ...model.env, HRAFN_DB_PATH: app.db });
  async function create(name: string) {
    const response = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    return z.object({ session_ref: z.uuid() }).parse(await response.json()).session_ref;
  }
  const session = await create("Research");
  const other = await create("Other");
  async function send(id: string, ref = session) {
    const response = await app.api(`/v1/messages?scope=session:${ref}`, { method: "POST", id, body: { text: id } });
    assert.equal(response.status, 201);
    return receipt_schema.extend({ seq: z.int() }).parse(await response.json());
  }
  const result = (id: string, ref = session) => app.api(`/v1/results/${id}?scope=session:${ref}&progress=1`);
  async function completed(id: string, ref = session) {
    const deadline = performance.now() + 6000;
    do {
      const response = await result(id, ref);
      assert.equal(response.status, 200);
      const body = z.looseObject({ state: z.string(), progress: z.object({ stage: z.string() }) }).parse(await response.json());
      if (body.progress.stage === "completed") {
        assert.equal(body.state, "reply");
        return body;
      }
      assert.notEqual(body.state, "failed");
      await delay(20);
    } while (performance.now() < deadline);
    assert.fail(`Expected completed ${id}`);
  }
  const url = "https://www.federalreserve.gov/newsevents/pressreleases/monetary20250101a.htm";
  const { event_ref: source_input_ref, seq } = await send("report");
  (await model.next(0)).send([tool("fetch", "web_fetch", { url })]);
  const fetched = await model.next(1);
  assert.match(JSON.stringify(fetched.body.messages.at(-1)), /Synthetic research evidence/);
  fetched.send([{ type: "text", text: "Synthetic report" }], "end_turn");
  await completed("report");
  const history = await app.api(`/v1/sessions/${session}/messages?before=${seq + 1}&limit=50`);
  const source = z.object({ messages: z.array(z.object({ event_ref: z.uuid(), evidence: z.object({
    web_sources: z.array(z.object({ tool_call_ref: z.uuid(), receipt: z.object({ item: z.object({ url: z.literal(url) }) }) })),
  }) })) }).parse(await history.json()).messages[0]!;
  assert.equal(source.event_ref, source_input_ref);
  const tool_call_ref = source.evidence.web_sources[0]!.tool_call_ref;
  let turn = 2;
  for (const kind of ["open_research_report", "open_browser_page"] as const) {
    const receipt = await send(kind);
    const request = await model.next(turn++);
    assert.match(JSON.stringify(request.body.messages[0]), /web_source_urls/);
    request.send([completion({ kind, source_input_ref, url })]);
    const reply = await completed(kind);
    assert.equal(reply.workspace_epoch, receipt.workspace_epoch);
    assert.deepEqual(reply.workspace_action, { kind, source_input_ref, seq, tool_call_ref });
  }
  for (const [id, ref, address] of [["foreign", other, url], ["wrong-url", session, `${url}?other`]] as const) {
    await send(id, ref);
    (await model.next(turn++)).send([completion({ kind: "open_browser_page", source_input_ref, url: address })]);
    assert_no_action(await completed(id, ref));
  }
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  // Revoke only the original fetch after both actions have already been delivered.
  const expired = db.prepare(`UPDATE agent_runs SET error_json=json_object('kind','access_denied','model_call_ref',
    (SELECT model_call_id FROM tool_calls WHERE id=?)) WHERE id=(SELECT run_id FROM inbox_events WHERE id=?)`)
    .run(tool_call_ref, source_input_ref);
  assert.equal(expired.changes, 1);
  for (const id of ["open_browser_page", "open_research_report"]) {
    const stale = await completed(id);
    assert_no_action(stale);
  }
  db.prepare("UPDATE trading_sessions SET status='archived',archived_at=max(created_at,?) WHERE id=?").run(Date.now(), session);
  const revoked = await result("open_browser_page");
  assert.equal(revoked.status, 404);
  assert_no_action(await revoked.json());
});

test("workspace completion accepts strict actions on a reply and advertises them only on eligible HTTP turns", () => {
  const parse = (input: object) => JSON.parse(get_session_tool_args_json("record_input_processing", input));
  for (const action of [interval, open, viewport, indicator, instrument]) assert.deepEqual(parse(done(action)), done(action));
  for (const invalid of [{ ...instrument, instrument: "XYZ" }, { ...interval, interval: "2h" }, { ...open, tab: "settings" },
    { ...indicator, enabled: "false" }, { ...viewport, start_ms: viewport.end_ms }, { ...viewport, start_ms: 0.1 },
    { ...interval, irrelevant: true }]) assert.equal(workspace_action.safeParse(invalid).success, false);
  assert.throws(() => parse({ ...done(interval), outcome: { ...done(interval).outcome, kind: "no_reply",
    reason: "no_action_required", explanation: "No change" } }));
  for (const mode of ["http", "telegram", "answer", "discussion", "fixed_watch", "http_watch", "telegram_watch", "attribute"] as const) {
    const schema = build_session_model_tools(mode, true, undefined, false, { can_offer_workspace_action: true }).find(item => item.name === "record_input_processing");
    assert.equal(JSON.stringify(schema?.input_schema).includes('"workspace_action"'), mode === "http");
  }
  const ordinary = build_session_model_tools("http", true).find(item => item.name === "record_input_processing");
  assert.equal(JSON.stringify(ordinary?.input_schema).includes('"workspace_action"'), false);
});

test("only a current authorized HTTP Session reply projects its model workspace action", { timeout: 35_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const env = { ...tools, ...model.env, HRAFN_DB_PATH: app.db };
  const core = await app.start(tools);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  async function create(name: string) {
    const response = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(response.status, 200);
    return z.object({ session_ref: z.uuid() }).parse(await response.json()).session_ref;
  }
  const session = await create("Desktop actions");
  const send = (id: string, text: string, ref = session) => app.api(`/v1/messages?scope=session:${ref}`, { method: "POST", id, body: { text } });
  const path = (id: string, ref = session) => `/v1/results/${id}?scope=session:${ref}`;
  async function read(id: string, ref = session) {
    const response = await app.api(`${path(id, ref)}&progress=1`);
    assert.equal(response.status, 200);
    return result_schema.parse(await response.json());
  }
  async function read_reply(id: string, ref = session) {
    const deadline = performance.now() + 5000;
    for (let reply = await read(id, ref); performance.now() < deadline; reply = await read(id, ref)) {
      if (reply.state === "reply" && reply.progress.stage === "completed") return reply;
      assert.notEqual(reply.state, "failed");
      await delay(20);
    }
    assert.fail(`Expected a completed reply for ${id}`);
  }
  const posted = await send("interval", "切到4h");
  assert.equal(posted.status, 201);
  const receipt = receipt_schema.parse(await posted.json());
  assert.ok(receipt.workspace_epoch);
  const retry = await send("interval", "切到4h");
  assert.equal(retry.status, 201);
  const { workspace_epoch, ...original } = receipt;
  assert.deepEqual(await retry.json(), original);
  assert.equal((await send("interval", "切到1h")).status, 409);
  const forged = await app.api(`/v1/messages?scope=session:${session}`, { method: "POST", id: "forged",
    body: { text: "切到4h", workspace_epoch } });
  assert.equal(forged.status, 400);
  assert_no_action(await read("interval"));

  const agent = await start_agent_for_tests(t, env);
  const first = await model.next(0);
  assert.match(JSON.stringify(first.body.tools), /workspace_action/);
  assert_no_action(await read("interval"));
  first.send([completion(interval)]);
  const reply = await read_reply("interval");
  assert.deepEqual(reply.workspace_action, interval);
  assert.equal(reply.workspace_epoch, workspace_epoch);
  assert.equal(reply.event_ref, receipt.event_ref);
  assert.equal(reply.text, message);
  assert.deepEqual(reply.progress.tools, []);
  assert_no_action(await (await app.api(path("interval"))).json());
  assert_no_action(await (await app.api(`/v1/sessions/${session}/messages?limit=50`)).json());
  const denied = await app.api(`${path("interval")}&progress=1`, { authorized: false });
  assert.equal(denied.status, 401);
  assert_no_action(await denied.json());
  const other = await create("Another Session");
  assert.equal((await app.api(`${path("interval", other)}&progress=1`)).status, 404);

  for (const [index, action] of [open, viewport, indicator].entries()) {
    const id = action.kind;
    const sent = await send(id, id);
    assert.equal(sent.status, 201);
    (await model.next(index + 1)).send([completion(action)]);
    const result = await read_reply(id);
    assert.deepEqual(result.workspace_action, action);
    assert.equal(result.workspace_epoch, workspace_epoch);
  }

  await send("text-only", "请只解释一句");
  const text = JSON.stringify({ workspace_action: interval });
  (await model.next(4)).send([{ type: "text", text }], "end_turn");
  const text_reply = await read_reply("text-only");
  assert.equal(text_reply.text, text);
  assert.equal(text_reply.workspace_action, undefined);
  assert.equal(text_reply.workspace_epoch, undefined);

  const stopping = await send("stopped", "切到4h");
  const stop_ref = receipt_schema.parse(await stopping.json()).event_ref;
  const stopped_model = await model.next(5);
  const stop = await app.api(`/v1/sessions/${session}/messages/stop`, { method: "POST", body: { request_id: "stopped", event_ref: stop_ref } });
  assert.equal(z.object({ state: z.string() }).parse(await stop.json()).state, "stopped");
  stopped_model.send([completion(interval)]);
  const stopped = await read("stopped");
  assert.equal(stopped.progress.stage, "stopped");
  assert_no_action(stopped);

  agent.child.kill("SIGTERM");
  assert.equal((await agent.finished).status, 0);
  const withdrawn = await send("withdrawn", "切到4h");
  const old_pending = await send("old-pending", "切到4h", other);
  assert.equal(receipt_schema.parse(await old_pending.json()).workspace_epoch, workspace_epoch);
  assert.equal((await app.api(`/v1/sessions/${session}`, { method: "POST", id: "withdraw-command",
    body: { kind: "withdraw_text", input_ref: receipt_schema.parse(await withdrawn.json()).event_ref } })).status, 200);
  const withdrawn_reply = await read("withdrawn");
  assert.equal(withdrawn_reply.progress.stage, "withdrawn");
  assert_no_action(withdrawn_reply);

  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await app.start(tools);
  const historical = await read("interval");
  assert.equal(historical.text, message);
  assert_no_action(historical);
  assert_no_action(await (await send("interval", "切到4h")).json());
  await start_agent_for_tests(t, env);
  (await model.next(6)).send([completion(interval)]);
  assert_no_action(await read_reply("old-pending", other));
  const fresh = await send("fresh", "切换到 ETH", other);
  const fresh_epoch = receipt_schema.parse(await fresh.json()).workspace_epoch;
  assert.ok(fresh_epoch);
  assert.notEqual(fresh_epoch, workspace_epoch);
  (await model.next(7)).send([completion(instrument)]);
  const fresh_reply = await read_reply("fresh", other);
  assert.equal(fresh_reply.workspace_epoch, fresh_epoch);
  assert.deepEqual(fresh_reply.workspace_action, instrument);

  db.prepare("UPDATE trading_sessions SET status='archived',archived_at=max(created_at,?) WHERE id=?").run(Date.now(), other);
  const revoked = await app.api(`${path("fresh", other)}&progress=1`);
  assert.equal(revoked.status, 404);
  assert_no_action(await revoked.json());
});
