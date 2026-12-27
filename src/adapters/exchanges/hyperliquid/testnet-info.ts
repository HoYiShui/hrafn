import { Decimal } from "decimal.js";
import { LosslessNumber, stringify } from "lossless-json";
import { z } from "zod";
import { asset_meta } from "./actions.js";
import { canonical_decimal, nonnegative_decimal, parse_native_json, positive_decimal, wire_time } from "./native.js";
import { observation_envelope, type ObservationEnvelope, type TestnetFillRange } from "./observations.js";
import { account_id, address, is_same_account, type AccountScope, type OrderLookup } from "./scope.js";

export const testnet_origin = "https://api.hyperliquid-testnet.xyz";
export const mainnet_origin = "https://api.hyperliquid.xyz";
const timeout_ms = 4000;
export const testnet_freshness_ms = 10_000;
const live_network = z.enum(["testnet", "mainnet"]);

export function get_hl_origin(network: AccountScope["network"]) {
  return live_network.parse(network) === "mainnet" ? mainnet_origin : testnet_origin;
}

async function read_info(query: object, signal: AbortSignal, origin: string, preflight = false): Promise<string> {
  const response = await fetch(`${origin}/info`, { method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" }, body: stringify(query) ?? "{}",
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout_ms)]) });
  if (response.status !== 200) throw new Error("Hyperliquid info unavailable");
  if ((preflight || origin === mainnet_origin) && (response.redirected || new URL(response.url).origin !== origin)) {
    throw new Error("Hyperliquid info origin mismatch");
  }
  return response.text();
}

function is_transient_info_reset(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? error.code : undefined;
  return code === "ECONNRESET" || code === "UND_ERR_SOCKET"
    || (error.cause instanceof Error && ["ECONNRESET", "UND_ERR_SOCKET"].includes(String("code" in error.cause ? error.cause.code : "")));
}

