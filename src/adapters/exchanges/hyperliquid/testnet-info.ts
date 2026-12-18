import { Decimal } from "decimal.js";
import { LosslessNumber, stringify } from "lossless-json";
import { z } from "zod";
import { asset_meta } from "./actions.js";
import { canonical_decimal, nonnegative_decimal, parse_native_json, positive_decimal, wire_time } from "./native.js";
import { observation_envelope, type ObservationEnvelope, type TestnetFillRange } from "./observations.js";
import { address, type AccountScope, type OrderLookup } from "./scope.js";

export const testnet_origin = "https://api.hyperliquid-testnet.xyz";
const timeout_ms = 4000;
export const testnet_freshness_ms = 10_000;

async function read_info(query: object, signal: AbortSignal, expected_origin?: string): Promise<string> {
  const response = await fetch(`${testnet_origin}/info`, { method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" }, body: stringify(query) ?? "{}",
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout_ms)]) });
  if (response.status !== 200) throw new Error("Hyperliquid Testnet info unavailable");
  if (expected_origin && (response.redirected || new URL(response.url).origin !== expected_origin)) {
    throw new Error("Hyperliquid Testnet info origin mismatch");
  }
  return response.text();
}

function is_transient_info_reset(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? error.code : undefined;
  return code === "ECONNRESET" || code === "UND_ERR_SOCKET"
    || (error.cause instanceof Error && ["ECONNRESET", "UND_ERR_SOCKET"].includes(String("code" in error.cause ? error.cause.code : "")));
}

async function read_preflight_info(query: object, signal: AbortSignal): Promise<string> {
  // Only snapshot reads retry. Both tries share the original four-second deadline.
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeout_ms)]);
  for (let attempt = 0; ; attempt++) {
    bounded.throwIfAborted();
    try {
      const text = await read_info(query, bounded, testnet_origin);
      bounded.throwIfAborted();
      return text;
    } catch (error) {
      if (attempt !== 0 || bounded.aborted || !is_transient_info_reset(error)) throw error;
    }
  }
}

const universe = z.object({ collateralToken: z.unknown().optional(),
  universe: z.array(z.object({ name: z.string(), szDecimals: wire_time, isDelisted: z.boolean().optional() })) });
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
  // Optional for historical snapshots and risk-reducing actions. An increase must validate it below.
  collateral: z.json().optional(),
  reduction_fills: z.object({ orders_observed_at: z.int().nonnegative(), through: z.int().nonnegative(),
    page: observation_envelope }).optional(),
});

// The decimal contract allows 64 integer and 64 fractional digits; keep subtraction exact.
const CollateralDecimal = Decimal.clone({ precision: 256 });
const supported_abstraction = z.enum(["default", "dexAbstraction", "unifiedAccount"]);
const local_observation = z.object({ text: z.string(), observed_at: z.int().nonnegative() });
const collateral_evidence = z.object({ origin: z.literal(testnet_origin), user: address, coin: z.string(), dex: z.literal(""),
  observed_at: z.int().nonnegative(), mode: supported_abstraction, withdrawable: nonnegative_decimal,
  meta: local_observation.optional(), spot: local_observation.optional(), active: local_observation.optional() });
const spot_state = z.object({ time: wire_time.optional(), user: address.optional(),
  balances: z.array(z.object({ coin: z.string(), token: wire_time, total: nonnegative_decimal, hold: nonnegative_decimal })),
  tokenToAvailableAfterMaintenance: z.array(z.tuple([wire_time, nonnegative_decimal])) });
const active_asset_data = z.object({ time: wire_time.optional(), user: address, coin: z.string(),
  availableToTrade: z.tuple([nonnegative_decimal, nonnegative_decimal]),
  maxTradeSzs: z.tuple([nonnegative_decimal, nonnegative_decimal]).optional() });

