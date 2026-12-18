import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { run_recovery } from "../../ops/sqlite-recovery.js";
import { create_hyperliquid_market } from "../../src/adapters/exchanges/hyperliquid/public-market.js";
import { build_role_env, parse_role_config } from "../../src/bootstrap/config.js";
import { session_receipt, session_request } from "../../src/contracts/conversation.js";
import { general_request, tool_receipt } from "../../src/contracts/general.js";
import { candles_result, market_snapshot_result, parse_market_result } from "../../src/contracts/market.js";
import { initialize_connection } from "../../src/store/db-connection.js";
import { create_fact_sources } from "../../src/tool_runtime/facts.js";
import { create_model_for_tests } from "../db/model-fixtures.js";
import { build_pre_session_config_schema_for_tests } from "../db/preference-schema-fixture.js";
import { create_core_fixture_for_tests } from "../scenarios/core-fixture.js";

const signal = new AbortController().signal;
const exact_price = "9007199254740993.12345678901234567890";
const exact_size = "0.12345678901234567890";
const cut = Date.UTC(2025, 4, 8);

function native_bar(coin: string, interval: string, open: number, duration: number) {
  return { s: coin, i: interval, t: open, T: open + duration - 1,
    o: exact_price, c: exact_price, l: "9007199254740993.1", h: "9007199254740993.2", v: exact_size, n: 33 };
}

function assert_public_info(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  assert.equal(String(input), "https://api.hyperliquid.xyz/info");
  assert.equal(init?.method, "POST");
  assert.equal(init?.redirect, "error");
  assert.equal(init?.credentials, "omit");
  assert.deepEqual(init?.headers, { "content-type": "application/json" });
  assert.equal(typeof init?.body, "string");
  return JSON.parse(String(init?.body));
}

test("closed candles use the UTC cutoff and preserve decimal strings at every allowed interval", async t => {
  const src = create_hyperliquid_market(true);
  const periods = [["15m", 900_000, "BTC"], ["1h", 3_600_000, "ETH"], ["4h", 14_400_000, "SOL"],
    ["1d", 86_400_000, "BTC"]] as const;
  const fetch = t.mock.method(globalThis, "fetch", async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const query = assert_public_info(input, init);
    const period = periods.find(([interval]) => interval === query.req.interval);
    assert.ok(period);
    const [interval, duration, coin] = period;
    assert.deepEqual(query, { type: "candleSnapshot", req: { coin, interval, startTime: cut - 100 * duration, endTime: cut - 1 } });
    const bars = Array.from({ length: 102 }, (_, i) => native_bar(coin, interval, cut - (100 - i) * duration, duration));
    return Response.json(bars.reverse());
  });
  for (const [interval, duration, instrument] of periods) {
    const args = { instrument, interval, limit: 100, as_of_ms: cut + 1234 };
    const result = candles_result.parse(await src.read_market({ tool_name: "get_candles", args }, signal));
    assert.equal(result.network, "MAINNET");
    assert.equal(result.status, "current");
    assert.equal(result.instrument, instrument);
    assert.equal(result.forming_excluded, true);
    assert.equal(result.missing_count, 0);
    assert.equal(result.source_time_ms, cut);
    assert.ok(result.observed_at_ms > result.as_of_ms);
    assert.equal(result.candles.length, 100);
    assert.deepEqual(result.candles[0], { open_time_ms: cut - 100 * duration, close_time_ms: cut - 99 * duration,
      open: exact_price, close: exact_price, low: "9007199254740993.1", high: "9007199254740993.2", volume: exact_size });
    assert.ok(result.candles.every(bar => bar.close_time_ms <= cut));
    assert.throws(() => parse_market_result({ tool_name: "get_candles", args: { ...args, as_of_ms: cut } }, result));
  }
  assert.equal(fetch.mock.callCount(), 4);
});

