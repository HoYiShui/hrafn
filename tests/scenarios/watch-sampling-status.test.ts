import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { get_session_history_result, is_session_history_snapshot_current } from "../../src/context/session-search.js";
import { market_watch_source } from "../../src/contracts/watch.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { silence, start_model_for_tests, tool } from "./watch-model-fixture.js";

const duration = 900_000;
const close = Date.UTC(2026, 4, 1);
const object = z.looseObject({});
const watches = z.object({ watches: z.array(z.looseObject({ watch_ref: z.uuid() })) });
const request_input = z.object({ context: watches, inputs: z.array(z.looseObject({ active: z.boolean(), input_ref: z.uuid() })) });
const venue_request = z.object({ type: z.literal("candleSnapshot"), req: z.object({
  coin: z.enum(["BTC", "ETH"]), interval: z.literal("15m"), endTime: z.int(),
}) });
const result_block = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(), is_error: z.boolean().optional() });
type Step = Awaited<ReturnType<Awaited<ReturnType<typeof start_model_for_tests>>["next"]>>;

function get_tool_result_for_tests({ body }: Step, id: string) {
  const result = body.messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
    .map(block => result_block.safeParse(block).data).find(block => block?.tool_use_id === id);
  assert.ok(result, `Missing ${id} result`);
  assert.notEqual(result.is_error, true, result.content);
  return object.parse(JSON.parse(result.content));
}

