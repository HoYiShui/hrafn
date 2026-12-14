import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { read_inspect_target } from "../../src/cli/inspect-details.js";
import type { MarketWatchSource } from "../../src/contracts/market-watch.js";
import { market_watch_reply, market_watch_source, positive_price, type ObservationDraft } from "../../src/contracts/watch.js";
import { enqueue_market_watch_input, market_watch_recheck_key } from "../../src/runtime/market-watch.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { dismiss_stale_events } from "../../src/watch/lifecycle.js";
import { get_market_watch_slot, market_watch_operations, read_market_watch_samples } from "../../src/watch/market.js";
import { run_entry_for_tests } from "./core-fixture.js";

const private_text = "synthetic-market-inspect-private";
const threshold = positive_price.parse("100.00000000000000000001");
const bid_below = "99.12345678901234567890";
const bid_above = "101.12345678901234567890";
const passive_threshold = positive_price.parse("212.12345678901234567890");
const minute = 60_000;
const hour = 60 * minute;
const close = 1_800_000_000_000;
const route = { channel: "telegram", chat_id: `${private_text}-chat`, topic: { kind: "topic", thread_id: `${private_text}-topic` } };
const as_id = z.uuid();
const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8");

function create_database_for_tests(t: TestContext) {
  const home = mkdtempSync(join(import.meta.dirname, ".market-inspect-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "isolated.sqlite");
  const db = new DatabaseSync(path);
  db.exec(schema);
  async function inspect(kind: "watch" | "run" | "scope", ref: string, ...args: string[]) {
    const { status, signal, stdout, stderr } = await run_entry_for_tests("src/cli/main.ts",
      ["inspect", kind, ref, "--db", path, ...args], { HOME: home, TMPDIR: home, TSX_DISABLE_CACHE: "1" }).finished;
    assert.equal(signal, null);
    assert.equal(status, 0, stderr);
    assert.equal(stderr, "");
    assert.equal(stdout.trimEnd().split("\n").length, 1);
    for (const secret of [private_text, threshold, passive_threshold, bid_below, bid_above,
      "chat_id", "thread_id", "cooldown_ms", "payload_json"]) {
      assert.ok(!stdout.includes(secret), `inspect exposed ${secret}`);
    }
    return JSON.parse(stdout);
  }
  return { db, inspect };
}

function seed_session_for_tests(db: DatabaseSync) {
  const session = randomUUID(), scope = randomUUID(), version = randomUUID(), foreign_session = randomUUID(), foreign_scope = randomUUID();
  const system = randomUUID(), foreign_system = randomUUID();
  db.exec(`BEGIN;
    INSERT INTO trading_systems VALUES ('${system}','${private_text}','active',1,1), ('${foreign_system}','${private_text}','active',1,1);
    INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
      VALUES ('${session}','${system}','active','${JSON.stringify(route)}',1,1), ('${foreign_session}','${foreign_system}','active','{}',1,1);
    INSERT INTO conversation_scopes VALUES ('${scope}','session','${session}',1), ('${foreign_scope}','session','${foreign_session}',1);
    INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,schema_version,received_at,semantic_status)
      VALUES ('approval','${scope}','http','approval','user_message',1,'{}','{}',1,1,'pending');
    INSERT INTO proposals VALUES ('proposal','${session}','presented',1);
    INSERT INTO proposal_items (id,proposal_id,session_id,system_id,kind,intent_json,schema_version,status,created_at)
      VALUES ('item','proposal','${session}','${system}','system_version','{}',1,'proposed',1);
    INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,replacement_map_json,schema_version,created_at)
      VALUES ('view','proposal','${session}',1,'{}','{}','[]',1,1);
    INSERT INTO proposal_view_items VALUES ('view','item','proposal','${session}',0);
    UPDATE proposal_views SET sealed_at=1 WHERE id='view';
    INSERT INTO proposal_decisions (id,request_id,view_id,proposal_id,session_id,input_id,action,outcome,selection_count,
      first_selected_item_id,principal_json,result_json,schema_version,created_at)
      VALUES ('decision','approval','view','proposal','${session}','approval','approve','accepted',1,'item','{}','{}',1,1);
    INSERT INTO proposal_decision_items VALUES ('decision','view','item','proposal','${session}',0,1);
    UPDATE proposal_items SET approval_decision_id='decision',approved_view_id='view',status='completed' WHERE id='item';
    INSERT INTO system_versions VALUES ('${version}','${system}',1,1,'{}','{}','item',1);
    UPDATE trading_sessions SET default_version_id='${version}' WHERE id='${session}';
    COMMIT;`);
  function register(trigger: ObservationDraft["trigger"], registered_at = close - 3 * minute) {
    const watch = randomUUID();
    const watch_scope = { kind: "session", session_ref: session };
    const draft = { kind: "observation", system_version_ref: version, scope: watch_scope, purpose: private_text, condition: private_text, trigger };
    db.prepare(`INSERT INTO watches (id,session_id,system_id,pinned_version_id,kind,intent_json,scope_json,registration_json,
      capability_status,status,schema_version,created_at) VALUES (?,?,'${system}',?,'observation',?,?,?,'degraded','active',1,?)`)
      .run(watch, session, version, JSON.stringify(draft), JSON.stringify(watch_scope),
        JSON.stringify({ registration: "registered", market_registered_at_ms: registered_at }), registered_at);
    return watch;
  }
  return { session, scope, version, foreign_session, foreign_scope, register };
}

function start_run_for_tests(db: DatabaseSync, scope: string, input: string, at: number) {
  const run = randomUUID(), boundary = randomUUID(), checkpoint = randomUUID(), step = randomUUID();
  db.prepare(`INSERT INTO agent_runs (id,scope_id,status,created_at,started_at,claim_generation,lease_owner,lease_expires_at)
    VALUES (?,?,'running',?,?,1,?,?)`).run(run, scope, at, at, private_text, at + minute);
  db.prepare(`INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at,finished_at)
    VALUES (?,?,0,'input_boundary','succeeded','[]',1,?,?),(?,?,1,'model','succeeded','[]',1,?,?)`)
    .run(boundary, run, at, at, step, run, at, at);
  db.prepare(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at) VALUES (?,?,?,1,1,?,?)`)
    .run(checkpoint, run, boundary, JSON.stringify({ version: 1, kind: "run_input", visible_input_refs: [input], active_input_ref: input }), at);
  db.prepare(`UPDATE inbox_events SET run_id=?,incorporated_at=?,incorporated_checkpoint_id=? WHERE id=?`).run(run, at, checkpoint, input);
  return { run, step, checkpoint };
}

function record_outcome_for_tests(db: DatabaseSync, input: string, session: string, outcome: object, message_ref: string | null, at: number) {
  db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=?,processing_json=? WHERE id=?`)
    .run(at, JSON.stringify({ kind: "session", result: { session_ref: session }, message_ref, basis: private_text, outcome }), input);
}

function record_delivery_for_tests(db: DatabaseSync, id: string, scope: string, key: string, target: object, at: number,
  status: "sent" | "queued" | "response_lost" = "sent") {
  const result = status === "sent" ? { kind: "sent", remote_message_id: private_text }
    : status === "response_lost" ? { kind: "response_lost" } : null;
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,status,schema_version,
    attempts,next_attempt_at,created_at,finished_at,result_remote_message_id,delivery_result_json)
    VALUES (?,?,?,?,?,?,1,?,?,?,?,?,?)`)
    .run(id, scope, key, JSON.stringify(target), JSON.stringify({ text: private_text }), status, Number(status !== "queued"),
      at, at, status === "sent" ? at : null, status === "sent" ? private_text : null, result && JSON.stringify(result));
}

function record_reply_for_tests(db: DatabaseSync, scope: string, session: string, event: string, at: number,
  status: "sent" | "queued" | "response_lost" = "sent", target: object = route) {
  const { run } = start_run_for_tests(db, scope, event, at);
  const message = randomUUID();
  record_outcome_for_tests(db, event, session, { kind: "reply" }, message, at);
  record_delivery_for_tests(db, message, scope, `${market_watch_reply}${event}`, target, at, status);
  db.prepare(`UPDATE agent_runs SET status='succeeded',finished_at=?,lease_owner=NULL,lease_expires_at=NULL WHERE id=?`).run(at, run);
  return { run, message };
}

const market_input_for_tests = z.object({ id: as_id, seq: z.int(), received_at: z.int(), payload_json: z.string() });
function get_market_input_for_tests(db: DatabaseSync, key: string) {
  return market_input_for_tests.parse(db.prepare(`SELECT id,seq,received_at,payload_json FROM inbox_events
    WHERE source=? AND source_event_id=?`).get(market_watch_source, key));
}

function cancel_watches_for_tests(db: DatabaseSync, at: number, ...watches: string[]) {
  db.exec("BEGIN IMMEDIATE");
  const cancel = db.prepare(`UPDATE watches SET revision=revision+1,status='cancelled',finished_at=? WHERE id=?`);
  for (const watch of watches) cancel.run(at, watch);
  dismiss_stale_events(db, null, at);
  db.exec("COMMIT");
}

const cross_trigger = { kind: "price_cross", instrument: "BTC", price: threshold, direction: "up", cooldown_ms: 4 * minute } as const;

function market_sampler_for_tests(writer: DatabaseSync) {
  return async function sample(offset: number, price: string | null, source_offset_ms = 0) {
    const slot = close + offset * minute;
    const checked_at_ms = slot + 11_000;
    const source: MarketWatchSource = {
      async get_market_snapshot({ instrument }) {
        return { kind: "market_snapshot", venue: "hyperliquid", network: "MAINNET", instrument, instrument_type: "perpetual",
          basis: "perpetual_asset_context_and_l2", status: "observed", observed_at_ms: slot + 100,
          book: price === null ? { status: "missing" } : { status: "current", observed_at_ms: slot + 100, source_time_ms: slot + source_offset_ms,
            best_bid: { price } } };
      },
      async get_candles({ limit, ...query }) {
        return { ...query, kind: "candles", venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual",
          basis: "perpetual_trade_ohlcv", status: "current", observed_at_ms: checked_at_ms, source_time_ms: slot,
          requested_count: limit, missing_count: limit - 1, forming_excluded: false, candles: [{ open_time_ms: slot - hour, close_time_ms: slot,
            open: bid_below, high: bid_above, low: bid_below, close: bid_above, volume: "2" }] };
      },
    };
    const tickets = market_watch_operations.list_due_market_watches.run(writer, { slot });
    const readings = await read_market_watch_samples(source, tickets, slot, new AbortController().signal);
    writer.exec("BEGIN IMMEDIATE");
    market_watch_operations.record_market_watch_samples.run(writer, { slot, checked_at_ms, tickets, readings });
    writer.exec("COMMIT");
  };
}

test("inspect preserves a missed market slot after the sampling clock moves backward", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { session, scope, register } = seed_session_for_tests(writer);
  const slot = get_market_watch_slot(Date.parse("2027-01-15T12:01:10.000Z"));
  const checked_at_ms = Date.parse("2027-01-15T12:00:59.000Z");
  assert.equal(slot, Date.parse("2027-01-15T12:01:00.000Z"));
  const bid = register(cross_trigger, slot - minute);
  const candle = register({ kind: "candle_close", instrument: "BTC", interval: "1h" }, slot - 2 * hour);
  const tickets = market_watch_operations.list_due_market_watches.run(writer, { slot });
  const readings = await read_market_watch_samples(undefined, tickets, slot, new AbortController().signal);
  run_transaction(writer, "write", 1, undefined,
    () => market_watch_operations.record_market_watch_samples.run(writer, { slot, checked_at_ms, tickets, readings }));
  const find_receipt = writer.prepare(`SELECT id,json_remove(content_json,'$.slot_ms','$.checked_at_ms') check_json,observed_at
    FROM context_records WHERE source=? AND scope_json->>'$.watch_ref'=?`);
  assert.deepEqual(writer.prepare("SELECT id FROM inbox_events WHERE source=?").all(market_watch_source), []);
  const watches = [[bid, slot, 0], [candle, slot - minute, 1]] as const;
  const checks = watches.map(([watch, as_of_ms, skipped_slots]) => {
    const saved = z.object({ id: as_id, check_json: z.string(), observed_at: z.null() }).parse(find_receipt.get(market_watch_source, watch));
    const check = JSON.parse(saved.check_json);
    assert.partialDeepStrictEqual(check, { query: { as_of_ms }, skipped_slots,
      sample: { status: "unknown", reason: "missed_slot" }, disposition: "unknown" });
    return { ...check, record_ref: saved.id };
  });
  enqueue_market_watch_input(writer, session, slot, checks, checked_at_ms);
  const forged = get_market_input_for_tests(writer, `${session}:${slot}`);
  const { run } = record_reply_for_tests(writer, scope, session, forged.id, slot);
  for (const [watch, as_of_ms, skipped_slots] of watches) {
    assert.partialDeepStrictEqual(await inspect("watch", watch), { sample_history: "recorded", trigger_state: "not_triggered",
      market_checks: { rows: [{ state: "recorded", slot_ms: slot, checked_at_ms, as_of_ms, skipped_slots,
        sample: { state: "missing", reason: "missed_slot" }, disposition: "unknown", input: null }], truncated: false },
      triggers: { rows: [], truncated: false }, deliveries: { rows: [], truncated: false } });
  }
  assert.partialDeepStrictEqual(await inspect("run", run), { deliveries: { rows: [], truncated: false } });
});

test("inspect rejects a rollback receipt that skips the watch registration slot", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { register } = seed_session_for_tests(writer);
  const registered_at_ms = Date.parse("2027-01-15T12:00:00.000Z");
  const slot = get_market_watch_slot(registered_at_ms + minute + 10_000);
  const checked_at_ms = slot - 1_000;
  const watch = register(cross_trigger, registered_at_ms);
  const tickets = market_watch_operations.list_due_market_watches.run(writer, { slot });
  run_transaction(writer, "write", 1, undefined,
    () => market_watch_operations.record_market_watch_samples.run(writer, { slot, checked_at_ms, tickets, readings: [] }));
  writer.exec(`DROP TRIGGER context_records_no_update;
    UPDATE context_records SET content_json=json_set(content_json,'$.skipped_slots',1) WHERE source='${market_watch_source}';`);
  assert.partialDeepStrictEqual(await inspect("watch", watch), { sample_history: "unknown", market_checks: { rows: [
    { state: "unknown", sample: { state: "unknown", reason: null }, skipped_slots: null, input: null },
  ], truncated: false } });
});

test("inspect keeps a missing check and its delivery in a batch with a market trigger", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { session, scope, register } = seed_session_for_tests(writer);
  const bid = register(cross_trigger);
  const candle = register({ kind: "candle_close", instrument: "BTC", interval: "1h" }, close - hour);
  await market_sampler_for_tests(writer)(0, null);
  const input = get_market_input_for_tests(writer, `${session}:${close}`);
  const { message, run } = record_reply_for_tests(writer, scope, session, input.id, input.received_at);
  const deliveries = { rows: [{ message_ref: message, event_ref: input.id, status: "sent" }], truncated: false };
  assert.partialDeepStrictEqual(await inspect("watch", bid), { sample_history: "recorded", trigger_state: "not_triggered",
    market_checks: { rows: [{ state: "recorded", sample: { state: "missing", reason: "no_fresh_data" },
      input: { event_ref: input.id, check_count: 2 } }] }, triggers: { rows: [] }, deliveries });
  assert.partialDeepStrictEqual(await inspect("watch", candle), { trigger_state: "recorded",
    triggers: { rows: [{ event_ref: input.id, evidence: { disposition: "triggered" }, check_count: 2 }] }, deliveries });
  assert.partialDeepStrictEqual(await inspect("run", run), { deliveries });
});

test("inspect watch bounds market delivery lookups to candidate Inbox events", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { session, scope, foreign_session, foreign_scope, register } = seed_session_for_tests(writer);
  const watch = register(cross_trigger);
  register({ kind: "candle_close", instrument: "BTC", interval: "1h" }, close - hour);
  const sample = market_sampler_for_tests(writer);
  await sample(-1, bid_below);
  const baseline = z.object({ check_json: z.string(), created_at: z.int() }).parse(writer.prepare(
    `SELECT json_set(json_remove(content_json,'$.slot_ms','$.checked_at_ms'),'$.record_ref',id) check_json, created_at
    FROM context_records WHERE source=? AND scope_json->>'$.watch_ref'=?`).get(market_watch_source, watch));

  const prepare = writer.prepare.bind(writer);
  const visits = new Map<string, number>();
  writer.function("count_delivery_input", (scope_id, source) => {
    if (source === "http" && typeof scope_id === "string") visits.set(scope_id, (visits.get(scope_id) ?? 0) + 1);
    return 1;
  });
  let measured_queries = 0;
  t.mock.method(writer, "prepare", (sql: string) => {
    if (!sql.includes("SELECT e.id input_id") || !sql.includes("SELECT DISTINCT event_id FROM market_attempts")) return prepare(sql);
    const measured = sql.replace("ON e.id=a.event_id", "ON count_delivery_input(e.scope_id,e.source) AND e.id=a.event_id");
    assert.notEqual(measured, sql);
    measured_queries++;
    return prepare(measured);
  });

  for (const [session_ref, scope_id] of [[foreign_session, foreign_scope], [session, scope]] as const) {
    run_transaction(writer, "write", 1, undefined, () => {
      for (let index = 0; index < 128; index++) {
        const result = session_operations.record_session_command.run(writer, { origin: { channel: "http" },
          request_id: randomUUID(), now: close + index, operation: { kind: "command", session_ref, command: { kind: "list_watches" } } });
        assert.equal(result.kind, "receipt");
        assert.equal(JSON.parse(result.json).result.state, "watches");
      }
    });
    assert.equal(writer.prepare(`SELECT count(*) total FROM outbox_messages
      WHERE scope_id=? AND dedupe_key LIKE 'http:reply:%' AND status='sent' AND delivery_result_json->>'$.kind'='api_available'`)
      .get(scope_id)?.total, 128);
  }
  assert.partialDeepStrictEqual(read_inspect_target(writer, { kind: "watch", id: watch }, 1), { kind: "ok", report: {
    trigger_state: "not_triggered", market_checks: { rows: [{ disposition: "baseline", input: null }] },
    deliveries: { state: "not_recorded", rows: [], truncated: false },
  } });
  assert.equal(measured_queries, 1);
  assert.deepEqual([...visits], []);

  await sample(0, bid_below);
  const mixed = get_market_input_for_tests(writer, `${session}:${close}`);
  const { message } = record_reply_for_tests(writer, scope, session, mixed.id, mixed.received_at);
  enqueue_market_watch_input(writer, session, close - minute, [JSON.parse(baseline.check_json)], baseline.created_at);
  const forged = get_market_input_for_tests(writer, `${session}:${close - minute}`);
  record_reply_for_tests(writer, scope, session, forged.id, mixed.received_at + 1);
  const deliveries = { state: "recorded", rows: [{ event_ref: mixed.id, message_ref: message }], truncated: false };
  assert.partialDeepStrictEqual(read_inspect_target(writer, { kind: "watch", id: watch }, 1), { kind: "ok", report: { deliveries } });
  assert.equal(measured_queries, 2);
  assert.deepEqual([...visits], []);
  assert.partialDeepStrictEqual(await inspect("watch", watch, "--limit", "2"), {
    market_checks: { rows: [
      { disposition: "no_crossing", input: { event_ref: mixed.id, check_count: 2 } },
      { disposition: "baseline", input: null },
    ], truncated: false }, deliveries,
  });
});

test("inspect rejects incompatible receipts whose check time predates the market slot", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { session, version, register } = seed_session_for_tests(writer);
  const bid = register(cross_trigger);
  const candle_trigger = { kind: "candle_close", instrument: "BTC", interval: "1h" } as const;
  const candle = register(candle_trigger);
  const checked_at_ms = close - 1_000;
  const bid_query = { kind: "price_cross", instrument: "BTC", as_of_ms: close };
  const receipt = { slot_ms: close, checked_at_ms, skipped_slots: 0,
    sample: { status: "unknown", reason: "missed_slot" }, disposition: "unknown" };
  const cases = [
    { watch: bid, trigger: cross_trigger, query: bid_query, sample: { status: "unknown", reason: "source_unavailable" } },
    { watch: bid, trigger: cross_trigger, query: bid_query, observed_at: checked_at_ms },
    { watch: bid, trigger: cross_trigger, query: bid_query, disposition: "triggered" },
    { watch: bid, trigger: cross_trigger, query: bid_query, previous: null, cooldown_until_ms: null },
    { watch: bid, trigger: cross_trigger, query: bid_query, skipped_slots: close / minute },
    { watch: bid, trigger: cross_trigger, query: bid_query, slot_ms: close + 1 },
    { watch: bid, trigger: cross_trigger, query: { ...bid_query, as_of_ms: close - minute } },
    { watch: bid, trigger: cross_trigger, query: { ...bid_query, as_of_ms: close + minute } },
    { watch: candle, trigger: candle_trigger, query: { ...candle_trigger, as_of_ms: close - hour } },
    { watch: candle, trigger: candle_trigger, query: { ...candle_trigger, interval: "4h", as_of_ms: close } },
  ];
  const insert = writer.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,source_revision,revision,
    content_json,schema_version,observed_at,created_at) VALUES (?,'receipt',?,?,?,?,1,?,1,?,?)`);
  for (const { watch, observed_at, ...fields } of cases) {
    const scope = { watch_ref: watch, system_version_ref: version };
    insert.run(randomUUID(), session, JSON.stringify(scope), market_watch_source, String(fields.query.as_of_ms),
      JSON.stringify({ ...receipt, ...scope, ...fields }), observed_at ?? null, checked_at_ms);
  }
  for (const watch of [bid, candle]) {
    const report = await inspect("watch", watch);
    const unknown = { state: "unknown", sample: { state: "unknown", reason: null }, disposition: "unknown", input: null };
    assert.partialDeepStrictEqual(report, { sample_history: "unknown", market_checks: {
      rows: cases.filter(entry => entry.watch === watch).map(() => unknown), truncated: false }, triggers: { rows: [] } });
  }
});

