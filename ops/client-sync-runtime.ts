import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";

// This process receives only its fixture environment and writes beneath the run directory.
const market = JSON.parse(process.env.CLIENT_SYNC_CLOCK!) as { now: number; bid: "3480" | "3460" };
const model = { name: "client-sync", model: "scripted", url: "http://127.0.0.1:1", key: randomUUID() };
const public_info = "https://api.hyperliquid.xyz/info";
const allowed_ports = new Set([process.env.API_PORT!, process.env.TOOL_RUNTIME_PORT!]);

// Inject just the public exchange protocol and scripted provider. Core still performs
// its own HTTP authorization, provider selection, model binding and Watch processing.
const fetch_loopback = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  init?.signal?.throwIfAborted();
  if (url.href === public_info && init?.method === "POST" && typeof init.body === "string") {
    const query = JSON.parse(init.body);
    if (query.type === "metaAndAssetCtxs") return Response.json([{ universe: [{ name: "ETH" }] }, [{ markPx: market.bid }]]);
    if (query.type === "l2Book" && query.coin === "ETH") {
      return Response.json({ coin: "ETH", time: market.now - 7000, levels: [
        [{ px: market.bid, sz: "1" }], [{ px: market.bid === "3480" ? "3481" : "3461", sz: "1" }],
      ] });
    }
    if (query.type === "candleSnapshot" && query.req?.coin === "ETH") {
      const { startTime, endTime, interval } = query.req;
      const duration = interval === "1h" ? 3_600_000 : interval === "15m" ? 900_000 : 0;
      const count = duration && (endTime + 1 - startTime) / duration;
      if (Number.isInteger(count) && count > 0 && count <= 1000) {
        return Response.json(Array.from({ length: count }, (_, index) => {
          const t = startTime + index * duration;
          const phase = Math.floor(t / duration) % 4;
          const open = ["3468", "3475", "3484", "3478"][phase];
          const close = ["3475", "3484", "3478", "3468"][phase];
          return { s: "ETH", i: interval, t, T: t + duration - 1, o: open, h: "3495", l: "3455", c: close, v: "2.3" };
        }));
      }
    }
    return new Response(null, { status: 404 });
  }
  if (url.href === `${model.url}/v1/messages` && init?.method === "POST" &&
    new Headers(init.headers).get("x-api-key") === model.key && typeof init.body === "string") {
    const request = JSON.parse(init.body);
    const text = JSON.stringify(request.messages)?.includes("market_observation")
      ? "ETH 买一由 3480 下穿已确认的 3470.5，当前样本为 3460。" : "已收到这次 ETH 图表讨论。";
    return Response.json({ id: randomUUID(), type: "message", role: "assistant", model: model.model,
      content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 20 } });
  }
  if (url.protocol === "http:" && url.hostname === "127.0.0.1" && allowed_ports.has(url.port)) {
    return fetch_loopback(input, { ...init, redirect: "error" });
  }
  throw new Error("Fixture network access denied");
};

// An explicit `/v1/market/live` read must not open a socket, either.
Object.defineProperty(globalThis, "WebSocket", { value: class {
  constructor() { throw new Error("Fixture WebSocket access denied"); }
} });
const core_role = process.env.CLIENT_SYNC_ROLE === "core";
if (core_role) Date.now = () => market.now;
process.on("message", value => {
  if (!value || typeof value !== "object" || !("now" in value) || !("bid" in value)) return;
  if (typeof value.now === "number" && Number.isSafeInteger(value.now) && value.now > market.now &&
    (value.bid === "3480" || value.bid === "3460")) {
    market.now = value.now;
    market.bid = value.bid;
  }
});

// The PSSD mount has a group-writable ancestor. Use an in-memory provider only in
// this child, while retaining the production credential filesystem checks elsewhere.
const private_json_url = new URL("../src/config/private-json.ts", import.meta.url).href;
const provider = { name: model.name, protocol: "messages", base_url: `${model.url}/`,
  credential_ref: process.env.CLIENT_SYNC_MODEL_REF, api_key: model.key, version: 1, enabled: true,
  timeout_ms: 8000, models: [{ model: model.model, max_tokens: 4096 }] };
registerHooks({
  load(url, context, next_load) {
    if (url !== private_json_url) return next_load(url, context);
    const original = `${url}?client-sync-original`;
    return { format: "module", shortCircuit: true, source: `
      import { open_private_json as open_real } from ${JSON.stringify(original)};
      export * from ${JSON.stringify(original)};
      const provider = ${JSON.stringify(provider)};
      export function open_private_json(directory, purpose) {
        if (purpose !== "provider" || directory !== process.env.HRAFN_CONFIG_DIR) return open_real(directory, purpose);
        function denied() { throw new Error("Fixture provider is immutable"); }
        return { list: () => [provider.name], get: id => id === provider.name ? structuredClone(provider) : undefined,
          create: denied, update: denied, delete: denied };
      }
    ` };
  },
});

let stopping = false;
for (const event of ["SIGTERM", "SIGINT", "disconnect"] as const) process.on(event, () => { stopping = true; });
try {
  const { parse_role_config } = await import("../src/bootstrap/config.js");
  const config = parse_role_config(core_role ? "core" : "agent", process.env);
  if (config.kind !== "ok") throw new Error("invalid role configuration");
  if (config.value.kind === "core" && config.value.api.kind === "enabled") {
    const { HyperliquidLiveMarket } = await import("../src/adapters/exchanges/hyperliquid/public-live.js");
    const disabled_live = new HyperliquidLiveMarket(false);
    HyperliquidLiveMarket.prototype.read_live_candle = disabled_live.read_live_candle.bind(disabled_live);
    const { start_core } = await import("../src/bootstrap/core.js");
    if (!stopping) await start_core(config.value, undefined, undefined, undefined, "minute");
  } else if (config.value.kind === "agent") {
    const { start_agent } = await import("../src/bootstrap/agent.js");
    if (!stopping) await start_agent(config.value);
  } else throw new Error("unexpected role configuration");
} catch {
  process.exitCode = 1;
} finally {
  if (process.connected) process.disconnect();
}
