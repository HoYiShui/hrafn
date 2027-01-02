import { Decimal } from "decimal.js";
import type { z } from "zod";
import { personal_overview, personal_position_risk, type portfolio } from "../contracts/personal-overview.js";
import type { get_stored_exchange_account_facts } from "./facts.js";

const Finance = Decimal.clone({ precision: 288 });
type SessionSource = NonNullable<ReturnType<typeof get_stored_exchange_account_facts>> & { session_ref: string };
type Source = Extract<SessionSource, { key: string }>;
type Portfolio = z.infer<typeof portfolio>;

function source_time({ facts }: Source) {
  return "source" in facts && facts.status !== "unknown" ? facts.source_time_us ?? "" : "";
}

// Only accept sources after the operator, binding and grant checks. Preserve all session links.
export function build_personal_overview(sources: SessionSource[], { include_legs = false, account_details: include_details = false } = {}) {
  const legs: z.infer<typeof personal_position_risk>["legs"] = [];
  const unavailable_accounts: z.infer<typeof personal_position_risk>["unavailable_accounts"] = [];
  const account_details: NonNullable<z.infer<typeof personal_overview>["account_details"]> = [];
  const accounts = new Map<string, Source>();
  const account_risk = sources.flatMap(source => {
    if ("access" in source) {
      unavailable_accounts.push({ session_ref: source.session_ref, access: source.access });
      return [];
    }
    return [source];
  }).map(source => {
    const { session_ref, key, facts, reported } = source;
    const previous = accounts.get(key);
    if (!previous || source_time(source) > source_time(previous)) accounts.set(key, source);
    const unknown = { session_ref, status: "unknown" };
    if (!("source" in facts) || !source_time(source)) return unknown;
    const { exchange, network, observed_at_ms, source_time_us, status, positions, balances, margin } = facts;
    const observation = { session_ref, exchange, network, observed_at_ms, source_time_us };
    if (status === "stale") return { ...observation, status };
    if (status !== "current" || !source_time_us) return unknown;
    if (include_details) {
      account_details.push({ ...observation, source_time_us, positions, balances, margin,
        ...(exchange === "hyperliquid" && reported?.withdrawable !== undefined ? { withdrawable: reported.withdrawable } : {}) });
    }
    if (positions.kind === "unknown") return unknown;
    return { ...observation, status, positions: { kind: positions.kind,
      value: positions.value.map(({ market, side }) => ({ market, side })) } };
  });
  const gaps = { positions: 0, margin: 0, pnl: 0, liquidation: 0 };
  const summary: Portfolio = { accounts: accounts.size, duplicates: sources.length - accounts.size,
    current: 0, stale: 0, unknown: 0, gaps, oldest_source_us: null, latest_observed_ms: null, groups: [] };
  for (const { facts, reported, session_ref } of accounts.values()) {
    if (!("source" in facts) || facts.status === "unknown" || !facts.source_time_us) {
      summary.unknown++;
      continue;
    }
    if (facts.status === "stale") {
      summary.stale++;
      continue;
    }
    summary.current++;
    const { exchange, network, margin, positions, source_time_us, observed_at_ms } = facts;
    if (!summary.oldest_source_us || source_time_us < summary.oldest_source_us) summary.oldest_source_us = source_time_us;
    summary.latest_observed_ms = Math.max(summary.latest_observed_ms ?? 0, observed_at_ms);
    // The default Hyperliquid clearinghouse is USDC settled. Never infer currency from a balance.
    const asset = margin.kind === "known" ? margin.value.asset : exchange === "hyperliquid" ? "USDC" : null;
    let group = summary.groups.find(g => g.exchange === exchange && g.network === network && g.asset === asset);
    if (!group) {
      group = { exchange, network, asset, net: [], margin_used: null, unrealized_pnl: null, distances: [] };
      summary.groups.push(group);
    }
    const used = margin.kind === "known" ? margin.value.used : exchange === "hyperliquid" ? reported?.total_margin_used : undefined;
    if (used === undefined || new Finance(used).lt(0)) gaps.margin++;
    else group.margin_used = new Finance(group.margin_used ?? 0).plus(used).toFixed();
    if (positions.kind !== "known") gaps.positions++;
    if (positions.kind === "unknown") continue;
    const prices = Map.groupBy(reported?.liquidation ?? [], row => row.market);
    const by_market = Map.groupBy(positions.value, position => position.market);
    for (const { market, quantity, side, entry_price, unrealized_pnl } of positions.value) {
      const size = new Finance(quantity);
      const net = group.net.find(n => n.market === market);
      const signed = side === "long" ? size : size.negated();
      if (net) net.quantity = signed.plus(net.quantity).toFixed();
      else group.net.push({ market, quantity: signed.toFixed() });
      if (!asset || unrealized_pnl.kind !== "known") gaps.pnl++;
      else group.unrealized_pnl = new Finance(group.unrealized_pnl ?? 0).plus(unrealized_pnl.value).toFixed();
      const reports = prices.get(market);
      // Older observations only key the reported price pair by market.
      const price = reports?.length === 1 && by_market.get(market)?.length === 1 ? reports[0] : undefined;
      const leg = include_legs ? { session_ref, exchange, network, asset, source: facts.source, source_time_us,
        observed_at_ms, market, side, quantity, entry_price: entry_price.kind === "known" ? entry_price.value : null,
        unrealized_pnl: unrealized_pnl.kind === "known" ? unrealized_pnl.value : null } : undefined;
      if (!price || !size.gt(0) || !new Finance(price.position_value).gt(0) || !new Finance(price.liquidation_price).gt(0)) {
        if (leg) legs.push({ ...leg, position_value: null, implied_mark_price: null, liquidation_price: null,
          liquidation_distance_percent: null });
        gaps.liquidation++;
        continue;
      }
      // Mark = absolute position value / absolute size. Divide once, after subtraction.
      const value = new Finance(price.position_value);
      const buffer = value.minus(size.times(price.liquidation_price));
      const percent = buffer.times(side === "long" ? 100 : -100).div(value).toDecimalPlaces(8).toFixed();
      if (leg) legs.push({ ...leg, position_value: price.position_value, implied_mark_price: value.div(size).toFixed(),
        liquidation_price: price.liquidation_price, liquidation_distance_percent: percent });
      group.distances.push({ session_ref, market, percent });
    }
  }
  if (include_legs) return personal_position_risk.parse({ account_risk, portfolio: summary, legs, unavailable_accounts });
  return personal_overview.parse({ account_risk, ...(include_details ? { account_details } : {}), portfolio: summary });
}