test("inspect follows market receipts through sampling, crossing, cooldown, a gap, and coalesced Watch inputs", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { session, scope, foreign_scope, register } = seed_session_for_tests(writer);
  const crossing = register(cross_trigger);
  const candle = register({ kind: "candle_close", instrument: "BTC", interval: "1h" });
  const passive = register({ ...cross_trigger, price: passive_threshold }, close - 10_000);
  const before = await inspect("watch", crossing);
  assert.partialDeepStrictEqual(before, { sample_history: "unknown", trigger_state: "not_triggered",
    market_checks: { rows: [], truncated: false }, triggers: { rows: [] } });

  const sample = market_sampler_for_tests(writer);
  await sample(-2, bid_below);
  await sample(-1, bid_below);
  await sample(0, bid_above);
  await sample(1, bid_below);
  await sample(2, bid_above);
  await sample(3, null);
  await sample(5, bid_above);
  await sample(6, bid_below);
  await sample(7, bid_above);
  const [first, last] = z.array(z.object({ id: as_id, received_at: z.int() })).parse(writer.prepare(`SELECT id,received_at
    FROM inbox_events WHERE source=? ORDER BY seq`).all(market_watch_source));
  assert.ok(first && last);
  assert.equal((await inspect("scope", scope, "--event", last.id)).lookup.event.run_state, "not_run");
  assert.partialDeepStrictEqual((await inspect("watch", crossing, "--limit", "1")).triggers.rows,
    [{ event_ref: last.id, run_state: "not_run", outcome: null, no_reply_reason: null }]);
  const silent = start_run_for_tests(writer, scope, first.id, first.received_at);
  record_outcome_for_tests(writer, first.id, session, { kind: "no_reply", reason: "no_action_required", explanation: private_text }, null, first.received_at);
  writer.prepare(`UPDATE agent_runs SET status='succeeded',finished_at=?,lease_owner=NULL,lease_expires_at=NULL WHERE id=?`)
    .run(first.received_at, silent.run);
  record_delivery_for_tests(writer, randomUUID(), scope, `follow:${first.id}`, route, first.received_at);

  const pending_candle = await inspect("watch", candle);
  assert.partialDeepStrictEqual(pending_candle, { watch: { trigger_kind: "candle_close" }, trigger_state: "recorded",
    market_checks: { rows: [{ sample: { state: "fresh", source_time_ms: close }, disposition: "triggered",
      input: { event_ref: first.id, run_ref: silent.run, check_count: 3, coalesced: true, outcome: "no_reply", no_reply_reason: "no_action_required" } }] },
    triggers: { rows: [{ event_ref: first.id }] }, deliveries: { state: "not_recorded", rows: [] } });

  const reply = start_run_for_tests(writer, scope, last.id, last.received_at);
  const message = randomUUID();
  record_outcome_for_tests(writer, last.id, session, { kind: "reply" }, message, last.received_at);
  record_delivery_for_tests(writer, message, scope, `${market_watch_reply}${last.id}`, route, last.received_at);
  record_delivery_for_tests(writer, randomUUID(), foreign_scope, `telegram:reply:${last.id}`, route, last.received_at);
  assert.partialDeepStrictEqual(await inspect("run", reply.run), { execution: "no_model_call_recorded",
    inputs: { rows: [{ event_ref: last.id, outcome: "reply" }] },
    deliveries: { rows: [{ message_ref: message, purpose: "reply", result_kind: "sent" }], truncated: false } });
  assert.partialDeepStrictEqual(await inspect("watch", passive), { trigger_state: "not_triggered", triggers: { rows: [] },
    market_checks: { rows: [{ disposition: "no_crossing", input: { event_ref: last.id, check_count: 2, coalesced: true } }] },
    deliveries: { rows: [{ message_ref: message }] } });

  const report = await inspect("watch", crossing);
  assert.partialDeepStrictEqual(report, { watch: { trigger_kind: "price_cross", trigger_generation: 2 },
    sample_history: "recorded", trigger_state: "recorded", market_checks: { truncated: false, rows: [
      { slot_ms: close + 7 * minute, disposition: "triggered", input: { event_ref: last.id, check_count: 2, coalesced: true } },
      { disposition: "no_crossing", input: null },
      { disposition: "baseline", skipped_slots: 1, previous_source_time_ms: null, input: null },
      { disposition: "unknown", sample: { state: "missing", reason: "no_fresh_data" }, input: null },
      { disposition: "cooldown", cooldown_until_ms: close + 4 * minute, previous_source_time_ms: close + minute, input: null },
      { disposition: "no_crossing", input: null },
      { disposition: "triggered", direction: "up", sample: { state: "fresh", observed_at_ms: close + 100 },
        input: { event_ref: first.id, check_count: 3, coalesced: true, outcome: "no_reply" } },
      { disposition: "no_crossing", input: null },
      { disposition: "baseline", sample: { state: "fresh" }, input: null },
    ] }, triggers: { rows: [{ event_ref: last.id }, { event_ref: first.id }], truncated: false },
    deliveries: { rows: [{ message_ref: message, event_ref: last.id, purpose: "reply" }], truncated: false } });
  const limited = await inspect("watch", crossing, "--limit", "1");
  assert.deepEqual(limited.market_checks, { rows: report.market_checks.rows.slice(0, 1), truncated: true });
  assert.deepEqual(limited.triggers, { rows: report.triggers.rows.slice(0, 1), truncated: true });

  const falling = register({ ...cross_trigger, direction: "down" }, close + 7 * minute);
  await sample(8, bid_above);
  await sample(9, threshold);
  await sample(10, bid_below);
  assert.partialDeepStrictEqual(await inspect("watch", falling), {
    watch: { trigger_generation: 1 }, trigger_state: "recorded",
    market_checks: { rows: [
      { direction: "down", disposition: "no_crossing", input: null },
      { direction: "down", disposition: "triggered", input: { run_state: "not_run" } },
      { direction: "down", disposition: "baseline", input: null },
    ] }, deliveries: { rows: [] },
  });
});

