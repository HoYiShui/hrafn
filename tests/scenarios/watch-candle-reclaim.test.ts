import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { create_hyperliquid_market } from "../../src/adapters/exchanges/hyperliquid/public-market.js";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { session_tools } from "../../src/contracts/conversation.js";
import { market_candle } from "../../src/contracts/market.js";
import { candle_reclaim_trigger, market_watch_reply, market_watch_source } from "../../src/contracts/watch.js";
import { evaluate_candle_reclaim } from "../../src/watch/candle-reclaim.js";
import { read_market_watch_samples } from "../../src/watch/market.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const duration = 900_000;
const interval = "15m" as const;
const price = "100.00000000000000000001";
const below = "100.00000000000000000000";
const above = "100.00000000000000000002";
const up = { kind: "candle_reclaim", instrument: "BTC", interval, direction: "up", price, cooldown_ms: 4 * duration } as const;
const down = { ...up, instrument: "ETH", direction: "down", cooldown_ms: 0 } as const;

const now = Date.UTC(2026, 4, 1);
const bar = { open_time_ms: now - duration, close_time_ms: now, open: price, high: above, low: below, close: price, volume: "1" };

test("same-bar reclaim uses exact decimals, strict extremes, inclusive open and close, and an inclusive cooldown end", () => {
  const rules = [
    [up, { low: price }, "no_reclaim"], [down, { high: price }, "no_reclaim"],
    [up, { open: below }, "no_reclaim"], [down, { open: above }, "no_reclaim"],
    [up, { close: below }, "no_reclaim"], [down, { close: above }, "no_reclaim"],
    [up, { high: below }, "unknown"], [down, { low: above }, "unknown"],
    [up, { close: `${price}0` }, "triggered"], [down, { close: `${price}0` }, "triggered"],
  ] as const;
  for (const [rule, prices, expected] of rules) {
    assert.equal(evaluate_candle_reclaim(candle_reclaim_trigger.parse(rule), market_candle.parse({ ...bar, ...prices }), null), expected);
  }
  const rule = candle_reclaim_trigger.parse(up);
  assert.equal(evaluate_candle_reclaim(rule, market_candle.parse(bar), now + 1), "cooldown");
  assert.equal(evaluate_candle_reclaim(rule, market_candle.parse(bar), now), "triggered");
  for (const invalid of [{ price: 100 }, { price: "1e2" }, { price: "0" }, { instrument: "SOL" }, { cooldown_ms: -1 }]) {
    assert.equal(candle_reclaim_trigger.safeParse({ ...up, ...invalid }).success, false);
  }
});

const venue_request = z.strictObject({ type: z.literal("candleSnapshot"), req: z.strictObject({
  coin: z.enum(["BTC", "ETH"]), interval: z.literal(interval), startTime: z.int(), endTime: z.int(),
}) });
const step_block = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(), is_error: z.boolean().optional() });
type ModelStep = Awaited<ReturnType<Awaited<ReturnType<typeof start_model_for_tests>>["next"]>>;

function get_tool_result_for_tests(step: ModelStep, id: string) {
  const block = step.body.messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
    .map(content => step_block.safeParse(content).data).find(result => result?.tool_use_id === id);
  assert.ok(block, `Missing tool result for ${id}`);
  assert.notEqual(block.is_error, true, block.content);
  return z.looseObject({}).parse(JSON.parse(block.content));
}

