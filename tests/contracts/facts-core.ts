import { z } from "zod";
import { MarketFeed } from "../../src/adapters/exchanges/feed.js";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";

const parsed = parse_role_config("core", process.env);
if (parsed.kind !== "ok" || parsed.value.kind !== "core") throw new Error("Invalid test config");
const target = { kind: "replay", port: z.coerce.number().int().min(1).max(65535).parse(process.env.REPLAY_PORT) } as const;
const refs = z.tuple([z.uuid(), z.uuid()]).parse([process.env.FIRST_REF, process.env.SECOND_REF]);
const exchange = process.env.REPLAY_MARKET === "backpack" ? "backpack" : "hyperliquid";
await start_core(parsed.value, {
  market: { feed: new MarketFeed(exchange, target), network: "replay" },
  accounts: refs.map((ref, i) => ({ ref, external_id: `synthetic-${i}`, target,
    access: { exchange: "hyperliquid", address: `synthetic-${i}` } })),
});
