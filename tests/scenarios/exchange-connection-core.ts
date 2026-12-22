import { z } from "zod";
import { MarketFeed } from "../../src/adapters/exchanges/feed.js";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { create_fact_sources } from "../../src/tool_runtime/facts.js";

const parsed = parse_role_config("core", process.env);
if (parsed.kind !== "ok" || parsed.value.kind !== "core") throw new Error("Invalid test config");
const port = z.coerce.number().int().min(1).max(65535);
const mainnet = { kind: "replay", port: port.parse(process.env.C2_MAINNET_PORT), network: "MAINNET" } as const;
const testnet = { kind: "replay", port: port.parse(process.env.C2_TESTNET_PORT) } as const;
await start_core(parsed.value, {
  ...create_fact_sources(parsed.value),
  market: { feed: new MarketFeed("hyperliquid", mainnet), network: "MAINNET" },
  hyperliquid_target: network => network === "MAINNET" ? mainnet : testnet,
});
