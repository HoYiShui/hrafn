import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { api_principal, post_user_message } from "../../src/adapters/http/protocol.js";
import { project_desktop_watch } from "../../src/context/desktop-history.js";
import { build_market_watch_close_label } from "../../src/watch/close-display.js";
import { public_market_identity } from "../../src/contracts/market.js";
import { market_watch_source } from "../../src/contracts/watch.js";
import { ingress_operations } from "../../src/runtime/ingress.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { current_market_watch } from "../../src/watch/lifecycle.js";
import { market_watch_operations, read_market_watch_samples } from "../../src/watch/market.js";

const minute = 60_000;
const close = Math.floor(Date.now() / (15 * minute)) * 15 * minute - 15 * minute;
const start = close - 4 * minute - 1;
const market = { ...public_market_identity, instrument: "BTC" };
const operations = { ...session_operations, ...market_watch_operations, ...ingress_operations };

function setup_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "watch-retest-"));
  const path = join(dir, "test.sqlite");
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  function restart() { db.close(); db = new DatabaseSync(path); }
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args?: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  function command(operation: object, now = start) {
    const result = execute(operations.record_session_command, { operation, origin: { channel: "http" }, request_id: randomUUID(), now });
    assert.equal(result.kind, "receipt");
    return z.looseObject({ state: z.string() }).parse(JSON.parse(result.json).result);
  }
  const session_ref = z.uuid().parse(command({ kind: "create", args: { name: "Chart" } }).session_ref);
  const scope_ref = db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id;
  const post = (body: unknown, now = start) => command({ kind: "command", session_ref, command: body }, now);
  function approve_version(trading_logic: string, now = start) {
    const prior = db.prepare("SELECT default_version_id FROM trading_sessions WHERE id=?").get(session_ref)?.default_version_id;
    const episode = randomUUID();
    if (prior) {
      for (const { id } of db.prepare(`SELECT id FROM inbox_events WHERE scope_id=? AND kind='user_message'
        AND semantic_status='pending'`).all(z.uuid().parse(scope_ref))) {
        assert.equal(post({ kind: "withdraw_text", input_ref: id }, now).state, "withdrawn");
      }
      const opening = randomUUID();
      const closure = randomUUID();
      for (const id of [opening, closure]) db.prepare(`INSERT INTO context_records
        (id,kind,session_id,scope_json,source,source_revision,revision,content_json,schema_version,created_at)
        VALUES (?,'evidence',?,'{}','synthetic','1',1,'{}',1,?)`).run(id, session_ref, start);
      db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
        closure_record_id,started_at,finished_at) SELECT ?,id,system_id,?,'ended',?,?,?,? FROM trading_sessions WHERE id=?`)
        .run(episode, prior, opening, closure, start, now, session_ref);
    }
    const proposal = post({ kind: "system_version", ...(prior && { completed_episode_refs: [episode] }),
      content: { trading_logic, entry_exit_conditions: "Review", position_management: "Discuss" } }, now);
    assert.ok(proposal.approve);
    const confirmed = post(proposal.approve, now);
    assert.equal(confirmed.state, "confirmed", JSON.stringify(confirmed));
    return z.uuid().parse(confirmed.version_ref);
  }
  const system_version_ref = approve_version("Watch");
  function draft(price: string | undefined, options: object = {}, annotation: object = { kind: "horizontal_line", start_ms: close - 15 * minute, price }) {
    const message = post_user_message.parse({ text: "观察原图", discussion: { ...market, interval: "15m", as_of_ms: start,
      annotations: [annotation] } });
    const event = execute(operations.record_inbound_event, { received_at: start, authorization: { scope_ref, source: "http", principal: api_principal },
      event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify(message) } });
    assert.equal(event.kind, "accepted");
    return { kind: "observation", system_version_ref, scope: { kind: "session", session_ref }, purpose: "Review BTC",
      trigger: { kind: "chart_retest", instrument: "BTC", price, direction: "up", interval: "15m",
        line: { event_ref: event.event_ref, annotation_index: 0 }, ...options } };
  }
  function state(ref: string) {
    return z.object({ status: z.string(), revision: z.int(), trigger_generation: z.int(), reason: z.string().nullable() })
      .parse(db.prepare("SELECT *,registration_json->>'$.reason' reason FROM watches WHERE id=?").get(ref));
  }
  const target = (watch_ref: string) => ({ kind: "observation", watch_ref, expected_revision: state(watch_ref).revision, reason: "调整观察" });
  function register_draft(value: ReturnType<typeof draft>, previous?: string, now = start) {
    const receipt = post(previous ? { kind: "replace_watch", args: { ...target(previous), draft: value } }
      : { kind: "register_watch", args: { kind: "create", draft: value } }, now);
    const pending = execute(operations.list_pending_watches).find(w => w.watch_ref === receipt.watch_ref);
    assert.ok(pending);
    assert.equal(execute(operations.record_registration, { ...pending, market_watch: true, now }), true);
    return pending.watch_ref;
  }
  const register = (price: string, options: object = {}, previous?: string, now = start) => register_draft(draft(price, options), previous, now);
  async function prepare(index: number, price: string | null) {
    const slot = close + index * minute;
    const tickets = execute(operations.list_due_market_watches, { slot });
    const observed_at_ms = slot + 11_000;
    const readings = await read_market_watch_samples(price === null ? undefined : {
      async get_market_snapshot() {
        return { ...market, observed_at_ms, kind: "market_snapshot", basis: "perpetual_asset_context_and_l2", status: "observed",
          book: { status: "current", source_time_ms: observed_at_ms, observed_at_ms, best_bid: { price } } };
      },
      async get_candles({ interval, as_of_ms, limit }) {
        return { ...market, observed_at_ms, interval, as_of_ms, requested_count: limit, kind: "candles", basis: "perpetual_trade_ohlcv",
          status: "current", source_time_ms: slot, missing_count: limit - 1, forming_excluded: false,
          candles: [{ open_time_ms: slot - 15 * minute, close_time_ms: slot, open: "99", high: "120", low: "90", close: price, volume: "1" }] };
      },
    }, tickets, slot, new AbortController().signal);
    return () => execute(operations.record_market_watch_samples, { slot, tickets, readings, checked_at_ms: observed_at_ms });
  }
  const sample = async (index: number, price: string | null) => (await prepare(index, price))();
  const checks = (ref: string) => db.prepare(`SELECT id,content_json->>'stage' stage,content_json->>'disposition' disposition,
    content_json->>'$.prior.touch.record_ref' touch,content_json->>'$.prior.close.record_ref' confirmation,
    content_json->>'$.next.interruption_ref' interruption,content_json->>'$.sample.reason' sample_reason,
    content_json->>'$.projected_price' projected_price,content_json->>'$.skipped_slots' skipped_slots
    FROM context_records WHERE source=? AND scope_json->>'watch_ref'=? ORDER BY rowid`)
    .all(market_watch_source, ref);
  const events = () => db.prepare(`SELECT e.id,${current_market_watch} current,json_array_length(payload_json,'$.checks') checks
    FROM inbox_events e WHERE source=? ORDER BY seq`).all(market_watch_source);
  const chart = (watch_ref: string) => project_desktop_watch(db, session_ref, { watch_ref })?.chart_line;
  const desktop_detail = (watch_ref: string) => {
    const row = db.prepare(`SELECT id watch_ref, registration_json->>'$.detail' detail FROM watches WHERE id=?`).get(watch_ref);
    assert.ok(row);
    return project_desktop_watch(db, session_ref, row)?.detail;
  };
  const advance = () => execute(operations.advance_watches);
  const latest_event = () => JSON.parse(z.string().parse(db.prepare(`SELECT payload_json FROM inbox_events
    WHERE source=? ORDER BY seq DESC LIMIT 1`).get(market_watch_source)?.payload_json));
  return { post, register, register_draft, chart, desktop_detail, draft, target, state, restart, approve_version, prepare, sample, checks, events, latest_event, advance };
}

test("original chart line stays silent, replacement survives reopen and emits one linked retest", async t => {
  const f = setup_for_tests(t);
  const old = f.register("110");
  await f.sample(-4, "99");
  await f.sample(-3, "101");
  const late = await f.prepare(-2, "110");
  const ref = f.register("100", {}, old, close - 2 * minute - 1);
  late();
  assert.equal(f.chart(old)?.price, "110");
  assert.equal(f.chart(ref)?.price, "100");
  assert.equal(f.state(old).status, "superseded");
  assert.deepEqual(f.checks(old).map(r => r.stage), ["waiting", "waiting"]);
  assert.equal(f.events().length, 0);
  await f.sample(-2, "99");
  await f.sample(-1, "100.1");
  f.restart();
  await f.sample(0, "101");
  assert.equal(f.events().length, 0);
  const commit = await f.prepare(1, "100");
  commit();
  f.restart();
  commit();
  await f.sample(2, "99");
  const rows = f.checks(ref);
  assert.deepEqual(rows.map(r => r.stage), ["waiting", "touched", "confirmed", "retested"]);
  assert.equal(rows[3]?.touch, rows[1]?.id);
  assert.equal(rows[3]?.confirmation, rows[2]?.id);
  assert.equal(f.state(ref).trigger_generation, 1);
  assert.equal(f.state(ref).status, "completed");
  assert.deepEqual(f.events().map(r => r.current), [1]);
  t.diagnostic(JSON.stringify({ original: f.checks(old), replacement: rows, events: f.events() }));
});

test("missing close and repeated outage across reopen produce one interruption and no confirmation", async t => {
  const f = setup_for_tests(t);
  const ref = f.register("100");
  for (let i = -4; i < 0; i++) await f.sample(i, "100");
  await f.sample(0, null);
  f.restart();
  await f.sample(1, null);
  assert.deepEqual(f.events().map(r => r.current), [1]);
  await f.sample(2, "102");
  assert.deepEqual(f.events().map(r => r.current), [0]);
  const rows = f.checks(ref);
  assert.deepEqual(rows.slice(-3).map(r => r.stage), ["interrupted", "interrupted", "waiting"]);
  assert.equal(rows[5]?.interruption, rows[4]?.id);
  assert.equal(f.state(ref).trigger_generation, 0);
  assert.equal(f.events().length, 1);
  t.diagnostic(JSON.stringify(rows.slice(-3)));
});

test("skipping a minute before a valid close cannot confirm a pre-restart touch", async t => {
  const f = setup_for_tests(t);
  const ref = f.register("100");
  await f.sample(-4, "100");
  f.restart();
  await f.sample(0, "101");
  assert.equal(f.checks(ref).at(-1)?.stage, "interrupted");
  assert.equal(f.state(ref).trigger_generation, 0);
});

test("revoking one pending close preserves its sibling, a post-close gap cannot become a retest", async t => {
  const f = setup_for_tests(t);
  const cancelled = f.register("100");
  const sibling = f.register("100");
  for (let i = -4; i < 0; i++) await f.sample(i, "100");
  const close_commit = await f.prepare(0, "101");
  assert.equal(f.post({ kind: "cancel_watch", args: f.target(cancelled) }, close).state, "cancelled");
  close_commit();
  assert.equal(f.checks(cancelled).at(-1)?.stage, "touched");
  assert.equal(f.checks(sibling).at(-1)?.stage, "confirmed");
  f.restart();
  await f.sample(2, "100");
  assert.equal(f.checks(sibling).at(-1)?.stage, "interrupted");
  assert.equal(f.state(sibling).trigger_generation, 0);
  assert.deepEqual(f.events().map(event => event.checks), [1]);
});

test("invalid line, stale revision, pause, resume, expiry and in-flight version revocation", async t => {
  const f = setup_for_tests(t);
  const mismatch = f.draft("100", { price: "101" });
  assert.notEqual(f.post({ kind: "register_watch", args: { kind: "create", draft: mismatch } }).state, "registered");
  const ref = f.register("100", { expires_at_ms: close });
  const stale = f.target(ref);
  await f.sample(-4, "100");
  const late = await f.prepare(-3, "101");
  assert.notEqual(f.post({ kind: "pause_watch", args: stale }).state, "paused");
  assert.equal(f.post({ kind: "pause_watch", args: f.target(ref) }, close - 3 * minute).state, "paused");
  late();
  assert.equal(f.post({ kind: "resume_watch", args: f.target(ref) }, close - 2 * minute - 1).state, "resumed");
  await f.sample(-2, "101");
  assert.deepEqual(f.checks(ref).map(r => r.stage), ["touched", "waiting"]);
  await f.sample(-1, "100");
  await f.sample(0, "101");
  f.advance();
  assert.equal(f.state(ref).reason, "expired");
  const other = f.register("105", {}, undefined, close - minute - 1);
  await f.sample(-1, "105");
  const pending = await f.prepare(0, "106");
  f.approve_version("Changed", close);
  pending();
  f.advance();
  assert.equal(f.state(other).status, "cancelled");
  assert.deepEqual(f.checks(other).map(r => r.stage), ["touched"]);
  assert.equal(f.events().length, 0);
});

test("same-slot opposing lines share a close, invalidation wins over retest and revoked output is stale", async t => {
  const f = setup_for_tests(t);
  const up = f.register("100", { invalidation_price: "98", min_close_volume: "1" });
  const thin = f.register("100", { min_close_volume: "1.0000000000000000001" });
  const down = f.register("100", { direction: "down" });
  for (let i = -4; i < 0; i++) await f.sample(i, "100");
  await f.sample(0, "101");
  assert.equal(f.checks(up).at(-1)?.stage, "confirmed");
  assert.equal(f.checks(down).at(-1)?.stage, "invalidated");
  assert.equal(f.checks(thin).at(-1)?.stage, "invalidated");
  assert.equal(f.state(thin).trigger_generation, 0);
  assert.deepEqual(f.events().map(r => r.checks), [3]);
  await f.sample(1, "98");
  assert.equal(f.checks(up).at(-1)?.stage, "invalidated");
  assert.equal(f.state(up).trigger_generation, 0);
  assert.equal(f.state(down).trigger_generation, 0);
  assert.equal(f.checks(up).at(-1)?.disposition, "invalidated");
  assert.equal(f.events().at(-1)?.current, 1);
  f.approve_version("Revoked", close + 2 * minute);
  assert.ok(f.events().every(event => event.current === 0));
});

const rising_line = { kind: "trend_line", start_ms: close - 15 * minute, start_price: "85", end_ms: close - 5 * minute, end_price: "95" };

test("a repeating trend projection stays exact in the receipt but readable in the reminder", async t => {
  const f = setup_for_tests(t);
  const watch = f.register_draft(f.draft(undefined, {}, rising_line));
  for (const [offset, price] of [[-4, "96"], [-3, "98"], [-2, "99"], [-1, "100"], [0, "101"], [1, "101"]] as const) {
    await f.sample(offset, price);
  }
  assert.equal(f.state(watch).trigger_generation, 1);
  const event = f.latest_event();
  assert.partialDeepStrictEqual(event, { checks: [{ projected_price: "60710000/600000" }] });
  const label = build_market_watch_close_label(event);
  assert.match(label ?? "", /线价 ≈97\.183333[\s\S]*线价 100[\s\S]*线价 ≈101\.18333/);
  assert.doesNotMatch(label ?? "", /\d+\/\d+/);
  assert.match(z.string().parse(f.desktop_detail(watch)), /采样线价 ≈101\.18333$/);
  assert.deepEqual(event, f.latest_event());
});

test("a missing trend-line close resets the trace across restart", async t => {
  const f = setup_for_tests(t);
  const flat = f.draft("95", {}, rising_line);
  assert.notEqual(f.post({ kind: "register_watch", args: { kind: "create", draft: flat } }).state, "registered");
  const missing = f.register_draft(f.draft(undefined, {}, rising_line));
  for (const [offset, price] of [[-4, "96"], [-3, "98"], [-2, "99"], [-1, "100"]] as const) await f.sample(offset, price);
  await f.sample(0, null);
  f.restart();
  await f.sample(1, null);
  assert.equal(f.events().length, 1);
  await f.sample(2, "101");
  const gap = f.checks(missing);
  assert.deepEqual(gap.map(row => row.stage), ["waiting", "touched", "touched", "touched", "interrupted", "interrupted", "waiting"]);
  assert.partialDeepStrictEqual(gap[1], { projected_price: "58310000/600000" });
  assert.partialDeepStrictEqual(gap[4], { sample_reason: "source_unavailable", interruption: gap[4]?.id });
  assert.equal(gap[5]?.interruption, gap[4]?.id);
  assert.equal(f.events()[0]?.current, 0);
  assert.equal(f.state(missing).trigger_generation, 0);
  t.diagnostic(JSON.stringify({ mode: "controlled_missing_close", watch_ref: missing, gap, events: f.events() }));
});

test("trend-line confirmation must be strict and a withdrawn original fences an in-flight sample", async t => {
  const f = setup_for_tests(t);
  const withdrawn = f.draft(undefined, {}, rising_line);
  const old = f.register_draft(withdrawn);
  const sibling = f.register_draft(f.draft(undefined, {}, rising_line));
  for (const [offset, price] of [[-4, "96"], [-3, "98"], [-2, "99"], [-1, "100"]] as const) await f.sample(offset, price);
  const commit_close = await f.prepare(0, "100");
  assert.equal(f.post({ kind: "withdraw_text", input_ref: withdrawn.trigger.line.event_ref }, close).state, "withdrawn");
  commit_close();
  commit_close();
  f.advance();
  assert.deepEqual(f.checks(old).map(row => row.stage), ["waiting", "touched", "touched", "touched"]);
  assert.equal(f.state(old).status, "cancelled");
  const rejected = f.checks(sibling).at(-1);
  assert.partialDeepStrictEqual(rejected, { stage: "invalidated", projected_price: "100", disposition: "invalidated" });
  assert.equal(f.state(sibling).trigger_generation, 0);
  assert.deepEqual(f.events().map(event => event.checks), [1]);
  t.diagnostic(JSON.stringify({ mode: "controlled_revocation_and_strict_close", withdrawn_watch_ref: old, sibling_watch_ref: sibling,
    withdrawn_receipts: f.checks(old), rejected, events: f.events() }));
});
