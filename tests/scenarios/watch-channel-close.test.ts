import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { restore_user_message } from "../../src/adapters/http/protocol.js";
import { parallel_channel } from "../../src/contracts/session-dialogue.js";
import { build_market_watch_close_label } from "../../src/watch/close-display.js";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { channel_close_trigger, market_watch_source } from "../../src/contracts/watch.js";
import { evaluate_channel_close } from "../../src/watch/channel-close.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const native = process.env.HRAFN_VERIFY_CHANNEL_METAL === "1";
const duration = native ? 3_600_000 : 900_000;
const interval = native ? "1h" : "15m";
const start = Date.now() - 10_000;
const now = (Math.floor(start / duration) + 1) * duration;
const channel = { kind: "parallel_channel", start_ms: now - duration / 2, end_ms: now + 2 * duration,
  lower_start_price: "91", lower_end_price: "86", upper_start_price: "101", upper_end_price: "96" } as const;
const discussion = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument: "BTC",
  interval, as_of_ms: now - duration, annotations: [channel] };
const up = { kind: "channel_close", instrument: "BTC", interval, as_of_ms: discussion.as_of_ms,
  annotation_index: 0, rail: "upper", direction: "up" } as const;

test("channel interpolation compares unrounded rational prices at UTC instants", () => {
  const rule = channel_close_trigger.parse({ ...up, event_ref: randomUUID(), rail: "lower", direction: "down" });
  const line = { ...channel, start_ms: 1, end_ms: 4, lower_start_price: "90", lower_end_price: "91", upper_start_price: "100", upper_end_price: "101" };
  assert.equal(evaluate_channel_close(rule, line, 0, "1"), undefined);
  assert.equal(evaluate_channel_close(rule, line, 5, "1"), undefined);
  assert.equal(evaluate_channel_close(rule, line, 1, "90")?.disposition, "no_crossing");
  assert.equal(evaluate_channel_close(rule, line, 4, "90.999999999999999999999")?.disposition, "triggered");
  assert.equal(evaluate_channel_close(rule, line, 2, "90.333333333333333333333")?.disposition, "triggered");
  assert.equal(evaluate_channel_close(rule, line, 2, "90.333333333333333333334")?.disposition, "no_crossing");
});

const step_block = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(), is_error: z.boolean().optional() });
type ModelStep = Awaited<ReturnType<Awaited<ReturnType<typeof start_model_for_tests>>["next"]>>;

function get_tool_result_for_tests(step: ModelStep, id: string) {
  const block = step.body.messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
    .map(content => step_block.safeParse(content).data).find(result => result?.tool_use_id === id);
  assert.ok(block, `Missing tool result for ${id}`);
  assert.notEqual(block.is_error, true, block.content);
  return z.looseObject({}).parse(JSON.parse(block.content));
}

