import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { fact_attribution_args } from "../../src/contracts/conversation.js";
import { session_history_page } from "../../src/contracts/session-history.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_simulator_for_tests } from "./simulator/fixture.js";

const fact = z.object({ id: z.uuid(), revision: z.int().positive() });
const context_view = z.object({ episodes: z.array(z.looseObject({ episode_ref: z.uuid() })),
  orders: z.array(z.looseObject({ order_ref: z.uuid(), revision: z.int() })),
  fills: z.array(z.looseObject({ fill_ref: z.uuid(), order_ref: z.uuid().nullable(), revision: z.int(), executed_at_ms: z.int() })) });
const receipt = z.object({ attribution_record_ref: z.uuid(), revision: z.int().positive(), target: z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("episode"), episode_ref: z.uuid(), disposition: z.enum(["created", "existing"]) }),
  z.object({ kind: z.literal("unresolved") }),
]) });

test("real Session tools start an episode and correct order and fill attribution from history", { timeout: 30_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start({ ...tools, HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token },
    "src/bootstrap/role-process.ts");
  const reconciler = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=reconciler"], { HRAFN_DB_PATH: app.db,
    HRAFN_SIM_READ_PORT: String(read_access.port), HRAFN_SIM_READ_TOKEN: read_access.token });
  t.after(async () => { reconciler.child.kill("SIGTERM"); await reconciler.finished; });

  async function post(path: string, body: object, status = 200) {
    const response = await app.api(path, { method: "POST", id: randomUUID(), body });
    const reply = z.looseObject({}).parse(await response.json());
    assert.equal(response.status, status, JSON.stringify(reply));
    return reply;
  }
  const session = z.uuid().parse((await post("/v1/sessions", { name: "Synthetic episode attribution" })).session_ref);
  const path = `/v1/sessions/${session}`;
  async function approve(body: object) {
    return post(path, z.looseObject({}).parse((await post(path, body)).approve));
  }
  const version = z.uuid().parse((await approve({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } })).version_ref);
  const binding = z.uuid().parse((await approve({ kind: "account_bind", account_ref: "demo-open" })).binding_ref);
  const refresh = await app.cli(["facts", session, "--refresh"]);
  assert.equal(refresh.status, 0, refresh.stderr);
  assert.partialDeepStrictEqual(JSON.parse(refresh.stdout), { account: { positions: { kind: "known",
    value: [{ market: "BTC", side: "long", quantity: "1" }] } } });
  const approval = await approve({ kind: "order", items: [{ action: "place", account_ref: "demo-open", binding_ref: binding,
    system_version_ref: version, market: "BTC", side: "sell", position_effect: "reduce",
    quantity: { kind: "absolute", unit: "base", quantity: "0.01" }, method: { kind: "market" },
    protections: [], account_impact: "synthetic" }] });
  assert.equal(approval.state, "approved");
  const [item] = z.tuple([z.uuid()]).parse(approval.item_refs);
  const db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  t.after(() => db.close());
  const load_order = () => db.prepare(`SELECT o.* FROM orders o JOIN order_attempts a ON a.id=o.attempt_id WHERE a.item_id=?`).get(item);
  const load_fill = () => db.prepare(`SELECT f.* FROM fills f JOIN orders o ON o.id=f.order_id
    JOIN order_attempts a ON a.id=o.attempt_id WHERE a.item_id=?`).get(item);
  await wait_for_for_tests(() => !!load_order(), 8000);
  const [submission] = (await simulator.inspect()).receipts;
  assert.ok(submission);
  const { account_id, client_order_id } = submission.request;
  await simulator.fill_next({ account_id, client_order_id }, { sequence: 1, quantity: "0.01" });
  await wait_for_for_tests(() => !!load_fill() && !db.prepare(`SELECT 1 FROM jobs WHERE item_id=?
    AND kind='reconcile_order' AND status IN ('queued','running')`).get(item), 8000);
  const order = fact.parse(load_order());
  const fill = fact.extend({ executed_at: z.int() }).parse(load_fill());
  const load_approvals = () => db.prepare("SELECT * FROM proposal_decisions ORDER BY rowid").all();
  const approvals = load_approvals();
  const read = async () => {
    const response = await app.api(`${path}?limit=100`);
    assert.equal(response.status, 200);
    return session_history_page.parse(await response.json());
  };
  const before = await read();
  const [visible_order] = before.orders ?? [];
  const [visible_fill] = before.fills ?? [];
  assert.ok(visible_order && visible_fill);
  assert.deepEqual([visible_order.order_ref, visible_order.revision], [order.id, order.revision]);
  assert.deepEqual([visible_fill.fill_ref, visible_fill.order_ref, visible_fill.revision, visible_fill.executed_at_ms],
    [fill.id, order.id, fill.revision, fill.executed_at]);
  assert.ok(z.int().positive().parse(visible_order.occurred_at_ms) <= visible_fill.executed_at_ms);

  const model_contexts = new Map<string, z.infer<typeof context_view>[]>();
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages } = z.object({ messages: z.array(z.object({ content: z.unknown() })) }).parse(JSON.parse(Buffer.concat(chunks).toString()));
    const { context, inputs } = z.object({ context: context_view, inputs: z.array(z.object({
      input_ref: z.uuid(), active: z.boolean(), text: z.string() })) }).parse(JSON.parse(z.string().parse(messages[0]?.content)));
    const active = inputs.find(input => input.active);
    assert.ok(active);
    const contexts = model_contexts.get(active.input_ref) ?? [];
    contexts.push(context);
    model_contexts.set(active.input_ref, contexts);
    const first = contexts.length === 1;
    let content: object[] = [{ type: "text", text: "归属已记录。" }];
    if (first) {
      const args = fact_attribution_args.parse(JSON.parse(active.text.slice("/attribute ".length)));
      content = [{ type: "tool_use", id: "attribution", name: "record_fact_attribution", input: args }];
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model: "synthetic-attribution",
      stop_reason: first ? "tool_use" : "end_turn", usage: { input_tokens: 10, output_tokens: 10 }, content }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => { model.close(); model.closeAllConnections(); });
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    LLM_MODEL: "synthetic-attribution", ANTHROPIC_API_KEY: randomUUID(), ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });

  async function attribute(args: z.input<typeof fact_attribution_args>) {
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await post(`/v1/messages?scope=session:${session}`,
      { text: `/attribute ${JSON.stringify(args)}` }, 201));
    const get_result = () => db.prepare(`SELECT status,result_json,error_json FROM tool_calls
      WHERE input_id=? AND tool_name='record_fact_attribution'`).get(event_ref);
    await wait_for_for_tests(() => ["succeeded", "failed"].includes(String(get_result()?.status)), 8000);
    const result = get_result();
    assert.equal(result?.status, "succeeded", JSON.stringify(result));
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed", 8000);
    const contexts = model_contexts.get(event_ref);
    assert.ok(contexts && contexts.length >= 2);
    return { ...receipt.parse(JSON.parse(z.string().parse(result?.result_json))), contexts };
  }

  const created = await attribute({ fact: { kind: "order", order_ref: visible_order.order_ref }, expected_revision: visible_order.revision,
    target: { kind: "new_episode", system_version_ref: version, previous: { kind: "first_episode" },
      start: { fact: { kind: "fill", fill_ref: visible_fill.fill_ref }, started_at_ms: visible_fill.executed_at_ms } },
    basis: "Start the episode from the reconciled fill." });
  assert.equal(created.target.kind, "episode");
  const after = await read();
  assert.deepEqual(after.episodes?.map(episode => [episode.episode_ref, episode.attribution_record_ref]),
    [[created.target.episode_ref, created.attribution_record_ref]]);
  assert.ok(after.context.records.some(record => record.record_ref === created.attribution_record_ref && record.content === null));
  const [attributed] = after.orders ?? [];
  assert.ok(attributed);
  assert.equal(attributed.revision, created.revision);
  const episode_ref = created.target.episode_ref;
  await wait_for_for_tests(() => load_fill()?.episode_id === episode_ref, 8000);
  assert.equal(load_fill()?.revision, visible_fill.revision + 1);
  const corrected = await attribute({ fact: { kind: "order", order_ref: attributed.order_ref }, expected_revision: attributed.revision,
    target: { kind: "unresolved" }, basis: "Put the order attribution back under review." });
  assert.equal(corrected.target.kind, "unresolved");
  assert.deepEqual(corrected.contexts[0]?.episodes.map(episode => [episode.episode_ref, episode.attribution]),
    [[created.target.episode_ref, { record_ref: created.attribution_record_ref, revision: 1 }]]);
  assert.deepEqual(corrected.contexts[0]?.orders.map(row => [row.order_ref, row.revision]), [[attributed.order_ref, attributed.revision]]);
  assert.deepEqual(corrected.contexts.at(-1)?.orders.map(row => [row.order_ref, row.revision]), [[attributed.order_ref, corrected.revision]]);
  const refreshed = await read();
  const [reconciled_fill] = refreshed.fills ?? [];
  assert.ok(reconciled_fill);
  assert.equal(reconciled_fill.fill_ref, visible_fill.fill_ref);
  assert.equal(reconciled_fill.episode_ref, episode_ref);
  assert.equal(reconciled_fill.revision, visible_fill.revision + 1);
  assert.equal(refreshed.orders?.[0]?.revision, corrected.revision);
  const linked = await attribute({ fact: { kind: "fill", fill_ref: reconciled_fill.fill_ref }, expected_revision: reconciled_fill.revision,
    target: { kind: "episode", episode_ref: created.target.episode_ref }, basis: "Include the reconciled fill in this round." });
  assert.deepEqual(linked.target, { kind: "episode", episode_ref: created.target.episode_ref, disposition: "existing" });
  const current = await read();
  assert.deepEqual(current.fills?.map(row => [row.fill_ref, row.revision, row.episode_ref, row.attribution]),
    [[reconciled_fill.fill_ref, linked.revision, created.target.episode_ref, { record_ref: linked.attribution_record_ref, revision: 1 }]]);
  assert.equal(current.orders?.[0]?.episode_ref, null);
  assert.equal(current.orders?.[0]?.attribution_source, "submission");
  assert.deepEqual(current.orders?.[0]?.attribution, { record_ref: corrected.attribution_record_ref, revision: 1 });
  assert.deepEqual(current.episodes, after.episodes);
  assert.deepEqual(load_approvals(), approvals);
  assert.equal((await simulator.inspect()).orders.length, 1);
});