test("closed candles expose gaps and reject malformed identity, duplicate bars, numeric prices and future cutoffs", async t => {
  const duration = 900_000;
  const older = native_bar("BTC", "15m", cut - duration * 2, duration);
  const closed = native_bar("BTC", "15m", cut - duration, duration);
  let wire = JSON.stringify([older]);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(wire));
  const request = { tool_name: "get_candles", args: { instrument: "BTC", interval: "15m", limit: 2, as_of_ms: cut } } as const;
  const read = async () => candles_result.parse(await create_hyperliquid_market(true).read_market(request, signal));
  const stale = await read();
  assert.equal(stale.status, "stale");
  assert.equal(stale.missing_count, 1);
  assert.equal(stale.forming_excluded, false);
  assert.equal(stale.source_time_ms, cut - duration);
  wire = "[]";
  const missing = await read();
  assert.equal(missing.status, "missing");
  assert.equal(missing.source_time_ms, null);
  assert.equal(missing.missing_count, 2);
  const invalid = [JSON.stringify([{ ...closed, s: "ETH" }]), JSON.stringify([{ ...closed, i: "1h" }]),
    JSON.stringify([older, older]), JSON.stringify([{ ...closed, T: cut }]), JSON.stringify([{ ...closed, l: "9999999999999999" }]),
    JSON.stringify([closed]).replace(`"${exact_price}"`, exact_price), JSON.stringify([closed]).replace('"s":', '"s":"ETH","s":')];
  for (wire of invalid) {
    const result = await read();
    assert.equal(result.status, "unavailable");
    assert.equal(result.reason, "invalid_response");
  }
  const before = fetch.mock.callCount();
  const future = candles_result.parse(await create_hyperliquid_market(true).read_market({ ...request,
    args: { ...request.args, as_of_ms: Date.now() + 60_000 } }, signal));
  assert.equal(future.status, "unavailable");
  assert.equal(future.reason, "future_cutoff");
  assert.equal(fetch.mock.callCount(), before);
});

test("snapshot keeps asset context when the order book is stale, malformed, empty or disconnected", async t => {
  let scenario = "current";
  const fetch = t.mock.method(globalThis, "fetch", async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const query = assert_public_info(input, init);
    if (query.type === "metaAndAssetCtxs") {
      assert.deepEqual(query, { type: "metaAndAssetCtxs" });
      return Response.json([{ universe: [{ name: "BTC" }, { name: "SOL" }] }, [
        { markPx: "1", oraclePx: "1" }, { markPx: exact_price, funding: "-0.000000000000000001", openInterest: exact_size },
      ]]);
    }
    assert.deepEqual(query, { type: "l2Book", coin: "SOL" });
    if (scenario === "disconnect") return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('{"coin":'));
      controller.error(new Error("synthetic stream disconnect"));
    } }));
    if (scenario === "oversize") return new Response("a".repeat(512 * 1024 + 1));
    const levels = scenario === "empty" ? [[], []] : [[{ px: exact_price, sz: exact_size, n: 2 }], []];
    const time = Date.now() + (scenario === "future" ? 60_000 : scenario === "stale" ? -31_000 : 0);
    return Response.json({ coin: scenario === "wrong_coin" ? "ETH" : "SOL", time, levels });
  });
  const request = { tool_name: "get_market_snapshot", args: { instrument: "SOL" } } as const;
  for (const [next, status, reason] of [["current", "current", undefined], ["stale", "stale", undefined],
    ["disconnect", "missing", "request_failed"], ["oversize", "missing", "invalid_response"],
    ["future", "missing", "invalid_response"], ["wrong_coin", "missing", "invalid_response"], ["empty", "missing", "no_data"]]) {
    scenario = String(next);
    const snapshot = market_snapshot_result.parse(await create_hyperliquid_market(true).read_market(request, signal));
    assert.equal(snapshot.status, "observed");
    assert.deepEqual(snapshot.asset_context, { status: "source_time_unknown", observed_at_ms: snapshot.asset_context.observed_at_ms,
      source_time_ms: null, mark_price: exact_price, oracle_price: null, funding_rate: "-0.000000000000000001", open_interest: exact_size });
    assert.equal(snapshot.book.status, status);
    if (snapshot.book.status === "missing") assert.equal(snapshot.book.reason, reason);
    else {
      assert.deepEqual(snapshot.book.best_bid, { price: exact_price, quantity: exact_size });
      assert.equal(snapshot.book.best_ask, null);
    }
  }
  const before = fetch.mock.callCount();
  const disabled = create_hyperliquid_market(false);
  for (const call of [request, { tool_name: "get_candles", args: { instrument: "ETH", interval: "4h" } }] as const) {
    const result = await disabled.read_market(call, signal);
    assert.equal(result.status, "unavailable");
    assert.equal(result.reason, "disabled");
  }
  assert.equal(fetch.mock.callCount(), before);
});