test("Core binds submitted channel, checks once per close and retains terminal evidence after restart", { timeout: 100_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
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
  let hit_price = "96.00000000000000000001";
  let control_price = "100";
  const reads: [string, number][] = [];
  const original_fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1" && url.protocol === "http:") return original_fetch(input, init);
    assert.equal(url.href, "https://api.hyperliquid.xyz/info");
    assert.equal(init?.method, "POST");
    assert.equal(init.credentials, "omit");
    const { req } = JSON.parse(z.string().parse(init.body));
    assert.equal(req.coin, "BTC");
    assert.equal(req.interval, interval);
    const end = req.endTime + 1;
    const index = (end - now) / duration;
    if (native && end - req.startTime > 3 * duration) {
      return Response.json(Array.from({ length: (end - req.startTime) / duration }, (_, i) => {
        const t = req.startTime + i * duration;
        const price = 51_000 + i % 9 * 44;
        return { s: "BTC", i: interval, t, T: t + duration - 1, o: String(price - 35), h: String(price + 160),
          l: String(price - 150), c: String(price), v: "12" };
      }));
    }
    reads.push([req.coin, index]);
    const candle = (time: number) => ({ s: "BTC", i: interval, t: time - duration, T: time - 1,
      o: control_price, h: native ? "60000" : "112", l: native ? "40000" : "80", c: index === 2 ? hit_price : control_price, v: "2" });
    return Response.json(index === 1 ? [candle(end - duration)] : [candle(end), candle(end + duration)]);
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
    advance_for_tests(at);
    await start_core_for_tests();
  }
  await start_core_for_tests();
  async function post_for_tests(path: string, body: object, status = 200) {
    const response = await f.api(path, { method: "POST", id: randomUUID(), body });
    const result = z.looseObject({}).parse(await response.json());
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const session = z.uuid().parse((await post_for_tests("/v1/sessions", { name: "Isolated channel Watch" })).session_ref);
  const path = `/v1/sessions/${session}`;
  const proposal = await post_for_tests(path, { kind: "system_version", content: { trading_logic: "Observe candle levels",
    entry_exit_conditions: "Discuss clearly defined prices", position_management: "Observation only" } });
  const approval = await post_for_tests(path, z.looseObject({}).parse(proposal.approve));
  assert.equal(approval.state, "confirmed");
  const version = z.uuid().parse(approval.version_ref);
  // The Agent runs in a separate process. Its queue uses Date.now() to claim eligible events.
  const clock = f.db + ".clock";
  function advance_for_tests(at: number) {
    writeFileSync(clock, String(at));
    t.mock.timers.setTime(at);
  }
  advance_for_tests(Date.now());
  const preload = `import { readFileSync } from "node:fs";
    const real = Date.now;
    Date.now = () => Math.max(real(), Number(readFileSync(process.env.TEST_CLOCK, "utf8")) + Math.floor(performance.now()));`;
  const agent = f.launch({ ...tools, ...llm.env, TEST_CLOCK: clock,
    NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(preload) }, "src/bootstrap/role-process.ts", "agent");
  t.after(async () => {
    const { status, signal } = await agent.finished;
    assert.deepEqual({ status, signal }, { status: 0, signal: null });
    t.diagnostic("Agent exited cleanly");
  });
  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  const processed = (ref: string) => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(ref)?.semantic_status === "processed";
  const state = (ref: string) => db.prepare("SELECT status,revision,trigger_generation,capability_status FROM watches WHERE id=?").get(ref);
  const checks = (ref: string) => db.prepare(`SELECT id,observed_at,content_json->>'disposition' disposition,
    content_json->>'$.sample.reason' reason,content_json->>'skipped_slots' skipped,content_json->>'cooldown_until_ms' cooldown
    FROM context_records WHERE source=? AND scope_json->>'watch_ref'=? ORDER BY rowid`).all(market_watch_source, ref);
  const events = () => db.prepare("SELECT id FROM inbox_events WHERE source=? ORDER BY seq").all(market_watch_source);
  async function replay_for_tests(name: string, ...commands: string[]) {
    const { stdout } = await promisify(execFile)("desktop/target/debug/examples/window",
      ["--watch", "--gpu", f.db + name, "wait,1800", ...commands], { timeout: 35_000,
        env: { HOME: f.db + ".home", API_PORT: String(f.port), API_AUTH_TOKEN: f.token, HRAFN_DESKTOP_SESSIONS: session,
          HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: f.db + ".desktop" } });
    return stdout.split("\n").filter(line => line.startsWith("CHART ")).map(line => JSON.parse(line.slice(6)).chart);
  }
  const text = "只在线段内，首次收盘高于上沿或低于下沿分别提醒。";
  if (native) {
    await replay_for_tests("draw", "button,focus-chart", "button,磁吸对齐", "button,平行通道 · 拖出基准边后单击另一侧 · P",
      "down,480,390", "drag,1140,460", "up,1140,460", "click,620,355", "shot,drawn", "button,discuss-drawings",
      "commit," + text, "key,enter", "wait,800");
  } else await post_for_tests(`/v1/messages?scope=session:${session}`, { text, discussion }, 201);
  const source = db.prepare(`SELECT id,payload_json->>'$.text' text FROM inbox_events
    WHERE source='http' AND kind='user_message' ORDER BY seq DESC LIMIT 1`).get();
  const event_ref = z.uuid().parse(source?.id);
  const submitted = restore_user_message(z.string().parse(source?.text)).discussion;
  assert.ok(submitted);
  const mark = parallel_channel.parse(submitted.annotations[0]);
  const trigger = { ...up, event_ref, as_of_ms: submitted.as_of_ms };
  let expected = "96";
  if (native) {
    assert.ok(mark.start_ms < now && mark.end_ms > now + 2 * duration);
    const span = BigInt(mark.end_ms - mark.start_ms);
    const at = (time: number) => BigInt(mark.upper_start_price) * span
      + (BigInt(mark.upper_end_price) - BigInt(mark.upper_start_price)) * BigInt(time - mark.start_ms);
    control_price = String(at(now) / span);
    const final = at(now + 2 * duration);
    hit_price = String(final / span + 1n);
    expected = String(final) + "/" + String(span);
    t.diagnostic(JSON.stringify({ mark, trigger, expected, hit_price }));
  }
  const first = await llm.next(0);
  assert.match(first.body.system, /channel_close/);
  assert.ok(first.body.tools.some(tool => tool.name === "register_watch"));
  assert.match(JSON.stringify(first.body.messages), /parallel_channel/);
  const draft = (fields: object) => ({ kind: "create", draft: { kind: "observation", purpose: "首次满足时提醒",
    trigger: { ...trigger, ...fields } } });
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
  first.send([tool("upper", "register_watch", draft({})), tool("retry", "register_watch", draft({})),
    tool("lower", "register_watch", draft({ rail: "lower", direction: "down" })),
    tool("wrong-cutoff", "register_watch", draft({ as_of_ms: trigger.as_of_ms - 1 })),
    tool("wrong-index", "register_watch", draft({ annotation_index: 1 })),
    tool("wrong-market", "register_watch", draft({ instrument: "ETH" })),
    tool("wrong-source", "register_watch", draft({ event_ref: randomUUID() }))]);
  const saved = await llm.next(1);
  for (const id of ["wrong-cutoff", "wrong-index", "wrong-market", "wrong-source"]) {
    const block = saved.body.messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
      .map(content => step_block.safeParse(content).data).find(result => result?.tool_use_id === id);
    assert.equal(block?.is_error, true, id);
    assert.match(block.content, /invalid_reference/);
  }
  const upper = z.uuid().parse(get_tool_result_for_tests(saved, "upper").watch_ref);
  assert.equal(get_tool_result_for_tests(saved, "retry").watch_ref, upper);
  const lower = z.uuid().parse(get_tool_result_for_tests(saved, "lower").watch_ref);
  saved.send([{ type: "text", text: "已提交观察。" }], "end_turn");
  await wait_for_for_tests(() => processed(event_ref) && [upper, lower].every(ref => state(ref)?.status === "active"));
  assert.deepEqual(db.prepare("SELECT pinned_version_id FROM watches").all().map(row => row.pinned_version_id), [version, version]);
  advance_for_tests(now + 11_000);
  await wait_for_for_tests(() => checks(lower).length === 1);
  assert.deepEqual(checks(upper).map(c => c.disposition), ["no_crossing"]);
  assert.deepEqual(events(), []);
  await restart_for_tests(now + duration + 11_000);
  await wait_for_for_tests(() => checks(upper).length === 2);
  assert.equal(checks(upper)[1]?.disposition, "unknown");
  assert.deepEqual(events(), []);
  advance_for_tests(now + 2 * duration + 11_000);
  const review = await llm.next(2);
  const { inputs } = JSON.parse(z.string().parse(review.body.messages[0]?.content));
  const active = inputs.find((input: { active: boolean }) => input.active);
  assert.equal(active.event.checks.length, 1);
  assert.partialDeepStrictEqual(active.event.checks[0], { watch_ref: upper, trigger, channel: mark,
    disposition: "triggered", projected_price: expected, close: hit_price, close_time_ms: now + 2 * duration });
  const raw = db.prepare("SELECT payload_json FROM inbox_events WHERE id=?").get(active.input_ref);
  assert.equal(build_market_watch_close_label(JSON.parse(z.string().parse(raw?.payload_json))),
    `Core 已验通道收盘（UTC）${new Date(now + 2 * duration).toISOString()} · BTC ${interval} · 通道 #1 · 首次收盘高于上沿（仅线段内） · 收 ${hit_price} · 沿价 ${expected}`);
  review.send([{ type: "text", text: "收盘高于上沿。" }], "end_turn");
  await wait_for_for_tests(() => processed(active.input_ref));
  await restart_for_tests(now + (native ? 2 : 3) * duration + 11_000);
  assert.equal(events().length, 1);
  assert.deepEqual(reads, [["BTC", 0], ["BTC", 1], ["BTC", 1], ["BTC", 2]]);
  assert.deepEqual(checks(lower).map(c => c.disposition), ["no_crossing", "unknown", "no_crossing"]);
  assert.equal(state(lower)?.trigger_generation, 0);
  assert.equal(state(upper)?.trigger_generation, 1);
  assert.equal(state(lower)?.status, native ? "active" : "completed");
  const response = await f.api(`${path}?limit=100&desktop=1`);
  const history = z.object({ watches: z.array(z.looseObject({})), follow_up: z.array(z.looseObject({})) }).parse(await response.json());
  assert.equal(history.follow_up.length, 1);
  assert.partialDeepStrictEqual(history.follow_up[0], { event: { sources: [{ event_ref }],
    checks: [{ trigger, projected_price: expected, channel: mark }] } });
  if (native) {
    const message_ref = z.uuid().parse(history.follow_up[0]?.message_ref);
    const [history_chart] = await replay_for_tests("history", "shot,loaded", `button,watch-result-${event_ref}-${message_ref}`,
      "wait,500", "shot,result", "button,watch-observations", "wait,350", "shot,watch",
      "button,watch-source-" + upper, "wait,800", "button,snapshot-0",
      "wait,1200", "inspect-chart", "shot,original");
    assert.deepEqual(history_chart.history_mark, mark);
    assert.equal(history_chart.as_of_ms, trigger.as_of_ms);
  }
  assert.partialDeepStrictEqual(history.watches.find(w => w.watch_ref === upper), { origin: { event_ref }, trigger_details: trigger });
  const listing = await post_for_tests(`/v1/messages?scope=session:${session}`, { text: "上沿观察的来源和结果是什么？" }, 201);
  (await llm.next(3)).send([tool("list", "list_watches", {})]);
  const listed = await llm.next(4);
  const result = get_tool_result_for_tests(listed, "list");
  const watches = z.array(z.looseObject({})).parse(result.watches ?? JSON.parse(z.string().parse(result.context_json)).watches);
  const row = watches.find(w => w.watch_ref === upper);
  assert.partialDeepStrictEqual(row, { trigger_details: trigger, channel: mark, status: "completed", version_ref: version });
  assert.ok(z.string().parse(row?.detail).includes("沿价 " + expected));
  listed.send([{ type: "text", text: "已核对上沿收盘。" }], "end_turn");
  await wait_for_for_tests(() => processed(z.uuid().parse(listing.event_ref)));
  if (native) {
    const paused = await post_for_tests(path, { kind: "pause_watch", args: { kind: "observation", watch_ref: lower,
      expected_revision: state(lower)?.revision, reason: "暂停至线段结束" } });
    assert.equal(paused.state, "paused");
    advance_for_tests(mark.end_ms + duration);
    await wait_for_for_tests(() => state(lower)?.status === "completed");
    assert.equal(events().length, 1);
    assert.equal(checks(lower).length, 3);
  }
});