test("Core registers and lists independent reclaim Watches, persists exact evidence and delivers once per matched close", { timeout: 55_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: now - 20_000 });
  let core: Promise<void> | undefined;
  function stop_core_for_tests() {
    const running = core;
    core = undefined;
    if (running) process.emit("disconnect");
    return running;
  }
  t.after(async () => {
    // The test observes Core failures. Let the fixture still reap the Agent and remove the database.
    await stop_core_for_tests()?.catch(() => {});
  });
  const f = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const config = parse_role_config("core", { ...tools, HRAFN_DB_PATH: f.db, HRAFN_CONFIG_DIR: f.db + ".config", HRAFN_MARKET: "hyperliquid",
    API_PORT: String(f.port), API_AUTH_TOKEN: f.token });
  assert.equal(config.kind, "ok");
  assert.equal(config.value.kind, "core");
  const core_config = config.value;
  const reads: [string, number][] = [];
  const original_fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1" && url.protocol === "http:") return original_fetch(input, init);
    assert.equal(url.href, "https://api.hyperliquid.xyz/info");
    assert.equal(init?.method, "POST");
    assert.equal(init.credentials, "omit");
    const { req } = venue_request.parse(JSON.parse(z.string().parse(init.body)));
    const cutoff = req.endTime + 1;
    const index = (cutoff - now) / duration;
    reads.push([req.coin, index]);
    const venue_bar = (end: number, { high = req.coin === "ETH" ? "101" : above, low = below } = {}) => ({ s: req.coin, i: interval,
      t: end - duration, T: end - 1, o: price, h: high, l: low, c: price, v: "1" });
    const neighbors = [venue_bar(cutoff - duration), venue_bar(cutoff + duration)];
    if (req.coin === "BTC" && index === 3) return Response.json(neighbors);
    const touch_only = index === 0 || (req.coin === "ETH" && index === 2);
    const current = venue_bar(cutoff, touch_only ? req.coin === "BTC" ? { low: price } : { high: price } : undefined);
    return Response.json([current, ...neighbors]);
  });
  async function wait_for_core_for_tests(signal: AbortSignal) {
    const deadline = performance.now() + 7000;
    for (;;) {
      const response = await f.api("/v1/health", { signal }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) return;
      assert.ok(performance.now() < deadline, "Core startup timed out");
      await setTimeout(20, undefined, { signal });
    }
  }
  async function start_core_for_tests() {
    const running = start_core(core_config);
    core = running;
    const polling = new AbortController();
    try {
      await Promise.race([
        wait_for_core_for_tests(AbortSignal.any([polling.signal, t.signal])),
        running.then(() => assert.fail("Core stopped before readiness")),
      ]);
    } finally {
      polling.abort();
    }
  }
  async function restart_for_tests(at: number) {
    await stop_core_for_tests();
    t.mock.timers.setTime(at);
    await start_core_for_tests();
  }
  await start_core_for_tests();
  async function post_for_tests(path: string, body: object, status = 200) {
    const response = await f.api(path, { method: "POST", id: randomUUID(), body });
    const result = z.looseObject({}).parse(await response.json());
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const session = z.uuid().parse((await post_for_tests("/v1/sessions", { name: "Isolated reclaim Watch" })).session_ref);
  const path = `/v1/sessions/${session}`;
  const proposal = await post_for_tests(path, { kind: "system_version", content: { trading_logic: "Observe candle levels",
    entry_exit_conditions: "Discuss clearly defined prices", position_management: "Observation only" } });
  assert.equal((await post_for_tests(path, z.looseObject({}).parse(proposal.approve))).state, "confirmed");
  const ask_for_tests = async (text: string) => z.uuid().parse((await post_for_tests(`/v1/messages?scope=session:${session}`, { text }, 201)).event_ref);
  const agent = f.launch({ ...tools, ...llm.env }, "src/bootstrap/role-process.ts", "agent");
  t.after(async () => {
    const { status, signal } = await agent.finished;
    assert.deepEqual({ status, signal }, { status: 0, signal: null });
    t.diagnostic("Agent exited cleanly");
  });
  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  const processed = (ref: string) => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(ref)?.semantic_status === "processed";
  const state = (ref: string) => db.prepare("SELECT status,revision,trigger_generation,capability_status FROM watches WHERE id=?").get(ref);
  const control = (kind: string, watch_ref: string, expected_revision = state(watch_ref)?.revision) => post_for_tests(path, { kind, args: {
    kind: "observation", watch_ref, expected_revision, reason: "Isolated test control",
  } });
  const checks = (ref: string) => db.prepare(`SELECT id,observed_at,content_json->>'disposition' disposition,
    content_json->>'$.sample.reason' reason,content_json->>'skipped_slots' skipped,content_json->>'cooldown_until_ms' cooldown
    FROM context_records WHERE source=? AND scope_json->>'watch_ref'=? ORDER BY rowid`).all(market_watch_source, ref);
  const events = () => db.prepare("SELECT id FROM inbox_events WHERE source=? ORDER BY seq").all(market_watch_source);
  const delivery = () => db.prepare("SELECT status,delivery_result_json->>'kind' kind FROM outbox_messages WHERE dedupe_key LIKE ? ORDER BY rowid")
    .all(`${market_watch_reply}%`).map(row => ({ ...row }));
  const sample_at = (index: number) => t.mock.timers.setTime(now + index * duration + 11_000);
  const registration = await ask_for_tests(`BTC 15 分钟同根跌破并收回 ${price}，冷却 60 分钟。ETH 同周期冲高跌回 ${price}，无冷却。分开登记，每次命中提醒。`);
  const first = await llm.next(0);
  assert.ok(first.body.tools.some(({ name }) => name === "register_watch"));
  assert.match(JSON.stringify(session_tools.find(({ name }) => name === "register_watch")?.input_schema), /candle_reclaim/);
  const draft = (trigger: typeof up | typeof down) => ({ kind: "create", draft: { kind: "observation", trigger,
    purpose: `Notify on ${trigger.instrument} reclaim`, condition: "每次命中提醒" } });
  first.send([tool("btc", "register_watch", draft(up)), tool("retry-btc", "register_watch", draft(up)), tool("eth", "register_watch", draft(down))]);
  const saved = await llm.next(1);
  const btc = get_tool_result_for_tests(saved, "btc");
  assert.deepEqual(get_tool_result_for_tests(saved, "retry-btc"), btc);
  const btc_ref = z.uuid().parse(btc.watch_ref);
  const eth_ref = z.uuid().parse(get_tool_result_for_tests(saved, "eth").watch_ref);
  assert.notEqual(btc_ref, eth_ref);
  saved.send([{ type: "text", text: "已提交两条观察。" }], "end_turn");
  await wait_for_for_tests(() => processed(registration) && [btc_ref, eth_ref].every(ref => state(ref)?.status === "active"));
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 2);

  sample_at(0);
  await wait_for_for_tests(() => checks(btc_ref).length === 1 && checks(eth_ref).length === 1);
  assert.deepEqual([checks(btc_ref)[0]?.disposition, checks(eth_ref)[0]?.disposition], ["no_reclaim", "no_reclaim"]);
  assert.deepEqual(events(), []);
  const listing = await ask_for_tests("列出这两条观察的条件和最后一次检查。");
  (await llm.next(2)).send([tool("list", "list_watches", {})]);
  const listed = await llm.next(3);
  const result = get_tool_result_for_tests(listed, "list");
  const watch_rows = z.array(z.looseObject({ watch_ref: z.uuid() })).parse(result.watches ?? JSON.parse(z.string().parse(result.context_json)).watches);
  for (const [ref, trigger] of [[btc_ref, up], [eth_ref, down]] as const) {
    assert.partialDeepStrictEqual(watch_rows.find(row => row.watch_ref === ref), { watch_ref: ref, status: "active", trigger_details: trigger,
      condition: "每次命中提醒", last_check: { record_ref: checks(ref)[0]?.id, disposition: "no_reclaim", as_of_ms: now,
        sample: { kind: "candles", candles: [{ close: price }] } } });
  }
  listed.send([{ type: "text", text: "已核对两条观察。" }], "end_turn");
  await wait_for_for_tests(() => processed(listing));

  async function publish_for_tests(model_index: number, close: number) {
    const review = await llm.next(model_index);
    assert.match(review.body.system, /For candle_reclaim/);
    const { inputs } = JSON.parse(z.string().parse(review.body.messages[0]?.content));
    const active = z.object({ input_ref: z.uuid(), chart_evidence: z.array(z.looseObject({})),
      event: z.object({ checks: z.array(z.looseObject({ watch_ref: z.uuid(), record_ref: z.uuid() })) }) })
      .parse(inputs.find((input: { active: boolean }) => input.active));
    assert.equal(active.event.checks.length, 2);
    for (const [ref, trigger] of [[btc_ref, up], [eth_ref, down]] as const) {
      const record_ref = checks(ref).at(-1)?.id;
      assert.partialDeepStrictEqual(active.event.checks.find(check => check.watch_ref === ref), { watch_ref: ref, record_ref, trigger,
        disposition: "triggered", sample: { candles: [{ open: price, high: ref === eth_ref ? "101" : above, low: below, close: price,
          close_time_utc: new Date(close).toISOString() }] } });
    }
    assert.partialDeepStrictEqual(active.chart_evidence.find(row => row.record_ref === checks(eth_ref).at(-1)?.id), {
      interval, instrument: "ETH", as_of_ms: close, anchors: [{ start_ms: close - duration, prices: ["101"] }],
    });
    assert.ok(review.body.tools.some(({ name }) => name === "draw_chart"));
    assert.equal(review.body.tools.some(({ name }) => name === "create_proposal" || name === "register_watch"), false);
    review.send([{ type: "text", text: "两条同根收回观察均命中。" }], "end_turn");
    await wait_for_for_tests(() => processed(active.input_ref));
    return active.input_ref;
  }
  const history = async () => {
    const response = await f.api(`${path}?limit=100&desktop=1`);
    assert.equal(response.status, 200);
    return z.object({ follow_up: z.array(z.looseObject({})), watches: z.array(z.looseObject({})) }).parse(await response.json());
  };
  sample_at(1);
  const first_follow = await publish_for_tests(4, now + duration);
  assert.deepEqual(delivery(), [{ status: "sent", kind: "api_available" }]);
  const first_history = await history();
  assert.equal(first_history.follow_up.length, 1);
  const { text, event } = first_history.follow_up[0]!;
  assert.match(String(text), /Core 已验收盘扫回/);
  const projected = z.object({ sources: z.array(z.object({ event_ref: z.uuid() })),
    checks: z.array(z.looseObject({ watch_ref: z.uuid() })) }).parse(event);
  assert.ok(projected.sources.some(({ event_ref }) => registration === event_ref));
  assert.equal(projected.checks.length, 2);
  for (const [watch_ref, trigger] of [[btc_ref, up], [eth_ref, down]] as const) {
    assert.partialDeepStrictEqual(projected.checks.find(check => check.watch_ref === watch_ref), {
      watch_ref, trigger, record_ref: checks(watch_ref).at(-1)?.id,
      sample: { kind: "candle_reclaim", source_time_ms: now + duration, open: price, low: below,
        high: watch_ref === eth_ref ? "101" : above, close: price },
    });
  }
  await restart_for_tests(now + duration + 12_000);
  assert.deepEqual((await history()).follow_up, first_history.follow_up);
  assert.equal(events().length, 1);

  sample_at(2);
  await wait_for_for_tests(() => checks(btc_ref).length === 3 && checks(eth_ref).length === 3);
  assert.partialDeepStrictEqual(checks(btc_ref).at(-1), { disposition: "cooldown", cooldown: now + 5 * duration });
  assert.equal(checks(eth_ref).at(-1)?.disposition, "no_reclaim");
  assert.equal(events().length, 1);
  assert.equal((await control("pause_watch", eth_ref)).state, "paused");
  const paused = (await history()).watches.find(row => row.watch_ref === eth_ref);
  assert.partialDeepStrictEqual(paused, { control: "resume", trigger_details: down });
  assert.equal(paused?.reclaim_check, undefined);
  sample_at(3);
  await wait_for_for_tests(() => checks(btc_ref).length === 4, 7000);
  assert.partialDeepStrictEqual(checks(btc_ref).at(-1), { disposition: "unknown", reason: "no_fresh_data", observed_at: null });
  assert.equal(state(btc_ref)?.capability_status, "degraded");
  assert.equal(checks(eth_ref).length, 3);
  assert.ok(!reads.some(([coin, index]) => coin === "ETH" && index === 3));

  await restart_for_tests(now + 5 * duration - 20_000);
  await wait_for_for_tests(() => checks(btc_ref).length === 5);
  assert.partialDeepStrictEqual(checks(btc_ref).at(-1), { disposition: "unknown", reason: "missed_slot" });
  assert.ok(!reads.some(([, index]) => index === 4));
  assert.equal((await control("resume_watch", eth_ref)).state, "resumed");
  assert.equal(events().length, 1);
  sample_at(5);
  const second_follow = await publish_for_tests(5, now + 5 * duration);
  // The existing control revision hides prior mixed replies. Their delivery receipts remain in the outbox.
  assert.deepEqual((await history()).follow_up.map(row => row.input_ref), [second_follow]);
  const reads_before_restart = reads.length;
  await restart_for_tests(now + 5 * duration + 12_000);
  assert.deepEqual(events().map(event => event.id), [first_follow, second_follow]);
  assert.deepEqual(delivery(), Array.from({ length: 2 }, () => ({ status: "sent", kind: "api_available" })));
  assert.deepEqual([state(btc_ref)?.trigger_generation, state(eth_ref)?.trigger_generation], [2, 2]);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  const inspection = await f.cli(["inspect", "watch", btc_ref, "--db", f.db]);
  assert.equal(inspection.status, 0, inspection.stderr);
  const diagnostics = z.looseObject({}).parse(JSON.parse(inspection.stdout));
  assert.partialDeepStrictEqual(diagnostics, { market_checks: { rows: [{ disposition: "triggered", cooldown_until_ms: now + 5 * duration,
    record_ref: checks(btc_ref).at(-1)?.id, candle: { ...bar, open_time_ms: now + 4 * duration, close_time_ms: now + 5 * duration } }] } });
  for (const [coin, ref] of [["BTC", btc_ref], ["ETH", eth_ref]]) {
    assert.ok(ref);
    t.diagnostic(`${coin} watch=${ref}`);
    for (const row of checks(ref)) t.diagnostic(`${coin} receipt=${row.id} disposition=${row.disposition}`);
  }
  await stop_core_for_tests();
  assert.equal(reads.length, reads_before_restart);
  assert.deepEqual(events().map(event => event.id), [first_follow, second_follow]);
  assert.equal(delivery().length, 2);
  t.diagnostic(`Follow-up inputs ${first_follow} ${second_follow}`);
  t.diagnostic("Two api_available deliveries, zero order attempts");
});

