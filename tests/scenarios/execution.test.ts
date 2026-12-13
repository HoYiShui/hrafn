import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { session_facts } from "../../src/contracts/facts.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { execution_operations as execution } from "../../src/trading/execution.js";
import { create_simulator_reader } from "../../src/adapters/exchanges/simulator/client.js";
import { reconciliation_operations as reconciliation } from "../../src/trading/reconciliation.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_simulator_for_tests } from "./simulator/fixture.js";
import { demo_empty_btc_execution_facts, record_execution_observation_for_tests } from "./execution-sizing-fixture.js";

function approve_order_for_tests(db: DatabaseSync, simulate = false) {
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  let now = Date.now() - 100;
  function record(operation: object) {
    const receipt = run_transaction(db, "write", 1, undefined, () => session_operations.record_session_command.run(db, {
      origin: { channel: "http" }, operation, request_id: randomUUID(), now: ++now, ...(simulate && { simulate }),
    }));
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({ state: z.string(), session_ref: z.uuid() }).parse(JSON.parse(receipt.json).result);
  }
  const { session_ref } = record({ kind: "create", args: { name: "simulated" } });
  const send = (command: unknown) => record({ kind: "command", session_ref, command });
  const version = send(send({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }).approve);
  const binding = send(send({ kind: "account_bind", account_ref: "demo-empty" }).approve);
  const binding_ref = z.uuid().parse(binding.binding_ref);
  const intent = { action: "place", account_ref: "demo-empty", binding_ref, system_version_ref: version.version_ref,
    market: "BTC", side: "buy", position_effect: "increase", quantity: { kind: "absolute", unit: "base", quantity: "1" },
    method: { kind: "market" }, protections: [], account_impact: "synthetic" };
  if (simulate) record_execution_observation_for_tests(db, { account_ref: "demo-empty", session_ref, binding_ref,
    generation: 1, observed_at: now, content: demo_empty_btc_execution_facts });
  const approval = send(send({ kind: "order", items: [intent] }).approve);
  assert.equal(approval.state, "approved");
  const [item_ref] = z.tuple([z.uuid()]).parse(approval.item_refs);
  const withdraw = () => send({ kind: "record_order_confirmation", args: {
    view_ref: approval.view_ref, item_refs: [item_ref], decision: "defer" } });
  const unbind = () => send(send({ kind: "account_unbind", binding_ref }).approve);
  return { session_ref, binding_ref, item_ref, withdraw, unbind };
}

async function create_order_client_for_tests(core: Awaited<ReturnType<typeof create_core_fixture_for_tests>>) {
  async function post(path: string, body: unknown, id: string = randomUUID()) {
    const response = await core.api(path, { method: "POST", id, body: z.looseObject({}).parse(body) });
    assert.equal(response.status, 200);
    return z.looseObject({ state: z.string(), session_ref: z.uuid() }).parse(await response.json());
  }
  const { session_ref } = await post("/v1/sessions", { name: "synthetic" });
  const send = (body: unknown, id?: string) => post(`/v1/sessions/${session_ref}`, body, id);
  const decide = async (body: object) => send((await send(body)).approve);
  const system = await decide({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } });
  const active = await decide({ kind: "account_bind", account_ref: "demo-empty" });
  const binding_ref = z.uuid().parse(active.binding_ref);
  const intent = { action: "place", account_ref: "demo-empty", binding_ref, system_version_ref: system.version_ref,
    market: "BTC", side: "buy", position_effect: "increase", quantity: { kind: "absolute", unit: "base", quantity: "0.01" },
    method: { kind: "market" }, protections: [], account_impact: "synthetic" };
  const present = (quantity = "0.01") => send({ kind: "order", items: [{ ...intent, quantity: { ...intent.quantity, quantity } }] });
  const approve = async (quantity?: string) => {
    const display = await present(quantity);
    const id = randomUUID();
    const result = await send(display.approve, id);
    assert.equal(result.state, "approved");
    const [item_ref] = z.tuple([z.uuid()]).parse(result.item_refs);
    return { item_ref, replay: () => send(display.approve, id) };
  };
  async function refresh_account_for_tests() {
    const result = await core.cli(["facts", session_ref, "--refresh"]);
    assert.equal(result.status, 0, result.stderr);
    const facts = session_facts.extend({ schema_version: z.literal(1), session_ref: z.literal(session_ref) })
      .parse(JSON.parse(result.stdout));
    assert.equal(facts.account.status, "current");
    assert.equal(facts.account.account_ref, intent.account_ref);
    assert.equal(facts.account.binding_ref, binding_ref);
    assert.equal(facts.account.generation, active.generation);
    assert.ok(facts.account.source.record_ref);
    assert.ok(facts.account.source.revision > 0);
  }
  return { approve, present, send, session_ref, binding_ref, system_version_ref: z.uuid().parse(system.version_ref), refresh_account_for_tests,
    unbind: () => decide({ kind: "account_unbind", binding_ref }) };
}

