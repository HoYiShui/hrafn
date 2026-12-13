import { LosslessNumber, stringify } from "lossless-json";
import { z } from "zod";
import { asset_meta } from "./actions.js";
import { canonical_decimal, nonnegative_decimal, parse_native_json, positive_decimal, wire_time } from "./native.js";
import type { ObservationEnvelope, TestnetFillRange } from "./observations.js";
import { address, type AccountScope, type OrderLookup } from "./scope.js";

export const testnet_origin = "https://api.hyperliquid-testnet.xyz";
const timeout_ms = 4000;
export const testnet_freshness_ms = 10_000;

async function read_info(query: object, signal: AbortSignal): Promise<string> {
  const response = await fetch(`${testnet_origin}/info`, { method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" }, body: stringify(query) ?? "{}",
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout_ms)]) });
  if (response.status !== 200) throw new Error("Hyperliquid Testnet info unavailable");
  return response.text();
}

const universe = z.object({ universe: z.array(z.object({ name: z.string(), szDecimals: wire_time, isDelisted: z.boolean().optional() })) });
const market_contexts = z.tuple([universe, z.array(z.unknown())]);
const asset_context = z.object({ markPx: positive_decimal });
const clearinghouse = z.object({ time: wire_time, withdrawable: nonnegative_decimal,
  assetPositions: z.array(z.object({ position: z.object({ coin: z.string(), szi: canonical_decimal }) })) });
const book_level = z.object({ px: positive_decimal, sz: positive_decimal });
const book = z.object({ coin: z.string(), time: wire_time, levels: z.tuple([z.array(book_level).min(1), z.array(book_level).min(1)]) });
const agents = z.array(z.object({ address, validUntil: wire_time }));
const native_open_orders = z.array(z.object({ coin: z.string() }));
export const testnet_snapshot = z.object({ scope: z.object({ account_id: z.uuid(), external_account_id: address,
  exchange: z.literal("hyperliquid"), network: z.literal("testnet") }), asset: asset_meta.extend({ network: z.literal("testnet") }),
  observed_at: z.int().nonnegative(), account_at: z.int().nonnegative(), book_at: z.int().nonnegative(),
  available: nonnegative_decimal, position: canonical_decimal, bid: positive_decimal, ask: positive_decimal, mark: positive_decimal,
  open_orders: z.int().nonnegative(), signer_address: address, signer_valid_until: z.int().positive(),
});

export async function read_testnet_snapshot(scope: AccountScope, coin: string, signer_address: string, signal: AbortSignal) {
  if (scope.network !== "testnet") throw new Error("Expected Hyperliquid Testnet scope");
  const user = scope.external_account_id;
  const observed_at = Date.now();
  const [meta, state, levels, open, authorized] = await Promise.all([
    read_info({ type: "metaAndAssetCtxs", dex: "" }, signal).then(text => market_contexts.parse(parse_native_json(text))),
    read_info({ type: "clearinghouseState", dex: "", user }, signal).then(text => clearinghouse.parse(parse_native_json(text))),
    read_info({ type: "l2Book", coin }, signal).then(text => book.parse(parse_native_json(text))),
    read_info({ type: "openOrders", dex: "", user }, signal).then(text => native_open_orders.parse(parse_native_json(text))),
    read_info({ type: "extraAgents", user }, signal).then(text => agents.parse(parse_native_json(text))),
  ]);
  const positions = state.assetPositions.filter(entry => entry.position.coin === coin);
  const assets = meta[0].universe.flatMap((asset, index) => asset.name === coin ? [{ asset, index }] : []);
  const signers = authorized.filter(entry => entry.address === signer_address);
  const [market] = assets;
  const [signer] = signers;
  if (levels.coin !== coin || meta[0].universe.length !== meta[1].length || positions.length > 1
    || assets.length !== 1 || !market || market.asset.isDelisted || signers.length !== 1 || !signer) {
    throw new Error("Hyperliquid Testnet snapshot identity mismatch");
  }
  const { markPx } = asset_context.parse(meta[1][market.index]);
  return testnet_snapshot.parse({ scope, asset: { network: "testnet", dex: "", coin, index: market.index, szDecimals: market.asset.szDecimals },
    observed_at, account_at: state.time, book_at: levels.time, available: state.withdrawable, position: positions[0]?.position.szi ?? "0",
    bid: levels.levels[0][0]?.px, ask: levels.levels[1][0]?.px, mark: markPx, open_orders: open.length,
    signer_address, signer_valid_until: signer.validUntil });
}

export async function read_testnet_order(scope: AccountScope, market: string, lookup: OrderLookup, signal: AbortSignal): Promise<ObservationEnvelope> {
  if (scope.network !== "testnet") throw new Error("Expected Hyperliquid Testnet scope");
  // The oid query accepts a JSON integer. Encode it losslessly even above MAX_SAFE_INTEGER.
  const oid = lookup.kind === "oid" ? new LosslessNumber(lookup.value) : lookup.value;
  const text = await read_info({ type: "orderStatus", user: scope.external_account_id, oid }, signal);
  return { source: "rest_order_status", scope, market, lookup, text, observed_at_ms: Date.now() };
}

export async function read_testnet_fills(scope: AccountScope, market: string, range: TestnetFillRange, signal: AbortSignal): Promise<ObservationEnvelope> {
  if (scope.network !== "testnet") throw new Error("Expected Hyperliquid Testnet scope");
  const text = await read_info({ type: "userFillsByTime", user: scope.external_account_id,
    startTime: range.start_ms, endTime: range.end_ms, aggregateByTime: false }, signal);
  return { source: "rest_fills", scope, market, aggregate_by_time: false, text, observed_at_ms: Date.now() };
}
