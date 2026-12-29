import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { parse_clearinghouse } from "../../src/adapters/exchanges/account.js";
import { build_personal_overview } from "../../src/context/personal-overview.js";
import { account_facts } from "../../src/contracts/facts.js";

function source(key: string, asset: string, size: string, pnl: string, network = "replay") {
  const time = 1800000000000;
  const { reported, ...observation } = parse_clearinghouse(JSON.stringify({ time, withdrawable: "1200",
    assetPositions: [{ position: { coin: "ETH", szi: size, positionValue: "100", liquidationPx: "80", unrealizedPnl: pnl } }],
  }), time);
  const facts = account_facts.parse({ ...observation, exchange: "hyperliquid", network, account_ref: randomUUID(),
    binding_ref: randomUUID(), generation: 1, source: { record_ref: randomUUID(), revision: 1 }, status: "current", reason: "current",
    margin: { kind: "known", value: { asset, equity: "15", used: "0.1234567890123456789", available: "4", maintenance: "1" } } });
  return { key, session_ref: randomUUID(), facts, reported };
}

test("authorized aliases count once, net opposite sides and keep currency and network bases separate", () => {
  const long = source("a", "USDC", "1", "1.0000000000000000001");
  const short = source("b", "USDC", "-0.9", "-1");
  const other = source("c", "USDT", "1", "2");
  const testnet = source("d", "USDC", "1", "3", "testnet");
  const result = build_personal_overview([long, { ...long, session_ref: randomUUID() }, short, other, testnet]);
  assert.equal(result.account_risk.length, 5);
  const p = result.portfolio!;
  assert.equal(p.accounts, 4);
  assert.equal(p.duplicates, 1);
  assert.deepEqual(p.groups.map(g => [g.network, g.asset, g.net[0]?.quantity, g.margin_used, g.unrealized_pnl]), [
    ["replay", "USDC", "0.1", "0.2469135780246913578", "0.0000000000000000001"],
    ["replay", "USDT", "1", "0.1234567890123456789", "2"],
    ["testnet", "USDC", "1", "0.1234567890123456789", "3"],
  ]);
  assert.deepEqual(p.groups[0]?.distances.map(d => d.percent), ["20", "-28"]);
});

test("old observations, invalid optional prices and partial positions never manufacture totals", () => {
  const row = source("a", "USDC", "1", "2");
  const { reported, positions, margin } = parse_clearinghouse(JSON.stringify({ withdrawable: "9.8",
    assetPositions: [{ position: { coin: "ETH", szi: "1", liquidationPx: "bad", positionValue: "0" } }, {}] }));
  assert.equal(positions.kind, "partial");
  const p = build_personal_overview([{ ...row, facts: { ...row.facts, positions, margin }, reported },
    { ...row, key: "b", session_ref: randomUUID(), facts: { ...row.facts, status: "unknown" } }]).portfolio!;
  assert.equal(p.unknown, 1);
  assert.equal(p.groups[0]?.margin_used, null);
  assert.equal(p.groups[0]?.unrealized_pnl, null);
  assert.deepEqual(p.groups[0]?.distances, []);
  assert.deepEqual(p.gaps, { positions: 1, margin: 1, pnl: 1, liquidation: 1 });
});

test("account details expose only current stored observations and preserve decimal strings", () => {
  const row = source("a", "USDC", "1.0000000000000000001", "2");
  const facts = account_facts.parse({ ...row.facts,
    balances: { kind: "known", value: [{ asset: "USDC", total: "8", available: "4.0000000000000000001" }] } });
  const stale = { ...row, session_ref: randomUUID(), facts: { ...facts, status: "stale" as const } };
  assert.equal(build_personal_overview([{ ...row, facts }]).account_details, undefined);
  const details = build_personal_overview([{ ...row, facts }, stale], { account_details: true }).account_details;
  assert.deepEqual(details, [{ session_ref: row.session_ref, exchange: facts.exchange, network: facts.network,
    observed_at_ms: facts.observed_at_ms, source_time_us: facts.source_time_us, withdrawable: "1200",
    balances: facts.balances, positions: facts.positions, margin: facts.margin }]);
});