test("manual attribution of a reconciled order preserves its original submission and approval", async t => {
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
  const session = await create_order_client_for_tests(app);
  await session.refresh_account_for_tests();
  const { item_ref } = await session.approve();
  const db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  t.after(() => db.close());
  const get_order = () => db.prepare(`SELECT o.* FROM orders o JOIN order_attempts a ON a.id=o.attempt_id WHERE a.item_id=?`).get(item_ref);
  const get_fill = () => db.prepare(`SELECT f.* FROM fills f JOIN orders o ON o.id=f.order_id
    JOIN order_attempts a ON a.id=o.attempt_id WHERE a.item_id=?`).get(item_ref);
  await wait_for_for_tests(() => !!get_order(), 8000);
  const [submission] = (await simulator.inspect()).receipts;
  assert.ok(submission);
  const { account_id, client_order_id } = submission.request;
  await simulator.fill_next({ account_id, client_order_id }, { sequence: 1, quantity: "0.01" });
  await wait_for_for_tests(() => !!get_fill()?.episode_id && !db.prepare(`SELECT 1 FROM jobs
    WHERE item_id=? AND kind='reconcile_order' AND status IN ('queued','running')`).get(item_ref), 8000);
  const order = get_order();
  const fill = get_fill();
  assert.ok(order && fill);
  const pending = z.object({ approve: z.object({ args: z.object({ view_ref: z.uuid(), item_refs: z.array(z.uuid()),
    decision: z.literal("approve") }) }) }).parse(await session.present());
  const get_approvals = () => db.prepare("SELECT * FROM proposal_decisions ORDER BY rowid").all();
  const get_attempt = () => db.prepare("SELECT * FROM order_attempts WHERE item_id=?").get(item_ref);
  const approvals = get_approvals();
  const attempt = get_attempt();
  const attribution = { fact: { kind: "order", order_ref: order.id }, expected_revision: order.revision,
    target: { kind: "unresolved" },
    basis: `Hold this order for review. Keep the actual fill. Display ${pending.approve.args.view_ref} is background.` };
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = z.object({ messages: z.array(z.object({ role: z.string() })) }).parse(JSON.parse(Buffer.concat(chunks).toString()));
    const first = payload.messages.length === 1;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model: "synthetic-attribution",
      stop_reason: first ? "tool_use" : "end_turn", usage: { input_tokens: 10, output_tokens: 10 }, content: first
        ? [{ type: "tool_use", id: "attribution", name: "record_fact_attribution", input: attribution },
          { type: "tool_use", id: "approval", name: "record_order_confirmation", input: { choices: [pending.approve.args] } }]
        : [{ type: "text", text: "Recorded the attribution." }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => { model.close(); model.closeAllConnections(); });
  const response = await app.api(`/v1/messages?scope=session:${session.session_ref}`, {
    method: "POST", id: randomUUID(), body: { text: `/attribute ${JSON.stringify(attribution)}` },
  });
  assert.equal(response.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await response.json());
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    LLM_MODEL: "synthetic-attribution", ANTHROPIC_API_KEY: randomUUID(), ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const get_receipt = () => db.prepare(`SELECT status,result_json,error_json FROM tool_calls
    WHERE tool_name='record_fact_attribution' AND input_id=?`).get(event_ref);
  const get_approval_receipt = () => db.prepare(`SELECT status,error_json FROM tool_calls
    WHERE tool_name='record_order_confirmation' AND input_id=?`).get(event_ref);
  await wait_for_for_tests(() => ["succeeded", "failed"].includes(String(get_approval_receipt()?.status)), 8000);
  assert.deepEqual({ ...get_approval_receipt() }, { status: "failed", error_json: '{"kind":"rejected","reason":"invalid_reference"}' });
  const [pending_item] = pending.approve.args.item_refs;
  assert.equal(db.prepare("SELECT status FROM proposal_items WHERE id=?").get(z.uuid().parse(pending_item))?.status, "proposed");
  const receipt = get_receipt();
  assert.equal(receipt?.status, "succeeded", JSON.stringify(receipt));
  const result = z.object({ input_ref: z.literal(event_ref), attribution_record_ref: z.uuid(), revision: z.int().positive(),
    target: z.object({ kind: z.literal("unresolved") }) })
    .parse(JSON.parse(z.string().parse(receipt?.result_json)));
  assert.equal(result.revision, z.int().parse(order.revision) + 1);
  assert.equal(order.attribution_source, "submission");
  assert.equal(order.origin_session_id, session.session_ref);
  assert.ok(fill.episode_id);
  assert.equal(order.episode_id, fill.episode_id);
  assert.equal(db.prepare("SELECT count(*) n FROM trading_episodes").get()?.n, 1);
  assert.deepEqual({ ...get_order() }, { ...order, revision: result.revision, episode_id: null,
    attribution_record_id: result.attribution_record_ref });
  assert.deepEqual(get_fill(), fill);
  assert.deepEqual(get_attempt(), attempt);
  assert.deepEqual(get_approvals(), approvals);
  assert.equal((await simulator.inspect()).orders.length, 1);
});