async function read_preflight_info(query: object, signal: AbortSignal, origin: string): Promise<string> {
  // Only snapshot reads retry. Both tries share the original four-second deadline.
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeout_ms)]);
  for (let attempt = 0; ; attempt++) {
    bounded.throwIfAborted();
    try {
      const text = await read_info(query, bounded, origin, true);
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
const clearinghouse = z.object({ time: wire_time, user: address.optional(), withdrawable: nonnegative_decimal,
  assetPositions: z.array(z.object({ position: z.object({ coin: z.string(), szi: canonical_decimal }) })) });
const book_level = z.object({ px: positive_decimal, sz: positive_decimal });
const book = z.object({ coin: z.string(), time: wire_time, levels: z.tuple([z.array(book_level).min(1), z.array(book_level).min(1)]) });
const agents = z.array(z.object({ address, validUntil: wire_time }));
const mainnet_agents = z.array(agents.element.extend({ validUntil: wire_time.nullable() }));
const subaccounts = z.array(z.object({ master: address, subAccountUser: address })).max(1000);
const master_role = z.object({ role: z.literal("user") });
const agent_role = z.object({ role: z.literal("agent"), data: z.object({ user: address }) });
const subaccount_role = z.object({ role: z.literal("subAccount"), data: z.object({ master: address }) });

const signer_permissions = z.strictObject({ network: z.literal("testnet"), master_address: address,
  account_address: address, signer_address: address, expires_at_ms: z.int().positive(),
  actions: z.array(z.enum(["order", "cancel"])).min(1).max(2), can_withdraw: z.literal(false), can_transfer: z.literal(false) });
type SignerScope = Pick<z.output<typeof signer_permissions>, "network" | "master_address" | "account_address" | "signer_address">;
// Core supplies a trusted venue capability reader. extraAgents alone only establishes identity and lifetime.
export type TestnetSignerPermissionsReader = (scope: SignerScope, signal: AbortSignal) => Promise<unknown>;
type SubaccountPreflight = { master_address: string; read_permissions?: TestnetSignerPermissionsReader | undefined };
const subaccount_authorization = z.object({ permissions: signer_permissions, observed_at_ms: z.int().nonnegative() });

const mainnet_agent_authorization = z.object({ scope: z.object({ account_id, external_account_id: address,
  exchange: z.literal("hyperliquid"), network: z.literal("mainnet") }), master_address: address, signer_address: address,
  observed_at_ms: z.int().nonnegative() });

type ReadObservation = (query: object) => Promise<{ text: string; observed_at: number }>;

async function read_subaccount_owner(master: string, subaccount: string, signer_address: string, read: ReadObservation) {
  const [master_reply, agent_reply, members] = await Promise.all([
    read({ type: "userRole", user: master }), read({ type: "userRole", user: signer_address }),
    read({ type: "subAccounts", user: master }),
  ]);
  master_role.parse(parse_native_json(master_reply.text));
  const agent = agent_role.parse(parse_native_json(agent_reply.text));
  const roster = subaccounts.parse(parse_native_json(members.text));
  if (agent.data.user !== master || roster.some(row => row.master !== master || row.subAccountUser === master)
    || roster.filter(row => row.subAccountUser === subaccount).length !== 1) throw new Error("Hyperliquid subaccount ownership mismatch");
  return Math.min(master_reply.observed_at, agent_reply.observed_at, members.observed_at);
}

async function read_testnet_subaccount_authorization(scope: SignerScope, read_permissions: TestnetSignerPermissionsReader,
  read: ReadObservation, signal: AbortSignal) {
  const observed_at_ms = await read_subaccount_owner(scope.master_address, scope.account_address, scope.signer_address, read);
  const permissions = signer_permissions.parse(await read_permissions(scope, AbortSignal.any([signal, AbortSignal.timeout(timeout_ms)])));
  return { permissions, observed_at_ms };
}

export function get_mainnet_subaccount_signer_expiry(facts: z.output<typeof testnet_snapshot>, master_address: string, now: number) {
  const evidence = facts.mainnet_agent_authorization;
  if (facts.scope.network !== "mainnet" || !evidence || !is_same_account(evidence.scope, facts.scope)
    || evidence.master_address !== master_address || evidence.signer_address !== facts.signer_address
    || evidence.observed_at_ms < facts.observed_at || evidence.observed_at_ms > now) return;
  return Math.min(facts.signer_valid_until, evidence.observed_at_ms + testnet_freshness_ms);
}

export function get_testnet_subaccount_signer_expiry(facts: z.output<typeof testnet_snapshot>, master_address: string,
  action: "order" | "cancel", now: number) {
  const evidence = facts.subaccount_authorization;
  if (facts.scope.network !== "testnet" || !evidence) return;
  const { permissions, observed_at_ms } = evidence;
  if (observed_at_ms < facts.observed_at || observed_at_ms > now || now - observed_at_ms > testnet_freshness_ms
    || permissions.master_address !== master_address || permissions.account_address !== facts.scope.external_account_id
    || permissions.signer_address !== facts.signer_address || !permissions.actions.includes(action)) return;
  return Math.min(permissions.expires_at_ms, facts.signer_valid_until, observed_at_ms + testnet_freshness_ms);
}

const native_open_orders = z.array(z.object({ coin: z.string() }));
export const testnet_snapshot = z.object({ scope: z.object({ account_id, external_account_id: address,
  exchange: z.literal("hyperliquid"), network: live_network }), asset: asset_meta.extend({ network: live_network }),
  observed_at: z.int().nonnegative(), account_at: z.int().nonnegative(), book_at: z.int().nonnegative(),
  available: nonnegative_decimal, position: canonical_decimal, bid: positive_decimal, ask: positive_decimal, mark: positive_decimal,
  open_orders: z.int().nonnegative(), signer_address: address, signer_valid_until: z.int().positive(),
  subaccount_authorization: subaccount_authorization.optional(),
  mainnet_agent_authorization: mainnet_agent_authorization.optional(),
  // Optional for historical snapshots and risk-reducing actions. An increase must validate it below.
  collateral: z.json().optional(),
  reduction_fills: z.object({ orders_observed_at: z.int().nonnegative(), through: z.int().nonnegative(),
    page: observation_envelope }).optional(),
});

// The decimal contract allows 64 integer and 64 fractional digits; keep subtraction exact.
const CollateralDecimal = Decimal.clone({ precision: 256 });
const supported_abstraction = z.enum(["default", "dexAbstraction", "unifiedAccount"]);
const local_observation = z.object({ text: z.string(), observed_at: z.int().nonnegative() });
const collateral_evidence = z.object({ origin: z.literal([testnet_origin, mainnet_origin]), user: address, coin: z.string(), dex: z.literal(""),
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
  if (evidence.origin !== get_hl_origin(facts.scope.network) || facts.asset.network !== facts.scope.network
    || evidence.user !== facts.scope.external_account_id || evidence.coin !== facts.asset.coin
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
    if ((facts.scope.network === "testnet" && facts.asset.coin !== "BTC") || !evidence.spot || !evidence.active) throw new Error("Unsupported Testnet unified collateral");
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
  position_effect: "increase" | "reduce" | "cancel" = "increase", subaccount?: SubaccountPreflight) {
  const network = live_network.parse(scope.network);
  const origin = get_hl_origin(network);
  if (network === "mainnet" && !subaccount) throw new Error("Mainnet execution requires a subaccount");
  const user = scope.external_account_id;
  const observed_at = Date.now();
  const round = new AbortController();
  const bounded = AbortSignal.any([signal, round.signal]);
  const read_observation = async (query: object) => ({ text: await read_preflight_info(query, bounded, origin), observed_at: Date.now() });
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
      read_observation({ type: "l2Book", coin }), read_observation({ type: "openOrders", dex: "", user }),
      read_observation({ type: "extraAgents", user: subaccount?.master_address ?? user }),
    ]);
    const levels = book.parse(parse_native_json(depth.text));
    const open = native_open_orders.parse(parse_native_json(orders.text));
    const authorized = (network === "mainnet" ? mainnet_agents : agents).parse(parse_native_json(agents_reply.text));
    const positions = state.assetPositions.filter(entry => entry.position.coin === coin);
    const assets = meta[0].universe.flatMap((asset, index) => asset.name === coin ? [{ asset, index }] : []);
    const signers = authorized.filter(entry => entry.address === signer_address);
    const [market] = assets;
    const [signer] = signers;
    if ((state.user !== undefined && state.user !== user) || levels.coin !== coin
      || meta[0].universe.length !== meta[1].length || positions.length > 1
      || assets.length !== 1 || !market || market.asset.isDelisted || signers.length !== 1 || !signer || signer.validUntil === null) {
      throw new Error("Hyperliquid Testnet snapshot identity mismatch");
    }
    const { markPx } = asset_context.parse(meta[1][market.index]);
    const facts = testnet_snapshot.parse({ scope, asset: { network, dex: "", coin, index: market.index, szDecimals: market.asset.szDecimals },
      observed_at, account_at: state.time, book_at: levels.time, available: state.withdrawable, position: positions[0]?.position.szi ?? "0",
      bid: levels.levels[0][0]?.px, ask: levels.levels[1][0]?.px, mark: markPx, open_orders: open.length,
      signer_address, signer_valid_until: signer.validUntil });
    if (subaccount && network === "mainnet") {
      const master = subaccount.master_address;
      const owner_at = await read_subaccount_owner(master, user, signer_address, read_observation);
      const child = await read_observation({ type: "userRole", user });
      if (subaccount_role.parse(parse_native_json(child.text)).data.master !== master) {
        throw new Error("Mainnet subaccount ownership mismatch");
      }
      facts.mainnet_agent_authorization = mainnet_agent_authorization.parse({ scope, master_address: master, signer_address,
        observed_at_ms: Math.min(owner_at, child.observed_at, agents_reply.observed_at) });
    } else if (subaccount) {
      if (!subaccount.read_permissions) throw new Error("Testnet requires trusted signer permissions");
      facts.subaccount_authorization = await read_testnet_subaccount_authorization({ network: "testnet", account_address: user,
        master_address: subaccount.master_address, signer_address }, subaccount.read_permissions, read_observation, bounded);
    }
    if (mode) {
      const evidence: z.output<typeof collateral_evidence> = { origin, user, coin, dex: "",
        observed_at, mode, withdrawable: state.withdrawable, meta: metadata };
      if (mode === "unifiedAccount") {
        if (network === "testnet" && coin !== "BTC") throw new Error("Unsupported Testnet unified market");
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
  const origin = get_hl_origin(scope.network);
  // The oid query accepts a JSON integer. Encode it losslessly even above MAX_SAFE_INTEGER.
  const oid = lookup.kind === "oid" ? new LosslessNumber(lookup.value) : lookup.value;
  const text = await read_info({ type: "orderStatus", user: scope.external_account_id, oid }, signal, origin);
  return { source: "rest_order_status", scope, market, lookup, text, observed_at_ms: Date.now() };
}

export async function read_testnet_fills(scope: AccountScope, market: string, range: TestnetFillRange, signal: AbortSignal): Promise<ObservationEnvelope> {
  const origin = get_hl_origin(scope.network);
  const text = await read_info({ type: "userFillsByTime", user: scope.external_account_id,
    startTime: range.start_ms, endTime: range.end_ms, aggregateByTime: false }, signal, origin);
  return { source: "rest_fills", scope, market, aggregate_by_time: false, text, observed_at_ms: Date.now() };
}