test("public info retries a transient transport failure at most once", async t => {
  const request = { tool_name: "get_candles", args: { instrument: "BTC", interval: "1h", as_of_ms: cut } } as const;
  const frames = [native_bar("BTC", "1h", cut - 3_600_000, 3_600_000)];
  const reset = new TypeError("fetch failed", { cause: Object.assign(new Error("synthetic reset"), { code: "ECONNRESET" }) });
  const socket_closed = new TypeError("terminated", { cause: Object.assign(new Error("synthetic close"), { code: "UND_ERR_SOCKET" }) });
  let first_failure = "connect";
  let recover = true;
  const fetch = t.mock.method(globalThis, "fetch", async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    assert.equal(assert_public_info(input, init).type, "candleSnapshot");
    const attempt = fetch.mock.callCount();
    if (attempt === 0 && first_failure === "connect") throw reset;
    if (attempt === 1 && recover) return Response.json(frames);
    return new Response(new ReadableStream({ start(controller) { controller.error(socket_closed); } }));
  });
  const market = create_hyperliquid_market(true);
  for (first_failure of ["connect", "body"]) {
    fetch.mock.resetCalls();
    const result = candles_result.parse(await market.read_market(request, signal));
    assert.equal(result.status, "current");
    assert.equal(fetch.mock.callCount(), 2);
  }
  fetch.mock.resetCalls();
  recover = false;
  const failed = candles_result.parse(await market.read_market(request, signal));
  assert.equal(failed.status, "unavailable");
  assert.equal(failed.reason, "request_failed");
  assert.equal(fetch.mock.callCount(), 2);
});

test("public info leaves HTTP errors, invalid payloads and cancellation at one attempt", async t => {
  const request = { tool_name: "get_candles", args: { instrument: "BTC", interval: "15m", as_of_ms: cut } } as const;
  const market = create_hyperliquid_market(true);
  let respond = () => new Response(null, { status: 429 });
  const fetch = t.mock.method(globalThis, "fetch", async () => respond());
  const cases = [
    [() => new Response(null, { status: 429 }), "request_failed"],
    [() => new Response(null, { status: 503 }), "request_failed"],
    [() => new Response("{invalid"), "invalid_response"],
    [() => new Response("a".repeat(512 * 1024 + 1)), "invalid_response"],
    [() => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("synthetic TLS failure"),
      { code: "CERT_HAS_EXPIRED" }) }); }, "request_failed"],
  ] as const;
  for (const [next, reason] of cases) {
    fetch.mock.resetCalls();
    respond = next;
    const result = candles_result.parse(await market.read_market(request, signal));
    assert.equal(result.status, "unavailable");
    assert.equal(result.reason, reason);
    assert.equal(fetch.mock.callCount(), 1);
  }
  const controller = new AbortController();
  const cancellation = new Error("synthetic caller cancellation");
  fetch.mock.resetCalls();
  respond = () => {
    controller.abort(cancellation);
    throw Object.assign(new Error("synthetic cancellation reset"), { code: "ECONNRESET" });
  };
  await assert.rejects(market.read_market(request, controller.signal), error => error === cancellation);
  assert.equal(fetch.mock.callCount(), 1);
  await assert.rejects(market.read_market(request, controller.signal), error => error === cancellation);
  assert.equal(fetch.mock.callCount(), 1);
});

test("public info shares the 2000 ms deadline with its retry", async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const reset = Object.assign(new Error("synthetic reset"), { code: "ECONNRESET" });
  let first_signal: AbortSignal | null | undefined;
  const fetch = t.mock.method(globalThis, "fetch", async (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    if (!first_signal) {
      first_signal = init?.signal;
      assert.ok(first_signal);
      throw reset;
    }
    assert.equal(init?.signal, first_signal);
    deadline.abort(new DOMException("synthetic deadline", "TimeoutError"));
    first_signal.throwIfAborted();
    return Response.json([]);
  });
  const result = candles_result.parse(await create_hyperliquid_market(true).read_market({ tool_name: "get_candles",
    args: { instrument: "ETH", interval: "15m", as_of_ms: cut } }, signal));
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "request_failed");
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[2000]]);
});