test("approval cannot silently change a proposal-only view into a simulated submission", async t => {
  const f = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access } = await simulator.start();
  const initial = await f.start();
  const session = await create_order_client_for_tests(f);
  const draft = await session.present();
  assert.match(z.string().parse(draft.text), /确认只登记待办。/u);
  assert.doesNotMatch(z.string().parse(draft.text), /模拟交易所/u);
  initial.child.kill("SIGTERM");
  assert.equal((await initial.finished).status, 0);
  const core = await f.start({ HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token });
  const expected_refusal = { state: "refused", reason: "binding_or_basis_changed",
    text: "执行模式已变化，请重新生成展示后确认。" };
  assert.partialDeepStrictEqual(await session.send(draft.approve), expected_refusal);
  await session.refresh_account_for_tests();
  const enabled = await session.present();
  assert.match(z.string().parse(enabled.text), /确认后会核对账户并尝试提交到本机模拟交易所。/u);
  assert.doesNotMatch(z.string().parse(enabled.text), /只登记待办/u);
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await f.start();
  assert.partialDeepStrictEqual(await session.send(enabled.approve), expected_refusal);
  using db = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  assert.equal((await simulator.inspect()).receipts.length, 0);
});

test("a previously accepted order freezes collateral for the next independent intent", async t => {
  const f = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access } = await simulator.start();
  await f.start({ HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token });
  const session = await create_order_client_for_tests(f);
  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  const first = await session.approve("0.75");
  const second = await session.approve("0.5");
  const item = db.prepare("SELECT status,execution_json FROM proposal_items WHERE id=?");
  await wait_for_for_tests(() => [first, second].every(order =>
    ["completed", "failed"].includes(String(item.get(order.item_ref)?.status))));
  assert.equal(item.get(first.item_ref)?.status, "completed");
  assert.equal(item.get(second.item_ref)?.status, "failed");
  assert.equal(JSON.parse(z.string().parse(item.get(second.item_ref)?.execution_json)).reason, "insufficient_collateral");
  assert.equal((await simulator.inspect()).receipts.length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 1);
});