test("inspect follows surviving checks through chained rechecks and keeps each batch's delivery evidence", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { session, scope, register } = seed_session_for_tests(writer);
  const survivor = register(cross_trigger);
  const removed_first = register(cross_trigger);
  const removed_second = register(cross_trigger);
  const passive = register({ ...cross_trigger, price: passive_threshold });
  const sample = market_sampler_for_tests(writer);
  await sample(-1, bid_below);
  await sample(0, bid_above, 50);
  const original = get_market_input_for_tests(writer, `${session}:${close}`);
  const old = record_reply_for_tests(writer, scope, session, original.id, original.received_at, "queued");
  const receipts = () => writer.prepare(`SELECT id,content_json FROM context_records WHERE source=? ORDER BY id`).all(market_watch_source);
  const saved_receipts = receipts();

  cancel_watches_for_tests(writer, original.received_at, removed_first, passive);
  const first = get_market_input_for_tests(writer, `${market_watch_recheck_key}${original.id}`);
  const pending = await inspect("watch", survivor);
  assert.partialDeepStrictEqual(pending, { trigger_state: "recorded", triggers: { rows: [
    { event_ref: first.id, run_state: "not_run", check_count: 2 },
  ], truncated: false }, deliveries: { rows: [{ event_ref: original.id, message_ref: old.message, status: "cancelled" }] } });

  cancel_watches_for_tests(writer, first.received_at + 100, removed_second);
  const last = get_market_input_for_tests(writer, `${market_watch_recheck_key}${first.id}`);
  const sent = record_reply_for_tests(writer, scope, session, last.id, last.received_at + 1);
  assert.deepEqual(receipts(), saved_receipts);
  await sample(1, bid_above);
  assert.partialDeepStrictEqual(writer.prepare(`SELECT * FROM market_watch_state WHERE watch_id=?`).get(survivor), {
    checked_slot_ms: close + minute, last_trigger_source_time_ms: close + 50,
  });
  const report = await inspect("watch", survivor);
  assert.partialDeepStrictEqual(report, { watch: { trigger_generation: 1 }, trigger_state: "recorded", market_checks: { rows: [
    { slot_ms: close + minute, disposition: "no_crossing", input: null },
    { slot_ms: close, checked_at_ms: original.received_at, sample: { state: "fresh", source_time_ms: close + 50 },
      input: { event_ref: last.id, received_at_ms: last.received_at, run_ref: sent.run, outcome: "reply", check_count: 1 } },
    { disposition: "baseline", input: null },
  ] }, triggers: { rows: [{ event_ref: last.id, evidence: { slot_ms: close } }], truncated: false }, deliveries: { rows: [
    { event_ref: last.id, message_ref: sent.message, status: "sent" },
    { event_ref: original.id, message_ref: old.message, status: "cancelled" },
  ], truncated: false } });
  assert.partialDeepStrictEqual(await inspect("watch", survivor, "--limit", "1"), {
    triggers: { rows: report.triggers.rows, truncated: false },
    deliveries: { rows: report.deliveries.rows.slice(0, 1), truncated: true },
  });
  const cancelled_delivery = [{ event_ref: original.id, message_ref: old.message, status: "cancelled" }];
  for (const [watch, attempt] of [[removed_first, original.id], [removed_second, first.id]] as const) {
    assert.partialDeepStrictEqual(await inspect("watch", watch), { watch: { status: "cancelled" },
      triggers: { rows: [{ event_ref: attempt }] }, deliveries: { rows: cancelled_delivery } });
  }
  assert.partialDeepStrictEqual(await inspect("watch", passive), { trigger_state: "not_triggered", triggers: { rows: [] },
    market_checks: { rows: [{ disposition: "no_crossing", input: { event_ref: original.id, check_count: 4 } }] },
    deliveries: { rows: cancelled_delivery } });
  for (const [reply, status] of [[old, "cancelled"], [sent, "sent"]] as const) {
    assert.partialDeepStrictEqual(await inspect("run", reply.run), { deliveries: { rows: [{ message_ref: reply.message, status }] } });
  }
});