function get_testnet_collateral_capacity(facts: z.output<typeof testnet_snapshot>, now: number) {
  const evidence = collateral_evidence.parse(facts.collateral);
  if (evidence.user !== facts.scope.external_account_id || evidence.coin !== facts.asset.coin
    || evidence.dex !== facts.asset.dex || evidence.observed_at !== facts.observed_at) throw new Error("Testnet collateral identity mismatch");
  const times = [evidence.observed_at];
  if (evidence.mode === "unifiedAccount" && !evidence.meta) throw new Error("Missing Testnet collateral metadata");
  if (evidence.meta) {
    const [meta, contexts] = market_contexts.parse(parse_native_json(evidence.meta.text));
    const asset = meta.universe[facts.asset.index];
    if (!asset || asset.name !== facts.asset.coin || asset.szDecimals !== facts.asset.szDecimals || asset.isDelisted
      || meta.universe.filter(entry => entry.name === facts.asset.coin).length !== 1 || meta.universe.length !== contexts.length
      || evidence.meta.observed_at < evidence.observed_at) throw new Error("Testnet collateral metadata identity mismatch");
    // Traditional metadata may omit collateralToken. Unified funds require explicit numeric token zero.
    if (evidence.mode === "unifiedAccount" || meta.collateralToken !== undefined) {
      const token = wire_time.safeParse(meta.collateralToken);
      if (!token.success || token.data !== 0) throw new Error("Unsupported Testnet collateral token");
    }
    times.push(evidence.meta.observed_at);
  }
  let available = evidence.withdrawable;
  let max_quantity;
  if (evidence.mode === "unifiedAccount") {
    if (facts.asset.coin !== "BTC" || !evidence.spot || !evidence.active) throw new Error("Unsupported Testnet unified collateral");
    const spot = spot_state.parse(parse_native_json(evidence.spot.text));
    const active = active_asset_data.parse(parse_native_json(evidence.active.text));
    const balances = spot.balances.filter(balance => balance.token === 0 || balance.coin === "USDC");
    const [usdc] = balances;
    const maintenance = spot.tokenToAvailableAfterMaintenance.filter(([token]) => token === 0);
    const [token_zero] = maintenance;
    if (balances.length !== 1 || !usdc || usdc.coin !== "USDC" || usdc.token !== 0
      || new Set(spot.balances.map(balance => balance.token)).size !== spot.balances.length
      || new Set(spot.tokenToAvailableAfterMaintenance.map(([token]) => token)).size !== spot.tokenToAvailableAfterMaintenance.length
      || maintenance.length !== 1 || !token_zero || (spot.user !== undefined && spot.user !== evidence.user)
      || active.user !== evidence.user || active.coin !== evidence.coin) throw new Error("Testnet unified collateral identity mismatch");
    const free = new CollateralDecimal(usdc.total).minus(usdc.hold);
    if (free.isNegative()) throw new Error("Testnet USDC hold exceeds total");
    available = nonnegative_decimal.parse(CollateralDecimal.min(free, token_zero[1], ...active.availableToTrade).toFixed());
    max_quantity = active.maxTradeSzs && nonnegative_decimal.parse(CollateralDecimal.min(...active.maxTradeSzs).toFixed());
    for (const observed_at of [evidence.spot.observed_at, evidence.active.observed_at]) {
      if (observed_at < evidence.observed_at) throw new Error("Testnet collateral belongs to an older read round");
      times.push(observed_at);
    }
    // These endpoints may omit exchange time. Keep it absent; local receipt time is not exchange time.
    if (spot.time !== undefined) times.push(spot.time);
    if (active.time !== undefined) times.push(active.time);
  }
  if (times.some(at => at > now || now - at > testnet_freshness_ms)) throw new Error("Testnet collateral is not fresh");
  return { available, max_quantity, valid_until: Math.min(...times) + testnet_freshness_ms };
}

export function get_testnet_increase_capacity(facts: z.output<typeof testnet_snapshot>, now: number) {
  try {
    const capacity = get_testnet_collateral_capacity(facts, now);
    return capacity.available === facts.available ? capacity : undefined;
  } catch { return; }
}

export async function read_testnet_snapshot(scope: AccountScope, coin: string, signer_address: string, signal: AbortSignal,
  position_effect: "increase" | "reduce" | "cancel" = "increase") {
  if (scope.network !== "testnet") throw new Error("Expected Hyperliquid Testnet scope");
  const user = scope.external_account_id;
  const observed_at = Date.now();
  const round = new AbortController();
  const bounded = AbortSignal.any([signal, round.signal]);
  const read_observation = async (query: object) => ({ text: await read_preflight_info(query, bounded), observed_at: Date.now() });
  try {
    // At most three reads per wave: two base waves, then one unified-only wave.
    // This leaves a separate orderStatus read within the original cancel freshness budget.
    const [abstraction, metadata, account] = await Promise.all([
      position_effect === "increase" ? read_observation({ type: "userAbstraction", user }) : undefined,
      read_observation({ type: "metaAndAssetCtxs", dex: "" }),
      read_observation({ type: "clearinghouseState", dex: "", user }),
    ]);
    // Resolve mode explicitly; zero withdrawable says nothing about account abstraction.
    const mode = abstraction && supported_abstraction.parse(parse_native_json(abstraction.text));
    const meta = market_contexts.parse(parse_native_json(metadata.text));
    const state = clearinghouse.parse(parse_native_json(account.text));
    const [depth, orders, agents_reply] = await Promise.all([
      read_observation({ type: "l2Book", coin }), read_observation({ type: "openOrders", dex: "", user }), read_observation({ type: "extraAgents", user }),
    ]);
    const levels = book.parse(parse_native_json(depth.text));
    const open = native_open_orders.parse(parse_native_json(orders.text));
    const authorized = agents.parse(parse_native_json(agents_reply.text));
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
    const facts = testnet_snapshot.parse({ scope, asset: { network: "testnet", dex: "", coin, index: market.index, szDecimals: market.asset.szDecimals },
      observed_at, account_at: state.time, book_at: levels.time, available: state.withdrawable, position: positions[0]?.position.szi ?? "0",
      bid: levels.levels[0][0]?.px, ask: levels.levels[1][0]?.px, mark: markPx, open_orders: open.length,
      signer_address, signer_valid_until: signer.validUntil });
    if (mode) {
      const evidence: z.output<typeof collateral_evidence> = { origin: testnet_origin, user, coin, dex: "",
        observed_at, mode, withdrawable: state.withdrawable, meta: metadata };
      if (mode === "unifiedAccount") {
        if (coin !== "BTC") throw new Error("Unsupported Testnet unified market");
        [evidence.spot, evidence.active] = await Promise.all([
          read_observation({ type: "spotClearinghouseState", user }), read_observation({ type: "activeAssetData", user, coin }),
        ]);
      }
      facts.collateral = z.json().parse(evidence);
      facts.available = get_testnet_collateral_capacity(facts, Date.now()).available;
    }
    if (position_effect === "reduce" && open.length === 0) {
      const through = Date.now();
      if (state.time > through || state.time <= through - testnet_freshness_ms) throw new Error("Testnet reduction position is stale");
      // Include the account snapshot millisecond. Same-time fills cannot be ordered against that snapshot.
      const page = await read_testnet_fills(scope, coin, { start_ms: state.time, end_ms: through }, bounded);
      facts.reduction_fills = { orders_observed_at: orders.observed_at, through, page: observation_envelope.parse(page) };
    }
    return facts;
  } finally {
    // A failed wave must not leave sibling reads running into the next round.
    round.abort();
  }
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
