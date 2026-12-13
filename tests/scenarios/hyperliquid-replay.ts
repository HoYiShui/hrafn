import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { stringify } from "lossless-json";
import { z } from "zod";
import { account_id, account_scope, timestamp_ms, type AccountScope, type OrderLookup } from "../../src/adapters/exchanges/hyperliquid/scope.js";
import { parse_exchange_observation, type Observation, type OrderObservation } from "../../src/adapters/exchanges/hyperliquid/observations.js";
import { plan_fill_inserts } from "../../src/adapters/exchanges/hyperliquid/reconciliation.js";
import { decimal } from "../../src/contracts/facts.js";

export const clock = 1_800_000_000_000;
export const shared_oid = 18_446_744_073_709_551_610n;
export const market = "ETH";
export const synthetic_address = "0x" + "ab".repeat(20);
export const other_address = "0x" + "cd".repeat(20);
export const signer_address = "0x" + "ef".repeat(20);
export const synthetic_accounts = [
  account_scope.parse({ exchange: "hyperliquid", account_id: "00000000-0000-4000-8000-000000000001",
    network: "testnet", external_account_id: synthetic_address }),
  account_scope.parse({ exchange: "hyperliquid", account_id: "00000000-0000-4000-8000-000000000002",
    network: "testnet", external_account_id: other_address }),
  account_scope.parse({ exchange: "hyperliquid", account_id: "00000000-0000-4000-8000-000000000003",
    network: "mainnet", external_account_id: synthetic_address }),
] as const;

export function wire_json(value: object): string {
  const text = stringify(value);
  assert.notEqual(text, undefined);
  return text ?? "";
}

export function native_fill(overrides: Record<string, unknown> = {}) {
  return { coin: market, px: "1891.4", sz: "0.0001", side: "B", time: clock + 100, startPosition: "0",
    dir: "Open Long", closedPnl: "0", hash: "0x" + "01".repeat(32), oid: shared_oid,
    crossed: false, fee: "-0.000001", tid: 9_007_199_254_741_001n, feeToken: "USDC", ...overrides };
}

export function native_order(overrides: Record<string, unknown> = {}) {
  return { coin: market, side: "B", limitPx: "1900", sz: "0.5", oid: shared_oid, timestamp: clock,
    origSz: "1", cloid: null, triggerPx: "0", triggerCondition: "N/A", isTrigger: false, isPositionTpsl: false,
    reduceOnly: false, children: [], orderType: "Limit", tif: "Gtc", ...overrides };
}

export function read_order_for_tests(args: { scope: AccountScope; lookup: OrderLookup; order: ReturnType<typeof native_order>;
  status: string; updated_at?: number; observed_at?: number }): Observation {
  const { scope, lookup, order, status, updated_at = clock + 500, observed_at = clock + 1_000 } = args;
  return parse_exchange_observation(scope, { scope, market, source: "rest_order_status", lookup, observed_at_ms: observed_at,
    text: wire_json({ status: "order", order: { order, status, statusTimestamp: updated_at } }) });
}

export function read_fills_for_tests(scope: AccountScope, source: "rest_fills" | "ws_fills", rows: readonly object[]) {
  const text = wire_json(source === "rest_fills" ? rows : { channel: "userFills",
    data: { user: scope.external_account_id, isSnapshot: true, fills: rows } });
  const observation = parse_exchange_observation(scope, { scope, market, source, aggregate_by_time: false,
    observed_at_ms: clock + 1_000, text });
  assert.equal(observation.kind, "fills");
  return observation;
}

const stored_fill = z.object({ account_id, exchange_namespace: z.literal("perp"),
  exchange_fill_id: z.string(), exchange_order_id: z.string(), price: decimal, quantity: decimal, fee: decimal,
  fee_asset: z.string(), executed_at: timestamp_ms,
  market: z.string(), side: z.enum(["buy", "sell"]), native_hash: z.string() });