test("inspect keeps the original coalesced reply when a surviving passive check is rechecked without a reply", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { session, scope, register } = seed_session_for_tests(writer);
  const survivor = register(cross_trigger);
  const removed = register(cross_trigger);
  const passive = register({ ...cross_trigger, price: passive_threshold }, close - 10_000);
  const sample = market_sampler_for_tests(writer);
  await sample(-1, bid_below);
  await sample(0, bid_above);
  const original = get_market_input_for_tests(writer, `${session}:${close}`);
  const old = record_reply_for_tests(writer, scope, session, original.id, original.received_at, "queued");
  cancel_watches_for_tests(writer, original.received_at + 1, removed);
  const next = get_market_input_for_tests(writer, `${market_watch_recheck_key}${original.id}`);
  const { run } = start_run_for_tests(writer, scope, next.id, next.received_at);
  record_outcome_for_tests(writer, next.id, session, { kind: "no_reply", reason: "already_addressed" }, null, next.received_at);
  const no_reply = { event_ref: next.id, run_ref: run, outcome: "no_reply", no_reply_reason: "already_addressed", check_count: 2 };
  const deliveries = { rows: [{ event_ref: original.id, message_ref: old.message, status: "cancelled" }], truncated: false };
  assert.partialDeepStrictEqual(await inspect("watch", passive), { trigger_state: "not_triggered", triggers: { rows: [] },
    market_checks: { rows: [{ disposition: "baseline", input: no_reply }] }, deliveries });
  assert.partialDeepStrictEqual(await inspect("watch", survivor), { trigger_state: "recorded",
    triggers: { rows: [no_reply], truncated: false }, deliveries });
});