test("public Hyperliquid BTC and ETH watch candles match direct closed-candle reads", {
  skip: !process.env.HRAFN_VERIFY_PUBLIC_RECLAIM, timeout: 25_000,
}, async t => {
  const as_of_ms = process.env.HRAFN_PUBLIC_RECLAIM_CUTOFF === undefined
    ? Math.floor(Date.now() / duration) * duration - duration : Date.parse(process.env.HRAFN_PUBLIC_RECLAIM_CUTOFF);
  assert.ok(Number.isSafeInteger(as_of_ms) && as_of_ms > 0 && as_of_ms % duration === 0 && as_of_ms < Date.now());
  const market = create_hyperliquid_market(true);
  const signal = AbortSignal.timeout(20_000);
  const tickets = (["BTC", "ETH"] as const).map(instrument => ({ query: { kind: "candle_close" as const, instrument, interval, as_of_ms } }));
  const source = { get_candles: market.get_watch_candles,
    get_market_snapshot: () => assert.fail("A reclaim should only read candles") };
  const readings = await read_market_watch_samples(source, tickets, as_of_ms, signal);
  for (const { query, sample } of readings) {
    assert.equal(sample.status, "current", JSON.stringify({ query, sample }));
    assert.equal(sample.kind, "candles");
    const response = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", credentials: "omit",
      headers: { "content-type": "application/json" }, signal,
      body: JSON.stringify({ type: "candleSnapshot", req: { coin: query.instrument, interval,
        startTime: as_of_ms - duration, endTime: as_of_ms - 1 } }) });
    assert.equal(response.status, 200);
    const raw = z.array(z.object({ s: z.literal(query.instrument), i: z.literal(interval), t: z.int(), T: z.int(),
      o: z.string(), h: z.string(), l: z.string(), c: z.string(), v: z.string() })).parse(await response.json());
    const exact = raw.filter(row => row.t === as_of_ms - duration && row.T === as_of_ms - 1);
    assert.equal(exact.length, 1);
    const [{ t: open_time_ms, T, o: open, h: high, l: low, c: close, v: volume }] = exact as [typeof raw[number]];
    assert.deepEqual(sample.candles[0], { open_time_ms, close_time_ms: T + 1, open, high, low, close, volume });
    t.diagnostic(`${sample.venue} ${sample.network} ${sample.basis} ${query.instrument} ${interval} close=${new Date(as_of_ms).toISOString()} direct_match=true`);
    t.diagnostic(`O=${open} H=${high} L=${low} C=${close} V=${volume} read=${new Date(sample.observed_at_ms).toISOString()}`);
  }
});