function create_replay_database_for_tests() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  const insert_account = db.prepare(`INSERT INTO accounts
    (id,exchange,network,external_account_id,credential_config_ref,capabilities_json,read_authorization_json,schema_version,created_at)
    VALUES (?,'hyperliquid',?,?,'synthetic','{}','{}',1,?)`);
  const insert_context = db.prepare(`INSERT INTO context_records
    (id,kind,account_id,scope_json,source,content_json,revision,schema_version,observed_at,created_at)
    VALUES (?,'observation',?,?,?,?,1,1,?,?)`);
  const insert_order = db.prepare(`INSERT INTO orders
    (id,account_id,exchange_namespace,exchange_order_id,attribution_source,status,price,quantity,filled_quantity,
    last_observation_id,schema_version,exchange_updated_at,recorded_at) VALUES (?,?,?,?,'unresolved',?,?,?,?,?,1,?,?)`);
  const insert_fill = db.prepare(`INSERT INTO fills
    (id,account_id,exchange_namespace,exchange_fill_id,order_id,attribution_source,price,quantity,fee,fee_asset,
    observation_id,executed_at,recorded_at) VALUES (?,?,?,?,?,'unresolved',?,?,?,?,?,?,?)`);
  const select_fill = db.prepare(`SELECT f.account_id,f.exchange_namespace,f.exchange_fill_id,f.price,f.quantity,f.fee,f.fee_asset,
    f.executed_at,o.exchange_order_id,json_extract(c.content_json,'$.market') market,
    json_extract(c.content_json,'$.side') side,json_extract(c.content_json,'$.native_hash') native_hash
    FROM fills f JOIN orders o ON o.id=f.order_id JOIN context_records c ON c.id=f.observation_id
    WHERE f.account_id=? AND f.exchange_namespace=? AND f.exchange_fill_id=?`);
  const select_order = db.prepare(`SELECT id FROM orders WHERE account_id=? AND exchange_namespace=? AND exchange_order_id=?`);
  const order_row = z.object({ id: z.string() });

  const record_context = (observation: Observation, content_json: string) => {
    const id = randomUUID();
    insert_context.run(id, observation.scope.account_id, JSON.stringify(observation.scope), observation.source,
      content_json, observation.observed_at_ms, observation.observed_at_ms);
    return id;
  };

  return { db,
    seed(scope: AccountScope, observation: Observation, order: OrderObservation) {
      insert_account.run(scope.account_id, scope.network, scope.external_account_id, clock);
      const f = order.fact;
      const context_id = record_context(observation, observation.raw_json);
      insert_order.run(randomUUID(), f.account_id, f.exchange_namespace, f.exchange_order_id, f.status,
        f.price, f.quantity, f.filled_quantity, context_id, f.exchange_updated_at, clock + 1_000);
    },
    apply(scope: AccountScope, observations: readonly Extract<Observation, { kind: "fills" }>[]) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const plan = plan_fill_inserts({ scope, observations, get_fill: key => {
          const row = select_fill.get(key.account_id, key.exchange_namespace, key.exchange_fill_id);
          return row && stored_fill.parse(row);
        } });
        if (plan.kind === "ready") {
          for (const { fact: f, observation } of plan.inserts) {
            const target = order_row.parse(select_order.get(f.account_id, f.exchange_namespace, f.exchange_order_id));
            const content = `{"market":${JSON.stringify(f.market)},"side":${JSON.stringify(f.side)},` +
              `"native_hash":${JSON.stringify(f.native_hash)},"raw":${observation.raw_json}}`;
            const context_id = record_context(observation, content);
            insert_fill.run(randomUUID(), f.account_id, f.exchange_namespace, f.exchange_fill_id, target.id,
              f.price, f.quantity, f.fee, f.fee_asset, context_id, f.executed_at, observation.observed_at_ms);
          }
        }
        db.exec("COMMIT");
        return plan;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

export function replay_fills_for_tests(seed: number) {
  const store = create_replay_database_for_tests();
  const deliveries: { scope: AccountScope; source: "rest_fills" | "ws_fills"; row: object; fact_key: string }[] = [];
  const expected: { account_id: string; exchange_fill_id: string; quantity: string; price: string; executed_at: number }[] = [];
  try {
    for (const [account_index, scope] of synthetic_accounts.entries()) {
      const observation = read_order_for_tests({ scope, lookup: { kind: "oid", value: shared_oid.toString() },
        order: native_order(), status: "open" });
      assert.equal(observation.kind, "orders");
      const order = observation.orders[0];
      assert.ok(order);
      store.seed(scope, observation, order);
      for (let index = 0; index < 40; index++) {
        const time = clock + 100 + index;
        const tid = 9_007_199_254_741_001n + BigInt(index % 20);
        const quantity = `0.000${account_index + 1}`;
        const price = `1891.${(index % 9) + 1}`;
        const rest = native_fill({ time, tid, px: price, sz: quantity });
        const ws = native_fill({ time, tid, px: `${price}00`, sz: `${quantity}0`, fee: "-0.0000010" });
        const exchange_fill_id = `${market}:${time}:${tid}`;
        const fact_key = `${scope.account_id}:${exchange_fill_id}`;
        deliveries.push({ scope, source: "rest_fills", row: rest, fact_key }, { scope, source: "ws_fills", row: ws, fact_key });
        expected.push({ account_id: scope.account_id, exchange_fill_id, quantity, price, executed_at: time });
      }
    }
    for (let index = deliveries.length - 1; index > 0; index--) {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      const swap = seed % (index + 1);
      const left = deliveries[index];
      const right = deliveries[swap];
      assert.ok(left && right);
      deliveries[index] = right;
      deliveries[swap] = left;
    }
    const seen = new Set<string>();
    let inserted = 0;
    let duplicates = 0;
    let recounted = 0;
    let rest_first = 0;
    let ws_first = 0;
    const started = performance.now();
    for (const { scope, source, row, fact_key } of deliveries) {
      const observation = read_fills_for_tests(scope, source, [row]);
      const plan = store.apply(scope, [observation]);
      assert.equal(plan.kind, "ready");
      inserted += plan.inserts.length;
      duplicates += plan.duplicates;
      if (seen.has(fact_key)) {
        recounted += plan.inserts.length;
        assert.equal(plan.duplicates, 1);
      } else {
        assert.equal(plan.inserts.length, 1);
        if (source === "rest_fills") rest_first++;
        else ws_first++;
        seen.add(fact_key);
      }
    }
    const elapsed_ms = performance.now() - started;
    const actual = store.db.prepare(`SELECT f.account_id,f.exchange_fill_id,f.quantity,f.price,f.executed_at,f.revision,
      f.fee,f.fee_asset,o.account_id order_account,c.account_id observation_account FROM fills f
      JOIN orders o ON o.id=f.order_id JOIN context_records c ON c.id=f.observation_id
      ORDER BY f.account_id,f.executed_at`).all();
    assert.deepEqual(actual.map(row => ({ ...row })), expected.map(row => ({ ...row, revision: 1, fee: "-0.000001",
      fee_asset: "USDC", order_account: row.account_id, observation_account: row.account_id })));
    const cross_account = actual.filter(row => row.account_id !== row.order_account || row.account_id !== row.observation_account).length;
    assert.equal(inserted, 120);
    assert.equal(duplicates, 120);
    assert.equal(recounted, 0);
    assert.equal(cross_account, 0);
    assert.ok(rest_first > 0 && ws_first > 0);
    const [a, b, c] = synthetic_accounts;
    const unexpected_scope = read_fills_for_tests(b, "ws_fills", [native_fill()]);
    assert.deepEqual(store.apply(a, [unexpected_scope]), { kind: "conflict", reason: "scope_mismatch" });
    assert.deepEqual(store.apply(c, [read_fills_for_tests(a, "rest_fills", [native_fill()])]),
      { kind: "conflict", reason: "scope_mismatch" });
    const conflicting = read_fills_for_tests(a, "rest_fills", [native_fill({ sz: "0.9" })]);
    assert.equal(store.apply(a, [conflicting]).kind, "conflict");
    assert.equal(store.db.prepare("SELECT count(*) n FROM fills WHERE revision=1").get()?.n, 120);
    return { pairs: expected.length, inserted, duplicates, recounted, cross_account, rest_first, ws_first, elapsed_ms };
  } finally {
    store.db.close();
  }
}
