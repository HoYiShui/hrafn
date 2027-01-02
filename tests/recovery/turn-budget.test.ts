import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { registration_operations } from "../../src/watch/lifecycle.js";
import { market_watch_operations } from "../../src/watch/market.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, start_agent_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { start_http_fixture_for_tests } from "../scenarios/http-fixture.js";
import { web_fetch_page } from "../../src/contracts/research.js";
import { get_fraser_credit, get_turn_budget } from "../../src/agent/turn.js";
import { run_claim } from "../../src/runtime/run_lifecycle.js";
import { silence, start_model_for_tests, tool } from "../scenarios/watch-model-fixture.js";

const model = "synthetic-turn-budget";
type Entry = "General" | "Session" | "Watch";

// Trigger a real market observation before starting Core, without a live market feed.
function trigger_watch_for_tests(db: DatabaseSync) {
  const slot = Math.floor((Date.now() - 11_000) / 60_000) * 60_000;
  const now = slot - 120_000;
  function write<R>(operation: { run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, "write", 1, undefined, () => operation.run(db, args));
  }
  function post(operation: object) {
    const receipt = write(session_operations.record_session_command, { now, request_id: randomUUID(), origin: { channel: "http" }, operation });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({}).parse(JSON.parse(receipt.json).result);
  }
  const session_ref = z.uuid().parse(post({ kind: "create", args: { name: "Budget" } }).session_ref);
  const command = (command: unknown) => post({ kind: "command", session_ref, command });
  const proposal = command({ kind: "system_version", content: { trading_logic: "Review", entry_exit_conditions: "Discuss", position_management: "Observe" } });
  const system_version_ref = command(proposal.approve).version_ref;
  const draft = { kind: "observation", system_version_ref, scope: { kind: "session", session_ref }, purpose: "Review",
    trigger: { kind: "price_cross", instrument: "BTC", direction: "up", price: "100", cooldown_ms: 0 } };
  const { watch_ref } = command({ kind: "register_watch", args: { kind: "create", draft } });
  const [ticket] = registration_operations.list_pending_watches.run(db, undefined);
  assert.ok(ticket && ticket.watch_ref === watch_ref);
  assert.ok(write(registration_operations.record_registration, { ...ticket, now, market_watch: true }));
  for (const at of [slot - 60_000, slot]) {
    const checked_at_ms = at + 11_000;
    const tickets = market_watch_operations.list_due_market_watches.run(db, { slot: at });
    const readings = tickets.map(({ query }) => ({ query, sample: { kind: "best_bid", venue: "hyperliquid", network: "MAINNET",
      instrument_type: "perpetual", instrument: query.instrument, status: "current", observed_at_ms: checked_at_ms,
      source_time_ms: at, price: at === slot ? "101" : "99" } }));
    write(market_watch_operations.record_market_watch_samples, { slot: at, checked_at_ms, tickets, readings });
  }
  return z.uuid().parse(db.prepare("SELECT id FROM inbox_events WHERE kind='watch'").get()?.id);
}

async function start_core_for_tests(app: Awaited<ReturnType<typeof create_core_fixture_for_tests>>, env: NodeJS.ProcessEnv) {
  const core = app.launch(env);
  await wait_for_for_tests(() => core.stdout.includes('"kind":"core_ready"') || core.child.exitCode !== null, 30_000);
  assert.ok(core.stdout.includes('"kind":"core_ready"'));
}