test("a late first account reply cannot authorize an order displayed before the restart refresh", async t => {
  const f = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access } = await simulator.start();
  const initial = await f.start();
  const session = await create_order_client_for_tests(f);
  initial.child.kill("SIGTERM");
  assert.equal((await initial.finished).status, 0);

  const release = Promise.withResolvers<void>();
  let held = false;
  const proxy = createServer((incoming, response) => {
    const upstream = request({ host: "127.0.0.1", port: send_access.port, method: incoming.method,
      path: incoming.url, headers: incoming.headers, agent: false }, async reply => {
      reply.on("error", () => response.destroy());
      if (incoming.url?.startsWith("/account?")) {
        held = true;
        await release.promise;
      }
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    });
    upstream.on("error", () => response.destroy());
    incoming.pipe(upstream);
  });
  t.after(() => { release.resolve(); proxy.close(); proxy.closeAllConnections(); });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  assert.ok(address && typeof address !== "string");
  await f.start({ HRAFN_SIM_SEND_PORT: String(address.port), HRAFN_SIM_SEND_TOKEN: send_access.token });
  await wait_for_for_tests(() => held);
  const early = await session.present();
  release.resolve();
  await session.refresh_account_for_tests();
  const result = await session.send(early.approve);
  assert.equal(result.state, "approved");
  const [early_ref] = z.tuple([z.uuid()]).parse(result.item_refs);
  const { args } = z.object({ args: z.object({ view_ref: z.uuid() }) }).parse(early.approve);
  const view = await f.cli(["session", early.session_ref, "--view", args.view_ref]);
  assert.equal(view.status, 0, view.stderr);
  assert.partialDeepStrictEqual(JSON.parse(view.stdout), {
    view_ref: args.view_ref, calculation_basis: { items: [{ item_ref: early_ref, account_observation: null }] },
  });
  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  const item = db.prepare("SELECT status,execution_json FROM proposal_items WHERE id=?");
  await wait_for_for_tests(() => item.get(early_ref)?.status === "failed");
  assert.equal(JSON.parse(z.string().parse(item.get(early_ref)?.execution_json)).reason, "missing_original_account_observation");
  assert.equal((await simulator.inspect()).receipts.length, 0);
  const fresh = await session.approve();
  await fresh.replay();
  const attempt = db.prepare("SELECT status FROM order_attempts WHERE item_id=?");
  await wait_for_for_tests(() => attempt.get(fresh.item_ref)?.status === "succeeded");
  assert.equal(attempt.get(early_ref), undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 1);
  const ledger = await simulator.inspect();
  assert.equal(ledger.receipts.length, 1);
  assert.equal(ledger.orders.length, 1);
});