test("Core and Agent distinguish a first wait, a sample gap and rebuilding after resume in model requests", { timeout: 45_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: close - 20_000 });
  let core: Promise<void> | undefined;
  t.after(async () => {
    if (core) process.emit("disconnect");
    await core;
  });
  const f = await create_core_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const config = parse_role_config("core", { ...tools, HRAFN_DB_PATH: f.db, HRAFN_CONFIG_DIR: `${f.db}.config`,
    HRAFN_MARKET: "hyperliquid", API_PORT: String(f.port), API_AUTH_TOKEN: f.token });
  assert.equal(config.kind, "ok");
  assert.equal(config.value.kind, "core");

  const reads: { coin: string; cutoff: number }[] = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1" && url.protocol === "http:") return fetch(input, init);
    assert.equal(url.href, "https://api.hyperliquid.xyz/info");
    const { req: { coin, endTime } } = venue_request.parse(JSON.parse(z.string().parse(init?.body)));
    const cutoff = endTime + 1;
    reads.push({ coin, cutoff });
    // The historical neighbor cannot be used for the due close.
    const end = coin === "ETH" || cutoff === close + duration ? cutoff - duration : cutoff;
    return Response.json([{ s: coin, i: "15m", t: end - duration, T: end - 1, o: "100", h: "101", l: "99", c: "100", v: "1" }]);
  });
  core = start_core(config.value);
  void core.catch(() => {});
  await Promise.race([(async () => {
    const deadline = performance.now() + 7000;
    for (;;) {
      const response = await f.api("/v1/health").catch(() => undefined);
      await response?.body?.cancel();
      if (response?.ok) return;
      assert.ok(performance.now() < deadline, "Core startup timed out");
      await setTimeout(20, undefined, { signal: t.signal });
    }
  })(), core.then(() => assert.fail("Core stopped before readiness"))]);

  async function post_for_tests(path: string, body: object, status = 200) {
    const response = await f.api(path, { method: "POST", id: randomUUID(), body });
    const result = object.parse(await response.json());
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const session = z.uuid().parse((await post_for_tests("/v1/sessions", { name: "Isolated Watch sampling" })).session_ref);
  const path = `/v1/sessions/${session}`;
  const proposal = await post_for_tests(path, { kind: "system_version", content: { trading_logic: "Review public closes",
    entry_exit_conditions: "Observation only", position_management: "Discussion only" } });
  assert.equal((await post_for_tests(path, object.parse(proposal.approve))).state, "confirmed");
  const agent = f.launch({ ...tools, ...model.env }, "src/bootstrap/role-process.ts", "agent");
  t.after(async () => assert.equal((await agent.finished).status, 0));
  using db = new DatabaseSync(f.db, { timeout: 1000 });
  const state = (ref: string) => db.prepare("SELECT status,revision,capability_status FROM watches WHERE id=?").get(ref);
  const check = (ref: string, cutoff: number) => db.prepare(`SELECT content_json->>'$.sample.status' sample_status,
    content_json->>'$.sample.reason' reason,observed_at FROM context_records
    WHERE source=? AND source_revision=? AND scope_json->>'$.watch_ref'=?`).get(market_watch_source, String(cutoff), ref);
  const ask = async (text: string) => z.uuid().parse((await post_for_tests(`/v1/messages?scope=session:${session}`, { text }, 201)).event_ref);
  const processed = (ref: string) => wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(ref)?.semantic_status === "processed");
  let step = 0;
  const next = () => model.next(step++);
  const show = (model_step: Step) => request_input.parse(JSON.parse(z.string().parse(model_step.body.messages[0]?.content)));
  const text = (value: string) => [{ type: "text", text: value }];

  const registration = await ask("登记 BTC 和 ETH 各自的 15 分钟收盘观察。");
  const register = await next();
  assert.match(register.body.tools.find(tool => tool.name === "register_watch")?.description ?? "", /pending receipt confirms the request was saved/);
  register.send(["BTC", "ETH"].map(instrument => tool(instrument, "register_watch", { kind: "create", draft: {
    kind: "observation", trigger: { kind: "candle_close", instrument, interval: "15m" }, purpose: `Review ${instrument} close`,
  } })));
  const saved = await next();
  const btc = get_tool_result_for_tests(saved, "BTC");
  const eth = get_tool_result_for_tests(saved, "ETH");
  const btc_ref = z.uuid().parse(btc.watch_ref);
  const eth_ref = z.uuid().parse(eth.watch_ref);
  assert.partialDeepStrictEqual(btc, { registration: "pending", revision: 1 });
  assert.partialDeepStrictEqual(eth, { registration: "pending", revision: 1 });
  saved.send(text("已提交登记申请，等待收盘采样。"), "end_turn");
  await processed(registration);
  await wait_for_for_tests(() => [btc_ref, eth_ref].every(ref => state(ref)?.status === "active"));

  function assert_status(model_context: z.infer<typeof watches>, watch_ref: string, expected: string, capability_status = "degraded",
    status = "active") {
    const instrument = watch_ref === btc_ref ? "BTC" : "ETH";
    const row = model_context.watches.find(row => row.watch_ref === watch_ref);
    assert.partialDeepStrictEqual(row, { watch_ref, trigger: "candle_close", interval: "15m", instrument, status, capability_status,
      sampling_status: expected });
    t.diagnostic(`${instrument} ${status}/${capability_status} sampling_status=${expected}`);
  }
  async function read_status() {
    const input_ref = await ask("这条 BTC 15 分钟收盘观察现在是什么状态？");
    const request = await next();
    assert.match(request.body.system, /awaiting_first_sample.*awaiting_rebuild.*sample_gap.*sampled/s);
    assert.match(request.body.system, /Keep transient Watch sampling states in operational receipts and context/);
    const descriptions = new Map(request.body.tools.map(tool => [tool.name, tool.description]));
    assert.match(descriptions.get("list_watches") ?? "", /sampling_status/);
    assert.match(descriptions.get("record_memory") ?? "", /temporary waiting or data gaps/);
    return { input_ref, request, context: show(request).context };
  }
  async function control(kind: "pause_watch" | "resume_watch", outcome: "paused" | "resumed") {
    // The HTTP command uses Core's test clock. The Agent's leases use real time.
    const result = await post_for_tests(path, { kind, args: { kind: "observation", watch_ref: btc_ref,
      expected_revision: state(btc_ref)?.revision, reason: "Isolated sampling test" } });
    assert.partialDeepStrictEqual(result, { state: outcome, watch_ref: btc_ref });
  }

  const waiting = await read_status();
  assert_status(waiting.context, btc_ref, "awaiting_first_sample");
  assert_status(waiting.context, eth_ref, "awaiting_first_sample");
  assert.deepEqual(reads, []);
  waiting.request.send([tool("list", "list_watches", {}), tool("context", "build_session_context", {})]);
  const listed = await next();
  for (const id of ["list", "context"]) {
    const context = watches.parse(JSON.parse(z.string().parse(get_tool_result_for_tests(listed, id).context_json)));
    assert_status(context, btc_ref, "awaiting_first_sample");
  }
  listed.send(text("已登记，正在等第一根 BTC 15 分钟收盘，暂时还没有采样结果。"), "end_turn");
  await processed(waiting.input_ref);

  t.mock.timers.setTime(close + 11_000);
  const first_close = await next();
  const first = show(first_close);
  assert_status(first.context, btc_ref, "sampled", "available");
  assert_status(first.context, eth_ref, "sample_gap");
  const first_event = first.inputs.find(row => row.active);
  const { checks } = z.object({ checks: z.array(z.looseObject({ watch_ref: z.uuid() })) }).parse(first_event?.event);
  assert.partialDeepStrictEqual(checks.find(row => row.watch_ref === btc_ref), { sample: { status: "current" } });
  assert.partialDeepStrictEqual(checks.find(row => row.watch_ref === eth_ref), { sample: { status: "unknown", reason: "no_fresh_data" } });
  assert.partialDeepStrictEqual(check(btc_ref, close), { sample_status: "current", observed_at: close + 11_000 });
  assert.partialDeepStrictEqual(check(eth_ref, close), { sample_status: "unknown", reason: "no_fresh_data", observed_at: null });
  first_close.send([silence]);
  await processed(z.uuid().parse(first_event?.input_ref));

  await control("pause_watch", "paused");
  const paused = await read_status();
  assert_status(paused.context, btc_ref, "paused", "degraded", "interrupted");
  paused.request.send(text("已暂停采样。"), "end_turn");
  await processed(paused.input_ref);

  await control("resume_watch", "resumed");
  const rebuilding = await read_status();
  assert_status(rebuilding.context, btc_ref, "awaiting_rebuild");
  assert.equal(db.prepare("SELECT checked_slot_ms FROM market_watch_state WHERE watch_id=?").get(btc_ref)?.checked_slot_ms, close);
  rebuilding.request.send(text("已恢复，等待恢复后的第一份新数据。"), "end_turn");
  await processed(rebuilding.input_ref);

  const missing_at = close + duration;
  t.mock.timers.setTime(missing_at + 11_000);
  await wait_for_for_tests(() => !!check(btc_ref, missing_at));
  assert.partialDeepStrictEqual(check(btc_ref, missing_at), { sample_status: "unknown", reason: "no_fresh_data", observed_at: null });
  const missing = await read_status();
  assert_status(missing.context, btc_ref, "sample_gap");
  missing.request.send(text("恢复后到点缺少有效收盘，当前条件未知。"), "end_turn");
  await processed(missing.input_ref);

  t.mock.timers.setTime(close + 2 * duration + 11_000);
  const recovered = await next();
  const after = show(recovered);
  assert_status(after.context, btc_ref, "sampled", "available");
  recovered.send([silence]);
  await processed(z.uuid().parse(after.inputs.find(row => row.active)?.input_ref));

  // A pre-market_watch_state row carries its last checked slot in registration_json.
  const add_legacy = db.prepare(`INSERT INTO watches (id,session_id,system_id,pinned_version_id,kind,intent_json,scope_json,
    registration_json,capability_status,status,schema_version,created_at)
    SELECT ?,session_id,system_id,pinned_version_id,kind,intent_json,scope_json,
      json_set(registration_json,'$.market_checked_slot_ms',?),capability_status,status,schema_version,created_at
    FROM watches WHERE id=?`);
  const [legacy_btc, legacy_eth] = [randomUUID(), randomUUID()];
  assert.equal(add_legacy.run(legacy_btc, close + 2 * duration, btc_ref).changes, 1);
  assert.equal(add_legacy.run(legacy_eth, close + 2 * duration, eth_ref).changes, 1);
  const legacy = await read_status();
  for (const [ref, instrument, capability_status, sampling_status] of [
    [legacy_btc, "BTC", "available", "sampled"], [legacy_eth, "ETH", "degraded", "sample_gap"],
  ] as const) {
    assert.partialDeepStrictEqual(legacy.context.watches.find(row => row.watch_ref === ref), { instrument, capability_status, sampling_status });
  }
  const reader = { read_record: () => undefined, is_reply_current: () => false };
  for (const version of [1, 2]) {
    const page = get_session_history_result(db, session, legacy.input_ref, { tool_name: "list_watches", args: {} },
      reader, undefined, undefined, version);
    assert.ok(page);
    assert.ok(watches.parse(page).watches.every(row => !("sampling_status" in row)));
    assert.ok(is_session_history_snapshot_current(db, session, page, reader));
  }
  legacy.request.send(text("旧观察的最近检查一个有有效数据，一个缺少数据。"), "end_turn");
  await processed(legacy.input_ref);
  t.diagnostic("Legacy checked-slot fallback and Watch pages v1/v2 replay verified");
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n, 0);
});