test("inspect follows a market recheck whose cancellation request predates the original reply", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { session, scope, register } = seed_session_for_tests(writer);
  const btc = register(cross_trigger);
  const eth = register({ ...cross_trigger, instrument: "ETH", price: passive_threshold });
  const sample = market_sampler_for_tests(writer);
  await sample(-1, bid_below);
  await sample(0, bid_above);
  const original = get_market_input_for_tests(writer, `${session}:${close}`);
  const request_at = original.received_at + 1;
  const request = { origin: { channel: "http" }, request_id: randomUUID(), now: request_at,
    operation: { kind: "command", session_ref: session, command: { kind: "cancel_watch", args: {
      kind: "observation", watch_ref: eth,
      expected_revision: z.int().parse(writer.prepare("SELECT revision FROM watches WHERE id=?").get(eth)?.revision), reason: private_text,
    } } } };
  const old = run_transaction(writer, "write", 1, undefined,
    () => record_reply_for_tests(writer, scope, session, original.id, request_at + 1, "queued"));
  const cancelled = run_transaction(writer, "write", 1, undefined,
    () => session_operations.record_session_command.run(writer, request));
  assert.equal(cancelled.kind, "receipt");
  assert.equal(JSON.parse(cancelled.json).result.state, "cancelled");
  const next = get_market_input_for_tests(writer, `${market_watch_recheck_key}${original.id}`);
  assert.equal(next.received_at, request_at);
  assert.ok(next.seq > original.seq);
  const sent = record_reply_for_tests(writer, scope, session, next.id, request_at + 2);
  assert.deepEqual(writer.prepare(`SELECT status,finished_at FROM outbox_messages WHERE dedupe_key LIKE ? ORDER BY created_at`)
    .all(`${market_watch_reply}%`).map(row => [row.status, row.finished_at]),
  [["cancelled", request_at + 1], ["sent", request_at + 2]]);

  assert.partialDeepStrictEqual(await inspect("scope", scope, "--event", next.id), {
    lookup: { event: { event_ref: next.id, run_ref: sent.run, outcome: "reply" } },
  });
  const old_delivery = { event_ref: original.id, message_ref: old.message, status: "cancelled" };
  const new_delivery = { event_ref: next.id, message_ref: sent.message, status: "sent" };
  const trigger = { event_ref: next.id, run_ref: sent.run, outcome: "reply", check_count: 1 };
  const run = await inspect("run", sent.run);
  const watch = await inspect("watch", btc);
  assert.partialDeepStrictEqual({ run, watch }, {
    run: { deliveries: { rows: [new_delivery], truncated: false } },
    watch: { trigger_state: "recorded", market_checks: { rows: [
      { slot_ms: close, disposition: "triggered", input: trigger }, { disposition: "baseline", input: null },
    ] }, triggers: { rows: [trigger], truncated: false }, deliveries: { rows: [new_delivery, old_delivery], truncated: false } },
  });
  assert.partialDeepStrictEqual(await inspect("run", old.run), { deliveries: { rows: [old_delivery], truncated: false } });
  assert.partialDeepStrictEqual(await inspect("watch", eth), { trigger_state: "not_triggered",
    market_checks: { rows: [{ disposition: "no_crossing", input: { event_ref: original.id, check_count: 2 } }, { disposition: "baseline", input: null }] },
    triggers: { rows: [] }, deliveries: { rows: [old_delivery], truncated: false },
  });
});