test("enabling core sends only new approvals and reconciles the native order after core exits", async t => {
  const f = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  const initial = await f.start();
  const session = await create_order_client_for_tests(f);
  const historical = await session.approve();
  initial.child.kill("SIGTERM");
  assert.equal((await initial.finished).status, 0);
  const core = await f.start({ HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token });
  using db = new DatabaseSync(f.db, { timeout: 1000 });
  assert.equal((await historical.replay()).state, "approved");
  await session.refresh_account_for_tests();
  const current = await session.approve();
  await current.replay();
  await wait_for_for_tests(() => db.prepare("SELECT status FROM order_attempts WHERE item_id=?").get(current.item_ref)?.status === "succeeded");
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  const ledger = await simulator.inspect();
  assert.equal(ledger.receipts.length, 1);
  assert.equal(ledger.orders.length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 1);
  assert.equal(db.prepare("SELECT id FROM order_attempts WHERE item_id=?").get(historical.item_ref), undefined);
  const prior = db.prepare("SELECT status,payload_json FROM jobs WHERE item_id=?").get(historical.item_ref);
  assert.deepEqual({ ...prior }, { status: "queued", payload_json: "{}" });
  const attempt = db.prepare("SELECT id,binding_id,request_json FROM order_attempts WHERE item_id=?").get(current.item_ref);
  assert.equal(attempt?.binding_id, session.binding_ref);
  assert.deepEqual(JSON.parse(z.string().parse(attempt?.request_json)), ledger.receipts[0]?.request);
  assert.deepEqual(ledger.receipts[0]?.request, { account_id: "sim-demo-empty", client_order_id: `synthetic-${attempt?.id}`,
    quantity: "0.01", trade: { market: "BTC", side: "buy", position_effect: "increase" }, fault: "normal" });
  assert.equal(db.prepare("SELECT status FROM orders").get()?.status, "unknown");
  const owner = randomUUID();
  const claim = run_transaction(db, "write", 1, undefined, () => reconciliation.claim_reconciliation.run(db, { owner, now: Date.now() }));
  assert.ok(claim);
  const history = await create_simulator_reader(read_access).get_history({ account_id: `sim-${claim.account_id}`,
    client_order_id: claim.client_order_id });
  run_transaction(db, "write", 1, undefined, () => reconciliation.apply_reconciliation.run(db, {
    owner, now: Date.now(), attempt_ref: claim.attempt_ref, generation: claim.generation, history,
  }));
  const order = db.prepare("SELECT exchange_order_id,status,filled_quantity FROM orders WHERE attempt_id=?").get(claim.attempt_ref);
  assert.ok(order);
  assert.deepEqual({ ...order }, { exchange_order_id: String(ledger.orders[0]?.order_id), status: "open", filled_quantity: "0" });
  const pending = db.prepare("SELECT status,available_at FROM jobs WHERE kind='reconcile_order'").get();
  assert.equal(pending?.status, "queued");
  const ref = { account_id: `sim-${claim.account_id}`, client_order_id: claim.client_order_id };
  await simulator.fill_next(ref, { sequence: 1, quantity: "0.004" });
  await simulator.cancel_remaining(ref);
  const closed = await create_simulator_reader(read_access).get_history(ref);
  const now = Math.max(Date.now(), z.int().parse(pending?.available_at));
  const next = run_transaction(db, "write", 1, undefined, () => reconciliation.claim_reconciliation.run(db, { owner, now }));
  assert.ok(next);
  assert.equal(next.attempt_ref, claim.attempt_ref);
  run_transaction(db, "write", 1, undefined, () => reconciliation.apply_reconciliation.run(db, {
    owner, now, attempt_ref: next.attempt_ref, generation: next.generation, history: closed,
  }));
  const settled = db.prepare("SELECT exchange_order_id,status,filled_quantity FROM orders WHERE attempt_id=?").get(next.attempt_ref);
  assert.deepEqual({ ...settled }, { exchange_order_id: order.exchange_order_id, status: "cancelled", filled_quantity: "0.004" });
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE kind='reconcile_order'").get()?.status, "succeeded");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual((await simulator.inspect()).receipts, ledger.receipts);
});

test("only simulation approvals opt in and receive binding-specific collateral", () => {
  for (const simulate of [false, true]) {
    using db = new DatabaseSync(":memory:");
    const order = approve_order_for_tests(db, simulate);
    const job = db.prepare("SELECT payload_json FROM jobs WHERE kind='submit_order' AND item_id=?").get(order.item_ref);
    assert.equal(job?.payload_json, simulate ? '{"simulation":true}' : "{}");
    const facts = db.prepare(`SELECT json_extract(content_json,'$.margin.value.available') available FROM context_records
      WHERE session_id=? AND account_id='demo-empty' AND kind='observation' AND source='synthetic'
        AND json_extract(scope_json,'$.binding_ref')=? AND json_extract(scope_json,'$.generation')=1`).get(order.session_ref, order.binding_ref);
    assert.equal(facts?.available, simulate ? "50000" : undefined);
  }
});

