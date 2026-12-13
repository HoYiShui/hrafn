import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { order_confirmation, order_intent, order_receipt } from "../../src/contracts/order-proposals.js";
import type { ItemRef } from "../../src/contracts/protocols.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { account_read_operations } from "../../src/trading/account-read.js";
import type { BindingIdentity } from "../../src/trading/bindings.js";
import { record_proposal_decision, seal_proposal_view } from "../../src/trading/proposal-views.js";
import { market, signer_address, synthetic_accounts } from "./hyperliquid-replay.js";

export function open_replay_for_tests() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  return db;
}

export function create_replay_session_for_tests(db: DatabaseSync, index: 0 | 1 = 0) {
  const { account_id: account_ref, external_account_id } = synthetic_accounts[index];
  const account = { account_ref, exchange: "hyperliquid", network: "replay", external_account_id } as const;
  const asset = { network: "replay", dex: "", coin: market, index: 4, szDecimals: 4 } as const;
  const authorize = (action: "grant" | "revoke", expected_revision: number) => run_transaction(db, "write", 1, undefined, () =>
    account_read_operations.confirm_read_authorization.run(db, { account_ref, configured: account, now: Date.now(),
      confirmation: { action, confirmed: true, expected_revision } }));
  assert.equal(authorize("grant", 0).kind, "account_read_authorization");
  function record(operation: object) {
    const outcome = run_transaction(db, "write", 1, undefined, () => session_operations.record_session_command.run(db,
      { origin: { channel: "http" }, request_id: randomUUID(), now: Date.now(), operation }));
    assert.equal(outcome.kind, "receipt");
    return z.object({ result: z.object({ state: z.string(), session_ref: z.uuid(), system_ref: z.uuid(), input_ref: z.uuid(),
      version_ref: z.uuid().optional(), binding_ref: z.uuid().optional(), generation: z.int().optional(),
      approve: z.object({ kind: z.string(), args: z.unknown() }).optional(), reason: z.string().optional() }) })
      .parse(JSON.parse(outcome.json)).result;
  }
  const { session_ref, system_ref } = record({ kind: "create", args: { name: "Hyperliquid replay" } });
  const command = (command: object) => record({ kind: "command", session_ref, command });
  const confirm = (draft: object) => {
    const { approve } = command(draft);
    assert.ok(approve);
    return command(approve);
  };
  const version_ref = z.uuid().parse(confirm({ kind: "system_version", content: { trading_logic: "Replay", entry_exit_conditions: "Limit",
    position_management: "Independent" } }).version_ref);
  const { binding_ref, generation } = z.object({ binding_ref: z.uuid(), generation: z.int().positive() })
    .parse(confirm({ kind: "account_bind", account_ref }));
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const binding = { session_ref, account_ref, binding_ref, generation };
  const route = { account, asset, signer_address };
  const run_binding_work = async (identity: BindingIdentity, work: (signal: AbortSignal) => Promise<void>) => {
    assert.deepEqual(identity, binding);
    if (!session_operations.admit_binding_work.run(db, identity)) return false;
    await work(new AbortController().signal);
    return true;
  };
  const intent = { action: "place", binding_ref, account_ref, system_version_ref: version_ref, market,
    side: "buy", position_effect: "increase", quantity: { kind: "absolute", quantity: "1", unit: "base" },
    method: { kind: "limit", price: "1900", time_in_force: "GTC" }, protections: [], account_impact: "Replay USDC" };

  // The shared order publisher accepts demo accounts only. Seed an isolated, sealed replay decision and job.
  function approve_for_tests(overrides: object = {}, available = "2000") {
    const order = order_intent.parse("action" in overrides && overrides.action === "cancel" ? overrides : { ...intent, ...overrides });
    const proposal_ref = randomUUID();
    const view_ref = randomUUID();
    const item_ref = z.custom<ItemRef>(value => z.uuid().safeParse(value).success).parse(randomUUID());
    const decision_ref = randomUUID();
    const record_ref = randomUUID();
    const now = Date.now();
    const selection = order_confirmation.parse({ kind: "record_order_confirmation", args: { view_ref, decision: "approve",
      item_refs: [item_ref] } });
    function input(kind: "user_message" | "user_callback", payload: object) {
      const input_ref = randomUUID();
      const row = db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,
        schema_version,received_at,semantic_status,processed_at,processing_json) VALUES (?,?,'hyperliquid:replay',?,?,
        (SELECT coalesce(max(seq),0)+1 FROM inbox_events WHERE scope_id=?),?,'{"kind":"user","id":"replay"}',1,?,'processed',?,'{}')
        RETURNING seq`).get(input_ref, scope_ref, input_ref, kind, scope_ref, JSON.stringify(payload), now, now);
      return { input_ref, seq: z.int().parse(row?.seq), now, channel: "http" as const, session_ref, system_ref, scope_ref, version_ref };
    }
    run_transaction(db, "write", 1, undefined, () => {
      const draft = input("user_message", order);
      const cancellation = order.action === "cancel" ? db.prepare(`SELECT exchange_namespace,exchange_order_id,quantity,
        price,status,revision FROM orders WHERE id=?`).get(order.order_ref) : null;
      if (!cancellation) db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
        schema_version,observed_at,created_at) VALUES (?,'observation',?,?,?,'hyperliquid:replay:account',1,?,1,?,?)`)
        .run(record_ref, session_ref, account_ref, JSON.stringify({ binding_ref, generation, grant_revision: 1 }),
          JSON.stringify({ positions: [], open_orders: [], frozen: false, combination: "independent", asset: "USDC", available }), now, now);
      db.prepare("INSERT INTO proposals (id,session_id,status,created_at) VALUES (?,?,'presented',?)").run(proposal_ref, session_ref, now);
      db.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,pinned_version_id,account_id,kind,intent_json,
        schema_version,status,created_at) VALUES (?,?,?,?,?,?,'order',?,1,'proposed',?)`)
        .run(item_ref, proposal_ref, session_ref, system_ref, version_ref, account_ref, JSON.stringify(order), now);
      seal_proposal_view(db, draft, proposal_ref, view_ref, 1, { approve: selection, actionable_item_refs: [item_ref], order }, [item_ref],
        { mode: "hyperliquid_replay", input_ref: draft.input_ref, ...route, items: [{ item_ref, generation, version_ref,
          quantities: order.action === "place" && order.quantity.kind === "absolute" ? [`${order.quantity.quantity} ${order.quantity.unit}`] : [],
          cancellation, account_observation: cancellation ? null : { record_ref, revision: 1 } }] }, []);
      const approval = input("user_callback", selection);
      const result = order_receipt.parse({ state: "approved", decision_ref, proposal_ref, view_ref, item_refs: [item_ref], text: "Replay" });
      record_proposal_decision(db, approval, selection.args, proposal_ref, [item_ref], result);
      db.prepare(`UPDATE proposal_items SET status='approved',approval_decision_id=?,approved_view_id=? WHERE id=?`)
        .run(decision_ref, view_ref, item_ref);
      db.prepare("UPDATE proposals SET status='decided' WHERE id=?").run(proposal_ref);
      db.prepare(`INSERT INTO jobs (id,kind,scope_id,item_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
        VALUES (?,'submit_order',?,?,?,'{"mode":"hyperliquid_replay"}',1,'queued',?,1,?)`)
        .run(randomUUID(), scope_ref, item_ref, `submit_order:${item_ref}`, now, now);
    });
    return item_ref;
  }
  return { route, binding, intent, run_binding_work, approve_for_tests, command, confirm, authorize };
}