test("market protocol rejects external selectors and binds results to the scope's original tool", async () => {
  const id = randomUUID();
  const base = { run_ref: id, claim_generation: 1, tool_call_ref: id, input_ref: id, model_call_ref: id };
  const general = { kind: "general_tool", host: { ...base, scope: { kind: "general", scope_ref: id } } };
  const session = { kind: "session_tool", host: { ...base, core_instance: id, scope: { kind: "session", scope_ref: id, session_ref: id } } };
  const tool = { tool_name: "get_candles", args: { instrument: "BTC", interval: "15m", limit: 4, as_of_ms: cut } } as const;
  assert.equal(general_request.safeParse({ ...general, ...tool }).success, true);
  assert.equal(session_request.safeParse({ ...session, ...tool }).success, true);
  for (const extra of [{ network: "TESTNET" }, { venue: "backpack" }, { url: "http://127.0.0.1/" }, { user: "synthetic" },
    { instrument: "DOGE" }, { interval: "1m" }, { limit: 101 }, { limit: 0 }, { as_of_ms: cut + 0.5 }, { as_of_ms: "0" }]) {
    const request = { tool_name: tool.tool_name, args: { ...tool.args, ...extra } };
    assert.equal(general_request.safeParse({ ...general, ...request }).success, false);
    assert.equal(session_request.safeParse({ ...session, ...request }).success, false);
  }
  const value = await create_hyperliquid_market(false).read_market(tool, signal);
  for (const [schema, kind] of [[tool_receipt, "general_tool"], [session_receipt, "session_tool"]] as const) {
    const receipt = { schema_version: 1, kind, tool_name: tool.tool_name, tool_call_ref: id,
      ...(kind === "session_tool" && { input_ref: id }), outcome: { kind: "accepted", value } };
    assert.equal(schema.safeParse(receipt).success, true);
    assert.equal(schema.safeParse({ ...receipt, tool_name: "get_market_snapshot" }).success, false);
    assert.equal(schema.safeParse({ ...receipt, outcome: { ...receipt.outcome, value: { ...value, network: "TESTNET" } } }).success, false);
  }
});

test("public mainnet configuration preserves TESTNET account reads and stays out of the agent environment", () => {
  const env = { HRAFN_MARKET: "hyperliquid", HYPERLIQUID_NETWORK: "TESTNET", HRAFN_HL_READ_REF: randomUUID(),
    HYPERLIQUID_ACCOUNT_ADDRESS: `0x${"ab".repeat(20)}` };
  assert.deepEqual(build_role_env("agent", env), {});
  const config = parse_role_config("core", build_role_env("core", env));
  assert.ok(config.kind === "ok" && config.value.kind === "core");
  const sources = create_fact_sources(config.value);
  assert.deepEqual(sources.accounts[0]?.target, { kind: "exchange", network: "TESTNET" });
  assert.equal(sources.market?.network, "MAINNET");
});