function prepare_order_for_tests(db: DatabaseSync, item_ref: string) {
  const binding = execution.get_submission_binding.run(db, item_ref);
  assert.ok(binding);
  const prepared = run_transaction(db, "write", 1, undefined, () => execution.prepare_submission.run(db, {
    binding, item_ref, owner: randomUUID(), fault: "normal", account: {
      account_id: "sim-demo-empty", observed_at_ms: Date.now(), positions: [],
      margin: { kind: "known", value: { asset: "USDC", available: "50000" } },
      execution: { frozen: false, combination: "independent", reducible: [], accounted_attempt_refs: [] },
    },
  }));
  assert.equal(prepared?.kind, "prepared");
  return prepared.claim;
}

test("the first committed transition consumes the send job and queues reconciliation exactly once", () => {
  using db = new DatabaseSync(":memory:");
  const { item_ref } = approve_order_for_tests(db, true);
  assert.equal(execution.get_next_submission.run(db, undefined), item_ref);
  const claim = prepare_order_for_tests(db, item_ref);
  assert.equal(execution.get_next_submission.run(db, undefined), null);
  const start = () => run_transaction(db, "write", 1, undefined, () => execution.start_submission.run(db, claim));
  const grant = start();
  assert.equal(grant?.kind, "dispatch");
  assert.deepEqual(grant.request, { account_id: "sim-demo-empty", client_order_id: `synthetic-${claim.attempt_ref}`,
    quantity: "1", trade: { market: "BTC", side: "buy", position_effect: "increase" }, fault: "normal" });
  assert.equal(start(), null);
  assert.equal(execution.get_next_submission.run(db, undefined), null);
  const result = db.prepare(`SELECT a.status,a.request_json,r.content_json,j.dedupe_key FROM order_attempts a
    JOIN context_records r ON r.id=a.calculation_record_id JOIN jobs j ON j.attempt_id=a.id
    WHERE a.sent_at IS NOT NULL AND r.kind='calculation' AND j.status='queued' AND j.kind='reconcile_order'`).all();
  assert.equal(result.length, 1);
  assert.equal(result[0]?.status, "running");
  assert.equal(result[0]?.dedupe_key, `reconcile_order:${claim.attempt_ref}`);
  assert.equal(result[0]?.request_json, JSON.stringify(grant.request));
  assert.equal(JSON.parse(z.string().parse(result[0]?.content_json)).required_collateral, "50000");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

for (const action of ["withdraw", "unbind"] as const) {
  test(`${action} cancels claimed work and its unsent prepared request`, () => {
    using db = new DatabaseSync(":memory:");
    const order = approve_order_for_tests(db);
    const calculation = randomUUID();
    const now = Date.now();
    db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,schema_version,created_at)
      VALUES (?,'calculation',?,'demo-empty','{}','core',1,'{}',1,?)`).run(calculation, order.session_ref, now);
    db.prepare(`UPDATE jobs SET status='running',claim_generation=1,lease_owner=?,lease_expires_at=? WHERE kind='submit_order'`)
      .run(randomUUID(), now + 5000);
    db.prepare(`INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,
      request_json,calculation_record_id,status,schema_version,created_at) VALUES (?,?,'demo-empty',?,?,'synthetic-test',
      'place','{}',?,'prepared',1,?)`).run(randomUUID(), order.item_ref, order.session_ref, order.binding_ref, calculation, now);
    assert.equal(order[action]().state, action === "withdraw" ? "deferred" : "closing");
    assert.equal(db.prepare("SELECT status FROM jobs WHERE kind='submit_order'").get()?.status, "cancelled");
    assert.equal(db.prepare("SELECT status FROM order_attempts WHERE sent_at IS NULL AND revision=2").get()?.status, "failed");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });
}