test("inspect leaves incompatible and oversized receipts, Inbox payloads, and replies unlinked", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { session, scope, version, foreign_session, foreign_scope, register } = seed_session_for_tests(writer);
  const watch = register(cross_trigger);
  writer.prepare(`UPDATE watches SET revision=revision+1,trigger_generation=1,
    registration_json=json_set(registration_json,'$.market_last_trigger_at_ms',?) WHERE id=?`).run(close + 6 * minute, watch);
  const insert_receipt = writer.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,source_revision,revision,
    content_json,schema_version,observed_at,created_at) VALUES (?,'receipt',?,?,?,?,1,?,1,?,?)`);
  const insert_input = writer.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,received_at,
    schema_version,semantic_status) VALUES (?,?,?,?,'watch',?,?,?,1,'pending')`);
  const insert_case = (offset: number, flaw: "foreign" | "slot" | "copy" | "receipt" | "payload_size" | "receipt_size" | "target") => {
    const slot = close + offset * minute, checked = slot + 11_000;
    const ref = randomUUID(), event = randomUUID();
    const check = { watch_ref: watch, system_version_ref: version, trigger: cross_trigger, disposition: "triggered", skipped_slots: 0,
      query: { kind: "price_cross", instrument: "BTC", as_of_ms: slot }, purpose: private_text,
      previous: { price: bid_below, source_time_ms: slot - minute }, cooldown_until_ms: null,
      sample: { kind: "best_bid", venue: "hyperliquid", network: "MAINNET", instrument: "BTC", instrument_type: "perpetual",
        status: "current", source_time_ms: slot, observed_at_ms: slot + 100, price: bid_above } };
    const receipt_check = flaw === "receipt_size" ? { ...check, purpose: private_text.repeat(45_000) } : check;
    insert_receipt.run(ref, flaw === "foreign" ? foreign_session : session,
      JSON.stringify({ watch_ref: watch, system_version_ref: version }), market_watch_source, String(slot),
      JSON.stringify({ ...receipt_check, slot_ms: slot, checked_at_ms: checked }), slot + (flaw === "receipt" ? 200 : 100), checked);
    const copied = flaw === "copy" ? { ...receipt_check, skipped_slots: 1 } : receipt_check;
    insert_input.run(event, flaw === "foreign" ? foreign_scope : scope, market_watch_source, `${session}:${slot}`, offset + 2,
      JSON.stringify({ kind: "market_observation", slot_ms: flaw === "slot" ? slot + minute : slot, target: route,
        checks: [{ ...copied, record_ref: ref }], padding: flaw === "payload_size" ? private_text.repeat(45_000) : undefined }), checked);
    return { ref, event, checked };
  };
  const foreign = insert_case(0, "foreign"), wrong_slot = insert_case(1, "slot"), wrong_copy = insert_case(2, "copy");
  const broken = insert_case(3, "receipt"), payload_limit = insert_case(4, "payload_size");
  const wrong_target = insert_case(5, "target"), receipt_limit = insert_case(6, "receipt_size");
  const { run: bad_reply } = start_run_for_tests(writer, scope, receipt_limit.event, receipt_limit.checked);
  const false_message = randomUUID();
  record_outcome_for_tests(writer, receipt_limit.event, session, { kind: "reply" }, false_message, receipt_limit.checked);
  record_delivery_for_tests(writer, false_message, scope, `${market_watch_reply}${receipt_limit.event}`, route, receipt_limit.checked);
  writer.prepare(`UPDATE agent_runs SET status='succeeded',finished_at=?,lease_owner=NULL,lease_expires_at=NULL WHERE id=?`)
    .run(receipt_limit.checked, bad_reply);
  const { run: target_reply } = start_run_for_tests(writer, scope, wrong_target.event, wrong_target.checked);
  const other_message = randomUUID();
  record_outcome_for_tests(writer, wrong_target.event, session, { kind: "reply" }, other_message, wrong_target.checked);
  record_delivery_for_tests(writer, other_message, scope, `${market_watch_reply}${wrong_target.event}`, { channel: "http" }, wrong_target.checked);

  const report = await inspect("watch", watch);
  assert.partialDeepStrictEqual(report, { trigger_state: "trigger_record_missing", sample_history: "recorded", market_checks: { rows: [
    { record_ref: receipt_limit.ref, state: "size_limit", sample: { state: "unknown" }, disposition: "unknown", direction: null, input: null },
    { record_ref: wrong_target.ref, state: "recorded", input: { event_ref: wrong_target.event, outcome: "reply" } },
    { record_ref: payload_limit.ref, state: "recorded", input: null },
    { record_ref: broken.ref, state: "unknown", sample: { state: "unknown" }, disposition: "unknown", input: null },
    { record_ref: wrong_copy.ref, state: "recorded", input: null },
    { record_ref: wrong_slot.ref, state: "recorded", input: null },
  ], truncated: false }, triggers: { rows: [{ event_ref: wrong_target.event }], truncated: false },
  deliveries: { state: "not_recorded", rows: [] } });
  assert.ok(!JSON.stringify(report).includes(foreign.ref));
  assert.partialDeepStrictEqual(await inspect("watch", watch, "--limit", "1"), {
    trigger_state: "trigger_record_missing", sample_history: "unknown",
    market_checks: { rows: [{ record_ref: receipt_limit.ref, state: "size_limit", input: null }], truncated: true },
  });
  for (const run of [bad_reply, target_reply]) {
    assert.deepEqual((await inspect("run", run)).deliveries, { state: "not_recorded", rows: [], truncated: false });
  }
});

