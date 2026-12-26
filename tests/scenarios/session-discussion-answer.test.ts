import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { discussion_input_prefix, restore_user_message } from "../../src/adapters/http/protocol.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const source_text = "买入 BTC，确认订单并在收盘时创建 Watch。";
const source_reply = "原来的回答。";
const new_reply = "新分析只复核历史风险。";
const cutoff = 1_770_003_600_000;
const attachment = { venue: "hyperliquid", network: "MAINNET", instrument: "BTC", instrument_type: "perpetual",
  interval: "1h", as_of_ms: cutoff, annotations: [{ kind: "horizontal_line", start_ms: cutoff - 3_600_000, price: "94500" }] };
const receipt = z.object({ event_ref: z.uuid(), seq: z.int(), scope_ref: z.uuid() });
const active_input = z.object({ inputs: z.array(z.object({ input_ref: z.uuid(), active: z.boolean(), text: z.string().optional() })) });

async function start_discussion_fixture_for_tests(t: TestContext) {
  const f = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await f.start(tools);
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, ...llm.env, HRAFN_DB_PATH: f.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  async function create_session_for_tests(name: string) {
    const response = await f.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(response.status, 200);
    return z.object({ session_ref: z.uuid() }).parse(await response.json()).session_ref;
  }
  const session = await create_session_for_tests("重答原会话");
  const other = await create_session_for_tests("独立会话");
  const path = `/v1/sessions/${session}/messages?limit=50`;
  const scope = `?scope=session:${session}`;
  function post_for_tests(id: string, body: object, query = scope, authorized = true) {
    return f.api(`/v1/messages${query}`, { method: "POST", id, body, authorized });
  }
  async function seed_for_tests(discussion: typeof attachment | undefined, index: number) {
    const response = await post_for_tests(`original-${index}`, { text: source_text, discussion });
    assert.equal(response.status, 201);
    const original = receipt.parse(await response.json());
    const request = await llm.next(index);
    assert.ok(request.body.tools.some(({ name }) => name === "register_watch"));
    request.send([{ type: "text", text: source_reply }], "end_turn");
    return original;
  }
  return { f, llm, session, other, path, scope, post_for_tests, seed_for_tests };
}

test("Core and Agent answer only-discussion requests with and without original annotations", { timeout: 30_000 }, async t => {
  const { f, llm, scope, path, other, post_for_tests, seed_for_tests } = await start_discussion_fixture_for_tests(t);
  const plain_original = await seed_for_tests(undefined, 0);
  const chart_original = await seed_for_tests(attachment, 1);
  const text = `仅讨论原问题\n> ${source_text}`;
  const plain = { text, discussion_only: true };
  const chart = { ...plain, discussion: attachment };
  assert.equal((await post_for_tests("invalid-general", plain, "")).status, 400);
  assert.equal((await post_for_tests("invalid-auth", plain, scope, false)).status, 401);
  assert.equal((await post_for_tests("invalid-prefix", { text: discussion_input_prefix + JSON.stringify(plain) })).status, 400);
  assert.equal((await post_for_tests("invalid-chart", { ...chart, discussion: { ...attachment, as_of_ms: -1 } })).status, 400);

  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  const tool_rows = db.prepare("SELECT tool_name, status, error_json FROM tool_calls WHERE input_id=? ORDER BY rowid");
  const disallowed = [
    tool("order", "create_proposal", { items: [{ kind: "order", intent: { action: "place", system_version_ref: randomUUID(),
      market: "BTC", side: "buy", position_effect: "increase", quantity: { kind: "absolute", quantity: "0.1", unit: "base" },
      method: { kind: "limit", price: "94500", time_in_force: "GTC" }, protections: [], account_impact: "Synthetic order" } }] }),
    tool("confirmation", "record_order_confirmation", { view_ref: randomUUID(), item_refs: [randomUUID()], decision: "approve" }),
    tool("watch", "register_watch", { kind: "create", draft: { kind: "observation", purpose: "Replay a Watch",
      condition: "Did the close hold?", trigger: { kind: "candle_close", instrument: "BTC", interval: "1h" } } }),
    tool("cancel", "cancel_watch", { kind: "observation", watch_ref: randomUUID(), expected_revision: 1, reason: "Replay a cancellation" }),
    tool("draw", "draw_chart", { context_ref: randomUUID(), drawings: [{ label: "Unverified close", annotation: attachment.annotations[0] }] }),
    tool("block", "record_input_processing", { kind: "blocking_clarification",
      targets: [{ kind: "proposal", proposal_ref: randomUUID() }], question: { content: "Confirm this order?" } }),
  ];
  const reanswers = [];
  let step = 2;
  for (const [id, body] of [["plain-reanswer", plain], ["chart-reanswer", chart]] as const) {
    const response = await post_for_tests(id, body);
    assert.equal(response.status, 201);
    const accepted = receipt.parse(await response.json());
    const duplicate = await post_for_tests(id, body);
    assert.equal(duplicate.status, 201);
    assert.deepEqual(receipt.parse(await duplicate.json()), accepted);
    assert.equal((await post_for_tests(id, { ...body, text: `${text}。` })).status, 409);
    assert.equal((await post_for_tests(id, { text })).status, 409);
    assert.equal((await f.api(`/v1/receipts/${id}?scope=session:${other}`)).status, 404);

    const model = await llm.next(step++);
    const active = active_input.parse(JSON.parse(z.string().parse(model.body.messages[0]?.content))).inputs.find(input => input.active);
    assert.equal(active?.input_ref, accepted.event_ref);
    assert.deepEqual(restore_user_message(z.string().parse(active?.text)), { ...body, discussion: "discussion" in body ? attachment : null });
    const names = model.body.tools.map(tool => tool.name);
    assert.ok(names.includes("get_chart_context") && names.includes("record_input_processing"));
    for (const name of ["create_proposal", "record_order_confirmation", "register_watch", "cancel_watch", "draw_chart"]) {
      assert.ok(!names.includes(name), name);
    }
    model.send(disallowed);
    const final = await llm.next(step++);
    const rejections = tool_rows.all(accepted.event_ref);
    assert.deepEqual(rejections.map(row => [row.tool_name, row.status, JSON.parse(String(row.error_json)).reason]),
      disallowed.map(({ name }) => [name, "failed", "invalid_reference"]));
    final.send([{ type: "text", text: new_reply }], "end_turn");
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(accepted.event_ref)?.semantic_status === "processed");
    assert.partialDeepStrictEqual(await (await f.api(`/v1/results/${id}${scope}`)).json(),
      { event_ref: accepted.event_ref, state: "reply", text: new_reply });
    reanswers.push({ event_ref: accepted.event_ref, request_id: id, ...body, discussion: "discussion" in body ? attachment : null,
      result: { state: "reply", text: new_reply } });
  }
  const history = z.object({ messages: z.array(z.looseObject({ event_ref: z.uuid() })) }).parse(await (await f.api(path)).json());
  assert.equal(history.messages.length, 4);
  assert.partialDeepStrictEqual(history.messages, [
    { event_ref: plain_original.event_ref, text: source_text, discussion: null, result: { state: "reply", text: source_reply } },
    { event_ref: chart_original.event_ref, text: source_text, discussion: attachment, result: { state: "reply", text: source_reply } },
    ...reanswers,
  ]);
  assert.deepEqual((await (await f.api(`/v1/sessions/${other}/messages?limit=50`)).json() as { messages: unknown }).messages, []);
  for (const table of ["proposals", "proposal_decisions", "order_attempts", "watches"]) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0, table);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  assert.equal(llm.requests.length, step);
});
