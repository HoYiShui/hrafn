import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { simulator_account_id, simulator_collateral_per_unit as collateral_per_unit,
  type SimulatorAccount } from "../../../src/adapters/exchanges/simulator/protocol.js";
import {
  format_units, get_execution_for_tests, get_initial_order_revision_for_tests, get_order_after_fill_for_tests,
  is_open_order_for_tests, order, order_update, quantity_units, receipt, stored_fill, stored_order, stored_submission, submission,
  type ControlError, type Fill, type NextFill, type Order, type SimOrderRef, type Submission,
} from "./protocol.js";

type DemoAccountId = z.infer<typeof simulator_account_id>;
type Position = SimulatorAccount["positions"][number];
const account_order = z.strictObject({
  request: submission,
  accepted_at_ms: order.shape.accepted_at_ms,
  order_id: order.shape.order_id,
  cumulative_filled: order.shape.cumulative_filled,
  remaining_quantity: order.shape.remaining_quantity,
});
const attempt_ref = z.uuid();

function get_position_side({ side, position_effect }: NonNullable<Submission["trade"]>): Position["side"] {
  if (position_effect === "increase") return side === "buy" ? "long" : "short";
  return side === "sell" ? "long" : "short";
}

export function open_ledger_for_tests() {
  const db = new DatabaseSync("simulator.sqlite");
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS receipts (
      receipt_id INTEGER PRIMARY KEY,
      request TEXT NOT NULL CHECK (json_valid(request)),
      received_at INTEGER NOT NULL,
      reply_dropped INTEGER NOT NULL DEFAULT 0 CHECK (reply_dropped IN (0, 1)),
      peer_closed_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS submissions (
      account_id TEXT NOT NULL,
      client_order_id TEXT NOT NULL,
      first_receipt_id INTEGER UNIQUE NOT NULL REFERENCES receipts,
      PRIMARY KEY (account_id, client_order_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS orders (
      order_id INTEGER PRIMARY KEY,
      account_id TEXT NOT NULL,
      client_order_id TEXT NOT NULL,
      accepted_at INTEGER NOT NULL,
      visible_at INTEGER,
      status TEXT NOT NULL CHECK (status IN ('open', 'partially_filled', 'filled')),
      quantity TEXT NOT NULL,
      cumulative_filled TEXT NOT NULL,
      remaining_quantity TEXT NOT NULL,
      protection TEXT NOT NULL CHECK (protection IN ('not_requested', 'failed')),
      UNIQUE (account_id, client_order_id),
      FOREIGN KEY (account_id, client_order_id) REFERENCES submissions
    ) STRICT;
    CREATE TABLE IF NOT EXISTS fills (
      fill_id TEXT PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders,
      quantity TEXT NOT NULL,
      price TEXT NOT NULL,
      executed_at_ms INTEGER NOT NULL CHECK (executed_at_ms >= 0)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS fills_by_order ON fills(order_id, fill_id);
    CREATE TABLE IF NOT EXISTS order_updates (
      order_id INTEGER NOT NULL REFERENCES orders,
      revision INTEGER NOT NULL CHECK (revision > 1),
      snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
      fill_id TEXT UNIQUE REFERENCES fills,
      PRIMARY KEY (order_id, revision)
    ) STRICT;
  `);

  const order_columns = `order_id, account_id, client_order_id,
    accepted_at AS accepted_at_ms, visible_at AS visible_at_ms, status, quantity,
    cumulative_filled, remaining_quantity, protection`;
  const submission_columns = `first_receipt_id, receipts.request FROM submissions
    JOIN receipts ON receipt_id = first_receipt_id`;
  const insert_receipt = db.prepare("INSERT INTO receipts(request, received_at) VALUES (?, ?)");
  const insert_submission = db.prepare(`
    INSERT INTO submissions(account_id, client_order_id, first_receipt_id) VALUES (?, ?, ?)
    ON CONFLICT(account_id, client_order_id) DO NOTHING
  `);
  const select_submission = db.prepare(`SELECT ${submission_columns} WHERE account_id = ? AND client_order_id = ?`);
  const select_order = db.prepare(`SELECT ${order_columns} FROM orders WHERE account_id = ? AND client_order_id = ?`);
  const fill_columns = "fill_id, order_id, quantity, price, executed_at_ms";
  const select_fills = db.prepare(`SELECT ${fill_columns} FROM fills WHERE order_id = ? ORDER BY length(fill_id), fill_id`);
  const select_order_updates = db.prepare("SELECT revision, snapshot, fill_id FROM order_updates WHERE order_id = ? ORDER BY revision");
  const select_account_orders = db.prepare(`
    SELECT receipts.request, orders.order_id, orders.accepted_at AS accepted_at_ms,
      coalesce(json_extract(updates.snapshot, '$.cumulative_filled'), orders.cumulative_filled) AS cumulative_filled,
      coalesce(json_extract(updates.snapshot, '$.remaining_quantity'), orders.remaining_quantity) AS remaining_quantity
    FROM orders
    JOIN submissions USING (account_id, client_order_id)
    JOIN receipts ON receipt_id = first_receipt_id
    LEFT JOIN order_updates AS updates ON updates.order_id = orders.order_id AND updates.revision = (
      SELECT max(revision) FROM order_updates WHERE order_id = orders.order_id
    )
    WHERE orders.account_id = ? AND json_type(receipts.request, '$.trade') = 'object'
    ORDER BY orders.order_id
  `);
  const insert_order_update = db.prepare("INSERT INTO order_updates(order_id, revision, snapshot, fill_id) VALUES (?, ?, ?, ?)");
  const insert_order = db.prepare(`
    INSERT INTO orders(account_id, client_order_id, accepted_at, visible_at, status,
      quantity, cumulative_filled, remaining_quantity, protection) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insert_fill = db.prepare(`INSERT INTO fills(${fill_columns}) VALUES (?, ?, ?, ?, ?)`);
  const mark_dropped = db.prepare("UPDATE receipts SET reply_dropped = 1 WHERE receipt_id = ?");
  const mark_peer_closed = db.prepare("UPDATE receipts SET peer_closed_at = ? WHERE receipt_id = ?");
  const reveal_order = db.prepare("UPDATE orders SET visible_at = ? WHERE order_id = ? AND visible_at IS NULL");

  function commit<T>(write: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function get_account(account_id: DemoAccountId): SimulatorAccount {
    const positions_by_key = new Map<string, Omit<Position, "quantity"> & { quantity: bigint; held: bigint }>();
    if (account_id === "sim-demo-open") {
      positions_by_key.set("BTC/long", { market: "BTC", side: "long", quantity: quantity_units("1"), held: 0n });
    }
    let available = quantity_units("50000");
    const accounted_attempt_refs: string[] = [];
    const open_orders: NonNullable<SimulatorAccount["open_orders"]> = [];
    const order_impacts: NonNullable<SimulatorAccount["execution"]["order_impacts"]> = [];
    for (const row of select_account_orders.all(account_id)) {
      const { request, order_id, accepted_at_ms, cumulative_filled, remaining_quantity } = account_order.parse(read_request(row));
      const { trade, client_order_id } = request;
      if (trade === undefined) continue;
      const filled = quantity_units(cumulative_filled);
      const remaining = quantity_units(remaining_quantity);
      if (remaining > 0n) open_orders.push({ exchange_order_id: String(order_id), market: trade.market,
        side: trade.side, remaining_quantity });
      const { market, position_effect } = trade;
      const increase = position_effect === "increase";
      const collateral = (increase ? filled + remaining : filled) * collateral_per_unit[market];
      order_impacts.push({ client_order_id, accepted_at_ms, trade, cumulative_filled, remaining_quantity,
        collateral: format_units(collateral) });
      if (filled + remaining === 0n) continue;
      const side = get_position_side(trade);
      const key = `${market}/${side}`;
      const position = positions_by_key.get(key) ?? { market, side, quantity: 0n, held: 0n };
      if (increase) {
        position.quantity += filled;
        available -= collateral;
      } else {
        position.quantity -= filled;
        position.held += remaining;
        available += collateral;
      }
      positions_by_key.set(key, position);
      const ref = attempt_ref.safeParse(client_order_id.slice("synthetic-".length));
      if (ref.success) accounted_attempt_refs.push(ref.data);
    }
    const positions: Position[] = [];
    const reducible: Position[] = [];
    for (const { market, side, quantity, held } of positions_by_key.values()) {
      if (quantity > 0n) positions.push({ market, side, quantity: format_units(quantity) });
      if (quantity > held) reducible.push({ market, side, quantity: format_units(quantity - held) });
    }
    return {
      account_id, observed_at_ms: Date.now(), positions, open_orders,
      margin: { kind: "known", value: { asset: "USDC", available: format_units(available) } },
      execution: { frozen: false, combination: "independent", reducible, accounted_attempt_refs, order_impacts },
    };
  }

  function can_accept_order({ account_id, trade, quantity }: Submission) {
    const account = simulator_account_id.safeParse(account_id);
    if (!trade || !account.success) return true;
    const { margin, execution } = get_account(account.data);
    const units = quantity_units(quantity);
    if (trade.position_effect === "increase") {
      return units * collateral_per_unit[trade.market] <= quantity_units(margin.value.available);
    }
    const position = execution.reducible.find(p => p.market === trade.market && p.side === get_position_side(trade));
    return position !== undefined && units <= quantity_units(position.quantity);
  }

  function accept_order(request: Submission) {
    if (!can_accept_order(request)) return;
    const { account_id, client_order_id, fault, quantity } = request;
    const { status, cumulative_filled, remaining_quantity, protection, fills } = get_execution_for_tests(request);
    const now = Date.now();
    const { lastInsertRowid } = insert_order.run(account_id, client_order_id, now,
      fault === "hide_filled_history" ? null : now, status, quantity, cumulative_filled, remaining_quantity, protection);
    fills.forEach((value, index) => record_fill_for_tests(lastInsertRowid, index + 1, value, now));
    return get_order({ account_id, client_order_id }).order_id;
  }

  function record_fill_for_tests(order_id: number | bigint, sequence: number, quantity: string, executed_at_ms: number): Fill {
    const fill_id = `${order_id}-fill-${sequence}`;
    const price = `${99n + BigInt(sequence)}.00`;
    insert_fill.run(fill_id, order_id, quantity, price, executed_at_ms);
    return { fill_id, quantity, price, executed_at_ms };
  }

  function get_order(ref: SimOrderRef) {
    return stored_order.parse(select_order.get(ref.account_id, ref.client_order_id));
  }

  function record_submission(request: Submission) {
    return commit(() => {
      const { account_id, client_order_id, fault } = request;
      const payload = JSON.stringify(request);
      const receipt_id = insert_receipt.run(payload, Date.now()).lastInsertRowid;
      const first = insert_submission.run(account_id, client_order_id, receipt_id).changes === 1;
      if (!first) {
        if (select_submission.get(account_id, client_order_id)?.request !== payload) return { kind: "conflict" } as const;
        const existing = select_order.get(account_id, client_order_id);
        if (existing === undefined) {
          return { kind: fault === "defer_acceptance" ? "pending" : "insufficient_account_capacity" } as const;
        }
        return { kind: "accepted", order_id: stored_order.parse(existing).order_id, duplicate: true } as const;
      }
      if (fault === "defer_acceptance") return { kind: "deferred", receipt_id } as const;
      const order_id = accept_order(request);
      if (order_id === undefined) return { kind: "insufficient_account_capacity" } as const;
      if (fault === "drop_reply" || fault === "hide_filled_history") {
        mark_dropped.run(receipt_id);
        return { kind: "drop_reply" } as const;
      }
      return { kind: "accepted", order_id, duplicate: false } as const;
    });
  }

  function release_order({ account_id, client_order_id }: SimOrderRef) {
    return commit(() => {
      const existing = select_order.get(account_id, client_order_id);
      if (existing !== undefined) {
        const { order_id } = stored_order.parse(existing);
        reveal_order.run(Date.now(), order_id);
        return { kind: "released", order_id } as const;
      }
      const stored = select_submission.get(account_id, client_order_id);
      if (stored === undefined) return { kind: "missing" } as const;
      const { request } = stored_submission.parse(read_request(stored));
      const order_id = request.fault === "defer_acceptance" ? accept_order(request) : undefined;
      if (order_id === undefined) return reject_control("insufficient_account_capacity");
      return { kind: "released", order_id } as const;
    });
  }

  function list_order_updates(order_id: number) {
    return select_order_updates.all(order_id).map(({ revision, snapshot, fill_id }) => {
      if (typeof snapshot !== "string") throw new Error("Invalid simulator order snapshot");
      return order_update.parse({ revision, order: JSON.parse(snapshot), fill_id });
    });
  }

  function get_visible_order({ account_id, client_order_id }: SimOrderRef) {
    const row = select_order.get(account_id, client_order_id);
    if (row === undefined) return;
    const { visible_at_ms, ...initial } = stored_order.parse(row);
    if (visible_at_ms === null) return;
    const updates = list_order_updates(initial.order_id);
    return { visible_at_ms, initial, order: updates.at(-1)?.order ?? initial, updates };
  }

  function reject_control(reason: ControlError) {
    return { kind: "control_rejected" as const, reason };
  }

  function fill_next_for_tests(ref: SimOrderRef, { sequence, quantity }: NextFill) {
    return commit(() => {
      const visible = get_visible_order(ref);
      if (visible === undefined) return reject_control("missing");
      const { initial, order, updates } = visible;
      const fills = list_fills(order.order_id);
      const existing = fills[sequence - 1];
      if (existing && updates.some(update => update.fill_id === existing.fill_id)) {
        if (existing.quantity !== quantity) return reject_control("quantity_conflict");
        return { kind: "fill_recorded", fill: existing } as const;
      }
      if (!is_open_order_for_tests(order)) return reject_control("closed");
      if (sequence !== fills.length + 1) return reject_control("unexpected_sequence");
      const updated = get_order_after_fill_for_tests(order, quantity);
      if (updated === undefined) return reject_control("excess_quantity");
      const executed_at_ms = Math.max(Date.now(), fills.at(-1)?.executed_at_ms ?? order.accepted_at_ms);
      const fill = record_fill_for_tests(order.order_id, sequence, quantity, executed_at_ms);
      const revision = (updates.at(-1)?.revision ?? get_initial_order_revision_for_tests(initial)) + 1;
      insert_order_update.run(order.order_id, revision, JSON.stringify(updated), fill.fill_id);
      return { kind: "fill_recorded", fill } as const;
    });
  }

  function cancel_remaining_for_tests(ref: SimOrderRef) {
    return commit(() => {
      const visible = get_visible_order(ref);
      if (visible === undefined) return reject_control("missing");
      const { initial, order, updates } = visible;
      if (order.status === "cancelled") return { kind: "remaining_cancelled", order } as const;
      if (!is_open_order_for_tests(order)) return reject_control("closed");
      const cancelled = { ...order, status: "cancelled", remaining_quantity: "0" } satisfies Order;
      const revision = (updates.at(-1)?.revision ?? get_initial_order_revision_for_tests(initial)) + 1;
      insert_order_update.run(order.order_id, revision, JSON.stringify(cancelled), null);
      return { kind: "remaining_cancelled", order: cancelled } as const;
    });
  }

  function list_fills(order_id: number) {
    return select_fills.all(order_id).map(row => {
      const { order_id: _, ...fill } = stored_fill.parse(row);
      return fill;
    });
  }

  function inspect_ledger() {
    const receipts = db.prepare(`SELECT receipt_id, request, received_at AS received_at_ms, reply_dropped,
      peer_closed_at AS peer_closed_at_ms FROM receipts ORDER BY receipt_id`).all();
    return {
      receipts: receipts.map(row => receipt.parse({ ...read_request(row), reply_dropped: row.reply_dropped === 1 })),
      submissions: db.prepare(`SELECT ${submission_columns} ORDER BY first_receipt_id`).all()
        .map(row => stored_submission.parse(read_request(row))),
      orders: db.prepare(`SELECT ${order_columns} FROM orders ORDER BY order_id`).all().map(row => {
        const initial = stored_order.parse(row);
        const order = list_order_updates(initial.order_id).at(-1)?.order ?? initial;
        return { ...order, visible_at_ms: initial.visible_at_ms };
      }),
      fills: db.prepare(`SELECT ${fill_columns} FROM fills ORDER BY order_id, length(fill_id), fill_id`).all()
        .map(row => stored_fill.parse(row)),
    };
  }

  return { get_account, record_submission, release_order, get_visible_order, list_fills, inspect_ledger,
    fill_next_for_tests, cancel_remaining_for_tests,
    record_peer_close(receipt_id: number | bigint) { mark_peer_closed.run(Date.now(), receipt_id); },
    close() { db.close(); },
  };
}

function read_request(row: Record<string, unknown>) {
  if (typeof row.request !== "string") throw new Error("Invalid simulator ledger request");
  const request: unknown = JSON.parse(row.request);
  return { ...row, request };
}