test("an existing v1 database upgrades its General capability trigger without replacing stored state", async t => {
  const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8");
  const match = /,\n\s*'get_candles','get_market_snapshot'/;
  assert.match(schema, match);
  const fixture = await create_core_fixture_for_tests(t);
  const insert_legacy_tool_call = `INSERT INTO tool_calls
    (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,status,claim_generation,schema_version,created_at)
    VALUES (?,'step-legacy-run',?,?,?,?,'synthetic-digest','{}','running',1,1,0)`;
  {
    using db = new DatabaseSync(fixture.db);
    await initialize_connection(db, 1000, build_pre_session_config_schema_for_tests(schema).replace(match, ""));
    // This generation predates both public market tools and separate sampling state.
    db.exec(`DROP VIEW model_config_history; DROP TABLE model_config_updates; DROP TABLE run_model_bindings;
      DROP TABLE model_config_changes; DROP TABLE preference_changes; DROP TABLE preferences;
      DROP TABLE preference_requests; DROP TABLE market_watch_state`);
    db.prepare("INSERT INTO conversation_scopes(id,kind,created_at) VALUES(?,'general',?)").run("legacy", cut);
    db.exec(`INSERT INTO agent_runs (id,scope_id,status,claim_generation,lease_owner,lease_expires_at,created_at,started_at)
      VALUES ('legacy-run','legacy','running',1,'synthetic-worker',100,0,0);
      INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at)
      VALUES ('step-legacy-run','legacy-run',0,'tool','running','{}',1,0);
      INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
      VALUES ('checkpoint-legacy-run','legacy-run','step-legacy-run',1,1,'{}',0);
      INSERT INTO inbox_events
        (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,schema_version,received_at,semantic_status)
      VALUES ('legacy-input','legacy','synthetic-source','synthetic-message','user_message',1,'{}','{}',1,0,'pending');
      UPDATE inbox_events SET run_id='legacy-run',incorporated_at=1,incorporated_checkpoint_id='checkpoint-legacy-run'
      WHERE id='legacy-input';`);
    create_model_for_tests(db, "legacy-run", "legacy-input");
    const call = db.prepare(insert_legacy_tool_call);
    call.run("saved-health", "model-legacy-run", "legacy-input", "saved-health", "get_health_status");
    assert.throws(() => call.run("old-market", "model-legacy-run", "legacy-input", "old-market", "get_candles"),
      /General has no trading tool capability/);
  }
  const directory = dirname(fixture.db);
  const before = { names: readdirSync(directory), bytes: readFileSync(fixture.db),
    mtime: statSync(fixture.db, { bigint: true }).mtimeNs };
  const inspected = await fixture.cli(["inspect", "--db", fixture.db, "--scope", "legacy"]);
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.deepEqual(readdirSync(directory), before.names);
  assert.deepEqual(readFileSync(fixture.db), before.bytes);
  assert.equal(statSync(fixture.db, { bigint: true }).mtimeNs, before.mtime);
  for (let attempt = 0; attempt < 2; attempt++) {
    using db = new DatabaseSync(fixture.db);
    await initialize_connection(db, 1000);
    const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE name='tools_general_capabilities'").get();
    assert.match(String(trigger?.sql), match);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE tbl_name='market_watch_state' AND type IN ('table','trigger')").get()?.n, 2);
    assert.equal(db.prepare("SELECT created_at FROM conversation_scopes WHERE id='legacy'").get()?.created_at, cut);
    assert.equal(db.prepare("SELECT tool_name FROM tool_calls WHERE id='saved-health'").get()?.tool_name, "get_health_status");
    if (attempt === 0) {
      const call = db.prepare(insert_legacy_tool_call);
      for (const tool of ["get_account_facts", "get_health_status", "enqueue_message", "record_general_input_processing",
        "get_candles", "get_market_snapshot"]) {
        call.run(tool, "model-legacy-run", "legacy-input", tool, tool);
      }
      assert.throws(() => call.run("new-order", "model-legacy-run", "legacy-input", "new-order", "create_proposal"),
        /General has no trading tool capability/);
      db.exec(`UPDATE tool_calls SET status='succeeded',finished_at=1,result_json='{}' WHERE step_id='step-legacy-run';
        UPDATE inbox_events SET semantic_status='processed',processed_at=2,processing_json='{}' WHERE id='legacy-input'`);
      create_model_for_tests(db, "legacy-run", null, "model-null-input");
      for (const tool of ["enqueue_message", "record_general_input_processing"]) {
        assert.throws(() => call.run(`${tool}-null`, "model-null-input", null, `${tool}-null`, tool),
          /General completion or message requires active input/);
      }
    }
  }
  const backup = join(directory, "backup.sqlite");
  const restore_dir = join(directory, "restore");
  const restored = join(restore_dir, "restored.sqlite");
  const manifest = join(restore_dir, "confirmed.json");
  chmodSync(fixture.db, 0o600);
  mkdirSync(restore_dir, { mode: 0o700 });
  writeFileSync(manifest, "[]", { mode: 0o600 });
  await run_recovery(["backup", "--db", fixture.db, "--output", backup]);
  await run_recovery(["restore", "--backup", backup, "--confirmed-ids", manifest, "--output", restored]);
  using copy = new DatabaseSync(restored, { readOnly: true });
  assert.equal(copy.prepare("SELECT created_at FROM conversation_scopes WHERE id='legacy'").get()?.created_at, cut);
});

test("unknown v1 catalogs are rejected with their trigger and file untouched", async t => {
  const fixture = await create_core_fixture_for_tests(t);
  const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8")
    .replace(/,\n\s*'get_candles','get_market_snapshot'/, "");
  {
    using db = new DatabaseSync(fixture.db);
    db.exec(schema);
    db.exec("CREATE TABLE unknown_extension (id INTEGER)");
  }
  const before = readFileSync(fixture.db);
  await assert.rejects(initialize_connection(new DatabaseSync(fixture.db), 1000), /Unrecognized SQLite schema/);
  assert.deepEqual(readFileSync(fixture.db), before);
});
