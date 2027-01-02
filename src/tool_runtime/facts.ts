import { isDeepStrictEqual } from "node:util";
import { read_account, type ReadAccess } from "../adapters/exchanges/account.js";
import { get_exchange_credential } from "../config/exchange.js";
import { MarketFeed } from "../adapters/exchanges/feed.js";
import type { Target } from "../adapters/exchanges/transport.js";
import type { ConnectionTarget } from "../contracts/exchange-connections.js";
import type { RoleConfig } from "../bootstrap/config.js";
import type { AccountScope, FactRequest } from "../context/facts.js";
import { get_read_grant_revision } from "../trading/account-read.js";
import { market_facts } from "../contracts/facts.js";
import type { DatabaseClient } from "../store/db-client.js";
import type { BindingIdentity } from "../trading/bindings.js";
import type { session_operations } from "./session.js";

type Core = Extract<RoleConfig, { kind: "core" }>;
type FactAccount = { ref: string; external_id: string; target: Target; access: ReadAccess };
export type FactSources = {
  market?: { feed: MarketFeed; network: string };
  accounts: readonly FactAccount[];
  get_backpack_account?: (account_ref: string) => FactAccount | undefined;
  hyperliquid_target?: (network: ConnectionTarget["network"]) => Target;
};

export function get_hyperliquid_target(sources: FactSources, network: ConnectionTarget["network"]): Target {
  return sources.hyperliquid_target?.(network) ?? { kind: "exchange", network };
}

export function list_fact_accounts(sources: FactSources, account_ref: string): FactAccount[] {
  const accounts = sources.accounts.filter(account => account.ref === account_ref);
  const backpack = sources.get_backpack_account?.(account_ref);
  if (backpack) accounts.push(backpack);
  return accounts;
}

export function create_fact_sources(config: Core): FactSources {
  const accounts: FactAccount[] = [];
  if (config.HRAFN_HL_READ_REF && config.HYPERLIQUID_ACCOUNT_ADDRESS && /^0x[0-9a-fA-F]{40}$/.test(config.HYPERLIQUID_ACCOUNT_ADDRESS)) {
    const address = config.HYPERLIQUID_ACCOUNT_ADDRESS.toLowerCase();
    accounts.push({ ref: config.HRAFN_HL_READ_REF, external_id: address,
      target: { kind: "exchange", network: config.HYPERLIQUID_NETWORK }, access: { exchange: "hyperliquid", address } });
  }
  const sources: FactSources = { accounts, get_backpack_account(account_ref) {
    const credential = get_exchange_credential(config.HRAFN_CONFIG_DIR, account_ref);
    if (credential?.kind !== "backpack_read") return undefined;
    return { ref: account_ref, external_id: credential.external_account_id,
      target: { kind: "exchange", network: "MAINNET" }, access: { exchange: "backpack", key: credential.api_key,
        secret: credential.api_secret } };
  } };
  if (!config.HRAFN_MARKET) return sources;
  const network = config.HRAFN_MARKET === "hyperliquid-testnet" ? "TESTNET" : "MAINNET";
  const exchange = config.HRAFN_MARKET === "backpack" ? "backpack" : "hyperliquid";
  return { ...sources, market: { network, feed: new MarketFeed(exchange, { kind: "exchange", network }) } };
}

type BindingWork = (identity: BindingIdentity, work: (signal: AbortSignal) => Promise<void>) => Promise<boolean>;
export function create_fact_reader(db: DatabaseClient<typeof session_operations>, sources: FactSources, run_binding_work: BindingWork,
  refresh_simulated_account?: (binding: BindingIdentity, signal: AbortSignal) => Promise<boolean>) {
  const market = sources.market;
  let connecting: Promise<void> | undefined;
  async function refresh_market(signal: AbortSignal) {
    if (!market || market.feed.get().status === "current") return;
    connecting ??= market.feed.connect(signal).finally(() => { connecting = undefined; });
    await connecting;
  }

  async function query_account(scope: AccountScope | null, refresh: boolean, caller: AbortSignal): Promise<FactRequest["account"]> {
    const denied = { kind: "unavailable", reason: "no_read_authorization" } as const;
    if (!scope) return denied;
    const { binding_ref, session_ref, generation, account_ref } = scope;
    const binding = { binding_ref, session_ref, generation, account_ref };
    const simulator = scope.demo ? refresh_simulated_account : undefined;
    const { read_source } = scope;
    if (!simulator && (get_read_grant_revision(scope) === undefined || read_source?.kind === "disabled")) return denied;
    const get_source = () => read_source?.kind === "connection"
      ? { target: get_hyperliquid_target(sources, read_source.network), access: { exchange: "hyperliquid" as const, address: read_source.address } }
      : list_fact_accounts(sources, account_ref).find(s => s.access.exchange === scope.exchange && s.external_id === scope.external_account_id
        && (s.target.kind === "replay" ? "replay" : s.target.network) === scope.network);
    if (!refresh) return simulator ? { kind: "simulated" } : get_source() ? { kind: "stored" } : denied;
    let result: FactRequest["account"] = { kind: "unavailable", reason: "request_failed" };
    await run_binding_work(binding, async signal => {
      const active = AbortSignal.any([signal, caller]);
      try {
        const check = await db.execute("get_fact_scope", session_ref, active);
        if (!isDeepStrictEqual(check?.account, scope)) return;
        if (simulator) {
          if (await simulator(binding, active) && !active.aborted) result = { kind: "simulated" };
        } else {
          const source = get_source();
          if (!source) { result = denied; return; }
          const data = await read_account(source.target, source.access, active).catch(() => null);
          caller.throwIfAborted();
          if (data && !active.aborted) result = { kind: "observed", data };
        }
      } catch (error) {
        caller.throwIfAborted();
        if (!signal.aborted) throw error;
      }
    });
    return result;
  }

  async function get_session_facts(session_ref: string, refresh: boolean, signal: AbortSignal, { account_only = false } = {}) {
    const scope = await db.execute("get_fact_scope", session_ref, signal);
    // Model reads of demo accounts use the committed simulator snapshot.
    if (!scope || (account_only && scope.account?.demo)) return null;
    const [account] = await Promise.all([query_account(scope.account, refresh, signal), refresh && !account_only && refresh_market(signal)]);
    return db.execute("record_session_facts", { scope, account, ...(account_only && { account_only: true as const }),
      market: market && !account_only ? { ...market_facts.parse(market.feed.get()), network: market.network } : null }, signal);
  }
  return { get_session_facts, refresh_market };
}