async function run_turn_for_tests(t: TestContext, entry: Entry, finish: number) {
  const app = await create_core_fixture_for_tests(t);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  await initialize_connection(db, 1000);
  const watch = entry === "Watch" ? trigger_watch_for_tests(db) : undefined;
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await start_core_for_tests(app, runtime);
  async function send() {
    let scope = "";
    if (entry === "Session") {
      const session = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Budget" } });
      scope = `?scope=session:${z.object({ session_ref: z.uuid() }).parse(await session.json()).session_ref}`;
    }
    const response = await app.api(`/v1/messages${scope}`, { method: "POST", id: randomUUID(), body: { text: "Review" } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
  }
  const input = watch ?? await send();
  const read = entry === "General" ? "get_health_status" : watch ? "build_session_context" : "tool_search";
  const args = read === "tool_search" ? { query: "budget-fixture" } : {};
  let requests = 0;
  let bytes = 0;
  const port = await start_http_fixture_for_tests(t, (body, req, res) => {
    assert.equal(req.url, "/v1/messages");
    bytes += Buffer.byteLength(body);
    const done = ++requests >= finish;
    if (finish === 1101 && requests % 100 === 0) console.log(JSON.stringify({ entry, requests, bytes,
      last_bytes: Buffer.byteLength(body), ms: Math.round(performance.now() - started), sqlite: statSync(app.db).size }));
    const block = done ? watch ? silence : { type: "text", text: "Finished" } : tool(`r${requests}`, read, args);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason: done && !watch ? "end_turn" : "tool_use",
      usage: { input_tokens: 10, output_tokens: 8 }, content: [block] }));
  });
  const terminal = db.prepare(`SELECT r.id,r.status,r.error_json->>'$.kind' reason,e.semantic_status,j.status driver
    FROM inbox_events e JOIN agent_runs r ON e.run_id=r.id JOIN jobs j ON j.run_id=r.id AND j.kind='session_driver'
    WHERE e.id=? AND r.status IN ('succeeded','failed','cancelled')`);
  const started = performance.now();
  await start_agent_for_tests(t, { ...runtime, HRAFN_DB_PATH: app.db, TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model,
    TEST_MODEL_URL: `http://127.0.0.1:${port}`, TEST_MODEL_TIMEOUT: "12000" }, 30_000);
  // Revalidating 1100 growing histories can exceed an hour. Bound each wait
  // by actual model progress, and never let extra requests prolong the test.
  if (finish === 1101) {
    while (!terminal.get(input)) {
      const previous = requests;
      assert.ok(previous < finish, "dispatched past the exhausted Turn");
      await wait_for_for_tests(() => requests > previous || !!terminal.get(input), 120_000);
    }
  } else {
    await wait_for_for_tests(() => !!terminal.get(input), 900_000);
  }
  const result = terminal.get(input);
  assert.ok(result);
  const run = z.uuid().parse(result.id);
  const calls = db.prepare(`SELECT m.id,m.step_id,c.sequence FROM model_calls m JOIN checkpoints c ON c.id=m.input_checkpoint_id
    WHERE c.run_id=? ORDER BY c.sequence`).all(run);
  const checkpoints = db.prepare(`SELECT step_id,sequence,state_json->>'$.reason' reason,state_json->>'$.input_ref' input,
    state_json->>'$.model_call_ref' call FROM checkpoints WHERE run_id=? AND state_json->>'$.kind'='auto_continue' ORDER BY sequence`).all(run);
  const reads = db.prepare("SELECT count(*) n FROM tool_calls WHERE input_id=? AND tool_name=? AND status='succeeded'").get(input, read)?.n;
  t.diagnostic(JSON.stringify({ entry, finish, requests, calls: calls.length, reads, continuations: checkpoints.length, ...result,
    ms: Math.round(performance.now() - started), bytes, sqlite: statSync(app.db).size }));
  const exhausted = finish === 1101;
  const expected = exhausted ? 1100 : finish;
  assert.equal(requests, expected);
  assert.equal(calls.length, expected);
  assert.equal(reads, exhausted ? expected : expected - 1);
  assert.partialDeepStrictEqual(result, exhausted ? { status: "failed", reason: "step_limit", driver: "dead_letter" }
    : { status: "succeeded", semantic_status: "processed", driver: "succeeded" });
  assert.equal(checkpoints.length, Math.floor((expected - 1) / 100));
  for (const [index, checkpoint] of checkpoints.entries()) {
    const boundary = (index + 1) * 100;
    const prior = calls[boundary - 1]!;
    assert.partialDeepStrictEqual(checkpoint, { input, call: prior.id, step_id: prior.step_id });
    assert.equal(checkpoint.reason, "tool_calls");
    assert.ok(Number(prior.sequence) < Number(checkpoint.sequence) && Number(checkpoint.sequence) < Number(calls[boundary]!.sequence));
  }
}

