import assert from "node:assert/strict";
import { constants } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { build_agent_typed_data, encode_signing_input } from "../../src/adapters/exchanges/hyperliquid/signing.js";
import { prepare_place_action } from "../../src/adapters/exchanges/hyperliquid/actions.js";
import { decimal } from "../../src/contracts/facts.js";
import { create_hyperliquid_replay_core, type ReplaySender } from "../../src/trading/hyperliquid-execution.js";
import { has_applicable_order_approval } from "../../src/trading/order-proposals.js";
import { create_replay_session_for_tests, open_replay_for_tests } from "./hyperliquid-fixture.js";
import { clock, market, signer_address, synthetic_accounts } from "./hyperliquid-replay.js";

test("shared order publishing stays closed for a read-only Hyperliquid account", () => {
  using db = open_replay_for_tests();
  const fixture = create_replay_session_for_tests(db);
  assert.equal(fixture.command({ kind: "order", items: [fixture.intent] }).reason, "invalid_order_basis");
  const item = fixture.approve_for_tests();
  assert.equal(has_applicable_order_approval(db, item, Date.now()), false);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("replay has a separate identity and cannot produce exchange typed data", () => {
  const scope = { ...synthetic_accounts[0], network: "replay" } as const;
  const prepared = prepare_place_action({ account: { kind: "direct", scope, signer_address },
    identity: { item_ref: "00000000-0000-4000-8000-000000000099", operation_key: "place" },
    asset: { network: "replay", dex: "", coin: market, index: 4, szDecimals: 4 },
    order: { market, side: "buy", position_effect: "increase", quantity: decimal.parse("1"), limit_price: decimal.parse("1900"),
      time_in_force: "GTC", protections: [] } });
  const input = encode_signing_input({ prepared, nonce: clock, now_ms: clock, expires_after: clock + 1000 });
  assert.equal(input.source, "replay");
  assert.throws(() => build_agent_typed_data(input, () => new Uint8Array(32)), /replay/i);
});

test("core commits the approved immutable request before dispatch and never resends a lost reply", async () => {
  const before_send: unknown[] = [];
  using db = open_replay_for_tests();
  const fixture = create_replay_session_for_tests(db);
  const item = fixture.approve_for_tests();
  const requests: string[] = [];
  const core = create_hyperliquid_replay_core({ db, ...fixture.route, run_binding_work: fixture.run_binding_work,
    transport: { async submit_order(request) {
      before_send.push({ in_transaction: db.isTransaction, ...db.prepare(`SELECT a.status,a.request_json,j.status follow_up
        FROM order_attempts a JOIN jobs j ON j.attempt_id=a.id WHERE a.item_id=?`).get(item) });
      requests.push(JSON.stringify(request));
      throw new Error("lost after acceptance");
    } } });
  const outcome = await core.submit_approved_item(item);
  assert.equal(outcome.kind, "unresolved");
  assert.equal(outcome.next_action, "reconcile_only");
  assert.equal((await core.submit_approved_item(item)).kind, "duplicate");
  const row = db.prepare(`SELECT a.*,j.kind job,j.status job_status,c.kind calculation FROM order_attempts a
    JOIN jobs j ON j.attempt_id=a.id JOIN context_records c ON c.id=a.calculation_record_id WHERE a.item_id=?`).get(item);
  assert.equal(row?.status, "response_lost");
  assert.equal(row.operation_key, "place");
  assert.equal(row.job, "reconcile_order");
  assert.equal(row.job_status, "queued");
  assert.equal(row.calculation, "calculation");
  assert.deepEqual(requests, [row.request_json]);
  const wire = JSON.parse(z.string().parse(row.request_json));
  assert.equal(wire.nonce, db.prepare("SELECT last_nonce FROM signer_nonces").get()?.last_nonce);
  assert.deepEqual(JSON.parse(wire.action_json).orders, [{ a: 4, b: true, p: "1900", s: "1", r: false,
    t: { limit: { tif: "Gtc" } }, c: row.client_order_id }]);
  assert.throws(() => db.exec("UPDATE order_attempts SET operation_key='other',revision=revision+1"), /immutable/);
  assert.deepEqual(before_send, [{ in_transaction: false, status: "running", request_json: row.request_json, follow_up: "queued" }]);
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
});

test("core rejects changed authority and unsupported or imprecise intents without spending a nonce", async () => {
  let calls = 0;
  const transport: ReplaySender = { async submit_order() { calls++; throw new Error(); } };
  for (const change of ["revoked", "regranted", "unbind", "cancel_job", "expired", "precision", "size", "collateral",
    "market", "protection", "foreign_signer", "simulator", "pending_text"]) {
    using db = open_replay_for_tests();
    const fixture = create_replay_session_for_tests(db);
    const { quantity, method } = fixture.intent;
    const overrides = change === "size" ? { quantity: { ...quantity, quantity: "0.00001" } }
      : change === "precision" ? { method: { ...method, price: "1900.12" } }
      : change === "market" ? { method: { kind: "market" } }
      : change === "protection" ? { protections: [{ trigger_basis: "mark", trigger_price: "1500", quantity, purpose: "stop_loss" }] } : {};
    const item = fixture.approve_for_tests(overrides, change === "collateral" ? "1899.99999999999999999999" : "2000");
    const core = create_hyperliquid_replay_core({ db, ...fixture.route, transport,
      signer_address: change === "foreign_signer" ? synthetic_accounts[1].external_account_id : signer_address,
      run_binding_work: (binding, work) => fixture.run_binding_work(binding, async signal => {
        if (change === "unbind") fixture.confirm({ kind: "account_unbind", binding_ref: binding.binding_ref });
        if (change === "revoked" || change === "regranted") fixture.authorize("revoke", 1);
        if (change === "regranted") fixture.authorize("grant", 2);
        if (change === "cancel_job") db.prepare("UPDATE jobs SET status='cancelled',finished_at=? WHERE item_id=?").run(Date.now(), item);
        if (change === "simulator") db.prepare(`UPDATE jobs SET payload_json='{"simulation":true}' WHERE item_id=?`).run(item);
        if (change === "expired") {
          const now = Date.now();
          const original = Date.now;
          Date.now = () => now + 30_001;
          try { await work(signal); } finally { Date.now = original; }
          return;
        }
        if (change === "pending_text") db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,
          principal_json,schema_version,received_at,semantic_status) SELECT ?,scope_id,'http',?,'user_message',max(seq)+1,
          '{}','{}',1,?,'pending' FROM inbox_events`).run(crypto.randomUUID(), crypto.randomUUID(), Date.now());
        await work(signal);
      }) });
    const result = await core.submit_approved_item(item);
    assert.ok(result.kind === "blocked" || result.kind === "rejected", change);
    assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0, change);
    assert.equal(db.prepare("SELECT count(*) n FROM signer_nonces").get()?.n, 0, change);
    assert.equal(calls, 0, change);
  }
});

test("a failed follow-up insert rolls back the whole send grant", async () => {
  using db = open_replay_for_tests();
  const fixture = create_replay_session_for_tests(db);
  const item = fixture.approve_for_tests();
  let calls = 0;
  const core = create_hyperliquid_replay_core({ db, ...fixture.route, run_binding_work: fixture.run_binding_work,
    transport: { async submit_order() { calls++; throw new Error(); } } });
  db.setAuthorizer((action, table) => action === constants.SQLITE_INSERT && table === "jobs"
    ? constants.SQLITE_DENY : constants.SQLITE_OK);
  await assert.rejects(core.submit_approved_item(item), /not authorized/);
  db.setAuthorizer(null);
  assert.equal(calls, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM signer_nonces").get()?.n, 0);
  assert.equal((await core.submit_approved_item(item)).kind, "unresolved");
  assert.equal(calls, 1);
});