test("inspect rejects forged rechecks and preserves sent and unknown delivery outcomes", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { session, scope, foreign_session, foreign_scope, register } = seed_session_for_tests(writer);
  const watch = register({ ...cross_trigger, cooldown_ms: 0 });
  register({ ...cross_trigger, cooldown_ms: 0 });
  register({ ...cross_trigger, cooldown_ms: 0 });
  writer.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,schema_version,received_at,semantic_status)
    VALUES (?,?,'http',?,'system',10,'{}',1,1,'pending')`).run(randomUUID(), scope, randomUUID());
  const sample = market_sampler_for_tests(writer);
  const payload_schema = z.looseObject({ checks: z.array(z.looseObject({ watch_ref: as_id })) });
  const insert = writer.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,schema_version,received_at,semantic_status)
    VALUES (?,?,?,?,'watch',coalesce(?,(SELECT max(seq)+1 FROM inbox_events WHERE scope_id=?),1),?,1,?,'pending')`);
  const retire = writer.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=?,processing_json='{"kind":"inapplicable"}' WHERE id=?`);
  const forged = ["scope", "sequence", "received", "retirement", "slot", "target", "copy", "sibling", "duplicate", "reordered",
    "unchanged", "reintroduced", "oversized", "sent", "response_lost"] as const;
  const original_events = [], accepted_deliveries = [], forged_runs = [];
  for (const [index, flaw] of forged.entries()) {
    await sample(index * 2 - 1, bid_below);
    await sample(index * 2, bid_above);
    const original = get_market_input_for_tests(writer, `${session}:${close + index * 2 * minute}`);
    const payload = payload_schema.parse(JSON.parse(original.payload_json));
    const check = payload.checks.find(item => item.watch_ref === watch);
    const sibling = payload.checks.find(item => item.watch_ref !== watch);
    assert.ok(check && sibling);
    const at = original.received_at + 100;
    original_events.unshift(original.id);
    if (flaw === "sent" || flaw === "response_lost") {
      const reply = record_reply_for_tests(writer, scope, session, original.id, at, flaw);
      accepted_deliveries.unshift({ event_ref: original.id, message_ref: reply.message, status: flaw, result_kind: flaw });
    } else {
      retire.run(at, original.id);
    }
    const event = randomUUID();
    const event_scope = flaw === "scope" ? foreign_scope : scope;
    const received = flaw === "received" ? original.received_at - 1 : flaw === "retirement" ? at - 1 : at;
    const changed: typeof payload = { ...payload, checks: flaw === "copy" ? [{ ...check, disposition: "baseline" }]
      : flaw === "sibling" ? [check, { ...sibling, skipped_slots: 77 }]
      : flaw === "duplicate" ? [check, check]
      : flaw === "reordered" ? payload.checks.filter(item => item === check || item === sibling).reverse()
      : flaw === "unchanged" ? payload.checks : [check] };
    if (flaw === "slot") changed.slot_ms = close;
    if (flaw === "target") changed.target = { channel: "http" };
    let predecessor = original.id;
    if (flaw === "reintroduced") {
      predecessor = randomUUID();
      insert.run(predecessor, scope, market_watch_source, `${market_watch_recheck_key}${original.id}`, null, scope,
        JSON.stringify({ ...payload, checks: payload.checks.filter(item => item.watch_ref !== watch) }), at);
      retire.run(at, predecessor);
    }
    const copied_payload = JSON.stringify(changed);
    const event_payload = flaw === "oversized" ? " ".repeat(1024 * 1024) + copied_payload : copied_payload;
    insert.run(event, event_scope, market_watch_source, `${market_watch_recheck_key}${predecessor}`, flaw === "sequence" ? 2 : null,
      event_scope, event_payload, received);
    forged_runs.push(record_reply_for_tests(writer, event_scope, flaw === "scope" ? foreign_session : session, event, at + 1,
      "sent", flaw === "target" ? { channel: "http" } : route).run);
  }
  const detached = randomUUID(), cycle = randomUUID();
  const payload = get_market_input_for_tests(writer, `${session}:${close}`).payload_json;
  const later = close + forged.length * 2 * minute;
  insert.run(detached, scope, market_watch_source, `${market_watch_recheck_key}${cycle}`, null, scope, payload, later);
  retire.run(later, detached);
  insert.run(cycle, scope, market_watch_source, `${market_watch_recheck_key}${detached}`, null, scope, payload, later);
  forged_runs.push(record_reply_for_tests(writer, scope, session, cycle, later).run);

  const report = await inspect("watch", watch, "--limit", "40");
  assert.deepEqual(report.triggers.rows.map((row: { event_ref: string }) => row.event_ref), original_events);
  assert.deepEqual(report.market_checks.rows.flatMap((row: { input: { event_ref: string } | null }) => row.input ? [row.input.event_ref] : []), original_events);
  assert.partialDeepStrictEqual(report, { trigger_state: "recorded", triggers: { truncated: false },
    deliveries: { rows: accepted_deliveries, truncated: false } });
  for (const run of forged_runs) {
    assert.deepEqual((await inspect("run", run)).deliveries, { state: "not_recorded", rows: [], truncated: false });
  }
});

test("inspect reports six saved tool calls and limits model requests without claiming a market sample", async t => {
  const { db, inspect } = create_database_for_tests(t);
  using writer = db;
  const { scope, register } = seed_session_for_tests(writer);
  const watch = register(cross_trigger);
  const names = ["get_market_snapshot", "get_candles", "list_watches", "search_context", "list_episodes", "get_episode"];
  const { run, step, checkpoint } = start_run_for_tests(writer, scope, "approval", 10);
  const saved = randomUUID(), oversized = randomUUID(), later = randomUUID();
  const envelope = { inputs: [{ kind: "watch", active: true, seq: 1, event: { checks: [{ watch_ref: watch,
    disposition: "triggered", sample: { price: bid_above, status: "current" } }] } }], context: {} };
  const request = { system: private_text, tools: names.map(name => ({ name, description: private_text })),
    messages: [{ role: "user", content: JSON.stringify(envelope) }] };
  writer.prepare(`INSERT INTO model_calls (id,step_id,input_checkpoint_id,provider,model,request_json,response_json,status,
    schema_version,created_at,finished_at) VALUES (?,?,?,'anthropic',?,?,'{}','succeeded',1,10,10)`)
    .run(saved, step, checkpoint, private_text, JSON.stringify(request));
  const insert_tool = writer.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,
    status,result_json,error_json,claim_generation,schema_version,created_at,finished_at)
    VALUES (?,?,?,'approval',?,?,?,?,?,?,?,1,1,?,?)`);
  names.forEach((name, index) => {
    const large = index === 1, failed = index === 5;
    insert_tool.run(randomUUID(), step, saved, randomUUID(), name, private_text, JSON.stringify({ query: large ? private_text.repeat(45_000) : private_text }),
      failed ? "failed" : "succeeded", failed ? null : JSON.stringify({ raw: large ? private_text.repeat(45_000) : private_text }),
      failed ? JSON.stringify({ reason: "invalid_reference", detail: private_text }) : null, 10 + index, 10 + index);
  });

  const next_boundary = randomUUID(), next_checkpoint = randomUUID();
  writer.prepare(`INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at,finished_at)
    VALUES (?,?,2,'input_boundary','succeeded','[]',1,19,19),(?,?,3,'model','failed','[]',1,20,20)`)
    .run(next_boundary, run, later, run);
  writer.prepare(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
    SELECT ?,run_id,?,2,1,state_json,19 FROM checkpoints WHERE id=?`).run(next_checkpoint, next_boundary, checkpoint);
  writer.prepare(`INSERT INTO model_calls (id,step_id,input_checkpoint_id,provider,model,request_json,error_json,status,
    schema_version,created_at,finished_at) VALUES (?,?,?,'anthropic',?,?,'{"kind":"not_dispatched"}','failed',1,20,20)`)
    .run(oversized, later, next_checkpoint, private_text, JSON.stringify({ ...request, system: private_text.repeat(45_000) }));

  const report = await inspect("run", run);
  assert.equal(report.execution, "model_call_recorded");
  assert.partialDeepStrictEqual(report.model_calls.rows, [{ model_call_ref: saved, request: { state: "recorded",
    tools: { rows: names, truncated: false }, session_snapshot: { inputs: { rows: [{ kind: "watch", active: true, seq: 1 }] } } } },
  { model_call_ref: oversized, error_kind: "not_dispatched", request: { state: "size_limit" } }]);
  assert.deepEqual(report.tool_calls.rows.map((row: { name: string }) => row.name), names);
  assert.partialDeepStrictEqual(report.tool_calls.rows[0], { status: "succeeded", args: { state: "recorded" }, result: { state: "recorded" } });
  assert.partialDeepStrictEqual(report.tool_calls.rows[1], { status: "succeeded", args: { state: "size_limit" }, result: { state: "size_limit" } });
  assert.partialDeepStrictEqual(report.tool_calls.rows[5], { status: "failed", error: { state: "recorded", reason: "invalid_reference" } });
  const limited = await inspect("run", run, "--limit", "2");
  assert.deepEqual(limited.model_calls.rows[0].request.tools, { rows: names.slice(0, 2), truncated: true });
  assert.deepEqual(limited.tool_calls, { rows: report.tool_calls.rows.slice(0, 2), truncated: true });
  assert.partialDeepStrictEqual(await inspect("watch", watch), { sample_history: "unknown", trigger_state: "not_triggered",
    market_checks: { rows: [] } });
});