test("FRASER reserves 24 distinct page advances per Run, usable only by the earning input", async t => {
  const app = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await start_core_for_tests(app, { ...runtime, NODE_OPTIONS: "--import=./tests/recovery/turn-fraser-transport.mjs" });
  const db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  t.after(() => db.close());
  const session = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "FRASER" } });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await session.json());
  async function send(text: string) {
    const result = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text } });
    return z.object({ event_ref: z.uuid() }).parse(await result.json()).event_ref;
  }
  const first = await send("Read one more page");
  const second = await send("Compare snapshots");
  await start_agent_for_tests(t, { ...runtime, ...llm.env, HRAFN_DB_PATH: app.db }, 30_000);
  let count = 1;
  let request = await llm.next(0);
  async function advance(blocks: object[], stop = "tool_use") {
    request.send(blocks, stop);
    await wait_for_for_tests(() => llm.requests.length > count, 60_000);
    request = await llm.next(count++);
  }
  async function page(block: object) {
    await advance([block]);
    const [result] = z.array(z.object({ content: z.string() })).parse(request.body.messages.at(-1)?.content);
    const saved = web_fetch_page.parse(JSON.parse(result!.content));
    assert.equal(saved.source, "fraser");
    return saved.coverage;
  }
  const url = "https://fraser.stlouisfed.org/title/consumer-price-index-6838/october-2026-742285/fulltext";
  const fetch = () => page(tool(`fetch-${count}`, "web_fetch", { url }));
  const read = (page_ref: string | null) => page(tool(`read-${count}`, "read_web_fetch", { page_ref }));
  // Keep the large page bodies near the boundary, after the ordinary reads.
  async function list_until(step: number) {
    while (count < step) await advance([tool(`list-${count}`, "list_watches", {})]);
  }
  await list_until(60);
  const unused = await read((await fetch()).next_page_ref);
  await advance([{ type: "text", text: "Reviewed" }], "end_turn");
  await list_until(72);
  const expected = [];
  for (let edition = 0; edition < 2; edition++) {
    let previous = await fetch();
    if (!edition) {
      const duplicate = await read(previous.next_page_ref);
      await advance([tool("invalid", "read_web_fetch", { page_ref: randomUUID() })]);
      assert.equal(duplicate.start, unused.start);
    }
    for (let i = 0; i < 12; i++) {
      previous = await read(previous.next_page_ref);
      expected.push([previous.snapshot_ref, previous.start]);
    }
  }
  assert.notEqual(expected[0]![0], expected[12]![0]);
  assert.equal(expected[0]![1], expected[12]![1]);
  // The first input left one reserved page unused. The next input owns 23 of the first 24.
  assert.equal(count, 100);
  await list_until(124);
  const steer = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(),
    body: { text: "Summarize the comparison", steer_event_ref: second } });
  assert.equal(steer.status, 201);
  const third = z.object({ event_ref: z.uuid() }).parse(await steer.json()).event_ref;
  await advance([tool("late-page", "read_web_fetch", { page_ref: randomUUID() })]);
  request.send([{ type: "text", text: "Compared" }], "end_turn");
  const terminal = db.prepare(`SELECT r.id,r.status FROM agent_runs r JOIN inbox_events a ON a.run_id=r.id
    JOIN inbox_events b ON b.run_id=r.id WHERE a.id=? AND b.id=? AND a.semantic_status='processed'
    AND b.semantic_status='processed' AND r.status='succeeded'`);
  await wait_for_for_tests(() => !!terminal.get(first, second), 60_000);
  const run = z.uuid().parse(terminal.get(first, second)?.id);
  const receipts = db.prepare(`SELECT status,count(*) n FROM tool_calls WHERE input_id=? AND tool_name='read_web_fetch'
    GROUP BY status ORDER BY status`).all(second);
  assert.deepEqual(receipts.map(row => [row.status, row.n]), [["failed", 1], ["succeeded", 25]]);
  const spent = db.prepare(`SELECT state_json->>'$.snapshot_ref' snapshot,state_json->>'$.start' start FROM checkpoints
    WHERE run_id=? AND state_json->>'$.kind'='fraser_step' ORDER BY sequence`).all(run);
  const resets = db.prepare(`SELECT state_json->>'$.input_ref' input,(SELECT count(*) FROM model_calls m JOIN checkpoints c
    ON c.id=m.input_checkpoint_id WHERE c.run_id=f.run_id AND c.sequence<f.sequence) calls
    FROM checkpoints f WHERE run_id=? AND state_json->>'$.kind'='auto_continue'`).all(run);
  t.diagnostic(JSON.stringify({ requests: llm.requests.length, spent: spent.length, resets }));
  assert.equal(llm.requests.length, 125);
  const ref = run_claim.shape.run_ref.parse(run);
  using replay = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  assert.equal(replay.prepare("SELECT run_id FROM inbox_events WHERE id=? AND semantic_status='processed'").get(third)?.run_id, ref);
  assert.equal(replay.prepare(`SELECT count(*) n FROM checkpoints WHERE run_id=? AND state_json->>'$.kind'='tool_skipped'
    AND state_json->>'$.tool_use_id'='late-page'`).get(ref)?.n, 1);
  for (const reader of [db, replay]) {
    assert.partialDeepStrictEqual(get_turn_budget(reader, ref), { continues: 1, steps: 2 });
    assert.deepEqual({ ...get_fraser_credit(reader, ref, first) }, { snapshot_ref: unused.snapshot_ref, start: unused.start });
    assert.equal(get_fraser_credit(reader, ref, second), undefined);
    assert.equal(get_fraser_credit(reader, ref, third), undefined);
  }
  t.diagnostic(JSON.stringify({ run, requests: llm.requests.length, reopened: true, skipped: "late-page",
    remaining: [first, second, third].map(input => Number(!!get_fraser_credit(replay, ref, input))),
    budget: get_turn_budget(replay, ref) }));
  assert.deepEqual(spent.map(row => [row.snapshot, row.start]), expected.slice(0, 23));
  assert.deepEqual(resets.map(row => [row.input, row.calls]), [[second, 123]]);
});

for (const finish of [13, 100, 101, 1101]) {
  for (const entry of ["General", "Session", "Watch"] as const) {
    test(`${entry} default turn budget ${finish}`, { skip: finish === 1101 && process.env.HRAFN_TEST_TURN_EXHAUSTION !== "1" },
      t => run_turn_for_tests(t, entry, finish));
  }
}
