import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { candles_result, market_snapshot_result } from "../../src/contracts/market.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id } from "./telegram-fixture.js";

const cutoff = Date.UTC(2025, 5, 1);
const interval_ms = 900_000;
const ema_windows = [
  { name: "complete", cutoff },
  { name: "gap", cutoff: cutoff - interval_ms },
  { name: "stale", cutoff: cutoff - 2 * interval_ms },
] as const;
const ema_closes = [...Array.from({ length: 20 }, (_, index) => `100.${String(index + 1).padStart(2, "0")}`), "101.34"];
const candle_display = z.looseObject({ ema20: z.unknown().optional() });
const model = "synthetic-market-model";
const prompt = { general: "General 市场查询与 EMA20", session: "Session 市场查询与 EMA20" };
const price = "123456789.1234567890123456789";
const amount = "0.000000000123456789";
const model_request = z.object({ model: z.literal(model), system: z.string(), tools: z.array(z.object({ name: z.string(),
  input_schema: z.object({ additionalProperties: z.boolean().optional() }) })),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })) });
const result_blocks = z.array(z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(),
  is_error: z.boolean().optional() }));

for (const setting of ["hyperliquid", "hyperliquid-testnet", undefined] as const) {
  test(`Telegram General and Session use the public tools with HRAFN_MARKET=${setting ?? "unset"}`, { timeout: 25_000 }, async t => {
    const enabled = setting === "hyperliquid";
    let agent: ReturnType<typeof run_entry_for_tests> | undefined;
    t.after(async () => {
      if (!agent) return;
      agent.child.kill("SIGTERM");
      const kill = setTimeout(() => agent?.child.kill("SIGKILL"), 3000);
      const result = await agent.finished;
      clearTimeout(kill);
      assert.equal(result.status, 0, result.stderr);
    });
    const tg = await create_telegram_fixture_for_tests(t);
    const fixture = await create_core_fixture_for_tests(t);
    const tool_port = String(await reserve_port_for_tests());
    const tool_token = randomUUID();
    const model_token = randomUUID();
    const market_queries: unknown[] = [];
    let interrupted_candle: unknown;
    const errors: unknown[] = [];
    const answers = new Map<string, string>();
    const turns = { general: 0, session: 0 };
    const server = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString();
        const body: unknown = JSON.parse(text);
        assert.equal(req.method, "POST");
        res.setHeader("content-type", "application/json");
        if (req.url === "/info") {
          assert.equal(req.headers.authorization, undefined);
          assert.equal(req.headers.cookie, undefined);
          assert.equal(req.headers["x-api-key"], undefined);
          assert.ok(enabled, "disabled core attempted a market request");
          market_queries.push(body);
          assert.ok(body && typeof body === "object" && "type" in body);
          if (body.type === "metaAndAssetCtxs") {
            assert.deepEqual(body, { type: "metaAndAssetCtxs" });
            res.end(JSON.stringify([{ universe: [{ name: "BTC" }, { name: "SOL" }] },
              [{ markPx: price, oraclePx: price, funding: "-0.000001", openInterest: amount }, { markPx: "25" }]]));
          } else if (body.type === "l2Book") {
            assert.deepEqual(body, { type: "l2Book", coin: "BTC" });
            res.end(JSON.stringify({ coin: "BTC", time: Date.now(), levels: [[{ px: price, sz: amount }], []] }));
          } else {
            const request = z.object({ type: z.literal("candleSnapshot"), req: z.object({ coin: z.enum(["BTC", "SOL"]),
              interval: z.literal("15m"), startTime: z.number(), endTime: z.number() }) }).parse(body);
            const { coin, interval, startTime, endTime } = request.req;
            if (endTime + 1 - startTime === 21 * interval_ms) {
              const window = ema_windows.find(window => window.cutoff === endTime + 1);
              assert.ok(window);
              const bars = ema_closes.map((close, index) => ({ s: coin, i: interval, t: startTime + index * interval_ms,
                T: startTime + (index + 1) * interval_ms - 1, o: close, c: close, h: close, l: close, v: amount }));
              if (window.name === "gap") bars.splice(10, 1);
              if (window.name === "stale") bars.pop();
              res.end(JSON.stringify(bars));
              return;
            }
            assert.deepEqual(request.req, { coin, interval, startTime: cutoff - 900_000, endTime: cutoff - 1 });
            if (coin === "BTC" && !interrupted_candle) {
              interrupted_candle = body;
              res.destroy();
              return;
            }
            if (coin === "BTC") assert.deepEqual(body, interrupted_candle);
            res.end(JSON.stringify([0, 1].map(i => ({ s: coin, i: interval, t: cutoff + (i - 1) * 900_000,
              T: cutoff + i * 900_000 - 1, o: price, c: price, h: price, l: price, v: amount }))));
          }
          return;
        }
        assert.equal(req.url, "/v1/messages");
        assert.equal(req.headers["x-api-key"], model_token);
        for (const secret of [tool_token, tg.token, fixture.token]) assert.ok(!text.includes(secret));
        const request = model_request.parse(body);
        const scope = request.system.includes("in General") ? "general" : "session";
        assert.ok(text.includes(prompt[scope]));
        for (const name of ["get_candles", "get_market_snapshot"]) {
          const tools = request.tools.filter(tool => tool.name === name);
          assert.equal(tools.length, 1);
          assert.equal(tools[0]?.input_schema.additionalProperties, false);
        }
        if (scope === "general") assert.ok(request.tools.every(tool => tool.name !== "create_proposal" && tool.name !== "search_context"));
        else assert.equal(request.tools.filter(tool => tool.name === "search_context").length, 1);
        assert.ok(request.tools.every(tool => tool.name !== "trading.submit_approved_item"));
        turns[scope]++;
        const instrument = scope === "general" ? "BTC" : "SOL";
        const calls = [
          { type: "tool_use", id: `${scope}-bars`, name: "get_candles", input: { instrument, interval: "15m", limit: 1, as_of_ms: cutoff + 45 } },
          ...(scope === "session" ? [{ type: "tool_use", id: "session-history", name: "search_context", input: { query: prompt.general } }] : []),
          ...ema_windows.map(window => ({ type: "tool_use", id: `${scope}-ema-${window.name}`, name: "get_candles",
            input: { instrument, interval: "15m", limit: 21, as_of_ms: window.cutoff + 45 } })),
          { type: "tool_use", id: `${scope}-snapshot`, name: "get_market_snapshot", input: { instrument: "BTC" } },
        ];
        const response = (content: object[], stop_reason: string) => res.end(JSON.stringify({ role: "assistant", type: "message", model,
          id: `msg_${scope}_${turns[scope]}`, content, stop_reason, stop_sequence: null, usage: { input_tokens: 53, output_tokens: 21 } }));
        if (turns[scope] === 1) {
          response(calls, "tool_use");
        } else {
          assert.equal(turns[scope], 2);
          assert.deepEqual(request.messages.at(-2), { role: "assistant", content: calls });
          const results = result_blocks.parse(request.messages.at(-1)?.content);
          assert.deepEqual(results.map(r => r.tool_use_id), calls.map(c => c.id));
          assert.ok(results.every(r => !r.is_error));
          const candles = candles_result.parse(JSON.parse(results[0]?.content ?? "null"));
          const snapshot = market_snapshot_result.parse(JSON.parse(results.at(-1)?.content ?? "null"));
          for (const window of ema_windows) {
            const block = results.find(result => result.tool_use_id === `${scope}-ema-${window.name}`);
            const { ema20, ...raw } = candle_display.parse(JSON.parse(block?.content ?? "null"));
            const bars = candles_result.parse(raw);
            assert.equal(bars.instrument, instrument);
            assert.equal(bars.as_of_ms, window.cutoff + 45);
            if (!enabled || window.name !== "complete") {
              assert.equal(ema20, undefined, `${scope} ${window.name} should have no EMA20`);
              assert.equal(bars.status, !enabled ? "unavailable" : window.name === "gap" ? "current" : "stale");
              if (bars.status !== "unavailable") assert.equal(bars.missing_count, 1);
              continue;
            }
            assert.equal(bars.status, "current");
            assert.equal(bars.missing_count, 0);
            assert.deepEqual(bars.candles.map(bar => bar.close), ema_closes);
            assert.deepEqual(ema20, { method: "sma20_then_ema_2_over_21", seed_sma20: "100.105", value: "100.22",
              window_start_ms: window.cutoff - 21 * interval_ms, window_end_ms: window.cutoff }, `${scope} complete EMA20`);
            assert.match(request.system, /get_candles with limit 21/);
            assert.match(request.system, /Quote the matching tool result's ema20\.value/);
            assert.match(request.system, /Never calculate it yourself/);
          }
          if (scope === "session") {
            const history = z.object({ context_json: z.string() }).parse(JSON.parse(results[1]?.content ?? "null"));
            assert.deepEqual(JSON.parse(history.context_json).matches, []);
          }
          assert.equal(candles.instrument, instrument);
          assert.equal(candles.network, "MAINNET");
          assert.equal(snapshot.network, "MAINNET");
          let answer;
          if (enabled) {
            assert.equal(candles.status, "current");
            assert.equal(candles.forming_excluded, true);
            assert.equal(candles.candles.length, 1);
            assert.equal(candles.source_time_ms, cutoff);
            assert.equal(candles.candles[0]?.volume, amount);
            assert.equal(snapshot.status, "observed");
            assert.equal(snapshot.asset_context.status, "source_time_unknown");
            assert.equal(snapshot.asset_context.mark_price, price);
            assert.equal(snapshot.book.status, "current");
            assert.equal(snapshot.book.best_bid?.quantity, amount);
            answer = `${scope} ${candles.network} ${candles.instrument} 收盘 ${candles.candles[0]?.close}`;
          } else {
            assert.equal(candles.status, "unavailable");
            assert.equal(candles.reason, "disabled");
            assert.equal(snapshot.status, "unavailable");
            assert.equal(snapshot.reason, "disabled");
            answer = `${scope} ${candles.network} 行情已禁用`;
          }
          answers.set(scope, answer);
          response([{ type: "text", text: answer }], "end_turn");
        }
      } catch (error) {
        errors.push(error);
        res.destroy();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    t.after(async () => {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      assert.deepEqual(errors, []);
    });
    const runtime = { TOOL_RUNTIME_PORT: tool_port, TOOL_RUNTIME_TOKEN: tool_token };
    await fixture.start({ ...tg.env_for_database(fixture.db), ...runtime, HL_MARKET_FIXTURE_PORT: String(address.port),
      ...(setting !== undefined && { HRAFN_MARKET: setting }), HRAFN_HL_READ_REF: randomUUID(), HYPERLIQUID_NETWORK: "TESTNET",
      HYPERLIQUID_ACCOUNT_ADDRESS: `0x${"ab".repeat(20)}` },
      "tests/scenarios/hl-market-core.ts");
    const started = run_entry_for_tests("src/bootstrap/role-process.ts", ["--roles=agent"], { ...runtime, HRAFN_DB_PATH: fixture.db,
      TEST_MODEL: model, TEST_MODEL_URL: `http://127.0.0.1:${address.port}`, TEST_MODEL_KEY: model_token, TEST_MODEL_TIMEOUT: "2000" });
    agent = started;
    await wait_for_for_tests(() => started.stdout.includes("agent_ready") || started.child.exitCode !== null);
    if (started.child.exitCode !== null) assert.fail((await started.finished).stderr);
    tg.updates.push(telegram_message_for_tests(1, "/session market", { thread: topic_id }));
    await wait_for_for_tests(() => tg.messages.size === 1);
    tg.updates.push(telegram_message_for_tests(2, prompt.general), telegram_message_for_tests(3, prompt.session, { thread: topic_id }));
    await wait_for_for_tests(() => tg.messages.size === 3 || errors.length > 0, 14_000);
    assert.deepEqual(errors, []);
    assert.deepEqual(turns, { general: 2, session: 2 });
    const replies = [...tg.messages.values()];
    assert.equal(replies.find(message => message.text === answers.get("general"))?.message_thread_id, undefined);
    assert.ok(replies.some(message => message.text === answers.get("general")));
    assert.equal(replies.find(message => message.text === answers.get("session"))?.message_thread_id, topic_id);
    assert.equal(market_queries.length, enabled ? 13 : 0);
    using sql = new DatabaseSync(fixture.db, { readOnly: true });
    const calls = sql.prepare(`SELECT tool_name, status, idempotency_key, result_json FROM tool_calls
      WHERE tool_name IN ('get_candles','get_market_snapshot')`).all();
    assert.equal(calls.length, 10);
    assert.ok(calls.every(call => call.status === "succeeded" && call.idempotency_key === null));
    for (const call of calls.filter(call => call.tool_name === "get_candles")) {
      candles_result.parse(JSON.parse(String(call.result_json)));
    }
    assert.equal(sql.prepare("SELECT count(*) AS n FROM order_attempts").get()?.n, 0);
    assert.equal(sql.prepare("SELECT count(*) AS n FROM account_bindings").get()?.n, 0);
  });
}
