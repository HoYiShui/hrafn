import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { LosslessNumber, stringify } from "lossless-json";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { native_order_status, parse_exchange_observation, type ObservationEnvelope } from "../../src/adapters/exchanges/hyperliquid/observations.js";
import { get_hl_job, get_hl_network, testnet_grant } from "../../src/contracts/hl-testnet.js";
import { run_mainnet_account_stream } from "../../src/bootstrap/mainnet-account-stream.js";
import { reconcile_due_testnet_attempt } from "../../src/bootstrap/testnet-reconciliation.js";
import { start_account_stream } from "../../src/adapters/exchanges/hyperliquid/account-stream.js";
import { connect_database } from "../../src/store/db-client.js";
import type { ItemRef } from "../../src/contracts/protocols.js";
import { order_confirmation, order_publication, order_receipt } from "../../src/contracts/order-proposals.js";
import { get_session_history } from "../../src/context/session.js";
import { session_history_page } from "../../src/contracts/session-history.js";
import { create_telegram_client } from "../../src/adapters/telegram/client.js";
import { run_outbox } from "../../src/delivery/outbox-worker.js";
import { ignore_shutdown_cancellation, open_database } from "../../src/store/db.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { account_read_operations } from "../../src/trading/account-read.js";
import { testnet_reconciliation_operations } from "../../src/trading/hl-testnet-reconciliation.js";
import { testnet_execution_operations } from "../../src/trading/hl-testnet-execution.js";
import { record_protected_cancel_preflight_blocker_if_verified } from "../../src/trading/hl-testnet-protected-cancel.js";
import { record_testnet_evidence, testnet_cancel_target, testnet_order_identity, testnet_request, testnet_scope,
  type TestnetOrderIdentity } from "../../src/trading/hl-testnet-records.js";
import { record_proposal_decision, seal_proposal_view } from "../../src/trading/proposal-views.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const notice_topic = { channel: "telegram", chat_id: "-100456", topic: { kind: "topic", topic_id: "71" } } as const;
const notice_origin = { channel: "telegram", source: "telegram:123", user_id: "456", target: notice_topic, raw: "/start" } as const;
const { get_testnet_reconciliation, apply_testnet_reconciliation } = testnet_reconciliation_operations;
const account_address = `0x${"12".repeat(20)}`;
const cloid = `0x${"34".repeat(16)}`;
const child_cloid = `0x${"57".repeat(16)}`;
const child = testnet_order_identity.parse({ role: "take_profit", cloid: child_cloid, quantity: "1", price: "120", side: "sell",
  reduce_only: true, trigger_price: "120" });
const stop_loss = testnet_order_identity.parse({ role: "stop_loss", cloid: `0x${"58".repeat(16)}`, quantity: "1", price: "80", side: "sell",
  reduce_only: true, trigger_price: "80" });

const day_ms = 24 * 60 * 60 * 1000;

async function create_fixture_for_tests(t: TestContext, { side = "buy", grouped = false, age_ms = 5000, quantity = "1",
  take_profit_quantity = quantity, db_path, address = account_address, telegram = false, network = "TESTNET" }: {
  side?: "buy" | "sell"; grouped?: boolean | "both"; age_ms?: number; quantity?: string; take_profit_quantity?: string;
  db_path?: string; address?: string; telegram?: boolean; network?: "MAINNET" | "TESTNET";
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-tn-evidence-"));
  const path = db_path ?? join(dir, "synthetic.sqlite");
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  await initialize_connection(db, 500);
  const now = Date.now() - 100;
  const sent_at = now - age_ms;
  async function restart_for_tests() {
    db.close();
    db = new DatabaseSync(path);
    await initialize_connection(db, 500);
  }
  const account_ref = randomUUID();
  const network_fields = network === "MAINNET" ? { network } : {};
  const mode = `hyperliquid_${get_hl_network(network)}`;
  const access = { account_ref, account_address: address, read_revision: 1, ...network_fields };
  const scope = testnet_scope.parse({ account_id: account_ref, external_account_id: address, exchange: "hyperliquid",
    network: get_hl_network(network) });
  const market = "BTC";
  const parent = testnet_order_identity.parse({ role: "parent", cloid, quantity, price: "100", side, reduce_only: false });
  const take_profit = testnet_order_identity.parse({ ...child, quantity: take_profit_quantity,
    ...(side === "sell" && { side: "buy", price: stop_loss.price, trigger_price: stop_loss.trigger_price }) });
  const stop = side === "buy" ? { ...stop_loss, quantity: parent.quantity }
    : { ...stop_loss, quantity: parent.quantity, side: "buy" as const, price: child.price, trigger_price: child.trigger_price };
  const grant = testnet_grant.parse({ grant_ref: randomUUID(), account_ref, account_address: address, signer_address: `0x${"56".repeat(20)}`,
    read_revision: 1, starts_at_ms: now - 1000, expires_at_ms: now + 60_000, market,
    max_order_usdc: "200", max_total_usdc: "400", max_actions: 4, allow_cancel: false });
  function record_for_tests(operation: object, at = now, origin: SessionRequest["origin"] = { channel: "http" }): unknown {
    const receipt = session_operations.record_session_command.run(db,
      { origin, request_id: randomUUID(), now: at, operation, testnet: grant });
    assert.equal(receipt.kind, "receipt");
    return JSON.parse(receipt.json).result;
  }
  const { session_ref, system_ref, binding_ref, scope_ref } = run_transaction(db, "write", 1, undefined, () => {
    account_read_operations.confirm_read_authorization.run(db, { account_ref, now,
      configured: { account_ref, exchange: "hyperliquid", network, external_account_id: address },
      confirmation: { action: "grant", confirmed: true, expected_revision: 0 } });
    const binding_at = network === "MAINNET" ? sent_at - 100 : now;
    const { session_ref, system_ref } = z.object({ session_ref: z.uuid(), system_ref: z.uuid() })
      .parse(record_for_tests({ kind: "create", args: { name: "Synthetic reconciliation evidence" } }, binding_at,
        telegram ? notice_origin : undefined));
    const command = (value: object) => record_for_tests({ kind: "command", session_ref, command: value }, binding_at);
    const pending = z.object({ approve: z.object({ kind: z.string(), args: z.unknown() }) })
      .parse(command({ kind: "account_bind", account_ref }));
    const { binding_ref } = z.object({ binding_ref: z.uuid() }).parse(command(pending.approve));
    const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
    return { session_ref, system_ref, binding_ref, scope_ref };
  });

  function start_attempt_for_tests(operation: { operation_key: "place"; orders: TestnetOrderIdentity[] } | { operation_key: "cancel";
    target: z.input<typeof testnet_cancel_target>; preflight: ObservationEnvelope;
    reply: "acknowledged" | "rejected" | "unresolved" | undefined }, at: number) {
    return run_transaction(db, "write", 1, undefined, () => {
      const proposal_ref = randomUUID();
      const view_ref = randomUUID();
      const decision_ref = randomUUID();
      const item_ref = z.custom<ItemRef>(value => z.uuid().safeParse(value).success).parse(randomUUID());
      const attempt_ref = randomUUID();
      const confirmation = order_confirmation.parse({ kind: "record_order_confirmation", args: {
        view_ref, decision: "approve", item_refs: [item_ref],
      } });
      function input_for_tests(kind: "user_message" | "user_callback", payload: object) {
        const input_ref = randomUUID();
        const row = db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,
          schema_version,received_at,semantic_status,processed_at,processing_json) VALUES (?,?,'synthetic',?,?,
          (SELECT coalesce(max(seq),0)+1 FROM inbox_events WHERE scope_id=?),?,'{"kind":"user","id":"synthetic"}',1,?,'processed',?,'{}')
          RETURNING seq`).get(input_ref, scope_ref, input_ref, kind, scope_ref, JSON.stringify(payload), now, now);
        return { input_ref, seq: z.int().parse(row?.seq), now, channel: "http" as const, session_ref, system_ref, scope_ref, version_ref: null };
      }
      db.prepare("INSERT INTO proposals (id,session_id,status,created_at) VALUES (?,?,'presented',?)").run(proposal_ref, session_ref, now);
      db.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,account_id,kind,intent_json,schema_version,status,created_at)
        VALUES (?,?,?,?,?,'order','{}',1,'proposed',?)`).run(item_ref, proposal_ref, session_ref, system_ref, account_ref, now);
      seal_proposal_view(db, input_for_tests("user_message", {}), proposal_ref, view_ref, 1, {}, [item_ref], {}, []);
      record_proposal_decision(db, input_for_tests("user_callback", confirmation), confirmation.args, proposal_ref, [item_ref],
        order_receipt.parse({ state: "approved", decision_ref, proposal_ref, view_ref, item_refs: [item_ref], text: "Synthetic" }));
      db.prepare("UPDATE proposal_items SET status='executing',approval_decision_id=?,approved_view_id=? WHERE id=?")
        .run(decision_ref, view_ref, item_ref);
      const evidence_scope = { attempt_ref, account_ref, session_ref, binding_ref };
      const cancel = operation.operation_key === "cancel";
      const calculation_ref = record_testnet_evidence(db, evidence_scope, "calculation", "preflight", cancel ? { cancel: operation.preflight } : {}, at);
      const receipt_ref = cancel && operation.reply ? record_testnet_evidence(db, evidence_scope, "receipt", "submission",
        operation.reply === "unresolved" ? { kind: "unresolved" } : { kind: "cancel_report", state: operation.reply }, at + 20) : null;
      const request = testnet_request.parse({ mode, market, scope, operation_key: operation.operation_key,
        client_order_id: cancel ? `0x${attempt_ref.replaceAll("-", "")}` : operation.orders[0]?.cloid, signer_address: `0x${"56".repeat(20)}`,
        grant: { grant_ref: randomUUID(), fingerprint: "0".repeat(64), ...network_fields },
        ...(network === "MAINNET" && { vault_address: address }), read_revision: 1, nonce: at, expires_at_ms: now,
        notional_usdc: "100", action_hash: "0".repeat(64), ...(cancel ? { target: operation.target } : { orders: operation.orders }) });
      db.prepare(`INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,request_json,
        calculation_record_id,receipt_record_id,status,schema_version,created_at,sent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?,?)`)
        .run(attempt_ref, item_ref, account_ref, session_ref, binding_ref, request.client_order_id, request.operation_key,
          JSON.stringify(request), calculation_ref, receipt_ref, cancel ? "response_lost" : "running", at, at);
      db.prepare(`INSERT INTO jobs (id,kind,scope_id,attempt_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
        VALUES (?,'reconcile_order',?,?,?,?,1,'queued',0,3,?)`).run(randomUUID(), scope_ref, attempt_ref, `reconcile_order:${attempt_ref}`, get_hl_job(network), at);
      return {
        attempt_ref,
        run(observations: ObservationEnvelope[], rows: object[] | null | ((range: { start_ms: number; end_ms: number }) => object[]) = [],
          page_scope = scope) {
          return run_transaction(db, "write", 1, undefined, () => {
            db.prepare(`UPDATE jobs SET available_at=CASE WHEN attempt_id=? THEN 0 ELSE ? END
              WHERE kind='reconcile_order' AND status='queued'`)
              .run(attempt_ref, now + 60_000);
            const next = get_testnet_reconciliation.run(db, access);
            assert.equal(next?.row.attempt_ref, attempt_ref);
            apply_testnet_reconciliation.run(db, { access, attempt_ref, revision: next.row.revision, fills_through: next.history.through_ms,
              notify_telegram: telegram, observations: rows === null ? observations : [...observations, { scope: page_scope, market,
                observed_at_ms: next.history.through_ms, source: "rest_fills", aggregate_by_time: false,
                text: JSON.stringify(typeof rows === "function" ? rows(next.history) : rows) }] });
            return z.object({ state: z.string(), protection: z.string(), history_complete: z.boolean(), orders: z.array(z.object({
              status: z.string(), verified_fill_quantity: z.string().optional(),
            })) }).parse(JSON.parse(z.string().parse(db.prepare("SELECT execution_json FROM proposal_items WHERE id=?").get(item_ref)?.execution_json)));
          });
        },
        record_receipt_for_tests(orders: { role: string; cloid: string; state: string; exchange_order_id?: string; echoed_cloid?: string }[]) {
          run_transaction(db, "write", 1, undefined, () => testnet_execution_operations.record_testnet_submission.run(db,
            { attempt_ref, receipt: { kind: "order_reports", orders } }));
        },
        record_cancel_receipt_for_tests() {
          run_transaction(db, "write", 1, undefined, () => testnet_execution_operations.record_testnet_submission.run(db,
            { attempt_ref, receipt: { kind: "cancel_report", state: "acknowledged" } }));
        },
        notices_for_tests: () => db.prepare(`SELECT content_json->>'kind' kind FROM outbox_messages
          WHERE content_json->>'attempt_ref'=? ORDER BY rowid`).all(attempt_ref).map(row => row.kind),
        state: () => db.prepare("SELECT status,reconciliation_outcome,manual_review_requested_at FROM order_attempts WHERE id=?").get(attempt_ref),
        job: () => db.prepare("SELECT status FROM jobs WHERE attempt_id=?").get(attempt_ref)?.status,
      };
    });
  }

  function order_for_tests(status: z.output<typeof native_order_status>, remaining: string, at: number, opts: {
    identity?: TestnetOrderIdentity; oid?: number; by_oid?: boolean; observed_at?: number; native?: Record<string, unknown>;
  } = {}): ObservationEnvelope {
    const { identity = parent, oid = 42, by_oid = false, observed_at = now, native } = opts;
    return { scope, market, source: "rest_order_status", observed_at_ms: observed_at,
      lookup: by_oid ? { kind: "oid", value: String(oid) } : { kind: "cloid", value: identity.cloid },
      text: JSON.stringify({ status: "order", order: { status, statusTimestamp: at, order: { oid, coin: market,
        side: identity.side === "buy" ? "B" : "A", limitPx: identity.price, origSz: identity.quantity, sz: remaining, timestamp: sent_at,
        cloid: identity.cloid, isTrigger: !!identity.trigger_price, triggerPx: identity.trigger_price ?? "0",
        reduceOnly: identity.reduce_only, isPositionTpsl: false, children: [], ...native } } }) };
  }
  function fill_for_tests(time: number, sz: string, px = "100", tid = 1) {
    return { coin: market, side: side === "buy" ? "B" : "A", oid: 42, time, sz, px, tid, hash: `0x${"a".repeat(64)}`, fee: "0", feeToken: "USDC" };
  }
  function place_group_for_tests(orders: TestnetOrderIdentity[]) {
    return start_attempt_for_tests({ operation_key: "place", orders }, sent_at);
  }
  const place = place_group_for_tests([parent, ...(grouped ? [take_profit] : []), ...(grouped === "both" ? [stop] : [])]);
  const order = () => db.prepare("SELECT id,status,filled_quantity,parent_order_id FROM orders WHERE exchange_order_id='42'").get();
  const cancel_at = sent_at + 2500;
  function cancel_for_tests(reply: "acknowledged" | "rejected" = "acknowledged") {
    const target_ref = z.uuid().parse(order()?.id);
    return start_attempt_for_tests({ operation_key: "cancel", target: { order_ref: target_ref, oid: "42", identity: parent }, reply,
      preflight: order_for_tests("open", "0.7", sent_at + 10, { by_oid: true, observed_at: cancel_at - 70 }) }, cancel_at);
  }
  function get_protected_target_for_tests(identity: TestnetOrderIdentity, oid: number, updated_at: number, original_ref = place.attempt_ref) {
    const row = db.prepare(`SELECT o.id,p.exchange_order_id parent_oid,p.native_relationship_json->>'cloid' parent_cloid
      FROM orders o LEFT JOIN orders p ON p.id=o.parent_order_id WHERE o.account_id=? AND o.exchange_order_id=?`).get(account_ref, String(oid));
    const order_ref = z.uuid().parse(row?.id);
    return { order_ref, oid: String(oid), identity, filled_quantity: "0",
      protection: { version: 1 as const, attempt_ref: original_ref, action_hash: "0".repeat(64), read_revision: 1, identity,
        created_at: sent_at, updated_at, parent: { oid: z.string().parse(row?.parent_oid ?? "42"),
          cloid: z.string().parse(row?.parent_cloid ?? parent.cloid), updated_at, status: "filled" as const } } };
  }
  function cancel_protection_for_tests(identity: TestnetOrderIdentity, oid: number, updated_at: number,
    reply?: "acknowledged" | "rejected" | "unresolved", original_ref = place.attempt_ref) {
    return start_attempt_for_tests({ operation_key: "cancel", reply,
      target: testnet_cancel_target.parse(get_protected_target_for_tests(identity, oid, updated_at, original_ref)),
      preflight: order_for_tests("open", "1", updated_at, { identity, oid, by_oid: true, observed_at: cancel_at - 70 }) }, cancel_at);
  }
  function record_cancel_preflight_for_tests(identity: TestnetOrderIdentity, oid: number, updated_at: number, envelope: ObservationEnvelope) {
    const target = get_protected_target_for_tests(identity, oid, updated_at);
    const parsed = parse_exchange_observation(scope, envelope);
    assert.equal(parsed.kind, "orders");
    const [order] = parsed.orders;
    assert.equal(order?.source, "rest_order_status");
    return run_transaction(db, "write", 1, undefined, () => record_protected_cancel_preflight_blocker_if_verified(db, access,
      { ...target, session_ref, binding_ref }, market, target.protection, { order, observed_at: parsed.observed_at_ms },
      Date.now(), { read_revision: 1, telegram }));
  }
  function approve_next_place_for_tests() {
    return run_transaction(db, "write", 1, undefined, () => {
      const at = Date.now();
      const command = (value: object) => record_for_tests({ kind: "command", session_ref, command: value }, at);
      const system = z.object({ approve: z.looseObject({}) }).parse(command({ kind: "system_version", content: {
        trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
      } }));
      const { version_ref } = z.object({ version_ref: z.uuid() }).parse(command(system.approve));
      const proposal = order_publication.loose().parse(command({ kind: "order", items: [{ action: "place", account_ref, binding_ref,
        system_version_ref: version_ref, market, side, position_effect: "increase", account_impact: "synthetic",
        protections: [], quantity: { kind: "absolute", quantity: "1", unit: "base" },
        method: { kind: "limit", price: "100", time_in_force: "GTC" } }] }));
      z.object({ state: z.literal("approved") }).parse(command(proposal.approve));
      return z.uuid().parse(proposal.approve.args.item_refs[0]);
    });
  }
  function register_place_for_tests(item_ref: string) {
    return run_transaction(db, "write", 1, undefined, () => {
      const at = Date.now();
      return testnet_execution_operations.start_testnet_submission.run(db, { grant, item_ref,
        facts: { scope, asset: { network: "testnet", dex: "", coin: market, index: 0, szDecimals: 4 }, observed_at: at,
          account_at: at, book_at: at, available: "1000", position: "0", bid: "100", ask: "101", mark: "100",
          collateral: { mode: "default", origin: "https://api.hyperliquid-testnet.xyz", user: scope.external_account_id,
            coin: market, dex: "", observed_at: at, withdrawable: "1000" },
          open_orders: 0, signer_address: grant.signer_address, signer_valid_until: grant.expires_at_ms } });
    });
  }
  return { get db() { return db; }, place, parent, take_profit, stop, order, order_for_tests, fill_for_tests, cancel_for_tests,
    cancel_protection_for_tests, record_cancel_preflight_for_tests, restart_for_tests, approve_next_place_for_tests, register_place_for_tests,
    place_group_for_tests, path, sent_at, cancel_at, access, scope, session_ref, binding_ref };
}

test("Mainnet WS persists order and fill evidence across restart and catches up after a dropped connection", { timeout: 12_000 }, async t => {
  const f = await create_fixture_for_tests(t, { network: "MAINNET" });
  const access = { ...f.access, network: "MAINNET" } as const;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `ws://127.0.0.1:${address.port}/ws`;
  const oid = "9007199254740993";
  const fill = (at: number, quantity: string, tid: string) => ({ ...f.fill_for_tests(at, quantity),
    oid: new LosslessNumber(oid), tid: new LosslessNumber(tid), closedPnl: "0.0", startPosition: "0.0", dir: "Open Long", crossed: false });
  const first = fill(f.sent_at + 30, "0.2", "9007199254740995");
  const second = { ...fill(f.sent_at + 60, "0.3", "9007199254740997"), fee: "0.0135" };
  const missed = { ...fill(f.sent_at + 80, "0.5", "9007199254740999"), fee: "0.0225" };
  const fill_frame = (fills: object[], isSnapshot?: true, user = access.account_address) =>
    z.string().parse(stringify({ channel: "userFills", data: { user, isSnapshot, fills } }));
  const order_update = (sz: string, statusTimestamp: number, cloid: string | null = f.parent.cloid) => ({
    order: { coin: "BTC", side: "B", limitPx: "100.0", sz, oid: new LosslessNumber(oid), timestamp: f.sent_at, origSz: "1.0", cloid },
    status: "open", statusTimestamp,
  });
  const order_frame = (...updates: ReturnType<typeof order_update>[]) => z.string().parse(stringify({ channel: "orderUpdates", data: updates }));
  const order = () => f.db.prepare(`SELECT o.status,o.filled_quantity,r.source FROM orders o
    JOIN context_records r ON r.id=o.last_observation_id WHERE o.attempt_id=? AND o.exchange_order_id=?`).get(f.place.attempt_ref, oid);
  const fill_rows = () => f.db.prepare(`SELECT f.exchange_fill_id,f.quantity,r.source,c.source_revision AS frame FROM fills f
    JOIN context_records r ON r.id=f.observation_id LEFT JOIN context_records c ON c.id=r.parent_id ORDER BY f.executed_at`).all()
    .map(row => [row.exchange_fill_id, row.quantity, row.source, row.frame]);
  const candidates = () => f.db.prepare(`SELECT count(*) n FROM context_records WHERE source='hyperliquid:mainnet:ws_fill_candidate'`).get()?.n;
  const postpone = () => f.db.prepare("UPDATE jobs SET available_at=? WHERE attempt_id=?").run(Date.now() + 60_000, f.place.attempt_ref);
  const is_due = () => z.int().parse(f.db.prepare("SELECT available_at FROM jobs WHERE attempt_id=?").get(f.place.attempt_ref)?.available_at) <= Date.now();

  function next_peer_for_tests() {
    return new Promise<{ peer: WebSocket; requests: unknown[] }>(resolve => server.once("connection", peer => {
      const requests: unknown[] = [];
      peer.on("message", data => {
        requests.push(JSON.parse(data.toString()));
        if (requests.length === 2) resolve({ peer, requests });
      });
    }));
  }
  function acknowledge_for_tests({ peer, requests }: Awaited<ReturnType<typeof next_peer_for_tests>>) {
    assert.deepEqual(requests, [
      { method: "subscribe", subscription: { type: "userFills", user: access.account_address, aggregateByTime: false } },
      { method: "subscribe", subscription: { type: "orderUpdates", user: access.account_address } },
    ]);
    for (const data of requests) peer.send(JSON.stringify({ channel: "subscriptionResponse", data }));
  }
  async function start_stream_for_tests() {
    const db = await connect_database<typeof testnet_reconciliation_operations>(new URL("../../src/bootstrap/reconcile-worker.ts", import.meta.url), f.path, {});
    const stop = new AbortController();
    const stream = ignore_shutdown_cancellation(() => run_mainnet_account_stream(db, access, stop.signal, false, options => {
      assert.equal(options.url, "wss://api.hyperliquid.xyz/ws");
      return start_account_stream({ ...options, url });
    }), stop.signal);
    void stream.catch(() => {});
    return { db, signal: stop.signal, async close() {
      stop.abort();
      try { await stream; } finally { await db.close(); }
    } };
  }

  postpone();
  const initial_peer = next_peer_for_tests();
  const initial_stream = await start_stream_for_tests();
  try {
    const connection = await initial_peer;
    connection.peer.send(fill_frame([second], true, `0x${"13".repeat(20)}`));
    connection.peer.send(fill_frame([first], true));
    acknowledge_for_tests(connection);
    await wait_for_for_tests(is_due);
    assert.equal(candidates(), 1);
    assert.equal(order(), undefined);
    assert.deepEqual(fill_rows(), []);
  } finally {
    await initial_stream.close();
  }
  await f.restart_for_tests();

  postpone();
  const next_peer = next_peer_for_tests();
  const runtime = await start_stream_for_tests();
  try {
    const connection = await next_peer;
    const { peer } = connection;
    peer.send(order_frame(order_update("0.8", first.time)));
    acknowledge_for_tests(connection);
    await wait_for_for_tests(is_due);
    assert.equal(order()?.status, "partially_filled");
    assert.equal(order()?.source, "hyperliquid:mainnet:ws_order_updates");
    const snapshot = [`BTC:${first.time}:9007199254740995`, "0.2", "hyperliquid:mainnet:ws_fills", "snapshot"];
    assert.deepEqual(fill_rows(), [snapshot]);

    peer.send(fill_frame([second, first]));
    peer.send(order_frame(order_update("0.5", second.time, null)));
    await wait_for_for_tests(() => order()?.filled_quantity === "0.5");
    const incremental = [`BTC:${second.time}:9007199254740997`, "0.3", "hyperliquid:mainnet:ws_fills", "incremental"];
    assert.deepEqual(fill_rows(), [snapshot, incremental]);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill"]);
    assert.deepEqual(get_session_history.run(f.db, f.session_ref)?.execution_notifications?.map(n => n.network), ["MAINNET", "MAINNET"]);

    postpone();
    const reconnected_peer = next_peer_for_tests();
    peer.terminate();
    const reconnected = await reconnected_peer;
    assert.equal(is_due(), false);
    reconnected.peer.send(fill_frame([first, second], true));
    reconnected.peer.send(order_frame(order_update("1", f.sent_at + 10)));
    acknowledge_for_tests(reconnected);
    await wait_for_for_tests(is_due);
    assert.equal(order()?.filled_quantity, "0.5");
    assert.equal(candidates(), 2);
    assert.deepEqual(fill_rows(), [snapshot, incremental]);

    const requests: { type: string; [key: string]: unknown }[] = [];
    t.mock.method(globalThis, "fetch", async (request_url: string, options: RequestInit) => {
      assert.equal(request_url, "https://api.hyperliquid.xyz/info");
      const query = JSON.parse(String(options.body));
      requests.push(query);
      assert.equal(query.user, access.account_address);
      const terminal = order_update("0", missed.time);
      const body = query.type === "orderStatus" ? { status: "order", order: { ...terminal, status: "filled", order: {
        ...terminal.order, isTrigger: false, triggerPx: "0", reduceOnly: false, isPositionTpsl: false, children: [], orderType: "Limit", tif: "Gtc",
      } } } : [first, second, missed];
      const response = new Response(z.string().parse(stringify(body)));
      Object.defineProperty(response, "url", { value: request_url });
      return response;
    });
    assert.equal(await reconcile_due_testnet_attempt(runtime.db, access, runtime.signal), true);
    assert.deepEqual(requests.map(query => query.type).sort(), ["orderStatus", "userFillsByTime"]);
    assert.equal(requests.find(query => query.type === "orderStatus")?.oid, f.parent.cloid);
    const history = requests.find(query => query.type === "userFillsByTime");
    assert.equal(history?.aggregateByTime, false);
    assert.ok(z.int().parse(history?.startTime) <= missed.time && missed.time <= z.int().parse(history?.endTime));
    assert.equal(order()?.status, "filled");
    assert.deepEqual(fill_rows(), [snapshot, incremental, [`BTC:${missed.time}:9007199254740999`, "0.5", "hyperliquid:mainnet:rest_fills", null]]);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "fill"]);
    assert.equal(f.place.job(), "succeeded");

    const session_fees = () => get_session_history.run(f.db, f.session_ref)?.fills?.map(row => [row.quantity, row.fee, row.fee_asset]);
    assert.deepEqual(session_fees(), [["0.2", "0", "USDC"], ["0.3", "0.0135", "USDC"], ["0.5", "0.0225", "USDC"]]);
    const closed = once(reconnected.peer, "close");
    run_transaction(f.db, "write", 1, undefined, () => account_read_operations.confirm_read_authorization.run(f.db,
      { account_ref: access.account_ref, now: Date.now(), confirmation: { action: "revoke", expected_revision: 1, confirmed: true } }));
    await closed;
    assert.deepEqual(session_fees() ?? [], []);
  } finally {
    await runtime.close();
  }
});

function apply_mainnet_order_update_for_tests(f: Awaited<ReturnType<typeof create_fixture_for_tests>>, envelope: ObservationEnvelope,
  reduce_only?: boolean) {
  const { order: { order: { coin, side, limitPx, sz, oid, timestamp, origSz, cloid }, status, statusTimestamp } } = JSON.parse(envelope.text);
  const raw = JSON.stringify({ channel: "orderUpdates", data: [{ order: { coin, side, limitPx, sz, oid, timestamp, origSz, cloid,
    ...(reduce_only !== undefined && { reduceOnly: reduce_only }) }, status, statusTimestamp }] });
  const access = { ...f.access, network: "MAINNET" } as const;
  run_transaction(f.db, "write", 1, undefined, () => testnet_reconciliation_operations.apply_mainnet_account_event.run(f.db, {
    access, binding_ref: f.binding_ref, channel: "orderUpdates", raw, observed_at_ms: Date.now(), notify_telegram: false,
  }));
}

test("Mainnet WS rejects an explicit reduce-only mismatch and accepts a matching update", async t => {
  const f = await create_fixture_for_tests(t, { network: "MAINNET" });
  const opened = f.order_for_tests("open", "1", f.sent_at + 10);
  apply_mainnet_order_update_for_tests(f, opened, true);
  assert.equal(f.order(), undefined);
  apply_mainnet_order_update_for_tests(f, opened, false);
  assert.equal(f.order()?.status, "open");
});

test("Mainnet WS cannot book a fill after a REST identity conflict survives restart", async t => {
  const f = await create_fixture_for_tests(t, { network: "MAINNET" });
  const at = f.sent_at + 20;
  const mismatch = f.order_for_tests("open", "1", at, { native: { reduceOnly: true } });
  assert.equal(f.place.run([mismatch]).state, "conflict");
  await f.restart_for_tests();
  apply_mainnet_order_update_for_tests(f, f.order_for_tests("open", "0.8", at + 10), false);
  const access = { ...f.access, network: "MAINNET" } as const;
  const raw = JSON.stringify({ channel: "userFills", data: { user: access.account_address, fills: [f.fill_for_tests(at + 10, "0.2")] } });
  run_transaction(f.db, "write", 1, undefined, () => testnet_reconciliation_operations.apply_mainnet_account_event.run(f.db, {
    access, binding_ref: f.binding_ref, channel: "userFills", raw, observed_at_ms: Date.now(), notify_telegram: false,
  }));
  assert.equal(f.db.prepare("SELECT count(*) n FROM context_records WHERE source='hyperliquid:mainnet:ws_fill_candidate'").get()?.n, 1);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
});

test("Mainnet REST supplements a same-timestamp WS placement with the evidence needed for cancel", async t => {
  const f = await create_fixture_for_tests(t, { network: "MAINNET" });
  const opened = f.order_for_tests("open", "0.7", f.sent_at + 10);
  function cancel_evidence_for_tests() {
    return f.db.prepare(`SELECT r.source,r.content_json->>'$.fact.client_order_id' cloid,r.content_json->>'$.details.reduce_only' reduce_only
      FROM orders o JOIN context_records r ON r.id=o.last_observation_id AND r.account_id=o.account_id AND r.session_id=o.origin_session_id
      WHERE o.attempt_id=? AND r.content_json->>'$.fact.exchange_order_id'=o.exchange_order_id
        AND r.content_json->>'$.fact.status'=o.status AND r.content_json->>'$.fact.exchange_updated_at'=o.exchange_updated_at`).get(f.place.attempt_ref);
  }
  apply_mainnet_order_update_for_tests(f, opened);
  assert.equal(cancel_evidence_for_tests()?.source, "hyperliquid:mainnet:ws_order_updates");
  assert.equal(f.place.run([opened]).state, "succeeded");
  apply_mainnet_order_update_for_tests(f, opened);
  assert.deepEqual({ ...cancel_evidence_for_tests() }, { source: "hyperliquid:mainnet:rest_order_status", cloid: f.parent.cloid, reduce_only: 0 });
});

test("Mainnet reconnect wakes sent cancel jobs and a protected cancel deduplicates evidence before settling from its receipt", async t => {
  const f = await create_fixture_for_tests(t, { network: "MAINNET", grouped: true });
  const opened = f.cancel_at - 100;
  const child = { identity: f.take_profit, oid: 43 };
  const child_open = f.order_for_tests("open", "1", opened, child);
  f.place.run([f.order_for_tests("filled", "0", opened), child_open], [f.fill_for_tests(opened, "1")]);
  const cancel = f.cancel_protection_for_tests(child.identity, child.oid, opened, "acknowledged");
  const postpone_until = Date.now() + 60_000;
  f.db.prepare("UPDATE jobs SET available_at=? WHERE attempt_id=?").run(postpone_until, cancel.attempt_ref);
  const available_at = () => f.db.prepare("SELECT available_at FROM jobs WHERE attempt_id=?").get(cancel.attempt_ref)?.available_at;
  const access = { ...f.access, network: "MAINNET" } as const;
  const wake = (binding_ref: string) => run_transaction(f.db, "write", 1, undefined, () =>
    testnet_reconciliation_operations.wake_mainnet_reconciliation_if_current.run(f.db, { access, binding_ref }));
  wake(randomUUID());
  assert.equal(available_at(), postpone_until);
  wake(f.binding_ref);
  assert.ok(z.int().parse(available_at()) <= Date.now());

  assert.equal(cancel.run([child_open], null).state, "unknown");
  assert.equal(cancel.run([child_open], null).state, "unknown");
  const evidence_count = () => f.db.prepare(`SELECT count(*) n FROM context_records WHERE source='hyperliquid:mainnet:cancel_target_status'
    AND scope_json->>'attempt_ref'=?`).get(cancel.attempt_ref)?.n;
  assert.equal(evidence_count(), 1);
  await f.restart_for_tests();
  const canceled = f.order_for_tests("canceled", "1", f.cancel_at + 20, child);
  assert.equal(cancel.run([canceled], null).state, "succeeded");
  assert.equal(cancel.job(), "succeeded");
  assert.equal(evidence_count(), 2);
});

function triggered_limit_for_tests(at: number, order_type: "Take Profit Limit" | "Stop Limit" = "Take Profit Limit") {
  return { timestamp: at, orderType: order_type, isTrigger: false, triggerPx: "0", triggerCondition: "Triggered", tif: "Gtc" };
}

test("Testnet reconciles a filled take profit and its sibling cancellation on the original OIDs", async t => {
  const f = await create_fixture_for_tests(t, { grouped: "both" });
  const opened_at = f.sent_at + 10;
  const triggered_at = opened_at + 10;
  const take_profit = { identity: child, oid: 43 };
  const sibling = { identity: stop_loss, oid: 44, native: { orderType: "Stop Limit" } };
  const parent = f.order_for_tests("filled", "0", opened_at, { native: { orderType: "Limit" } });
  const parent_fill = f.fill_for_tests(opened_at, "1");
  assert.equal(f.place.run([parent,
    f.order_for_tests("open", "1", opened_at, { ...take_profit, native: { orderType: "Take Profit Limit" } }),
    f.order_for_tests("open", "1", opened_at, sibling)], [parent_fill]).state, "succeeded");

  const filled = f.order_for_tests("filled", "0", triggered_at, { ...take_profit, native: triggered_limit_for_tests(triggered_at) });
  const canceled = f.order_for_tests("siblingFilledCanceled", "0", triggered_at, sibling);
  const child_fill = { ...f.fill_for_tests(triggered_at, "1", "120", 2), oid: 43, side: "A" };
  for (let i = 0; i < 2; i++) {
    const summary = f.place.run([parent, filled, canceled], [parent_fill, child_fill]);
    assert.deepEqual(summary, { state: "succeeded", protection: "unknown", history_complete: false, orders: [
      { status: "filled", verified_fill_quantity: "1" }, { status: "filled", verified_fill_quantity: "1" },
      { status: "cancelled", verified_fill_quantity: "0" },
    ] });
  }
  assert.deepEqual(f.db.prepare(`SELECT o.exchange_order_id oid,count(*) n FROM fills f JOIN orders o ON o.id=f.order_id
    GROUP BY o.exchange_order_id ORDER BY o.exchange_order_id`).all().map(row => [row.oid, row.n]), [["42", 1], ["43", 1]]);
  assert.equal(f.db.prepare(`SELECT r.content_json->>'$.fact.filled_quantity' total FROM orders o
    JOIN context_records r ON r.id=o.last_observation_id WHERE o.exchange_order_id='44'`).get()?.total, null);
  assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill"]);
});

for (const { side, role, middle } of [
  { side: "buy", role: "take_profit", middle: "triggered" },
  { side: "buy", role: "stop_loss", middle: "original" },
  { side: "sell", role: "take_profit", middle: "first filled" },
  { side: "sell", role: "stop_loss", middle: "skipped" },
] as const) {
  test(`Testnet restores ${side} ${role} across ${middle} and late snapshots`, async t => {
    const f = await create_fixture_for_tests(t, { side, grouped: "both" });
    const at = f.sent_at + 20;
    const is_tp = role === "take_profit";
    const identity = is_tp ? f.take_profit : f.stop;
    const oid = is_tp ? 43 : 44;
    const order_type = is_tp ? "Take Profit Limit" : "Stop Limit";
    const sibling = f.order_for_tests("siblingFilledCanceled", "0", at, { oid: is_tp ? 44 : 43,
      identity: is_tp ? f.stop : f.take_profit, native: { orderType: is_tp ? "Stop Limit" : "Take Profit Limit" } });
    const parent = f.order_for_tests("filled", "0", at - 10);
    const parent_fill = f.fill_for_tests(at - 10, "1");
    const original = f.order_for_tests("open", "1", at - 10, { identity, oid, native: { orderType: order_type } });
    const late = f.order_for_tests("open", "1", at, { identity, oid, native: { orderType: order_type } });
    const triggered = f.order_for_tests("triggered", "1", at, { identity, oid, native: triggered_limit_for_tests(at, order_type) });
    const filled = f.order_for_tests("filled", "0", at, { identity, oid, native: triggered_limit_for_tests(at, order_type) });
    const fill = { ...f.fill_for_tests(at, "1", identity.price, 2), oid, side: side === "buy" ? "A" : "B" };
    if (middle !== "first filled") {
      assert.equal(f.place.run([parent, original], [parent_fill]).state, "succeeded");
      if (middle === "triggered" || middle === "original") {
        const intermediate = middle === "triggered" ? triggered
          : f.order_for_tests("triggered", "1", at, { identity, oid, native: { orderType: order_type } });
        const round = f.place.run([intermediate, sibling], null);
        assert.equal(round.orders[is_tp ? 1 : 2]?.status, "unknown");
        assert.equal(round.history_complete, false);
      }
    } else {
      // The fill page can arrive before the first status for this cloid.
      assert.equal(f.place.run([parent], [parent_fill, fill]).state, "succeeded");
      assert.deepEqual(f.place.notices_for_tests(), ["fill"]);
    }
    await f.restart_for_tests();
    const summary = f.place.run([filled, sibling], [parent_fill, fill]);
    assert.equal(summary.state, "succeeded");
    assert.equal(summary.protection, "unknown");
    assert.equal(summary.history_complete, false);
    assert.deepEqual(summary.orders[is_tp ? 1 : 2], { status: "filled", verified_fill_quantity: "1" });
    const saved_order = () => f.db.prepare("SELECT status,revision,last_observation_id FROM orders WHERE exchange_order_id=?").get(String(oid));
    const saved = saved_order();
    await f.restart_for_tests();
    for (const snapshot of [original, late, triggered, filled]) {
      assert.deepEqual(f.place.run([snapshot, sibling], [parent_fill, fill]), summary);
      assert.deepEqual(saved_order(), saved);
    }
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 2);
    assert.equal(f.place.state()?.manual_review_requested_at, null);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill"]);
  });
}

for (const { side, original_first, original_status_offset, execution_offset } of [
  { side: "buy", original_first: true, original_status_offset: 30, execution_offset: 30 },
  { side: "buy", original_first: false, original_status_offset: 30, execution_offset: 30 },
  { side: "sell", original_first: true, original_status_offset: 30, execution_offset: 30 },
  { side: "sell", original_first: false, original_status_offset: 30, execution_offset: 30 },
  { side: "buy", original_first: true, original_status_offset: 30, execution_offset: 25 },
  { side: "buy", original_first: false, original_status_offset: 30, execution_offset: 25 },
  { side: "sell", original_first: true, original_status_offset: 18, execution_offset: 19 },
  { side: "sell", original_first: false, original_status_offset: 18, execution_offset: 19 },
] as const) {
  const first = original_first ? "original" : "activated";
  test(`Testnet reconciles a delayed original trigger (${side}, ${first} first, execution at ${execution_offset})`, async t => {
    const f = await create_fixture_for_tests(t, { side, grouped: "both" });
    const at = f.sent_at;
    const opts = side === "buy" ? { identity: f.take_profit, oid: 43 } : { identity: f.stop, oid: 44 };
    const order_type = side === "buy" ? "Take Profit Limit" : "Stop Limit";
    const parent = f.order_for_tests("filled", "0", at + 10, { native: { timestamp: at + 10 } });
    const original = f.order_for_tests("triggered", "1", at + original_status_offset, { ...opts, native: { orderType: order_type } });
    const activated = f.order_for_tests("filled", "0", at + 30, { ...opts, native: triggered_limit_for_tests(at + 20, order_type) });
    const child_index = side === "buy" ? 1 : 2;
    const first_round = f.place.run([parent, original_first ? original : activated], [f.fill_for_tests(at + 10, "1")]);
    assert.deepEqual(first_round.orders[child_index], { status: original_first ? "unknown" : "filled", verified_fill_quantity: "0" });
    const fill = { ...f.fill_for_tests(at + execution_offset, "1", opts.identity.price, 2), oid: opts.oid,
      side: opts.identity.side === "sell" ? "A" : "B" };
    await f.restart_for_tests();
    const result = f.place.run([original_first ? activated : original], [fill]);
    const verified = execution_offset === 30;
    assert.equal(result.state, verified ? "succeeded" : "conflict");
    assert.equal(result.protection, "unknown");
    assert.equal(result.history_complete, false);
    assert.deepEqual(result.orders[child_index], verified ? { status: "filled", verified_fill_quantity: "1" } : first_round.orders[child_index]);
    assert.deepEqual(f.db.prepare("SELECT executed_at,quantity FROM fills ORDER BY executed_at").all().map(row => [row.executed_at, row.quantity]),
      verified ? [[at + 10, "1"], [at + 30, "1"]] : [[at + 10, "1"]]);
    if (verified) {
      const bounds = f.db.prepare(`SELECT DISTINCT content_json->>'$.fact.created_at_ms' created_at,
        content_json->>'$.fact.exchange_updated_at' updated_at FROM context_records
        WHERE content_json->>'$.fact.client_order_id'=? AND kind='observation' ORDER BY created_at`).all(opts.identity.cloid);
      assert.deepEqual(bounds.map(row => [row.created_at, row.updated_at]), [[at, at + 30], [at + 20, at + 30]]);
    }
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([original], [fill]), result);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", verified ? "fill" : "manual_review"]);
  });
}

const three_evidence_orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] as const;

for (const original_at of [20, 30, 41]) {
  for (const [first, second, third] of three_evidence_orders) {
    test(`Testnet evidence A checks original trigger @${original_at} against all activation snapshots (${first}${second}${third})`, async t => {
      const f = await create_fixture_for_tests(t, { grouped: "both" });
      const at = f.sent_at;
      const tp = { identity: f.take_profit, oid: 43 };
      const parent = f.order_for_tests("filled", "0", at + 10);
      const snapshots = [f.order_for_tests("triggered", "1", at + original_at, tp),
        f.order_for_tests("triggered", "1", at + 20, { ...tp, native: triggered_limit_for_tests(at + 20) }),
        f.order_for_tests("filled", "0", at + 40, { ...tp, native: triggered_limit_for_tests(at + 20) })] as const;
      const fill = { ...f.fill_for_tests(at + 40, "1", "120", 2), oid: 43, side: "A" };
      const orders = () => f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
      const prefix = f.place.run([parent, snapshots[first]], [f.fill_for_tests(at + 10, "1")]);
      assert.equal(prefix.orders[1]?.verified_fill_quantity, "0");
      const before_second = orders();
      const middle = f.place.run([snapshots[second]], null);
      const valid_times = (indices: readonly number[]) => !indices.includes(0)
        || (indices.every(i => i !== 1 || original_at <= 20) && indices.every(i => i !== 2 || original_at <= 40));
      const middle_conflict = !valid_times([first, second]);
      const before_third = orders();
      await f.restart_for_tests();
      const result = f.place.run([snapshots[third]], [fill, fill]);
      const conflict = original_at > 20;
      assert.deepEqual({ middle: middle.state, final: result.state, history_complete: result.history_complete,
        child_quantity: result.orders[1]?.verified_fill_quantity, notices: f.place.notices_for_tests() }, {
        middle: middle_conflict ? "conflict" : "succeeded", final: conflict ? "conflict" : "succeeded", history_complete: false,
        child_quantity: conflict ? "0" : "1", notices: ["fill", conflict ? "manual_review" : "fill"],
      });
      const archive = () => f.db.prepare(`SELECT entry.value->>'$.observation.fact.native_status' status,
        entry.value->>'$.observation.fact.exchange_updated_at' updated, entry.value->>'$.observation.details.is_trigger' original
        FROM context_records r, json_each(r.content_json,'$.snapshots') entry
        WHERE r.source='hyperliquid:testnet:fill_conflict' ORDER BY updated,status,original`).all().map(row => [row.status, row.updated, row.original]);
      if (conflict) {
        assert.deepEqual(orders(), middle_conflict ? before_second : before_third);
        const accepted: number[] = middle_conflict ? [first] : [first, second];
        const all = [["triggered", at + original_at, 1], ["triggered", at + 20, 0], ["filled", at + 40, 0]];
        assert.deepEqual(archive(), all.filter((_, i) => !accepted.includes(i))
          .sort((a, b) => Number(a[1]) - Number(b[1])));
      } else {
        assert.equal(result.orders[1]?.status, "filled");
        assert.deepEqual(archive(), []);
      }
      const settled = orders();
      const archived = archive();
      await f.restart_for_tests();
      for (const snapshot of snapshots) assert.deepEqual(f.place.run([snapshot], [fill]), result);
      assert.deepEqual(archive(), archived);
      assert.deepEqual(orders(), settled);
      assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, conflict ? 1 : 2);
      assert.deepEqual(f.place.notices_for_tests(), ["fill", conflict ? "manual_review" : "fill"]);
    });
  }
}

for (const { created_at, triggered_at } of [{ created_at: 20, triggered_at: 20 }, { created_at: 19, triggered_at: 25 }]) {
  test(`Testnet evidence A preserves booked fills on a conflicting activation (${created_at}, ${triggered_at})`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const at = f.sent_at;
    const tp = { identity: f.take_profit, oid: 43 };
    const parent = f.order_for_tests("filled", "0", at + 10);
    const activation = (status: "triggered" | "filled", created: number, updated: number) =>
      f.order_for_tests(status, status === "filled" ? "0" : "1", at + updated, { ...tp, native: triggered_limit_for_tests(at + created) });
    const fill = { ...f.fill_for_tests(at + 40, "1", "120", 2), oid: 43, side: "A" };
    const original = f.order_for_tests("triggered", "1", at + 24, tp);
    const initial = f.place.run([parent, activation("filled", 20, 40)], [f.fill_for_tests(at + 10, "1"), fill]);
    assert.deepEqual(initial.orders[1], { status: "filled", verified_fill_quantity: "1" });
    assert.deepEqual(f.place.run([activation("triggered", 20, 25)], null), initial);
    assert.deepEqual(f.place.run([original], null), initial);
    const ledger = () => ({ orders: f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all(),
      fills: f.db.prepare("SELECT * FROM fills ORDER BY exchange_fill_id").all() });
    const saved = ledger();
    await f.restart_for_tests();
    const early = activation("triggered", created_at, triggered_at);
    assert.deepEqual(f.place.run([early], [fill, fill]), { ...initial, state: "conflict" });
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([original], [fill]), { ...initial, state: "conflict" });
    assert.deepEqual(ledger(), saved);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "manual_review"]);
  });
}

for (const terminal_first of [false, true]) {
  for (const parent_fill_at of [20, 25]) {
    test(`Testnet evidence B retains the parent's older cumulative (${terminal_first ? "terminal" : "open"} first, fill @${parent_fill_at})`, async t => {
      const f = await create_fixture_for_tests(t, { grouped: "both" });
      const at = f.sent_at;
      const open = f.order_for_tests("open", "0.6", at + 20);
      const filled = f.order_for_tests("filled", "0", at + 30);
      const tp = f.order_for_tests("filled", "0", at + 40, { identity: f.take_profit, oid: 43, native: triggered_limit_for_tests(at + 35) });
      const sl = f.order_for_tests("rejected", "1", at + 42, { identity: f.stop, oid: 44 });
      const first = f.place.run([terminal_first ? filled : open], null);
      assert.deepEqual(first.orders.map(order => order.verified_fill_quantity), ["0", undefined, undefined]);
      assert.deepEqual(f.place.notices_for_tests(), []);
      const orders = () => f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
      const saved = orders();
      await f.restart_for_tests();
      const statuses = [terminal_first ? open : filled, tp, sl];
      const fills = [f.fill_for_tests(at + parent_fill_at, "1"), { ...f.fill_for_tests(at + 40, "1", "120", 2), oid: 43, side: "A" }];
      const result = f.place.run(statuses, fills);
      if (parent_fill_at === 20) {
        assert.deepEqual(result, { state: "succeeded", protection: "insufficient", history_complete: true, orders: [
          { status: "filled", verified_fill_quantity: "1" }, { status: "filled", verified_fill_quantity: "1" },
          { status: "rejected", verified_fill_quantity: "0" },
        ] });
        assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "protection_failed"]);
      } else {
        assert.deepEqual(result, { ...first, state: "conflict" });
        assert.deepEqual(orders(), saved);
        assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
        assert.deepEqual({ ...f.db.prepare(`SELECT content_json->>'$.quantity_conflict.parent_limit' cap,
          content_json->>'$.quantity_conflict.parent_quantity' qty FROM context_records
          WHERE source='hyperliquid:testnet:fill_conflict'`).get() }, { cap: "1", qty: "1.4" });
        await f.restart_for_tests();
        assert.deepEqual(f.place.run(statuses, fills), result);
        assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
        assert.deepEqual(orders(), saved);
        assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
      }
    });
  }
}

test("Testnet evidence B retains a late parent snapshot across a second missing page", async t => {
  const f = await create_fixture_for_tests(t, { grouped: "both" });
  const at = f.sent_at;
  const late = f.order_for_tests("open", "0.6", at + 20);
  f.place.run([f.order_for_tests("filled", "0", at + 30)], null);
  const before = f.place.run([late,
    f.order_for_tests("filled", "0", at + 40, { identity: f.take_profit, oid: 43, native: triggered_limit_for_tests(at + 35) }),
    f.order_for_tests("rejected", "1", at + 42, { identity: f.stop, oid: 44 })], null);
  assert.deepEqual(before.orders, [{ status: "filled", verified_fill_quantity: "0" }, { status: "filled", verified_fill_quantity: "0" },
    { status: "rejected", verified_fill_quantity: "0" }]);
  assert.equal(before.history_complete, false);
  assert.deepEqual(f.place.notices_for_tests(), []);
  const orders = () => f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
  const saved = orders();
  await f.restart_for_tests();
  assert.deepEqual(f.place.run([late], null), before);
  assert.deepEqual(orders(), saved);
  const result = f.place.run([], [f.fill_for_tests(at + 25, "1"), { ...f.fill_for_tests(at + 40, "1", "120", 2), oid: 43, side: "A" }]);
  assert.deepEqual(result, { ...before, state: "conflict" });
  assert.deepEqual(orders(), saved);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
  assert.equal(f.db.prepare(`SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:order_history'`).get()?.n, 1);
});

function has_compatible_cumulative_for_tests(snapshots: readonly { at: number; quantity: string }[],
  fills: readonly { at: number; quantity: string }[], limit: string) {
  const units = (quantity: string) => {
    const [whole, fraction = ""] = quantity.split(".");
    return BigInt(whole + fraction.padEnd(128, "0"));
  };
  const sum_between = (after: number, before: number) => fills.filter(fill => after < fill.at && fill.at < before)
    .reduce((sum, fill) => sum + units(fill.quantity), 0n);
  return sum_between(-Infinity, Infinity) <= units(limit) && snapshots.every(current =>
    sum_between(-Infinity, current.at) <= units(current.quantity)
    && units(current.quantity) + sum_between(current.at, Infinity) <= units(limit)
    && snapshots.every(earlier => earlier.at >= current.at
      || units(earlier.quantity) + sum_between(earlier.at, current.at) <= units(current.quantity)));
}

const precise_fill = `0.1${"0".repeat(60)}1`;
for (const { fill_at, quantities, total, base } of [
  ...[19, 20, 25, 30, 31].map(fill_at => ({ fill_at, quantities: ["0.2"], total: "0.2", base: 0n })),
  { fill_at: 30, quantities: ["0.1", "0.1"], total: "0.2", base: 0n },
  { fill_at: 25, quantities: [precise_fill], total: precise_fill, base: 10n ** 55n },
]) {
  for (const permutation of three_evidence_orders) {
    test(`Testnet evidence C checks earlier lower bounds (base ${base}, ${quantities.length} fill(s) @${fill_at}, ${permutation.join("")})`, async t => {
      const limit = String(2n * base + 1n);
      const f = await create_fixture_for_tests(t, { grouped: "both", quantity: limit });
      const at = f.sent_at;
      const tp = { identity: f.take_profit, oid: 43 };
      const snapshots = [f.order_for_tests("open", `${base}.6`, at + 20, tp), f.order_for_tests("open", `${base}.5`, at + 30, tp)] as const;
      const child_fills = quantities.map((quantity, index) => ({ ...f.fill_for_tests(at + fill_at, quantity, "120", index + 2), oid: 43, side: "A" }));
      f.place.run([f.order_for_tests("filled", "0", at + 10), f.order_for_tests("open", limit, at + 10, tp)], [f.fill_for_tests(at + 10, limit)]);
      const orders = () => f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
      const fills = () => f.db.prepare("SELECT * FROM fills ORDER BY exchange_fill_id").all();
      const cumulatives = [{ at: 20, quantity: `${base}.4` }, { at: 30, quantity: `${base}.5` }] as const;
      const executions = quantities.map(quantity => ({ at: fill_at, quantity }));
      let conflict = false;
      let result;
      for (const [round, index] of permutation.entries()) {
        const before = { orders: orders(), fills: fills() };
        const seen = permutation.slice(0, round + 1);
        conflict = !has_compatible_cumulative_for_tests(cumulatives.filter((_, i) => seen.some(entry => entry === i)),
          seen.includes(2) ? executions : [], limit);
        const status = index === 2 ? undefined : snapshots[index];
        result = f.place.run(status ? [status] : [], status ? null : [...child_fills, ...child_fills]);
        assert.equal(result.state, conflict ? "conflict" : "succeeded");
        assert.equal(result.history_complete, false);
        if (conflict) assert.deepEqual({ orders: orders(), fills: fills() }, before);
        await f.restart_for_tests();
      }
      const booked = !conflict || permutation[2] !== 2;
      assert.equal(result?.orders[1]?.verified_fill_quantity, booked ? total : "0");
      const notices = ["fill", ...(booked ? quantities.map(() => "fill") : []), ...(conflict ? ["manual_review"] : [])];
      assert.deepEqual(f.place.notices_for_tests(), notices);
      assert.deepEqual(f.place.run([snapshots[0]], child_fills), result);
      assert.deepEqual(f.place.notices_for_tests(), notices);
    });
  }
}

for (const first of ["open", "original trigger", "activated"] as const) {
  test(`Testnet freezes an original open later than activation creation (${first} first)`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at;
    const opts = { identity: f.take_profit, oid: 43 };
    const parent = f.order_for_tests("filled", "0", at + 10);
    const late_open = f.order_for_tests("open", "1", at + 25, opts);
    const original = f.order_for_tests("triggered", "1", at + 30, opts);
    const activated = f.order_for_tests("filled", "0", at + 30, { ...opts, native: triggered_limit_for_tests(at + 20) });
    const initial = first === "open" ? late_open : first === "original trigger" ? original : activated;
    const intermediate = first === "original trigger" ? late_open : original;
    assert.equal(f.place.run([parent, initial], [f.fill_for_tests(at + 10, "1")]).state, "succeeded");
    assert.equal(f.place.run([intermediate], null).state, "succeeded");
    const saved = f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
    await f.restart_for_tests();
    assert.equal(f.place.run([first === "activated" ? late_open : activated]).state, "conflict");
    assert.deepEqual(f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all(), saved);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "manual_review"]);
  });
}

test("Testnet freezes a late original open with nonzero cumulative fill", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at;
  const opts = { identity: f.take_profit, oid: 43 };
  const parent = f.order_for_tests("filled", "0", at + 10, { native: { timestamp: at + 10 } });
  const original = f.order_for_tests("triggered", "1", at + 30, opts);
  const late_open = f.order_for_tests("open", "0.6", at + 25, opts);
  const activated = f.order_for_tests("filled", "0", at + 30, { ...opts, native: triggered_limit_for_tests(at + 20) });
  const parent_fill = f.fill_for_tests(at + 10, "1");
  const tp_fill = { ...f.fill_for_tests(at + 30, "1", "120", 2), oid: 43, side: "A" };
  assert.equal(f.place.run([parent, original], [parent_fill]).state, "succeeded");
  assert.equal(f.place.run([late_open], null).state, "succeeded");
  const saved = f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
  await f.restart_for_tests();
  const result = f.place.run([activated], [tp_fill]);
  assert.deepEqual({ state: result.state, history_complete: result.history_complete,
    fills: f.db.prepare(`SELECT o.exchange_order_id,f.quantity FROM fills f JOIN orders o ON o.id=f.order_id
      ORDER BY f.executed_at`).all().map(row => [row.exchange_order_id, row.quantity]),
    notices: f.place.notices_for_tests() },
  { state: "conflict", history_complete: false, fills: [["42", "1"]], notices: ["fill", "manual_review"] });
  assert.deepEqual(f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all(), saved);
});

test("Testnet rolls back a late parent when an older original open proves a pre-parent fill", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at;
  const opts = { identity: f.take_profit, oid: 43 };
  const original = f.order_for_tests("triggered", "1", at + 30, opts);
  const parent = f.order_for_tests("open", "1", at + 20, { native: { timestamp: at + 20 } });
  const late_open = f.order_for_tests("open", "0.6", at + 19, opts);
  assert.equal(f.place.run([original], []).state, "unknown");
  const orders = () => f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
  const saved = orders();
  assert.deepEqual(saved.map(row => row.exchange_order_id), ["43"]);
  const result = f.place.run([parent, late_open], []);
  assert.equal(result.state, "conflict");
  assert.equal(result.history_complete, false);
  assert.deepEqual(orders(), saved);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
  await f.restart_for_tests();
  assert.deepEqual(f.place.run([parent, late_open], []), result);
  assert.deepEqual(orders(), saved);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.equal(f.place.job(), "queued");
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
});

for (const activated_first of [false, true]) {
  for (const { name, offset, remaining, conflict } of [
    { name: "positive before activation", offset: -1, remaining: "0.6", conflict: true },
    { name: "positive at activation", offset: 0, remaining: "0.6", conflict: true },
    { name: "positive after activation", offset: 1, remaining: "0.6", conflict: true },
    { name: "zero before activation", offset: -1, remaining: "1", conflict: false },
    { name: "zero at activation", offset: 0, remaining: "1", conflict: false },
    { name: "zero after activation", offset: 1, remaining: "1", conflict: true },
  ]) {
    test(`Testnet checks original open ${name} (${activated_first ? "activation" : "original"} received first)`, async t => {
      const f = await create_fixture_for_tests(t, { grouped: "both" });
      const at = f.sent_at + 20;
      const opts = { identity: f.take_profit, oid: 43 };
      const parent = f.order_for_tests("filled", "0", at - 10);
      const original = f.order_for_tests("open", remaining, at + offset, opts);
      const activated = f.order_for_tests("filled", "0", at + 10, { ...opts, native: triggered_limit_for_tests(at) });
      const [first, second] = activated_first ? [activated, original] : [original, activated];
      const initial = f.place.run([parent, first], [f.fill_for_tests(at - 10, "1")]);
      assert.equal(initial.state, "succeeded");
      assert.equal(initial.orders[1]?.verified_fill_quantity, "0");
      const orders = () => f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
      const saved = orders();
      await f.restart_for_tests();
      const fill = { ...f.fill_for_tests(at, "1", "120", 2), oid: 43, side: "A" };
      const result = f.place.run([second], [fill, fill]);
      assert.equal(result.state, conflict ? "conflict" : "succeeded");
      assert.equal(result.history_complete, false);
      assert.deepEqual(result.orders[1], conflict ? initial.orders[1] : { status: "filled", verified_fill_quantity: "1" });
      if (conflict || activated_first) assert.deepEqual(orders(), saved);
      const notices = ["fill", conflict ? "manual_review" : "fill"];
      assert.deepEqual(f.place.notices_for_tests(), notices);
      await f.restart_for_tests();
      assert.deepEqual(f.place.run([original], [fill]), result);
      assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, conflict ? 1 : 2);
      assert.deepEqual(f.place.notices_for_tests(), notices);
    });
  }
}

for (const positive_first of [false, true]) {
  test(`Testnet retains distinct original open quantities at one millisecond (positive first: ${positive_first})`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at + 20;
    const opts = { identity: f.take_profit, oid: 43 };
    const parent = f.order_for_tests("filled", "0", at - 10);
    const triggered = f.order_for_tests("triggered", "1", at, opts);
    const older = f.order_for_tests("open", "1", at - 1, opts);
    const empty = f.order_for_tests("open", "1", at, opts);
    const partial = f.order_for_tests("open", "0.6", at, opts);
    const initial = f.place.run([parent, triggered], [f.fill_for_tests(at - 10, "1")]);
    const orders = () => f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
    const saved = orders();
    const snapshots = positive_first ? [partial, empty, older] : [older, empty, partial];
    for (const snapshot of snapshots) assert.deepEqual(f.place.run([snapshot], null), initial);
    await f.restart_for_tests();
    for (const snapshot of snapshots) assert.deepEqual(f.place.run([snapshot], null), initial);
    assert.deepEqual(f.db.prepare(`SELECT content_json->>'$.fact.exchange_updated_at' at,content_json->>'$.fact.filled_quantity' quantity
      FROM context_records WHERE source='hyperliquid:testnet:protection_original' ORDER BY at,quantity`).all().map(row => [row.at, row.quantity]),
    [[at - 1, "0"], [at, "0"], [at, "0.4"]]);
    assert.deepEqual(orders(), saved);
    const activated = f.order_for_tests("filled", "0", at, { ...opts, native: triggered_limit_for_tests(at) });
    const fill = { ...f.fill_for_tests(at, "1", "120", 2), oid: 43, side: "A" };
    assert.deepEqual(f.place.run([activated], [fill]), { ...initial, state: "conflict" });
    assert.deepEqual(orders(), saved);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "manual_review"]);
  });
}

for (const order of ["parent first", "child first", "together"] as const) {
  test(`Testnet freezes rejection and protection activation seen ${order} before fills arrive`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at + 20;
    const rejected = f.order_for_tests("rejected", "1", at - 10);
    const filled = f.order_for_tests("filled", "0", at, { identity: child, oid: 43, native: triggered_limit_for_tests(at) });
    const fill = { ...f.fill_for_tests(at, "1", "120", 2), oid: 43, side: "A" };
    let conflicting = [rejected, filled];
    if (order !== "together") {
      const [first, second] = order === "parent first" ? [rejected, filled] : [filled, rejected];
      assert.equal(f.place.run([first], null).state, order === "parent first" ? "failed" : "unknown");
      conflicting = [second];
      await f.restart_for_tests();
    }
    const saved = f.db.prepare("SELECT * FROM orders").all();
    const before_page = f.place.run(conflicting, null);
    await f.restart_for_tests();
    const after_page = f.place.run([], [fill]);
    assert.deepEqual({ before: [before_page.state, before_page.history_complete], after: [after_page.state, after_page.history_complete],
      job: f.place.job(), fills: f.db.prepare("SELECT count(*) n FROM fills").get()?.n, notices: f.place.notices_for_tests() },
    { before: ["conflict", false], after: ["conflict", false], job: "queued", fills: 0, notices: ["manual_review"] });
    assert.deepEqual(f.db.prepare("SELECT * FROM orders").all(), saved);
  });
}

for (const parent_status of ["filled", "rejected"] as const) {
  test(`Testnet retains a child's same-millisecond fill until the parent is known ${parent_status}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at + 20;
    const activated = f.order_for_tests("filled", "0", at, { identity: child, oid: 43, native: triggered_limit_for_tests(at) });
    const fill = { ...f.fill_for_tests(at, "1", "120", 2), oid: 43, side: "A" };
    const pending = f.place.run([activated], [fill]);
    assert.equal(pending.state, "unknown");
    assert.equal(pending.history_complete, false);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    assert.deepEqual(f.place.notices_for_tests(), []);
    await f.restart_for_tests();
    const rejected = parent_status === "rejected";
    const parent = f.order_for_tests(parent_status, rejected ? "1" : "0", at);
    const summary = f.place.run([parent], rejected ? [] : [f.fill_for_tests(at, "1")]);
    assert.equal(summary.state, rejected ? "conflict" : "succeeded");
    assert.equal(summary.history_complete, !rejected);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, rejected ? 0 : 2);
    assert.deepEqual(f.place.notices_for_tests(), rejected ? ["manual_review"] : ["fill", "fill"]);
  });
}

test("Testnet freezes a fill for a receipt-bound protection OID when its parent is rejected", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 20;
  f.place.record_receipt_for_tests([build_report_for_tests(child, "43")]);
  assert.equal(f.place.run([f.order_for_tests("rejected", "1", at)], null).state, "failed");
  await f.restart_for_tests();
  const fill = { ...f.fill_for_tests(at, "1", "120", 2), oid: 43, side: "A" };
  const summary = f.place.run([], [fill]);
  assert.equal(summary.state, "conflict");
  assert.equal(summary.history_complete, false);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
});

test("Testnet retains the first delayed original creation time without reverting a triggered protection", async t => {
  const f = await create_fixture_for_tests(t, { grouped: "both" });
  const at = f.sent_at + 20;
  const opts = { identity: child, oid: 43 };
  const filled = f.order_for_tests("filled", "0", at, { ...opts, native: triggered_limit_for_tests(at) });
  const parent = f.order_for_tests("filled", "0", at - 10);
  const initial = f.place.run([parent, filled], [f.fill_for_tests(at - 10, "1")]);
  const saved_order = () => f.db.prepare("SELECT * FROM orders WHERE exchange_order_id='43'").get();
  const saved = saved_order();
  const original_at = f.sent_at + 5;
  const original = (timestamp: number) => f.order_for_tests("open", "1", at - 1, { ...opts,
    native: { timestamp, orderType: "Take Profit Limit" } });
  assert.deepEqual(f.place.run([original(original_at)], null), initial);
  assert.deepEqual(saved_order(), saved);
  await f.restart_for_tests();
  assert.deepEqual(f.place.run([original(original_at)]), initial);
  assert.deepEqual(saved_order(), saved);
  const fill = { ...f.fill_for_tests(at, "1", "120", 2), oid: 43, side: "A" };
  const summary = f.place.run([original(original_at + 1)], [fill]);
  assert.equal(summary.state, "conflict");
  assert.equal(summary.history_complete, false);
  assert.deepEqual(saved_order(), saved);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.deepEqual(f.place.notices_for_tests(), ["fill", "manual_review"]);
});

for (const { side, original_offset, execution_offset } of [
  { side: "buy", original_offset: 0, execution_offset: 0 },
  { side: "sell", original_offset: 0, execution_offset: 0 },
  { side: "buy", original_offset: 0, execution_offset: -1 },
  { side: "buy", original_offset: 1, execution_offset: 0 },
] as const) {
  test(`Testnet checks a late original trigger after a filled ${side} protection (${original_offset}, ${execution_offset})`, async t => {
    // Keep the history cursor and both restart reads on the same synthetic timeline.
    t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
    const f = await create_fixture_for_tests(t, { side, grouped: "both" });
    const trigger_at = f.sent_at + 20;
    const filled_at = f.sent_at + 30;
    const opts = { identity: f.take_profit, oid: 43 };
    const filled = f.order_for_tests("filled", "0", filled_at, { ...opts, native: triggered_limit_for_tests(trigger_at) });
    const parent = f.order_for_tests("filled", "0", f.sent_at + 10);
    const sibling = f.order_for_tests("siblingFilledCanceled", "0", filled_at, { identity: f.stop, oid: 44 });
    const initial = f.place.run([parent, filled, sibling], [f.fill_for_tests(f.sent_at + 10, "1")]);
    assert.deepEqual(initial.orders[1], { status: "filled", verified_fill_quantity: "0" });
    assert.equal(initial.history_complete, false);
    const saved_order = () => f.db.prepare("SELECT * FROM orders WHERE exchange_order_id='43'").get();
    const saved = saved_order();
    await f.restart_for_tests();

    const original = f.order_for_tests("triggered", "1", filled_at + original_offset,
      { ...opts, native: { orderType: "Take Profit Limit" } });
    const fill = { ...f.fill_for_tests(filled_at + execution_offset, "1", f.take_profit.price, 2), oid: 43,
      side: side === "buy" ? "A" : "B" };
    const conflict = original_offset > 0 || execution_offset < 0;
    const summary = f.place.run([original], [fill]);
    const notices = ["fill", conflict ? "manual_review" : "fill"];
    assert.deepEqual(summary, { ...initial, state: conflict ? "conflict" : "succeeded", orders: [initial.orders[0],
      { status: "filled", verified_fill_quantity: conflict ? "0" : "1" }, initial.orders[2]] });
    assert.deepEqual(saved_order(), saved);
    assert.deepEqual(f.place.notices_for_tests(), notices);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([original], [fill]), summary);
    assert.deepEqual(saved_order(), saved);
    assert.deepEqual(f.place.notices_for_tests(), notices);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, conflict ? 1 : 2);
    assert.equal(f.db.prepare(`SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:protection_original'
      AND content_json->>'$.fact.exchange_updated_at'=?`).get(filled_at)?.n, conflict ? 0 : 1);
    assert.equal(f.db.prepare(`SELECT count(*) n FROM context_records r, json_each(r.content_json,'$.snapshots') entry
      WHERE r.source='hyperliquid:testnet:fill_conflict' AND entry.value->>'$.observation.fact.native_status'='triggered'`).get()?.n,
    conflict ? 1 : 0);
  });
}

for (const offset of [-1, 0]) {
  test(`Testnet checks a protection fill at original trigger status time ${offset}ms after restart`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at + 20;
    const opts = { identity: child, oid: 43, native: { orderType: "Take Profit Limit" } };
    const parent = f.order_for_tests("filled", "0", at - 10);
    assert.equal(f.place.run([parent, f.order_for_tests("open", "1", at - 10, opts)], [f.fill_for_tests(at - 10, "1")]).state, "succeeded");
    assert.equal(f.place.run([f.order_for_tests("triggered", "1", at, opts)], null).orders[1]?.status, "unknown");
    await f.restart_for_tests();
    const fill = { ...f.fill_for_tests(at + offset, "1", "120", 2), oid: 43, side: "A" };
    const summary = f.place.run([], [fill]);
    assert.equal(summary.state, offset < 0 ? "conflict" : "succeeded");
    assert.equal(summary.history_complete, false);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, offset < 0 ? 1 : 2);
    assert.deepEqual(f.place.notices_for_tests(), offset < 0 ? ["fill", "manual_review"] : ["fill", "fill"]);
    if (offset === 0) {
      await f.restart_for_tests();
      const filled = f.order_for_tests("filled", "0", at, { identity: child, oid: 43, native: triggered_limit_for_tests(at) });
      assert.equal(f.place.run([filled]).history_complete, true);
      assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill"]);
    }
  });
}

for (const sequence of ["filled before trigger", "two trigger times"] as const) {
  test(`Testnet keeps the latest original trigger bound after ${sequence} and restart`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at + 20;
    const original = { identity: child, oid: 43, native: { orderType: "Take Profit Limit" } };
    const parent_fill = f.fill_for_tests(at - 15, "1");
    f.place.run([f.order_for_tests("filled", "0", at - 15)], [parent_fill]);
    const filled_first = sequence === "filled before trigger";
    f.place.run([filled_first ? f.order_for_tests("filled", "0", at + 10, original)
      : f.order_for_tests("triggered", "1", at - 10, original)], null);
    const saved_order = () => f.db.prepare("SELECT * FROM orders WHERE exchange_order_id='43'").get();
    const before_trigger = saved_order();
    const trigger = f.order_for_tests("triggered", "1", at, original);
    f.place.run([trigger], null);
    if (filled_first) assert.deepEqual(saved_order(), before_trigger);
    const saved = saved_order();
    await f.restart_for_tests();
    const fill_at = filled_first ? at - 1 : at - 5;
    const fill = { ...f.fill_for_tests(fill_at, "1", "120", 2), oid: 43, side: "A" };
    const result = f.place.run([], [fill]);
    assert.equal(result.state, "conflict");
    assert.equal(result.history_complete, false);
    assert.deepEqual(saved_order(), saved);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "manual_review"]);
  });
}

test("Testnet archives an early child fill when its open zero-fill parent is later rejected", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 20;
  const filled = f.order_for_tests("filled", "0", at, { identity: child, oid: 43, native: triggered_limit_for_tests(at) });
  const fill = { ...f.fill_for_tests(at, "1", "120", 2), oid: 43, side: "A" };
  const initial = f.place.run([f.order_for_tests("open", "1", at - 10), filled], [fill]);
  assert.deepEqual(initial.orders[1], { status: "filled", verified_fill_quantity: "0" });
  assert.equal(initial.history_complete, false);
  assert.deepEqual(f.place.notices_for_tests(), []);
  await f.restart_for_tests();
  const rejected = f.place.run([f.order_for_tests("rejected", "1", at + 10)], null);
  assert.equal(rejected.state, "conflict");
  assert.equal(rejected.history_complete, false);
  assert.equal(f.order()?.status, "open");
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.equal(f.db.prepare(`SELECT content_json->>'$.fills[0].fact.executed_at' at FROM context_records
    WHERE source='hyperliquid:testnet:fill_conflict'`).get()?.at, at);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
});

test("Testnet retains attributed child executions past the pending buffer limit", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true, age_ms: day_ms + 5000 });
  const at = f.sent_at + 20;
  const child_fill = (time: number, tid: number) => ({ ...f.fill_for_tests(time, "0.0004", "120", tid), oid: 43, side: "A" });
  const original = f.order_for_tests("open", "1", at, { identity: child, oid: 43 });
  f.place.run([f.order_for_tests("open", "1", at), original], Array.from({ length: 1999 }, (_, tid) => child_fill(at, tid)));
  f.place.run([], [child_fill(at + day_ms, 1999), child_fill(at + day_ms, 2000)]);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(f.place.notices_for_tests(), []);
  await f.restart_for_tests();
  const rejected = f.place.run([f.order_for_tests("rejected", "1", at + day_ms + 1)], null);
  assert.equal(rejected.state, "conflict");
  assert.equal(f.db.prepare(`SELECT json_array_length(content_json,'$.fills') n FROM context_records
    WHERE source='hyperliquid:testnet:fill_conflict'`).get()?.n, 2001);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
});

test("Testnet waits for enough parent executions by each child execution time across restart", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 20;
  const parent = f.order_for_tests("filled", "0", at + 10);
  const filled = f.order_for_tests("filled", "0", at + 1, { identity: child, oid: 43, native: triggered_limit_for_tests(at) });
  const child_fills = ["0.25", "0.75"].map((quantity, index) => ({
    ...f.fill_for_tests(at + index, quantity, "120", 3 + index), oid: 43, side: "A",
  }));
  const late_parent = f.fill_for_tests(at + 10, "0.5", "100", 2);
  const early_parent = f.fill_for_tests(at, "0.25");
  const initial = f.place.run([parent, filled], [late_parent, ...child_fills]);
  assert.deepEqual(initial.orders.map(order => order.verified_fill_quantity), ["0.5", "0"]);
  await f.restart_for_tests();
  const partial = f.place.run([], [early_parent]);
  assert.deepEqual(partial.orders.map(order => order.verified_fill_quantity), ["0.75", "0.25"]);
  assert.equal(partial.history_complete, false);
  await f.restart_for_tests();
  const still_pending = f.place.run([], [f.fill_for_tests(at, "0.25", "100", 5)]);
  assert.deepEqual(still_pending.orders.map(order => order.verified_fill_quantity), ["1", "0.25"]);
  assert.equal(still_pending.history_complete, false);
  assert.equal(f.place.job(), "queued");
  assert.equal(f.db.prepare(`SELECT error_json->>'$.pending_fills[0].fact.quantity' quantity FROM jobs
    WHERE kind='reconcile_order'`).get()?.quantity, "0.75");
  assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "fill", "fill"]);
});

for (const role of ["take_profit", "stop_loss"] as const) {
  for (const scenario of ["earlier parent", "same millisecond", "later parent"] as const) {
    test(`Testnet keeps saved ${role} fills ahead of candidates with ${scenario} evidence`, async t => {
      const f = await create_fixture_for_tests(t, { grouped: "both" });
      const t0 = f.sent_at + 10;
      const t1 = t0 + 10;
      const t2 = scenario === "same millisecond" ? t1 : t1 + 10;
      const is_tp = role === "take_profit";
      const oid = is_tp ? 43 : 44;
      const identity = is_tp ? child : stop_loss;
      const index = is_tp ? 1 : 2;
      const parent_quantity = scenario === "same millisecond" ? "0.8" : "0.6";
      const parent_remainder = scenario === "same millisecond" ? "0.2" : "0.4";
      const parent = f.order_for_tests("open", parent_remainder, t0);
      const filled = f.order_for_tests("filled", "0", t2 + 1, { identity, oid,
        native: triggered_limit_for_tests(t1, is_tp ? "Take Profit Limit" : "Stop Limit") });
      const sibling = f.order_for_tests("siblingFilledCanceled", "0", t2 + 1,
        { identity: is_tp ? stop_loss : child, oid: is_tp ? 44 : 43 });
      const saved = { ...f.fill_for_tests(t2, "0.6", identity.price, 2), oid, side: "A" };
      const candidates = (scenario === "same millisecond" ? ["0.2", "0.2"] : ["0.4"]).map((quantity, index) =>
        ({ ...f.fill_for_tests(t1, quantity, identity.price, 3 + index), oid, side: "A" }));
      const ledger = () => f.db.prepare(`SELECT f.id,f.quantity,f.executed_at FROM fills f JOIN orders o ON o.id=f.order_id
        WHERE o.exchange_order_id=? ORDER BY f.executed_at,f.quantity,f.id`).all(String(oid));
      const pending = () => f.db.prepare(`SELECT entry.value->>'$.fact.quantity' quantity FROM jobs j,
        json_each(j.error_json,'$.pending_fills') entry WHERE j.kind='reconcile_order' ORDER BY entry.key`).all().map(row => row.quantity);
      const initial = f.place.run([parent, filled, sibling], [f.fill_for_tests(t0, parent_quantity), saved]);
      assert.deepEqual(initial.orders[index], { status: "filled", verified_fill_quantity: "0.6" });
      const saved_rows = ledger();
      assert.deepEqual(saved_rows.map(row => [row.quantity, row.executed_at]), [["0.6", t2]]);

      await f.restart_for_tests();
      const deferred = f.place.run([], candidates);
      assert.deepEqual({ summary: deferred, ledger: ledger(), pending: pending(), notices: f.place.notices_for_tests() },
        { summary: initial, ledger: saved_rows, pending: candidates.map(fill => fill.sz), notices: ["fill", "fill"] });
      await f.restart_for_tests();
      assert.deepEqual(f.place.run([], [saved, ...candidates]), initial);
      assert.deepEqual(ledger(), saved_rows);
      assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill"]);

      const later = scenario === "later parent";
      const parent_fill = f.fill_for_tests(later ? t2 + 1 : t1, parent_remainder, "100", 5);
      const reconciled = f.place.run([f.order_for_tests("filled", "0", t2 + 1)], [parent_fill]);
      assert.deepEqual(reconciled.orders[0], { status: "filled", verified_fill_quantity: "1" });
      assert.deepEqual(reconciled.orders[index], { status: "filled", verified_fill_quantity: later ? "0.6" : "1" });
      assert.equal(reconciled.protection, "unknown");
      assert.equal(reconciled.history_complete, false);
      assert.equal(f.place.job(), "queued");
      assert.deepEqual(pending(), later ? candidates.map(fill => fill.sz) : []);
      const reconciled_rows = ledger();
      assert.ok(reconciled_rows.some(row => row.id === saved_rows[0]?.id));
      assert.equal(reconciled_rows.length, later ? 1 : 1 + candidates.length);
      const notices = Array<string>(later ? 3 : 3 + candidates.length).fill("fill");
      assert.deepEqual(f.place.notices_for_tests(), notices);
      await f.restart_for_tests();
      assert.deepEqual(f.place.run([], [parent_fill, saved, ...candidates]), reconciled);
      assert.deepEqual(ledger(), reconciled_rows);
      assert.deepEqual(f.place.notices_for_tests(), notices);
    });
  }
}

for (const over_quantity of [false, true]) {
  test(`Testnet keeps legacy ${over_quantity ? "over-quantity" : "timing-unsupported"} child executions visible`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: over_quantity ? "both" : true });
    const t0 = f.sent_at + 10;
    const t1 = t0 + 10;
    const t2 = t1 + 10;
    const t3 = t2 + 10;
    const parent = f.order_for_tests("filled", "0", t3);
    const filled = f.order_for_tests("filled", "0", t2, { identity: child, oid: 43, native: triggered_limit_for_tests(t1) });
    const saved = { ...f.fill_for_tests(t2, "0.6", "120", 2), oid: 43, side: "A" };
    const legacy = over_quantity ? { ...f.fill_for_tests(t1, "0.5", "80", 3), oid: 44, side: "A" }
      : { ...f.fill_for_tests(t1, "0.4", "120", 3), oid: 43, side: "A" };
    const sibling = f.order_for_tests("siblingFilledCanceled", "0", t2, { identity: stop_loss, oid: 44 });
    const partial = f.order_for_tests("open", "0.4", t2, { identity: child, oid: 43 });
    const orders = over_quantity ? [parent, partial, sibling] : [parent, filled];
    assert.equal(f.place.run(orders, [f.fill_for_tests(t0, "0.6"), saved]).orders[1]?.verified_fill_quantity, "0.6");

    // An older reconciler could already have booked the earlier child fill and its notice.
    const observation = parse_exchange_observation(f.scope, { scope: f.scope, market: "BTC", source: "rest_fills",
      aggregate_by_time: false, observed_at_ms: t3, text: JSON.stringify([legacy]) });
    assert.equal(observation.kind, "fills");
    const [fact] = observation.fills;
    assert.ok(fact);
    const order = z.object({ id: z.uuid(), attempt_ref: z.uuid(), binding_ref: z.uuid() }).parse(f.db.prepare(`SELECT o.id,
      a.id attempt_ref,a.binding_id binding_ref FROM orders o JOIN order_attempts a ON a.id=o.attempt_id WHERE o.exchange_order_id=?`)
      .get(fact.exchange_order_id));
    run_transaction(f.db, "write", 1, undefined, () => {
      const scope = { ...order, account_ref: f.access.account_ref, session_ref: f.session_ref };
      const ref = record_testnet_evidence(f.db, scope, "observation", "rest_fills", fact, t3);
      f.db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,attribution_source,
        price,quantity,fee,fee_asset,observation_id,executed_at,recorded_at) VALUES (?,?,'perp',?,?,?,'submission',?,?,?,?,?,?,?)`)
        .run(randomUUID(), scope.account_ref, fact.exchange_fill_id, order.id, scope.session_ref,
          fact.price, fact.quantity, fact.fee, fact.fee_asset, ref, fact.executed_at, t3);
    });
    const ledger = () => f.db.prepare(`SELECT f.* FROM fills f JOIN orders o ON o.id=f.order_id
      WHERE o.exchange_order_id IN ('43','44') ORDER BY f.executed_at`).all();
    const saved_rows = ledger();
    assert.deepEqual(saved_rows.map(row => row.quantity), [over_quantity ? "0.5" : "0.4", "0.6"]);
    const later_parent = f.fill_for_tests(t3, "0.4", "100", 4);
    const expected = { state: over_quantity ? "conflict" : "succeeded", protection: "unknown", history_complete: false, orders: [
      { status: "filled", verified_fill_quantity: over_quantity ? "0.6" : "1" },
      { status: over_quantity ? "partially_filled" : "filled", verified_fill_quantity: over_quantity ? "0.6" : "1" },
      ...(over_quantity ? [{ status: "cancelled", verified_fill_quantity: "0.5" }] : []),
    ] };
    const notices = ["fill", "fill", over_quantity ? "manual_review" : "fill"];
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([], over_quantity ? [] : [later_parent]), expected);
    assert.equal(f.place.job(), "queued");
    assert.deepEqual(ledger(), saved_rows);
    assert.deepEqual(f.place.notices_for_tests(), notices);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([], [later_parent, saved, legacy]), expected);
    assert.deepEqual(ledger(), saved_rows);
    assert.deepEqual(f.place.notices_for_tests(), notices);
    if (over_quantity) {
      assert.deepEqual(f.db.prepare(`SELECT content_json->>'$.quantity_conflict.child_quantity' quantity
        FROM context_records WHERE source='hyperliquid:testnet:fill_conflict' AND quantity IS NOT NULL`).all().map(row => row.quantity), ["1.1"]);
      assert.equal(f.db.prepare(`SELECT json_type(p.execution_json, '$.protection_coverage') coverage
        FROM proposal_items p JOIN order_attempts a ON a.item_id=p.id WHERE a.id=?`).get(f.place.attempt_ref)?.coverage, null);
    }
  });
}

for (const first of ["take_profit", "stop_loss", "same millisecond"] as const) {
  test(`Testnet shares parent executions across protection legs with ${first} first`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both", quantity: "1.5" });
    const t0 = f.sent_at + 10;
    const t1 = t0 + 10;
    const t2 = t1 + 10;
    const tp = { ...f.fill_for_tests(first === "stop_loss" ? t2 : t1, "0.6", "120", 2), oid: 43, side: "A" };
    const sl = { ...f.fill_for_tests(first === "take_profit" ? t2 : t1, "0.6", "80", 3), oid: 44, side: "A" };
    const parent = f.order_for_tests("open", "0.75", t0);
    const tp_open = f.order_for_tests("open", "1.5", t0, { identity: f.take_profit, oid: 43 });
    const sl_open = f.order_for_tests("open", "1.5", t0, { identity: f.stop, oid: 44 });
    const first_parent = f.fill_for_tests(t0, "0.75");
    const ledger = () => f.db.prepare(`SELECT o.exchange_order_id oid,f.quantity FROM fills f JOIN orders o ON o.id=f.order_id
      ORDER BY oid`).all().map(row => [row.oid, row.quantity]);
    const pending = () => f.db.prepare(`SELECT entry.value->>'$.fact.exchange_order_id' oid FROM jobs j,
      json_each(j.error_json,'$.pending_fills') entry WHERE j.kind='reconcile_order' ORDER BY oid`).all().map(row => row.oid);
    const expected = { quantity: ["0.75", first === "take_profit" ? "0.6" : "0", first === "stop_loss" ? "0.6" : "0"],
      ledger: [["42", "0.75"], ...(first === "same millisecond" ? [] : [[first === "take_profit" ? "43" : "44", "0.6"]])],
      pending: first === "same millisecond" ? ["43", "44"] : [first === "take_profit" ? "44" : "43"],
      notices: first === "same millisecond" ? ["fill"] : ["fill", "fill"] };
    const initial = f.place.run([parent, tp_open, sl_open], [sl, first_parent, tp]);
    assert.deepEqual({ quantity: initial.orders.map(order => order.verified_fill_quantity), ledger: ledger(), pending: pending(),
      notices: f.place.notices_for_tests() }, expected);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([], [tp, sl]), initial);
    assert.deepEqual(f.place.notices_for_tests(), expected.notices);
    const rest = f.fill_for_tests(t1, "0.75", "100", 4);
    const reconciled = f.place.run([f.order_for_tests("filled", "0", t2)], [rest]);
    assert.deepEqual(reconciled.orders.map(order => order.verified_fill_quantity), ["1.5", "0.6", "0.6"]);
    assert.equal(reconciled.protection, "unknown");
    assert.equal(reconciled.history_complete, false);
    assert.deepEqual(pending(), []);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([], [rest, sl, tp]), reconciled);
    assert.deepEqual(ledger(), [["42", "0.75"], ["42", "0.75"], ["43", "0.6"], ["44", "0.6"]]);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "fill", "fill"]);
  });
}

for (const scenario of ["across legs", "older snapshot", "one leg", "parent submission limit"] as const) {
  test(`Testnet freezes protection quantity proved by later executions and ${scenario}`, async t => {
    const single = scenario === "one leg";
    const f = await create_fixture_for_tests(t, { grouped: single ? true : "both" });
    const t0 = f.sent_at + 10;
    const t1 = t0 + 10;
    const t2 = t1 + 10;
    const t3 = t2 + 10;
    const tp = { identity: f.take_profit, oid: 43 };
    const sl = { identity: f.stop, oid: 44 };
    const parent = f.order_for_tests("filled", "0", t0);
    const snapshot = f.order_for_tests("open", single ? "0.2" : "0.4", t1, tp);
    const parent_missing = scenario === "parent submission limit";
    const initial = f.place.run(parent_missing ? [snapshot] : [parent, snapshot], parent_missing ? [] : [f.fill_for_tests(t0, "1")]);
    assert.equal(initial.history_complete, false);
    const later_tp = { ...f.fill_for_tests(t2, "0.3", "120", 2), oid: 43, side: "A" };
    const later_sl = { ...f.fill_for_tests(t3, "0.2", "80", 3), oid: 44, side: "A" };
    if (scenario === "older snapshot") {
      const later = f.place.run([f.order_for_tests("open", "0.3", t2, tp)], [later_tp]);
      assert.equal(later.state, "succeeded");
      assert.equal(later.history_complete, false);
      assert.equal(later.orders[1]?.verified_fill_quantity, "0.3");
    }
    const settled_notices = f.place.notices_for_tests();
    const saved = () => f.db.prepare("SELECT * FROM fills ORDER BY rowid").all();
    const before = saved();
    await f.restart_for_tests();

    const result = f.place.run(single ? [] : [f.order_for_tests("open", "1", t0, sl)], single ? [later_tp] : [later_tp, later_sl]);
    assert.equal(result.state, "conflict");
    assert.equal(result.history_complete, false);
    assert.equal(f.place.job(), "queued");
    assert.deepEqual(saved(), before);
    assert.deepEqual(f.place.notices_for_tests(), [...settled_notices, "manual_review"]);
    assert.equal(f.db.prepare(`SELECT content_json->>'$.quantity_conflict.child_quantity' quantity FROM context_records
      WHERE source='hyperliquid:testnet:fill_conflict'`).get()?.quantity, "1.1");
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([]), result);
    assert.deepEqual(f.place.notices_for_tests(), [...settled_notices, "manual_review"]);
  });
}

test("Testnet archives a protection leg's own quantity conflict without a new execution", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true, quantity: "1.5", take_profit_quantity: "1" });
  const t0 = f.sent_at + 10;
  const t1 = t0 + 10;
  const t2 = t1 + 10;
  const tp = { identity: f.take_profit, oid: 43 };
  const initial = f.place.run([f.order_for_tests("filled", "0", t0), f.order_for_tests("open", "1", t0, tp)],
    [f.fill_for_tests(t0, "1.5"), { ...f.fill_for_tests(t2, "0.3", "120", 2), oid: 43, side: "A" }]);
  assert.equal(initial.orders[1]?.verified_fill_quantity, "0.3");
  await f.restart_for_tests();
  const result = f.place.run([f.order_for_tests("open", "0.2", t1, tp)]);
  assert.equal(result.state, "conflict");
  assert.deepEqual(result.orders, initial.orders);
  assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "manual_review"]);
  assert.deepEqual({ ...f.db.prepare(`SELECT content_json->>'$.quantity_conflict.child_limit' limit_quantity,
    content_json->>'$.quantity_conflict.child_quantity' quantity FROM context_records
    WHERE source='hyperliquid:testnet:fill_conflict'`).get() }, { limit_quantity: "1", quantity: "1.1" });
});

for (const parent_offset of [0, 1]) {
  test(`Testnet checks parent quantity against an older snapshot with a fill ${parent_offset}ms later`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at + 10;
    const tp = { identity: f.take_profit, oid: 43 };
    const initial = f.place.run([f.order_for_tests("open", "0.6", at)]);
    assert.equal(initial.history_complete, false);
    await f.restart_for_tests();

    const parent_fill = f.fill_for_tests(at + parent_offset, "1");
    const child_fill = { ...f.fill_for_tests(at + 20, "1", "120", 2), oid: 43, side: "A" };
    const orders = [f.order_for_tests("filled", "0", at + 10), f.order_for_tests("filled", "0", at + 20, tp)];
    const result = f.place.run(orders, [parent_fill, child_fill, parent_fill]);
    if (parent_offset === 0) {
      assert.deepEqual(result, { state: "succeeded", protection: "unknown", history_complete: true, orders: [
        { status: "filled", verified_fill_quantity: "1" }, { status: "filled", verified_fill_quantity: "1" },
      ] });
      assert.equal(f.place.job(), "succeeded");
      assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 2);
      assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill"]);
    } else {
      assert.deepEqual(result, { ...initial, state: "conflict" });
      assert.equal(f.place.job(), "queued");
      assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
      assert.deepEqual({ ...f.db.prepare(`SELECT content_json->>'$.quantity_conflict.parent_limit' cap,
        content_json->>'$.quantity_conflict.parent_quantity' qty FROM context_records WHERE source='hyperliquid:testnet:fill_conflict'`).get() },
      { cap: "1", qty: "1.4" });
      await f.restart_for_tests();
      assert.deepEqual(f.place.run(orders, [parent_fill, child_fill]), result);
      assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
    }
  });
}

test("Testnet counts same-millisecond fills within a cumulative protection snapshot", async t => {
  const f = await create_fixture_for_tests(t, { grouped: "both" });
  const t0 = f.sent_at + 10;
  const t1 = t0 + 10;
  const t2 = t1 + 10;
  const tp = { identity: f.take_profit, oid: 43 };
  const sl = { identity: f.stop, oid: 44 };
  const summary = f.place.run([f.order_for_tests("filled", "0", t0), f.order_for_tests("open", "0.4", t1, tp),
    f.order_for_tests("open", "1", t0, sl)], [f.fill_for_tests(t0, "1"),
    { ...f.fill_for_tests(t1, "0.3", "120", 2), oid: 43, side: "A" },
    { ...f.fill_for_tests(t2, "0.2", "80", 3), oid: 44, side: "A" }]);
  assert.equal(summary.state, "succeeded");
  assert.equal(summary.history_complete, false);
  assert.deepEqual(summary.orders.map(order => order.verified_fill_quantity), ["1", "0.3", "0.2"]);
  assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "fill"]);
});

for (const rejected of [false, true]) {
  test(`Testnet holds a same-millisecond protection batch until the mapped leg is ${rejected ? "rejected" : "verified"}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const t0 = f.sent_at + 10;
    const t1 = t0 + 10;
    const t2 = t1 + 10;
    const tp = { identity: f.take_profit, oid: 43 };
    const sl = { identity: f.stop, oid: 44 };
    f.place.record_receipt_for_tests([build_report_for_tests(f.stop, "44")]);
    const tp_fill = { ...f.fill_for_tests(t1, "0.4", "120", 2), oid: 43, side: "A" };
    const sl_fill = { ...f.fill_for_tests(t1, "0.4", "80", 3), oid: 44, side: "A" };
    const other_fill = { ...tp_fill, time: t2, sz: "0.1", tid: 4 };
    const initial = f.place.run([f.order_for_tests("filled", "0", t0), f.order_for_tests("open", "1", t0, tp)],
      [f.fill_for_tests(t0, "1"), tp_fill, sl_fill, other_fill]);
    assert.deepEqual(initial.orders.map(order => order.verified_fill_quantity), ["1", "0.1", undefined]);
    assert.equal(initial.history_complete, false);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill"]);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([], null), initial);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill"]);

    const status = f.order_for_tests(rejected ? "rejected" : "open", "1", rejected ? t1 : t0, sl);
    const settled = f.place.run([status]);
    assert.equal(settled.state, rejected ? "conflict" : "succeeded");
    assert.deepEqual(settled.orders.map(order => order.verified_fill_quantity), rejected ? ["1", "0.1", undefined] : ["1", "0.5", "0.4"]);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([], [tp_fill, sl_fill, other_fill]), settled);
    assert.deepEqual(f.place.notices_for_tests(), rejected ? ["fill", "fill", "manual_review"] : ["fill", "fill", "fill", "fill"]);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, rejected ? 2 : 4);
  });
}

for (const side of ["buy", "sell"] as const) {
  test(`Testnet reserves an early pending batch while booking later ${side} protection fills`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both", side });
    const start = f.sent_at;
    const tp = { identity: f.take_profit, oid: 43 };
    const sl = { identity: f.stop, oid: 44 };
    f.place.record_receipt_for_tests([build_report_for_tests(f.stop, "44")]);
    const tp_early = { ...f.fill_for_tests(start + 20, "0.2", tp.identity.price, 2), oid: 43, side: side === "buy" ? "A" : "B" };
    const sl_early = { ...tp_early, oid: 44, px: sl.identity.price, tid: 3 };
    const tp_late = { ...tp_early, time: start + 40, sz: "0.1", tid: 5 };
    const tp_middle = { ...tp_early, time: start + 35, sz: "0.3", tid: 6 };
    const parent_early = f.fill_for_tests(start + 10, "0.25");
    const parent_late = f.fill_for_tests(start + 30, "0.5", "100", 4);
    const quantities = (summary: ReturnType<typeof f.place.run>) => summary.orders.map(order => order.verified_fill_quantity);
    const pending = () => f.db.prepare(`SELECT entry.value->>'$.fact.executed_at' time FROM jobs j,
      json_each(j.error_json,'$.pending_fills') entry ORDER BY time`).all().map(row => row.time);
    const initial = f.place.run([f.order_for_tests("open", "0.25", start + 30), f.order_for_tests("open", "1", start + 10, tp)],
      [parent_early, tp_early, sl_early, parent_late, tp_late]);
    assert.deepEqual(quantities(initial), ["0.75", "0.1", undefined]);
    assert.equal(initial.history_complete, false);
    assert.deepEqual(pending(), [start + 20, start + 20]);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "fill"]);

    await f.restart_for_tests();
    // At 35ms the 0.3 would fit with either reservation alone, but 0.4 + 0.3 + 0.1 exceeds 0.75 at 40ms.
    assert.deepEqual(f.place.run([], [tp_middle, tp_late]), initial);
    assert.deepEqual(pending(), [start + 20, start + 20, start + 35]);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "fill"]);
    const checked = f.place.run([f.order_for_tests("open", "1", start + 10, sl)]);
    assert.deepEqual(quantities(checked), ["0.75", "0.1", "0"]);
    const extra_parent = f.fill_for_tests(start + 20, "0.15", "100", 7);
    const settled = f.place.run([f.order_for_tests("open", "0.1", start + 40)], [extra_parent]);
    assert.deepEqual(quantities(settled), ["0.9", "0.6", "0.2"]);
    assert.equal(settled.history_complete, false);
    assert.deepEqual(pending(), []);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([], [parent_early, parent_late, extra_parent, tp_early, sl_early, tp_middle, tp_late]), settled);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 7);
    assert.deepEqual(f.place.notices_for_tests(), Array<string>(7).fill("fill"));
  });
}

for (const offset_ms of [-1, 0, 1]) {
  test(`Testnet evaluates rejection with a mapped but pending sibling fill at offset ${offset_ms} ms`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const at = f.sent_at + 20;
    f.place.record_receipt_for_tests([build_report_for_tests(f.stop, "44")]);
    const rejected = f.order_for_tests("rejected", "1", at, { identity: f.take_profit, oid: 43 });
    const sl_fill = { ...f.fill_for_tests(at + offset_ms, "0.4", "80", 2), oid: 44, side: "A" };
    const expected = offset_ms > 0 ? "insufficient" : "unknown";
    const initial = f.place.run([f.order_for_tests("filled", "0", at - 10), rejected], [f.fill_for_tests(at - 10, "1"), sl_fill]);
    assert.equal(initial.protection, expected);
    const notices = ["fill", offset_ms > 0 ? "protection_failed" : "order_update"];
    assert.deepEqual(f.place.notices_for_tests(), notices);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([], null), { ...initial, protection: "unknown" });
    assert.deepEqual(f.place.notices_for_tests(), notices);
    const settled = f.place.run([f.order_for_tests("open", "1", at - 10, { identity: f.stop, oid: 44 })]);
    assert.equal(settled.protection, "insufficient");
    assert.deepEqual(f.place.notices_for_tests(), offset_ms > 0
      ? ["fill", "protection_failed", "fill"] : ["fill", "order_update", "fill", "protection_failed"]);
  });
}

test("Testnet detects an original trigger arriving in the same millisecond as a saved rejection with a rejected parent", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 20;
  const original = { identity: child, oid: 43, native: { orderType: "Take Profit Limit" } };
  const reject = f.place.run([f.order_for_tests("rejected", "1", at), f.order_for_tests("rejected", "1", at, original)], null);
  assert.equal(reject.state, "failed");
  const saved = f.db.prepare("SELECT * FROM orders").all();
  await f.restart_for_tests();
  const result = f.place.run([f.order_for_tests("triggered", "1", at, original)]);
  assert.equal(result.state, "conflict");
  assert.equal(result.history_complete, false);
  assert.equal(f.place.job(), "queued");
  assert.deepEqual(f.db.prepare("SELECT * FROM orders").all(), saved);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
  await f.restart_for_tests();
  assert.equal(f.place.run([]).state, "conflict");
  assert.equal(f.db.prepare(`SELECT entry.value->>'$.observation.fact.exchange_updated_at' at
    FROM context_records r, json_each(r.content_json,'$.snapshots') entry WHERE r.source='hyperliquid:testnet:fill_conflict'`).get()?.at, at);
  assert.equal(f.db.prepare("SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:protection_original'").get()?.n, 0);
});

for (const evidence of ["activated shape", "original trigger", "execution"] as const) {
  test(`Testnet freezes a child's ${evidence} before its parent's creation`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at + 20;
    const original = { identity: child, oid: 43 };
    const activated = evidence === "activated shape"
      ? f.order_for_tests("filled", "0", at - 1, { ...original, native: triggered_limit_for_tests(at - 1) })
      : evidence === "original trigger" ? f.order_for_tests("triggered", "1", at - 1, original)
        : f.order_for_tests("filled", "0", at + 1, original);
    assert.equal(f.place.run([activated], null).state, "unknown");
    await f.restart_for_tests();
    const parent = f.order_for_tests("filled", "0", at, { native: { timestamp: at } });
    const early_fill = { ...f.fill_for_tests(at - 1, "1", "120", 2), oid: 43, side: "A" };
    const result = f.place.run([parent], [f.fill_for_tests(at, "1"), ...(evidence === "execution" ? [early_fill] : [])]);
    assert.equal(result.state, "conflict");
    assert.equal(result.history_complete, false);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
  });
}

for (const { remaining, offset, conflict } of [
  { remaining: "0.6", offset: -1, conflict: true },
  { remaining: "1", offset: -1, conflict: false },
  { remaining: "0.6", offset: 0, conflict: false },
  { remaining: "0", offset: -1, conflict: true },
]) {
  test(`Testnet checks an original protection snapshot (remaining ${remaining}, parent creation offset ${offset})`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at + 20;
    const original = f.order_for_tests(remaining === "0" ? "filled" : "open", remaining, at + offset,
      { identity: f.take_profit, oid: 43, native: { orderType: "Take Profit Limit" } });
    const initial = f.place.run([original], null);
    assert.equal(initial.state, "unknown");
    assert.equal(initial.orders[1]?.status, { "0": "filled", "0.6": "partially_filled", "1": "open" }[remaining]);
    const saved = f.db.prepare("SELECT * FROM orders").all();
    await f.restart_for_tests();
    const parent = f.order_for_tests("filled", "0", at, { native: { timestamp: at } });
    const result = f.place.run([parent], [f.fill_for_tests(at, "1")]);
    assert.equal(result.state, conflict ? "conflict" : "succeeded");
    assert.equal(result.history_complete, false);
    assert.equal(result.orders[1]?.verified_fill_quantity, "0");
    if (conflict) assert.deepEqual(f.db.prepare("SELECT * FROM orders").all(), saved);
    assert.deepEqual(f.place.notices_for_tests(), conflict ? ["manual_review"] : ["fill"]);
  });
}

for (const [name, change] of Object.entries({
  "wrong role type": { orderType: "Stop Limit" },
  "market order type": { orderType: "Take Profit Market" },
  "missing order type": { orderType: undefined },
  "non-string order type": { orderType: 1 },
  "missing trigger condition": { triggerCondition: undefined },
  "wrong trigger condition": { triggerCondition: true },
  "missing TIF": { tif: undefined },
  "wrong TIF": { tif: "Ioc" },
  "nested order": { children: [{ oid: 45 }] },
  "nonzero trigger price": { triggerPx: "120" },
  "position TP/SL": { isPositionTpsl: true },
  "missing reduce-only behavior": { reduceOnly: false },
  "changed limit": { limitPx: "121" },
  "changed quantity": { origSz: "2" },
  "changed side": { side: "B" },
})) {
  test(`Testnet rejects a triggered protection snapshot with ${name}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at + 20;
    const parent = f.order_for_tests("filled", "0", at - 10);
    const original = f.order_for_tests("open", "1", at - 10, { identity: child, oid: 43 });
    f.place.run([parent, original], [f.fill_for_tests(at - 10, "1")]);
    const opts = { identity: child, oid: 43 };
    const native = triggered_limit_for_tests(at);
    const invalid = f.order_for_tests("filled", "0", at, { ...opts, native: { ...native, ...change } });
    const fill = { ...f.fill_for_tests(at, "1", "120", 2), oid: 43, side: "A" };
    assert.equal(f.place.run([invalid], [fill]).state, "conflict");
    await f.restart_for_tests();
    const valid = f.order_for_tests("filled", "0", at, { ...opts, native });
    assert.equal(f.place.run([valid], [fill]).state, "conflict");
    assert.equal(f.db.prepare("SELECT status FROM orders WHERE exchange_order_id='43'").get()?.status, "open");
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "manual_review"]);
  });
}

for (const scenario of ["matching receipt", "later typed status", "different typed creation time", "earlier typed status",
  "wrong typed price", "fill after untyped terminal", "sibling receipt", "parent receipt", "different group", "different account receipt",
  "registration only", "unresolved receipt", "activation before dispatch"] as const) {
  test(`Testnet gates an untyped converted protection on the sent cancel: ${scenario}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const original_at = f.sent_at + 10;
    const at = f.cancel_at + (scenario === "activation before dispatch" ? -1 : 30);
    const target = { identity: f.take_profit, oid: 43 };
    const sibling = { identity: f.stop, oid: 44 };
    const parent = f.order_for_tests("filled", "0", original_at);
    const original = f.order_for_tests("open", "1", original_at, target);
    f.place.run([parent, original, f.order_for_tests("open", "1", original_at, sibling)], [f.fill_for_tests(original_at, "1")]);
    const cancel_target = scenario === "sibling receipt" ? sibling
      : scenario === "parent receipt" ? { identity: f.parent, oid: 42 } : target;
    const reply = scenario === "registration only" ? undefined : scenario === "unresolved receipt" ? "unresolved" : "acknowledged";
    const cancel = f.cancel_protection_for_tests(cancel_target.identity, cancel_target.oid, original_at, reply,
      scenario === "different group" ? randomUUID() : f.place.attempt_ref);
    if (scenario === "different account receipt") {
      const other_account = randomUUID();
      f.db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,
        capabilities_json,read_authorization_json,schema_version,created_at)
        SELECT ?,exchange,network,?,credential_config_ref,capabilities_json,read_authorization_json,schema_version,created_at
        FROM accounts WHERE id=?`).run(other_account, `0x${"ab".repeat(20)}`, f.access.account_ref);
      const receipt_ref = randomUUID();
      f.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
        observed_at,schema_version,created_at)
        SELECT ?,kind,session_id,?,scope_json,source,revision,content_json,observed_at,schema_version,created_at
        FROM context_records WHERE id=(SELECT receipt_record_id FROM order_attempts WHERE id=?)`)
        .run(receipt_ref, other_account, cancel.attempt_ref);
      f.db.prepare("UPDATE order_attempts SET receipt_record_id=?,revision=revision+1 WHERE id=?").run(receipt_ref, cancel.attempt_ref);
    }
    const native = triggered_limit_for_tests(at);
    const untyped_at = scenario === "earlier typed status" ? at + 1 : at;
    const untyped = f.order_for_tests("filled", "0", untyped_at, { ...target, native: { ...native, orderType: undefined } });
    const typed_at = scenario === "earlier typed status" || scenario === "matching receipt" ? at : at + 1;
    const typed = f.order_for_tests("filled", "0", typed_at, { ...target, native: {
      ...native, ...(scenario === "different typed creation time" && { timestamp: at + 1 }),
      ...(scenario === "wrong typed price" && { limitPx: "119" }),
    } });
    const late_fill = scenario === "fill after untyped terminal";
    const fill = { ...f.fill_for_tests(at + Number(late_fill), "1", "120", 2), oid: target.oid, side: "A" };
    const can_supplement = scenario === "matching receipt" || scenario === "later typed status" || late_fill;
    const matching = can_supplement || scenario === "different typed creation time" || scenario === "earlier typed status"
      || scenario === "wrong typed price";
    const can_record_fill = can_supplement && !late_fill;
    const pending = () => f.db.prepare("SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:protection_type_pending'").get()?.n;
    if (matching) assert.equal(cancel.run([untyped]).state, "unknown");
    if (scenario === "registration only" || scenario === "unresolved receipt") assert.equal(cancel.run([untyped]).state, "conflict");
    const result = f.place.run([untyped], [fill]);
    assert.equal(result.state, matching ? "succeeded" : "conflict");
    assert.equal(result.history_complete, false);
    assert.equal(pending(), matching ? 1 : 0);
    assert.equal(f.db.prepare("SELECT status FROM orders WHERE exchange_order_id='43'").get()?.status, "open");
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
    await f.restart_for_tests();
    if (matching) assert.equal(cancel.run([typed]).state, can_record_fill ? "failed" : "conflict");
    assert.equal(f.place.run([typed], [fill]).state, can_record_fill ? "succeeded" : "conflict");
    assert.equal(f.db.prepare("SELECT status FROM orders WHERE exchange_order_id='43'").get()?.status, can_record_fill ? "filled" : "open");
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, can_record_fill ? 2 : 1);
    assert.deepEqual(f.place.notices_for_tests(), can_record_fill ? ["fill", "fill"] : ["fill", "manual_review"]);
    if (can_record_fill) {
      assert.equal(f.place.run([untyped], [fill]).state, "succeeded");
      assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill"]);
    }
  });
}

for (const scenario of ["second timestamp", "newer original", "different original timestamp", "terminal original", "late pre-trigger fill"] as const) {
  test(`Testnet rejects ${scenario} after restarting with a triggered protection`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const at = f.sent_at + 20;
    const opts = { identity: child, oid: 43 };
    const parent = f.order_for_tests("filled", "0", at - 10);
    const original = f.order_for_tests("open", "1", at - 10, opts);
    const activated = f.order_for_tests("triggered", "1", at, { ...opts, native: triggered_limit_for_tests(at) });
    const parent_fill = f.fill_for_tests(at - 10, "1");
    f.place.run([parent, original], [parent_fill]);
    f.place.run([activated], null);
    await f.restart_for_tests();

    const child_fill = { ...f.fill_for_tests(at, "1", "120", 2), oid: 43, side: "A" };
    const filled = f.order_for_tests("filled", "0", at, { ...opts, native: triggered_limit_for_tests(at) });
    const invalid = {
      "second timestamp": f.order_for_tests("filled", "0", at + 1, { ...opts, native: triggered_limit_for_tests(at + 1) }),
      "newer original": f.order_for_tests("open", "1", at + 1, opts),
      "different original timestamp": f.order_for_tests("open", "1", at - 1, { ...opts, native: { timestamp: f.sent_at + 1 } }),
      "terminal original": f.order_for_tests("siblingFilledCanceled", "0", at - 1, opts),
      "late pre-trigger fill": filled,
    }[scenario];
    const evidence = scenario === "late pre-trigger fill" ? [{ ...child_fill, time: at - 1 }] : [];
    assert.equal(f.place.run([invalid], evidence).state, "conflict");
    assert.equal(f.db.prepare("SELECT status FROM orders WHERE exchange_order_id='43'").get()?.status, "unknown");
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "manual_review"]);
  });
}

for (const scenario of ["terminal before activation", "activation before original snapshot", "OID reassignment",
  "converted open with unsupported TIF", "previously recorded pre-trigger fill", "parent timestamp", "cancel timestamp"] as const) {
  test(`Testnet rejects ${scenario} at the protection transition`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const at = f.sent_at + 20;
    const opts = { identity: child, oid: 43 };
    const original = f.order_for_tests(scenario === "terminal before activation" ? "siblingFilledCanceled" : "open", "1", at - 1, opts);
    const parent = f.order_for_tests("open", "0.7", f.sent_at + 10);
    const parent_fill = f.fill_for_tests(f.sent_at + 10, "0.3");
    const prior_fills = scenario === "previously recorded pre-trigger fill"
      ? [parent_fill, { ...f.fill_for_tests(at - 1, "0.25", "120", 2), oid: 43, side: "A" }] : [parent_fill];
    assert.equal(f.place.run([parent, original], prior_fills).state, "succeeded");
    const activated_at = scenario === "activation before original snapshot" ? at - 2 : at;
    const native = triggered_limit_for_tests(activated_at);
    const invalid = scenario === "converted open with unsupported TIF"
      ? f.order_for_tests("open", "1", at, { ...opts, native: { ...native, tif: "Ioc" } })
      : f.order_for_tests("filled", "0", at, { ...opts, oid: scenario === "OID reassignment" ? 45 : 43, native });
    if (scenario === "cancel timestamp") {
      const cancel = f.cancel_for_tests();
      assert.equal(cancel.run([f.order_for_tests("canceled", "0", f.cancel_at + 1, { native: { timestamp: at } })]).state, "conflict");
    } else if (scenario === "parent timestamp") {
      assert.equal(f.place.run([f.order_for_tests("filled", "0", at, { native: { timestamp: at } })]).state, "conflict");
    } else {
      assert.equal(f.place.run([invalid]).state, "conflict");
    }
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, prior_fills.length);
  });
}

for (const profit_quantity of ["1", "0.9", "0.8"] as const) {
  test(`Testnet reconciles a late sibling fill with ${profit_quantity} already booked on take profit`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const at = f.sent_at + 20;
    const canceled = f.order_for_tests("siblingFilledCanceled", "0", at, { identity: stop_loss, oid: 44, native: { orderType: "Stop Limit" } });
    const profit = profit_quantity === "0.9"
      ? f.order_for_tests("triggered", "0.1", at, { identity: child, oid: 43, native: triggered_limit_for_tests(at) })
      : f.order_for_tests("filled", "0", at, { identity: child, oid: 43, native: triggered_limit_for_tests(at) });
    const parent_fill = f.fill_for_tests(at - 10, "1");
    const profit_fill = { ...f.fill_for_tests(at, profit_quantity, "120", 2), oid: 43, side: "A" };
    const initial = f.place.run([f.order_for_tests("filled", "0", at - 10), profit, canceled], [parent_fill, profit_fill]);
    await f.restart_for_tests();
    const sibling_fill = { ...f.fill_for_tests(at, "0.1", "80", 3), oid: 44, side: "A" };
    const summary = f.place.run([canceled], [sibling_fill]);
    const supported = profit_quantity === "0.9";
    assert.equal(summary.state, supported ? "succeeded" : "conflict");
    assert.deepEqual(summary.orders[1], initial.orders[1]);
    assert.deepEqual(summary.orders[2], { status: "cancelled", verified_fill_quantity: supported ? "0.1" : "0" });
    assert.equal(summary.history_complete, false);
    assert.equal(summary.protection, "unknown");
    assert.equal(f.place.state()?.reconciliation_outcome, "succeeded");
    const archived = () => f.db.prepare(`SELECT entry.value->>'$.fact.quantity' quantity FROM context_records r,
      json_each(r.content_json,'$.fills') entry WHERE r.source='hyperliquid:testnet:fill_conflict'`).all().map(row => row.quantity);
    assert.deepEqual(archived(), supported ? [] : ["0.1"]);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([canceled], [sibling_fill]), summary);
    assert.deepEqual(archived(), supported ? [] : ["0.1"]);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, supported ? 3 : 2);
    assert.deepEqual(f.place.notices_for_tests(), supported ? ["fill", "fill", "fill"] : ["fill", "fill", "manual_review"]);
  });
}

test("Testnet checks a fill from an earlier page against a late rejection after restart", async t => {
  const f = await create_fixture_for_tests(t, { age_ms: day_ms + 5000 });
  const at = f.sent_at + 10;
  assert.equal(f.place.run([], [f.fill_for_tests(at, "0.25")]).state, "unknown");
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.equal(f.db.prepare(`SELECT error_json->>'$.history.start_ms' start FROM jobs WHERE kind='reconcile_order'`).get()?.start,
    f.sent_at - 2000 + day_ms);
  await f.restart_for_tests();
  const summary = f.place.run([f.order_for_tests("rejected", "1", at + day_ms)]);
  assert.deepEqual({ state: summary.state, history_complete: summary.history_complete, job: f.place.job(),
    fills: f.db.prepare("SELECT count(*) n FROM fills").get()?.n, notices: f.place.notices_for_tests() },
  { state: "conflict", history_complete: false, job: "queued", fills: 0, notices: ["manual_review"] });
  assert.deepEqual({ ...f.db.prepare(`SELECT content_json->>'$.fills[0].fact.exchange_order_id' oid,
    content_json->>'$.fills[0].fact.quantity' quantity FROM context_records WHERE source='hyperliquid:testnet:fill_conflict'`).get() },
  { oid: "42", quantity: "0.25" });
  assert.equal(f.place.run([]).state, "conflict");
  assert.deepEqual(f.db.prepare(`SELECT content_json->>'reason' reason FROM context_records
    WHERE source='hyperliquid:testnet:manual_review'`).all().map(row => row.reason), ["conflict"]);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
});

for (const oid_collision of [false, true]) {
  test(`Testnet preserves all rolled-back fills ${oid_collision ? "without an order on the conflict" : "across a child rejection"}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true, age_ms: day_ms + 5000 });
    const at = f.sent_at + 10;
    const parent_fill = f.fill_for_tests(at, "1");
    const child_fill = { ...f.fill_for_tests(at + 1, "0.25", "120", 2), oid: 43, side: "A" };
    const next_fill = { ...child_fill, time: at + day_ms, tid: 3 };
    assert.equal(f.place.run([], [parent_fill, child_fill]).state, "unknown");
    assert.equal(f.db.prepare("SELECT json_array_length(error_json,'$.pending_fills') n FROM jobs WHERE kind='reconcile_order'").get()?.n, 2);
    if (oid_collision) {
      f.place.record_receipt_for_tests([build_report_for_tests(f.take_profit, "43")]);
      f.place.run([], null);
      f.place.run([], null);
      assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
    }
    await f.restart_for_tests();
    const orders = [f.order_for_tests("filled", "0", at),
      f.order_for_tests("rejected", "1", at + day_ms, { identity: child, oid: oid_collision ? 42 : 43 })];
    const summary = f.place.run(orders, [next_fill]);
    assert.equal(summary.state, "conflict");
    assert.equal(summary.history_complete, false);
    assert.equal(f.place.job(), "queued");
    assert.equal(f.db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    const archived = () => f.db.prepare(`SELECT entry.value->>'$.fact.exchange_order_id' oid,
      entry.value->>'$.fact.executed_at' executed_at FROM context_records, json_each(content_json,'$.fills') entry
      WHERE source='hyperliquid:testnet:fill_conflict' ORDER BY executed_at`).all().map(row => [row.oid, row.executed_at]);
    assert.deepEqual(archived(), [["42", at], ["43", at + 1], ["43", at + day_ms]]);
    await f.restart_for_tests();
    assert.equal(f.place.run(orders, [next_fill]).state, "conflict");
    assert.deepEqual(archived(), [["42", at], ["43", at + 1], ["43", at + day_ms]]);
    assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
  });
}

for (const scenario of ["child fill", "OID collision", "normal child rejection"] as const) {
  test(`Testnet registration after an insufficient-evidence review and ${scenario}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at + 10;
    const review_reasons = () => f.db.prepare(`SELECT content_json->>'reason' reason FROM context_records
      WHERE source='hyperliquid:testnet:manual_review' ORDER BY rowid`).all().map(row => row.reason);
    for (let i = 0; i < 3; i++) assert.equal(f.place.run([]).state, "unknown");
    assert.deepEqual(review_reasons(), ["insufficient_evidence"]);
    const reviewed_at = f.place.state()?.manual_review_requested_at;
    assert.ok(reviewed_at);
    const parent_fill = f.fill_for_tests(at, "1");
    const child_fill = { ...f.fill_for_tests(at, "0.25", "120", 2), oid: 43, side: "A" };
    const settled = f.place.run([f.order_for_tests("filled", "0", at)], scenario === "child fill"
      ? [parent_fill, child_fill] : [parent_fill]);
    assert.equal(settled.state, "succeeded");
    assert.equal(settled.history_complete, false);
    assert.equal(f.place.state()?.status, "succeeded");

    const item_ref = f.approve_next_place_for_tests();
    await f.restart_for_tests();
    const rejected = f.order_for_tests("rejected", "1", at + 1, { identity: child, oid: scenario === "OID collision" ? 42 : 43 });
    const conflict = scenario !== "normal child rejection";
    const summary = f.place.run([rejected]);
    assert.equal(summary.state, conflict ? "conflict" : "succeeded");
    assert.equal(summary.history_complete, !conflict);
    if (conflict) {
      await f.restart_for_tests();
      assert.equal(f.place.run([rejected]).state, "conflict");
    }
    assert.deepEqual({ registration: f.register_place_for_tests(item_ref)?.kind, reasons: review_reasons(),
      attempts: f.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n },
    { registration: conflict ? undefined : "dispatch", reasons: conflict ? ["insufficient_evidence", "conflict"] : ["insufficient_evidence"],
      attempts: conflict ? 1 : 2 });
    assert.equal(f.place.state()?.manual_review_requested_at, reviewed_at);
    assert.deepEqual(f.place.notices_for_tests(), conflict ? ["manual_review", "fill"] : ["manual_review", "fill", "protection_failed"]);
  });
}

test("Testnet freezes registration on a saved conflict before the older review record can be repaired", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 10;
  for (let i = 0; i < 3; i++) f.place.run([]);
  assert.equal(f.place.run([f.order_for_tests("filled", "0", at)], [f.fill_for_tests(at, "1")]).state, "succeeded");
  // 511460d saved the conflict in reconciliation progress even when it suppressed the review record.
  f.db.prepare(`UPDATE jobs SET error_json=json_set(error_json,'$.reason','conflict') WHERE kind='reconcile_order'`).run();
  const item_ref = f.approve_next_place_for_tests();
  await f.restart_for_tests();
  assert.equal(f.register_place_for_tests(item_ref)?.kind, undefined);
  assert.equal(f.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 1);
  assert.equal(f.place.run([]).state, "conflict");
  assert.deepEqual(f.db.prepare(`SELECT content_json->>'reason' reason FROM context_records
    WHERE source='hyperliquid:testnet:manual_review' ORDER BY rowid`).all().map(row => row.reason), ["insufficient_evidence", "conflict"]);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review", "fill"]);
});

for (const legacy of ["missing_fill_page", "bisected_page", "empty_progress"] as const) {
  test(`Testnet replays 2e820ac ${legacy} without declaring history complete`, async t => {
    const grouped = legacy === "empty_progress";
    const f = await create_fixture_for_tests(t, { grouped });
    const at = f.sent_at + 10;
    const fill = f.fill_for_tests(at, "1");
    const parent = f.order_for_tests("filled", "0", at);
    const child_fill = { ...fill, oid: 43, side: "A", px: "120", tid: 2 };
    const first_page = grouped ? [fill, child_fill] : legacy === "bisected_page"
      ? [fill, ...Array.from({ length: 1999 }, (_, tid) => ({ ...fill, coin: "ETH", tid }))] : [fill];
    f.place.run(grouped ? [parent] : [], first_page);
    if (legacy === "missing_fill_page") f.place.run([], null);

    // Recreate the progress fields emitted by 2e820ac for the same inputs.
    // That release retained no candidate fills, and otherwise wrote the same attempt count and incomplete summary.
    const job = () => f.db.prepare("SELECT attempts, error_json FROM jobs WHERE kind='reconcile_order'").get();
    const progress = z.object({ history: z.object({ start_ms: z.number(), end_ms: z.number(), through_ms: z.number() }).optional(),
      reason: z.string().optional() }).parse(JSON.parse(z.string().parse(job()?.error_json ?? "{}")));
    if (grouped) {
      assert.equal(job()?.attempts, 0);
      assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
      f.db.prepare("UPDATE jobs SET error_json=NULL WHERE kind='reconcile_order'").run();
    } else {
      const { history, reason } = progress;
      assert.equal(job()?.attempts, legacy === "missing_fill_page" ? 2 : 1);
      assert.ok(history);
      assert.equal(history.start_ms, f.sent_at - 2000);
      assert.equal(reason, legacy === "missing_fill_page" ? "missing_fill_page" : "unknown");
      if (legacy === "bisected_page") {
        assert.equal(history.end_ms, history.start_ms + Math.floor((history.through_ms - history.start_ms) / 2));
      } else {
        assert.equal(history.end_ms, history.through_ms);
      }
      f.db.prepare("UPDATE jobs SET error_json=? WHERE kind='reconcile_order'").run(JSON.stringify({ history, reason }));
    }
    const legacy_progress = job();
    f.place.record_receipt_for_tests([build_report_for_tests(f.parent, "42")]);
    assert.deepEqual(job(), legacy_progress);
    await f.restart_for_tests();
    const rejection = f.order_for_tests("rejected", "1", at, grouped ? { identity: child, oid: 43 } : {});
    const result = f.place.run([rejection]);
    const after_coverage = legacy === "bisected_page" ? f.place.run([rejection]) : result;
    assert.equal(after_coverage.history_complete, false);
    assert.equal(f.place.job(), "queued");
    assert.equal(after_coverage.protection, grouped ? "unknown" : "not_requested");
    const notices = grouped ? ["fill", "manual_review"] : ["manual_review"];
    assert.deepEqual(f.place.notices_for_tests(), notices);
    await f.restart_for_tests();
    assert.equal(f.place.run([rejection]).history_complete, false);
    assert.deepEqual(f.place.notices_for_tests(), notices);
  });
}

test("Testnet completes a current group with no pending fills after a late receipt and child rejection", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 10;
  const parent = f.order_for_tests("filled", "0", at);
  assert.equal(f.place.run([parent], [f.fill_for_tests(at, "1")]).history_complete, false);
  assert.equal(f.place.job(), "queued");
  assert.deepEqual({ ...f.db.prepare(`SELECT attempts, json_array_length(error_json,'$.pending_fills') pending
    FROM jobs WHERE kind='reconcile_order'`).get() }, { attempts: 0, pending: null });
  f.place.record_receipt_for_tests([build_report_for_tests(f.parent, "42"), build_report_for_tests(child, "43")]);
  await f.restart_for_tests();
  const verified = f.place.run([f.order_for_tests("rejected", "1", at, { identity: child, oid: 43 })]);
  assert.equal(verified.history_complete, true);
  assert.equal(verified.protection, "insufficient");
  assert.equal(f.place.job(), "succeeded");
  assert.deepEqual(f.place.notices_for_tests(), ["fill", "protection_failed"]);
});

for (const age_ms of [5000, day_ms + 5000]) test(`Testnet claims prior fills after identity verification (${age_ms < day_ms ? "same range" : "next day"})`, async t => {
  const f = await create_fixture_for_tests(t, { age_ms });
  const at = f.sent_at + 10;
  const fill = f.fill_for_tests(at, "1");
  assert.equal(f.place.run([], [fill, fill]).state, "unknown");
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  const summary = f.place.run([f.order_for_tests("filled", "0", at)]);
  assert.equal(summary.history_complete, true);
  assert.deepEqual(summary.orders, [{ status: "filled", verified_fill_quantity: "1" }]);
  assert.deepEqual(f.place.notices_for_tests(), ["fill"]);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
});

test("Testnet ignores unrelated orders and excludes a different account's fill page", async t => {
  const f = await create_fixture_for_tests(t, { age_ms: day_ms + 5000 });
  const at = f.sent_at + 10;
  const fill = f.fill_for_tests(at, "1");
  f.place.run([], [fill], testnet_scope.parse({ ...f.scope, account_id: randomUUID(), external_account_id: `0x${"ab".repeat(20)}` }));
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  f.place.run([], [{ ...fill, oid: 99 }, { ...fill, coin: "ETH" }]);
  const summary = f.place.run([f.order_for_tests("rejected", "1", at)]);
  assert.equal(summary.state, "failed");
  assert.equal(summary.history_complete, true);
  assert.deepEqual(f.place.notices_for_tests(), []);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.equal(f.db.prepare("SELECT error_json FROM jobs WHERE kind='reconcile_order'").get()?.error_json, null);
});

test("Testnet rejects an in-flight fill reconciliation after read authority is revoked", async t => {
  const f = await create_fixture_for_tests(t, { age_ms: day_ms + 5000 });
  const at = f.sent_at + 10;
  f.place.run([], [f.fill_for_tests(at, "1")]);
  f.db.prepare("UPDATE jobs SET available_at=0 WHERE kind='reconcile_order'").run();
  const next = get_testnet_reconciliation.run(f.db, f.access);
  assert.ok(next);
  const job = () => f.db.prepare("SELECT * FROM jobs WHERE kind='reconcile_order'").get();
  const pending = job();
  run_transaction(f.db, "write", 1, undefined, () => {
    account_read_operations.confirm_read_authorization.run(f.db, { account_ref: f.access.account_ref, now: Date.now(),
      confirmation: { action: "revoke", confirmed: true, expected_revision: f.access.read_revision } });
    apply_testnet_reconciliation.run(f.db, { access: f.access, attempt_ref: next.row.attempt_ref, revision: next.row.revision,
      fills_through: next.history.through_ms, observations: [f.order_for_tests("filled", "0", at)] });
  });
  assert.equal(get_testnet_reconciliation.run(f.db, f.access), undefined);
  assert.deepEqual(job(), pending);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(f.place.notices_for_tests(), []);
});

test("Testnet preserves a repeated fill across bisection and a saturated millisecond", async t => {
  const f = await create_fixture_for_tests(t, { age_ms: day_ms + 5000 });
  const at = f.sent_at - 2000;
  const later = f.fill_for_tests(at + 2000, "1", "100", 2001);
  const crowded = Array.from({ length: 1999 }, (_, tid) => ({ ...later, coin: "ETH", oid: 5, time: at, tid }));
  const unresolved = { ...later, oid: 99, time: at, tid: 2000 };
  let saturated_at_boundary = false;
  for (let i = 0; i < 30 && !saturated_at_boundary; i++) {
    const cursor = f.db.prepare(`SELECT error_json->>'$.history.end_ms' end_ms FROM jobs WHERE kind='reconcile_order'`).get();
    saturated_at_boundary = cursor?.end_ms === at;
    assert.equal(f.place.run([], [...crowded, unresolved]).state, "unknown");
  }
  assert.ok(saturated_at_boundary);
  const progress = () => f.db.prepare(`SELECT error_json->>'$.saturated_millisecond' saturated,
    json_array_length(error_json,'$.pending_fills') n FROM jobs WHERE kind='reconcile_order'`).get();
  assert.deepEqual({ ...progress() }, { saturated: 1, n: 1 });
  assert.equal(f.place.run([], [later]).history_complete, false);
  await f.restart_for_tests();
  const summary = f.place.run([f.order_for_tests("filled", "0", later.time)]);
  assert.equal(summary.history_complete, false);
  assert.deepEqual(summary.orders, [{ status: "filled", verified_fill_quantity: "1" }]);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.equal(progress()?.saturated, 1);
});

for (const rejected of [false, true]) {
  test(`Testnet defers fills through bisection and a missing page until the sibling is ${rejected ? "rejected" : "verified"}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const at = f.sent_at + 20;
    const tp = { identity: f.take_profit, oid: 43 };
    const sl = { identity: f.stop, oid: 44 };
    f.place.record_receipt_for_tests([build_report_for_tests(f.stop, "44")]);
    const parent_fill = f.fill_for_tests(at - 10, "1");
    const tp_fill = { ...f.fill_for_tests(at, "0.4", "120", 2), oid: 43, side: "A" };
    const sl_fill = { ...f.fill_for_tests(at, "0.4", "80", 3), oid: 44, side: "A" };
    const unrelated = Array.from({ length: 1998 }, (_, index) => ({ ...tp_fill, coin: "ETH", oid: 99, tid: index + 4 }));
    const ledger = () => f.db.prepare(`SELECT o.exchange_order_id oid,f.quantity FROM fills f JOIN orders o ON o.id=f.order_id
      ORDER BY oid`).all().map(row => [row.oid, row.quantity]);
    const initial = f.place.run([f.order_for_tests("filled", "0", at - 10), f.order_for_tests("open", "1", at, tp)],
      [parent_fill, tp_fill, ...unrelated]);
    assert.deepEqual(initial.orders.map(order => order.verified_fill_quantity), ["1", "0", undefined]);
    assert.equal(initial.history_complete, false);
    assert.deepEqual(ledger(), [["42", "1"]]);
    assert.deepEqual(f.place.notices_for_tests(), ["fill"]);

    await f.restart_for_tests();
    const sl_open = f.order_for_tests("open", "1", at, sl);
    assert.deepEqual(f.place.run(rejected ? [] : [sl_open], null).orders.map(order => order.verified_fill_quantity),
      ["1", "0", rejected ? undefined : "0"]);
    assert.deepEqual(f.place.notices_for_tests(), ["fill"]);
    await f.restart_for_tests();
    const recovered = f.place.run([], [sl_fill, ...unrelated.slice(1)]);
    assert.equal(recovered.history_complete, false);
    assert.deepEqual(recovered.orders.map(order => order.verified_fill_quantity), rejected ? ["1", "0", undefined] : ["1", "0.4", "0.4"]);
    assert.deepEqual(f.place.notices_for_tests(), rejected ? ["fill"] : ["fill", "fill", "fill"]);

    await f.restart_for_tests();
    const settled = f.place.run(rejected ? [f.order_for_tests("rejected", "1", at, sl)] : [sl_open]);
    assert.equal(settled.state, rejected ? "conflict" : "succeeded");
    assert.equal(settled.history_complete, false);
    assert.deepEqual(ledger(), rejected ? [["42", "1"]] : [["42", "1"], ["43", "0.4"], ["44", "0.4"]]);
    const notices = rejected ? ["fill", "manual_review"] : ["fill", "fill", "fill"];
    assert.deepEqual(f.place.notices_for_tests(), notices);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([], [parent_fill, tp_fill, sl_fill]), settled);
    assert.deepEqual(f.place.notices_for_tests(), notices);
  });
}

test("Testnet never books a protection batch from a saturated millisecond after restart", async t => {
  const f = await create_fixture_for_tests(t, { grouped: "both" });
  const at = f.sent_at - 2000;
  const parent = f.order_for_tests("filled", "0", at, { native: { timestamp: at } });
  const tp = f.order_for_tests("open", "1", at, { identity: f.take_profit, oid: 43, native: { timestamp: at } });
  const sl = f.order_for_tests("open", "1", at, { identity: f.stop, oid: 44, native: { timestamp: at } });
  const parent_fill = f.fill_for_tests(at, "1");
  const tp_fill = { ...f.fill_for_tests(at, "0.4", "120", 2), oid: 43, side: "A" };
  const sl_fill = { ...f.fill_for_tests(at + 1, "0.4", "80", 3), oid: 44, side: "A" };
  const page = [parent_fill, tp_fill,
    ...Array.from({ length: 1998 }, (_, index) => ({ ...tp_fill, coin: "ETH", oid: 99, tid: index + 4 }))];
  const progress = () => f.db.prepare(`SELECT error_json->>'$.saturated_millisecond' saturated,
    error_json->>'$.history.start_ms' start FROM jobs WHERE kind='reconcile_order'`).get();
  const initial = f.place.run([parent, tp, sl], page);
  assert.deepEqual(initial.orders.map(order => order.verified_fill_quantity), ["1", "0", "0"]);
  for (let i = 0; i < 30 && !progress()?.saturated; i++) assert.deepEqual(f.place.run([], page), initial);
  assert.deepEqual({ ...progress() }, { saturated: 1, start: at + 1 });
  await f.restart_for_tests();
  assert.deepEqual(f.place.run([], null), initial);
  assert.deepEqual(f.place.run([], [sl_fill]), initial);
  assert.deepEqual(f.place.run([], [tp_fill, sl_fill]), initial);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.equal(f.place.job(), "queued");
  assert.deepEqual(f.place.notices_for_tests(), ["fill"]);
});

for (const recovery of ["saturated page", "missing page", "legacy progress"] as const) {
  test(`Testnet verifies only the continuous protection prefix after ${recovery}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const at = f.sent_at;
    const parent_fill = f.fill_for_tests(at + 10, "1");
    const early_fill = { ...f.fill_for_tests(at + 20, "0.4", "120", 2), oid: 43, side: "A" };
    const saturated_fill = { ...early_fill, time: at + 30, sz: "0.1", tid: 3 };
    const suffix_fill = { ...saturated_fill, time: at + 31, tid: 4 };
    const crowded = [saturated_fill, ...Array.from({ length: 1999 }, (_, tid) => ({ ...saturated_fill, coin: "ETH", tid }))];
    const parent = f.order_for_tests("filled", "0", at + 10);
    const tp = f.order_for_tests("open", recovery === "missing page" ? "0.5" : "0.6", at + 20, { identity: f.take_profit, oid: 43 });
    const rejected = f.order_for_tests("rejected", "1", at + 20, { identity: f.stop, oid: 44 });
    f.place.record_receipt_for_tests([build_report_for_tests(f.take_profit, "43")]);
    const cursor = () => f.db.prepare(`SELECT error_json->>'$.history.start_ms' start, error_json->>'$.history.end_ms' end,
      error_json->>'$.saturated_millisecond' saturated FROM jobs WHERE kind='reconcile_order'`).get();
    f.place.run([parent], crowded);
    for (let i = 0; i < 160; i++) {
      const range = cursor();
      const start = z.number().parse(range?.start);
      const end = z.number().parse(range?.end);
      if (start === saturated_fill.time && end === saturated_fill.time) break;
      assert.ok(start <= saturated_fill.time);
      f.place.run([], end >= saturated_fill.time ? crowded : [parent_fill, early_fill].filter(fill => fill.time >= start && fill.time <= end));
    }
    assert.deepEqual({ ...cursor() }, { start: at + 30, end: at + 30, saturated: null });
    assert.deepEqual(f.place.notices_for_tests(), ["fill"]);
    await f.restart_for_tests();
    const recover_now = recovery === "saturated page";
    const saturated = f.place.run(recover_now ? [tp, rejected] : [], crowded);
    assert.equal(saturated.history_complete, false);
    assert.equal(cursor()?.start, at + 31);
    assert.equal(cursor()?.saturated, 1);
    const legacy = recovery === "legacy progress";
    if (legacy) f.db.prepare(`UPDATE jobs SET error_json=json_remove(error_json,'$.first_saturated_ms') WHERE kind='reconcile_order'`).run();
    await f.restart_for_tests();
    const verify = (summary: typeof saturated) => {
      assert.equal(summary.state, "succeeded");
      assert.equal(summary.protection, "unknown");
      assert.equal(summary.history_complete, false);
      assert.deepEqual(summary.orders.map(order => [order.status, order.verified_fill_quantity]),
        [["filled", "1"], ["partially_filled", legacy ? "0" : "0.4"], ["rejected", "0"]]);
      assert.deepEqual(f.db.prepare("SELECT executed_at,quantity FROM fills ORDER BY executed_at").all().map(row => [row.executed_at, row.quantity]),
        legacy ? [[at + 10, "1"]] : [[at + 10, "1"], [at + 20, "0.4"]]);
      assert.equal(f.place.job(), "queued");
      assert.deepEqual(f.place.notices_for_tests(), legacy ? ["fill"] : ["fill", "fill"]);
    };
    if (recover_now) verify(saturated);
    verify(f.place.run(recover_now ? [] : [tp, rejected], null));
    assert.equal(cursor()?.start, at + 31);
    verify(f.place.run([], [suffix_fill]));
    await f.restart_for_tests();
    verify(f.place.run([], [parent_fill, early_fill, saturated_fill, suffix_fill]));
  });
}

for (const { old_gap, new_gap } of [{ old_gap: true, new_gap: 20 }, { old_gap: true, new_gap: 26 },
  { old_gap: true, new_gap: null }, { old_gap: false, new_gap: null }]) {
  test(`Testnet rescan intersects current coverage with the first saturation (${old_gap}, ${new_gap})`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
    // The fixture backdates its clock by 100 ms. This horizon takes 101 pages after the first full page at a +20 ms gap.
    const through_offset_ms = 6783;
    const f = await create_fixture_for_tests(t, { grouped: "both", age_ms: through_offset_ms - 100 });
    const at = f.sent_at;
    const through = at + through_offset_ms;
    const initial_range = { start: at - 2000, end: through };
    const parent_fill = f.fill_for_tests(at + 10, "1");
    const child_fill = (offset: number) => ({ ...f.fill_for_tests(at + offset, "0.1", "120", offset), oid: 43, side: "A" });
    const booked = child_fill(15);
    const early = child_fill(20);
    const later = [child_fill(23), child_fill(29), child_fill(30), child_fill(31)];
    const crowd = (offset: number) => Array.from({ length: 2000 }, (_, tid) => ({ ...child_fill(offset), coin: "ETH", tid }));
    const old_page = crowd(30);
    const old_statuses = [f.order_for_tests("filled", "0", at + 10),
      f.order_for_tests("open", "1", at + 14, { identity: f.take_profit, oid: 43 }),
      f.order_for_tests("open", "1", at + 14, { identity: f.stop, oid: 44 })];
    const progress_shape = z.union([
      z.object({ start: z.int(), end: z.int(), through: z.int(), first: z.int().nullable() }),
      z.object({ start: z.null(), end: z.null(), through: z.null(), first: z.int().nullable() }),
    ]);
    const progress = () => progress_shape.parse(f.db.prepare(`SELECT error_json->>'$.history.start_ms' start,
      error_json->>'$.history.end_ms' end, error_json->>'$.history.through_ms' through,
      error_json->>'$.first_saturated_ms' first FROM jobs WHERE kind='reconcile_order'`).get());
    const ledger = () => f.db.prepare("SELECT executed_at FROM fills ORDER BY executed_at").all().map(row => row.executed_at);
    const in_range = (start: number, end: number, time: number) => start <= time && time <= end;

    function get_advanced_cursor_for_tests({ start, end }: typeof initial_range, saturated: boolean) {
      const next = progress();
      if (saturated && start < end) {
        assert.ok(next.start !== null, "a full range must be narrowed");
        assert.equal(next.start, start);
        assert.ok(next.end < end, "a full range must shrink");
      } else if (end < through) {
        assert.equal(next.start, end + 1);
      } else {
        assert.equal(next.start, null);
      }
      if (next.start !== null) {
        assert.equal(next.through, through);
        assert.ok(initial_range.start <= next.start && next.start <= next.end && next.end <= through);
      }
      return next;
    }

    f.place.run(old_statuses, old_gap ? old_page : [parent_fill, booked]);
    let cursor = get_advanced_cursor_for_tests(initial_range, old_gap);
    while (cursor.start !== null) {
      const { start, end } = cursor;
      const saturated = in_range(start, end, at + 30);
      f.place.run([], saturated ? old_page : [parent_fill, booked].filter(fill => in_range(start, end, fill.time)));
      cursor = get_advanced_cursor_for_tests(cursor, saturated);
    }
    assert.deepEqual(cursor, { start: null, end: null, through: null, first: old_gap ? at + 30 : null });
    assert.deepEqual(ledger(), [parent_fill.time, booked.time]);
    assert.equal(f.place.job(), "queued");
    await f.restart_for_tests();

    // The first account page is full even in the control where every narrower range is readable.
    const full_page = [early, ...crowd(new_gap ?? 20).slice(1)];
    const first = f.place.run([], full_page);
    assert.deepEqual({ ledger: ledger(), notices: f.place.notices_for_tests(), complete: first.history_complete },
      { ledger: [parent_fill.time, booked.time], notices: ["fill", "fill"], complete: false });
    const bisected = get_advanced_cursor_for_tests(initial_range, true);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([], null), first);
    assert.deepEqual(progress(), bisected);
    assert.deepEqual(ledger(), [parent_fill.time, booked.time]);

    cursor = bisected;
    while (cursor.start !== null) {
      const { start, end } = cursor;
      const saturated = new_gap !== null && in_range(start, end, at + new_gap);
      const summary = f.place.run([], saturated ? crowd(new_gap) : later.filter(fill => in_range(start, end, fill.time)));
      // An empty narrow page can establish coverage for the candidate seen in the previous full page.
      const verified_end = Math.min(saturated ? start - 1 : end, new_gap === null ? Infinity : at + new_gap - 1,
        old_gap ? at + 29 : Infinity);
      const expected = [parent_fill.time, booked.time, ...[early, ...later].map(fill => fill.time).filter(time => time <= verified_end)];
      assert.deepEqual(ledger(), expected);
      assert.deepEqual(f.place.notices_for_tests(), expected.map(() => "fill"));
      assert.equal(summary.history_complete, false);
      cursor = get_advanced_cursor_for_tests(cursor, saturated);
    }
    assert.deepEqual(cursor, { start: null, end: null, through: null, first: new_gap !== null ? at + new_gap : old_gap ? at + 30 : null });
    const saved = ledger();
    await f.restart_for_tests();
    assert.equal(f.place.run([], [parent_fill, booked, early, ...later]).history_complete, false);
    assert.deepEqual(ledger(), saved);
    assert.deepEqual(f.place.notices_for_tests(), saved.map(() => "fill"));
  });
}

test("Testnet archives both statuses when a rejected parent contradicts a child cumulative without fills", async t => {
  const f = await create_fixture_for_tests(t, { grouped: "both" });
  const at = f.sent_at;
  const parent = f.order_for_tests("rejected", "1", at + 10, { native: { children: [{ synthetic_unrelated: true }] } });
  const child = f.order_for_tests("open", "0.6", at + 20, { identity: f.take_profit, oid: 43 });
  const sibling = f.order_for_tests("open", "1", at + 20, { identity: f.stop, oid: 44 });
  const other_account = testnet_scope.parse({ ...f.scope, account_id: randomUUID() });
  // Gather valid matches even when the first conflict prevents a later order from being checked.
  const result = f.place.run([parent, child, sibling, { ...child, scope: other_account }], null);
  assert.equal(result.state, "conflict");
  assert.equal(result.history_complete, false);
  assert.equal(f.place.job(), "queued");
  const archive = () => f.db.prepare(`SELECT content_json FROM context_records WHERE source='hyperliquid:testnet:fill_conflict'`).all();
  const archived = archive();
  assert.equal(archived.length, 1);
  const record = z.string().parse(archived[0]?.content_json);
  assert.doesNotMatch(record, /synthetic_unrelated|children/);
  const { snapshots, comparison, fills } = JSON.parse(record);
  assert.deepEqual(comparison, { kind: "rejected_parent_protection", parent_exchange_order_id: "42",
    child_exchange_order_id: "43", child_snapshot_quantity: "0.4" });
  assert.deepEqual(snapshots.map(({ observation: { fact } }: { observation: { fact: Record<string, unknown> } }) =>
    [fact.exchange_order_id, fact.native_status, fact.exchange_updated_at, fact.filled_quantity, fact.remaining_quantity]),
  [["42", "rejected", at + 10, null, "1"], ["43", "open", at + 20, "0.4", "0.6"], ["44", "open", at + 20, "0", "1"]]);
  assert.deepEqual(fills, []);
  await f.restart_for_tests();
  assert.deepEqual(f.place.run([child, parent, sibling], []), result);
  assert.deepEqual(archive(), archived);
  assert.equal(f.db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.equal(f.db.prepare(`SELECT count(*) n FROM context_records WHERE source IN
    ('hyperliquid:testnet:rest_order_status','hyperliquid:testnet:protection_original','hyperliquid:testnet:order_history')`).get()?.n, 0);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
});

for (const with_duplicate of [false, true]) {
  test(`Testnet archives a regressing child snapshot with ${with_duplicate ? "only repeated executions" : "a missing page"}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const at = f.sent_at;
    const tp = { identity: f.take_profit, oid: 43 };
    const sl = { identity: f.stop, oid: 44 };
    const first_fill = { ...f.fill_for_tests(at + 20, "0.4", "120", 2), oid: 43, side: "A" };
    const second_fill = { ...first_fill, time: at + 25, sz: "0.2", tid: 3 };
    const initial = f.place.run([f.order_for_tests("filled", "0", at + 10), f.order_for_tests("open", "0.6", at + 20, tp),
      f.order_for_tests("open", "1", at + 20, sl)], [f.fill_for_tests(at + 10, "1"), first_fill]);
    assert.equal(initial.orders[1]?.verified_fill_quantity, "0.4");
    assert.equal(f.place.run([], [second_fill]).orders[1]?.verified_fill_quantity, "0.6");
    const ledger = () => ({ orders: f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all(),
      fills: f.db.prepare("SELECT * FROM fills ORDER BY executed_at").all() });
    const saved = ledger();
    const lower = f.order_for_tests("open", "0.5", at + 30, tp);
    const page = with_duplicate ? [first_fill, second_fill, { ...first_fill, oid: 99, tid: 42 }] : null;
    const result = f.place.run([lower], page);
    assert.equal(result.state, "conflict");
    assert.equal(result.history_complete, false);
    assert.deepEqual(ledger(), saved);
    const archive = () => f.db.prepare(`SELECT content_json FROM context_records
      WHERE source='hyperliquid:testnet:fill_conflict' ORDER BY rowid`).all().map(row => JSON.parse(z.string().parse(row.content_json)));
    const evidence = archive();
    assert.equal(evidence.length, 1);
    assert.deepEqual(evidence[0].snapshots.map(({ observation, observed_at_ms }: { observation: { fact: object }; observed_at_ms: number }) =>
      ({ fact: observation.fact, observed_at_ms })), [{ fact: {
      account_id: f.access.account_ref, exchange_namespace: "perp", exchange_order_id: "43", status: "partially_filled",
      price: "120", quantity: "1", filled_quantity: "0.5", exchange_updated_at: at + 30, native_status: "open",
      created_at_ms: at, remaining_quantity: "0.5", market: "BTC", side: "sell", client_order_id: f.take_profit.cloid,
    }, observed_at_ms: lower.observed_at_ms }]);
    assert.deepEqual(evidence[0].comparison, { kind: "snapshot_cumulative", exchange_order_id: "43",
      exchange_updated_at: at + 30, snapshot_quantity: "0.5", quantity_before_snapshot: "0.6" });
    assert.deepEqual(evidence[0].fills, []);
    const saved_facts = f.db.prepare(`SELECT r.content_json->>'$.executed_at' at,r.content_json->>'$.quantity' quantity
      FROM context_records r WHERE r.id IN (SELECT value FROM json_each(?)) AND r.content_json->>'$.exchange_order_id'='43' ORDER BY at`)
      .all(JSON.stringify(evidence[0].basis.fill_observations));
    assert.deepEqual(saved_facts.map(row => [row.at, row.quantity]), [[at + 20, "0.4"], [at + 25, "0.2"]]);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "fill", "manual_review"]);
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([{ ...lower, observed_at_ms: Date.now() }], page), result);
    assert.deepEqual(archive(), evidence);
    assert.deepEqual(ledger(), saved);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "fill", "manual_review"]);
  });
}

test("Testnet freezes an excessive protection lower bound from a full page", async t => {
  const f = await create_fixture_for_tests(t, { grouped: "both" });
  const at = f.sent_at + 20;
  const tp = f.order_for_tests("open", "1", at, { identity: f.take_profit, oid: 43 });
  const sl = f.order_for_tests("open", "1", at, { identity: f.stop, oid: 44 });
  const parent_fill = f.fill_for_tests(at - 10, "1");
  const initial = f.place.run([f.order_for_tests("filled", "0", at - 10), tp, sl], [parent_fill]);
  const tp_fill = { ...f.fill_for_tests(at, "0.6", "120", 2), oid: 43, side: "A" };
  const sl_fill = { ...f.fill_for_tests(at, "0.6", "80", 3), oid: 44, side: "A" };
  const unrelated = Array.from({ length: 1998 }, (_, index) => ({ ...tp_fill, coin: "ETH", oid: 99, tid: index + 4 }));
  assert.deepEqual(f.place.run([], [tp_fill, sl_fill, ...unrelated]), { ...initial, state: "conflict" });
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.deepEqual(f.place.notices_for_tests(), ["fill", "manual_review"]);
});

test("Testnet keeps protection unknown when overflow dropped the rejected child's fill", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true, age_ms: day_ms + 5000 });
  const at = f.sent_at + 10;
  const parent_fill = f.fill_for_tests(at, "1", "100", 2002);
  const first = Array.from({ length: 1500 }, (_, tid) => ({ ...f.fill_for_tests(at, "1", "100", tid), oid: 100 + tid }));
  const next = Array.from({ length: 500 }, (_, tid) => ({ ...f.fill_for_tests(at + day_ms, "1", "100", 1500 + tid), oid: 1600 + tid }));
  const dropped = { ...f.fill_for_tests(at + day_ms, "0.25", "120", 2001), side: "A", oid: 43 };
  assert.equal(f.place.run([f.order_for_tests("filled", "0", at)], [parent_fill, ...first]).state, "succeeded");
  f.place.run([], [...next, dropped]);
  const job = f.db.prepare(`SELECT json_array_length(error_json,'$.pending_fills') n,
    error_json->>'$.pending_fills[1999].fact.exchange_order_id' last_oid,
    error_json->>'$.fill_evidence_truncated' truncated FROM jobs WHERE kind='reconcile_order'`).get();
  assert.deepEqual({ ...job }, { n: 2000, last_oid: "2099", truncated: 1 });
  await f.restart_for_tests();
  const rejected = f.order_for_tests("rejected", "1", at + day_ms, { identity: child, oid: 43 });
  for (let i = 0; i < 2; i++) {
    const summary = f.place.run([rejected]);
    assert.equal(summary.protection, "unknown");
    assert.equal(summary.history_complete, false);
    assert.equal(f.place.job(), "queued");
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "manual_review"]);
  }
  assert.ok(f.place.state()?.manual_review_requested_at);
  assert.equal(f.db.prepare(`SELECT coalesce(json_array_length(error_json,'$.pending_fills'),0) n
    FROM jobs WHERE kind='reconcile_order'`).get()?.n, 0);
});

test("Testnet defers protection failure when a covered page is missing the parent's executions", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const snapshot_at = f.sent_at + 20;
  const parent = f.order_for_tests("filled", "0", snapshot_at);
  const rejected = f.order_for_tests("rejected", "1", f.sent_at + 30, { identity: child, oid: 43 });
  const notifications = () => get_session_history.run(f.db, f.session_ref)?.execution_notifications ?? [];
  const summary = f.place.run([parent, rejected]);
  assert.deepEqual(notifications().map(notice => notice.kind), ["order_update"]);
  assert.match(notifications()[0]?.text ?? "", /拒绝止盈子单.*成交明细未核齐.*保护覆盖量未知/u);
  assert.equal(summary.state, "succeeded");
  assert.equal(summary.protection, "unknown");
  assert.equal(summary.history_complete, false);
  assert.equal(f.place.job(), "queued");

  await f.restart_for_tests();
  assert.equal(f.place.run([]).protection, "unknown");
  assert.deepEqual(notifications().map(notice => notice.kind), ["order_update"]);
  const fill = f.fill_for_tests(snapshot_at, "1");
  const completed = f.place.run([], [fill, fill]);
  assert.equal(completed.state, "succeeded");
  assert.equal(completed.protection, "insufficient");
  assert.equal(completed.history_complete, true);
  assert.equal(f.place.job(), "succeeded");
  await f.restart_for_tests();
  assert.equal(get_testnet_reconciliation.run(f.db, f.access), undefined);
  assert.deepEqual(notifications().map(notice => notice.kind), ["order_update", "fill", "protection_failed"]);
});

for (const terminal of [false, true]) {
  test(`Testnet retains a sibling's early execution gap after restart and a newer ${terminal ? "terminal" : "partial"} snapshot`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const at = f.sent_at + 20;
    const parent = f.order_for_tests("filled", "0", at);
    const rejected = f.order_for_tests("rejected", "1", at + 10, { identity: child, oid: 43 });
    const stop = (status: "open" | "filled", remaining: string, time: number) =>
      f.order_for_tests(status, remaining, time, { identity: stop_loss, oid: 44 });
    const late_fill = { ...f.fill_for_tests(at + 5, "0.4", "80", 2), side: "A", oid: 44 };
    const first = f.place.run([parent, rejected, stop("open", "0.6", at)], [f.fill_for_tests(at, "1"), late_fill]);
    assert.equal(first.protection, "unknown");
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "order_update"]);

    await f.restart_for_tests();
    const final_fill = { ...late_fill, time: at + 20, sz: terminal ? "0.6" : "0.2", tid: 3 };
    // The earlier 0.4 snapshot and the distinct 0.4 fill already require 0.8 at this timestamp.
    const snapshot = terminal ? stop("filled", "0", at + 20) : stop("open", "0.2", at + 20);
    const after = f.place.run([snapshot], [late_fill, final_fill]);
    assert.equal(after.state, terminal ? "conflict" : "succeeded");
    assert.deepEqual(after.orders[2], { status: "partially_filled", verified_fill_quantity: terminal ? "0.4" : "0.6" });
    assert.equal(after.protection, "unknown");
    assert.equal(after.history_complete, false);
    assert.equal(f.place.job(), "queued");
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "order_update", terminal ? "manual_review" : "fill"]);
  });
}

test("Testnet evaluates each protection rejection at its own time and still notifies for an unsettled group", async t => {
  const f = await create_fixture_for_tests(t, { grouped: "both" });
  const at = f.sent_at + 30;
  const parent = f.order_for_tests("open", "0.7", at);
  const tp = f.order_for_tests("rejected", "1", at - 10, { identity: child, oid: 43 });
  const sl = f.order_for_tests("rejected", "1", at, { identity: stop_loss, oid: 44 });
  const first = f.fill_for_tests(at, "0.1");
  const second = f.fill_for_tests(at, "0.2", "100", 2);
  const notices = () => (get_session_history.run(f.db, f.session_ref)?.execution_notifications ?? [])
    .filter(notice => notice.kind !== "fill").map(notice => [notice.kind, /拒绝止盈子单/u.test(notice.text)]);
  const summary = f.place.run([parent, tp, sl], [first, first]);
  assert.deepEqual(summary.orders[0], { status: "partially_filled", verified_fill_quantity: "0.1" });
  assert.equal(summary.protection, "insufficient");
  assert.equal(summary.history_complete, false);
  assert.deepEqual(notices(), [["protection_failed", true], ["order_update", false]]);
  await f.restart_for_tests();
  const recovered = f.place.run([], [second]);
  assert.equal(recovered.history_complete, false);
  assert.equal(f.place.job(), "queued");
  assert.deepEqual(recovered.orders[0], { status: "partially_filled", verified_fill_quantity: "0.3" });
  f.place.run([parent, tp, sl], [first, second, second]);
  assert.deepEqual(notices(), [["protection_failed", true], ["order_update", false], ["protection_failed", false]]);
  assert.equal(f.place.notices_for_tests().filter(kind => kind === "fill").length, 2);
});

test("Testnet does not add a risk update for a child with an existing protection failure notice", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 20;
  const rejected = f.order_for_tests("rejected", "1", at + 10, { identity: child, oid: 43 });
  const open = f.place.run([f.order_for_tests("open", "1", at - 10), rejected]);
  assert.equal(open.protection, "insufficient");
  assert.equal(open.history_complete, false);
  await f.restart_for_tests();
  const partial = f.place.run([f.order_for_tests("open", "0.5", at)], [f.fill_for_tests(at, "0.25")]);
  assert.equal(partial.protection, "unknown");
  assert.deepEqual(f.place.notices_for_tests(), ["protection_failed", "fill"]);
});

test("Testnet rolls back delayed gap recovery when the rejected child has a conflicting fill", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 20;
  const rejected = f.order_for_tests("rejected", "1", at + 10, { identity: child, oid: 43 });
  const initial = f.place.run([f.order_for_tests("filled", "0", at), rejected]);
  assert.equal(initial.protection, "unknown");
  await f.restart_for_tests();
  const parent_fill = f.fill_for_tests(at, "1");
  const child_fill = { ...f.fill_for_tests(at + 10, "0.1", "120", 2), side: "A", oid: 43 };
  const outcome = f.place.run([], [parent_fill, child_fill]);
  assert.equal(outcome.state, "conflict");
  assert.equal(f.place.state()?.status, "succeeded");
  assert.equal(f.place.job(), "queued");
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(f.place.notices_for_tests(), ["order_update", "manual_review"]);
  f.place.run([], [parent_fill]);
  assert.deepEqual(f.place.notices_for_tests(), ["order_update", "manual_review"]);
});

test("Testnet rejects excess executions strictly before a saved cumulative snapshot", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 20;
  const rejected = f.order_for_tests("rejected", "1", at + 10, { identity: child, oid: 43 });
  assert.equal(f.place.run([f.order_for_tests("open", "0.9", at), rejected]).protection, "unknown");
  await f.restart_for_tests();
  const summary = f.place.run([f.order_for_tests("filled", "0", at + 20)],
    [f.fill_for_tests(at - 1, "0.2"), f.fill_for_tests(at + 20, "0.8", "100", 2)]);
  assert.equal(summary.state, "conflict");
  assert.equal(f.order()?.filled_quantity, "0.1");
  assert.deepEqual(f.place.notices_for_tests(), ["order_update", "manual_review"]);
});

for (const child_status of ["rejected", "open", "sibling missing"] as const) {
  test(`Testnet rolls back a historical excess on the first fill page with ${child_status}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: child_status === "sibling missing" ? "both" : true,
      age_ms: day_ms + 5000 });
    const at = f.sent_at + 20;
    const child_order = f.order_for_tests(child_status === "open" ? "open" : "rejected", "1", at + 10, { identity: child, oid: 43 });
    const page_start = () => f.db.prepare(`SELECT error_json->>'$.history.start_ms' start
      FROM jobs WHERE kind='reconcile_order'`).get()?.start;
    f.place.run([f.order_for_tests("open", "0.9", at), child_order]);
    assert.equal(page_start(), f.sent_at - 2000 + day_ms);
    f.place.run([]);
    assert.equal(page_start(), null);
    const saved = f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
    const notices = child_status === "rejected" ? ["order_update"] : [];
    assert.deepEqual(f.place.notices_for_tests(), notices);
    await f.restart_for_tests();

    const summary = f.place.run([f.order_for_tests("filled", "0", at + 20)],
      [f.fill_for_tests(at - 1, "0.2"), f.fill_for_tests(at + 20, "0.8", "100", 2)]);
    assert.deepEqual({ state: summary.state, history_complete: summary.history_complete, job: f.place.job(),
      fills: f.db.prepare("SELECT count(*) n FROM fills").get()?.n, notices: f.place.notices_for_tests() },
    { state: "conflict", history_complete: false, job: "queued", fills: 0, notices: [...notices, "manual_review"] });
    assert.deepEqual(f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all(), saved);
  });
}

test("Testnet accepts an excess execution in the same millisecond as the cumulative snapshot", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 20;
  const parent = f.order_for_tests("open", "0.7", at);
  const rejected = f.order_for_tests("rejected", "1", at, { identity: child, oid: 43 });
  const summary = f.place.run([parent, rejected], [f.fill_for_tests(at, "0.4")]);
  assert.equal(summary.state, "succeeded");
  assert.equal(summary.protection, "insufficient");
  assert.equal(summary.history_complete, false);
  assert.deepEqual(f.place.notices_for_tests(), ["fill", "protection_failed"]);
});

test("Testnet defers protection failure across a missing fill page until the range is read", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 10;
  f.place.run([f.order_for_tests("filled", "0", at)], [f.fill_for_tests(at, "1")]);
  const rejected = f.order_for_tests("rejected", "1", at, { identity: child, oid: 43 });
  const missing = f.place.run([rejected], null);
  assert.equal(missing.protection, "unknown");
  assert.equal(missing.history_complete, false);
  assert.deepEqual(f.place.notices_for_tests(), ["fill"]);
  await f.restart_for_tests();
  const covered = f.place.run([]);
  assert.equal(covered.protection, "insufficient");
  assert.equal(covered.history_complete, true);
  assert.deepEqual(f.place.notices_for_tests(), ["fill", "protection_failed"]);
});

for (const { name, offset, gap, late_status, early_notices, final_notices } of [
  { name: "a gap at the rejection boundary", offset: 0, gap: true, late_status: false,
    early_notices: ["order_update"], final_notices: ["order_update"] },
  { name: "a rejection learned during a later page failure", offset: 0, gap: true, late_status: true,
    early_notices: ["order_update"], final_notices: ["order_update"] },
  { name: "a rejection one millisecond past the prefix", offset: 1, gap: true, late_status: false,
    early_notices: [], final_notices: ["order_update"] },
  { name: "no known cumulative gap", offset: 0, gap: false, late_status: false,
    early_notices: ["fill"], final_notices: ["fill", "protection_failed"] },
]) {
  test(`Testnet handles ${name} when the next fill page is missing`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true, age_ms: day_ms + 5000 });
    const boundary = f.sent_at - 2000 + day_ms - 1;
    const parent = f.order_for_tests("filled", "0", boundary);
    const rejected = f.order_for_tests("rejected", "1", boundary + offset, { identity: child, oid: 43 });
    assert.equal(f.place.run(late_status ? [parent] : [parent, rejected], null).protection, "unknown");
    assert.deepEqual(f.place.notices_for_tests(), []);
    const first_page = f.place.run([], gap ? [] : [f.fill_for_tests(boundary, "1")]);
    assert.equal(first_page.protection, "unknown");
    assert.equal(first_page.history_complete, false);
    assert.deepEqual(f.place.notices_for_tests(), late_status ? [] : early_notices);

    await f.restart_for_tests();
    const missing = f.place.run([rejected], null);
    assert.equal(missing.protection, "unknown");
    assert.equal(missing.history_complete, false);
    assert.equal(f.place.job(), "queued");
    assert.deepEqual(f.place.notices_for_tests(), early_notices);

    const finished = f.place.run([]);
    assert.equal(finished.protection, gap ? "unknown" : "insufficient");
    assert.equal(finished.history_complete, !gap);
    assert.deepEqual(f.place.notices_for_tests(), final_notices);
  });
}

test("Testnet cannot verify protection failure across a saturated millisecond", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const parent = f.order_for_tests("filled", "0", f.sent_at);
  const fill = f.fill_for_tests(f.sent_at, "1");
  const boundary = f.sent_at - 2000;
  const crowded = Array.from({ length: 2000 }, (_, tid) => ({ ...fill, coin: "ETH", time: boundary, tid }));
  const progress = () => f.db.prepare(`SELECT error_json->>'$.saturated_millisecond' saturated,
    error_json->>'$.history.start_ms' start FROM jobs WHERE kind='reconcile_order'`).get();
  for (let i = 0; i < 30 && !progress()?.saturated; i++) f.place.run([], crowded);
  assert.deepEqual({ ...progress() }, { saturated: 1, start: boundary + 1 });
  await f.restart_for_tests();
  const rejected = f.order_for_tests("rejected", "1", f.sent_at, { identity: child, oid: 43 });
  const summary = f.place.run([parent, rejected], [fill]);
  assert.equal(summary.protection, "unknown");
  assert.equal(summary.history_complete, false);
  assert.equal(f.place.job(), "queued");
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review", "fill"]);
});

test("Testnet treats an already advanced cursor without tracked evidence as incomplete", async t => {
  const f = await create_fixture_for_tests(t, { age_ms: day_ms + 5000 });
  f.place.run([]);
  f.db.prepare(`UPDATE jobs SET error_json=json_remove(error_json,'$.pending_fills') WHERE kind='reconcile_order'`).run();
  const summary = f.place.run([f.order_for_tests("rejected", "1", f.sent_at + day_ms)]);
  assert.equal(summary.history_complete, false);
  assert.equal(f.place.job(), "queued");
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
});

test("Testnet rejects a rejection that would erase cumulative execution with an empty fill page", async t => {
  const { db, ...f } = await create_fixture_for_tests(t);
  assert.equal(f.place.run([f.order_for_tests("open", "0.7", f.sent_at + 10)]).state, "succeeded");
  const prior = f.order();
  const rejected = f.order_for_tests("rejected", "1", f.sent_at + 20);
  const summary = f.place.run([rejected]);
  assert.equal(summary.state, "conflict");
  assert.equal(summary.history_complete, false);
  assert.equal(f.order()?.filled_quantity, "0.3");
  assert.deepEqual(f.order(), prior);
  assert.equal(f.place.job(), "queued");
  assert.ok(f.place.state()?.manual_review_requested_at);
  assert.equal(f.place.run([rejected]).state, "conflict");
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:manual_review'").get()?.n, 1);
});

for (const { side, price } of [{ side: "buy", price: "120" }, { side: "sell", price: "80" }] as const) {
  test(`Testnet ${side} fill cannot cross its limit`, async t => {
    const { db, ...f } = await create_fixture_for_tests(t, { side });
    const at = f.sent_at + 10;
    const summary = f.place.run([f.order_for_tests("filled", "0", at)], [f.fill_for_tests(at, "1", price)]);
    assert.equal(summary.state, "conflict");
    assert.equal(summary.history_complete, false);
    assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  });
}

test("Testnet detects executions already in excess of the snapshot's cumulative quantity", async t => {
  const { db, ...f } = await create_fixture_for_tests(t);
  const at = f.sent_at + 20;
  const summary = f.place.run([f.order_for_tests("open", "0.7", at)], [f.fill_for_tests(at - 1, "0.4", "95")]);
  assert.equal(summary.state, "conflict");
  assert.equal(summary.history_complete, false);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
});

test("Testnet accepts later fills, matching duplicates, and an older compatible open snapshot", async t => {
  const { db, ...f } = await create_fixture_for_tests(t, { side: "sell" });
  const at = f.sent_at + 20;
  const first = f.fill_for_tests(at - 1, "0.3", "105");
  const next = f.fill_for_tests(at + 1, "0.2", "110");
  assert.deepEqual(f.place.run([f.order_for_tests("open", "0.7", at)], [first, next, next]).orders,
    [{ status: "partially_filled", verified_fill_quantity: "0.5" }]);
  assert.equal(f.place.run([f.order_for_tests("open", "1", at - 2)], [first]).state, "succeeded");
  assert.equal(f.order()?.filled_quantity, "0.3");
  const final = f.fill_for_tests(at + 2, "0.5", "100");
  assert.equal(f.place.run([f.order_for_tests("filled", "0", at + 2)], [first, next, final]).history_complete, true);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 3);
});

test("Testnet cannot ignore an older rejection that contradicts newer, known execution", async t => {
  const { db, ...f } = await create_fixture_for_tests(t);
  const at = f.sent_at + 20;
  f.place.run([f.order_for_tests("open", "0.7", at)]);
  assert.equal(f.place.run([f.order_for_tests("rejected", "1", at - 1)]).state, "conflict");
  assert.equal(f.order()?.filled_quantity, "0.3");
});

test("Testnet freezes conflicting duplicated fill identities and preserves old fills", async t => {
  const { db, ...f } = await create_fixture_for_tests(t);
  const at = f.sent_at + 20;
  const status = f.order_for_tests("open", "0.7", at);
  const fill = f.fill_for_tests(at, "0.3");
  assert.equal(f.place.run([status], [fill]).state, "succeeded");
  assert.equal(f.place.run([status], [fill, { ...fill, px: "99" }]).state, "conflict");
  assert.deepEqual(db.prepare("SELECT quantity,price FROM fills").all().map(row => [row.quantity, row.price]), [["0.3", "100"]]);
});

test("Testnet can link an independently visible child later, and freezes conflicting parent/child OIDs", async t => {
  const { db, ...f } = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 20;
  const child_status = f.order_for_tests("open", "1", at, { identity: child, oid: 43 });
  assert.equal(f.place.run([child_status]).state, "unknown");
  const parent_status = f.order_for_tests("open", "0.7", at);
  assert.equal(f.place.run([parent_status]).state, "succeeded");
  assert.equal(db.prepare("SELECT parent_order_id FROM orders WHERE exchange_order_id='43'").get()?.parent_order_id, f.order()?.id);
  const conflict = f.order_for_tests("open", "1", at + 1, { identity: child, oid: 42 });
  assert.equal(f.place.run([parent_status, conflict]).state, "conflict");
  assert.equal(f.place.job(), "queued");
});

function build_report_for_tests(identity: TestnetOrderIdentity, oid: string, echoed = true) {
  return { role: identity.role, cloid: identity.cloid, state: "resting", exchange_order_id: oid,
    ...(echoed && { echoed_cloid: identity.cloid }) };
}

test("Testnet retains an uncovered sibling fill until it can prove a terminal parent quantity conflict", async t => {
  const f = await create_fixture_for_tests(t, { grouped: "both" });
  const at = f.sent_at + 20;
  const parent_status = f.order_for_tests("marginCanceled", "0.45", at);
  const stop_status = f.order_for_tests("open", "0.63", at + 2, { identity: stop_loss, oid: 44, native: {
    timestamp: at + 1, isTrigger: false, triggerPx: "0", orderType: "Stop Limit", triggerCondition: "Triggered", tif: "Gtc",
  } });
  const parent_fill = f.fill_for_tests(at - 1, "0.55");
  const stop_fill = { ...f.fill_for_tests(at + 2, "0.37", "80", 2), side: "A", oid: 44 };
  const sibling_fill = { ...f.fill_for_tests(at + 3, "0.20", "120", 3), side: "A", oid: 43 };
  f.place.record_receipt_for_tests([build_report_for_tests(child, "43")]);
  assert.equal(f.place.run([parent_status, stop_status], [parent_fill, stop_fill]).state, "succeeded");
  const saved = () => f.db.prepare("SELECT quantity FROM fills ORDER BY executed_at").all().map(row => row.quantity);
  assert.deepEqual(saved(), ["0.55", "0.37"]);

  const full_page = [sibling_fill, ...Array.from({ length: 1999 }, (_, tid) => ({ ...sibling_fill, coin: "ETH", tid }))];
  const pending = f.place.run([], full_page);
  assert.equal(pending.state, "succeeded");
  assert.equal(pending.history_complete, false);
  const progress = () => f.db.prepare(`SELECT error_json->>'$.history' history,
    json_array_length(error_json,'$.pending_fills') pending FROM jobs WHERE attempt_id=?`).get(f.place.attempt_ref);
  assert.equal(progress()?.pending, 1);
  await f.restart_for_tests();
  assert.deepEqual(f.place.run([], null), pending);
  assert.equal(progress()?.pending, 1);
  assert.deepEqual(saved(), ["0.55", "0.37"]);

  for (let page = 0; page < 2 && progress()?.history; page++) {
    const result = f.place.run([], ({ start_ms, end_ms }) =>
      [parent_fill, stop_fill, sibling_fill].filter(fill => fill.time >= start_ms && fill.time <= end_ms));
    if (result.state === "conflict") break;
  }
  const archive = f.db.prepare(`SELECT content_json->>'$.quantity_conflict.parent_limit' parent_limit,
    content_json->>'$.quantity_conflict.child_quantity' child_quantity,content_json->>'$.fills[0].fact.quantity' pending_quantity
    FROM context_records WHERE source='hyperliquid:testnet:fill_conflict'`).get();
  assert.deepEqual({ ...archive }, { parent_limit: "0.55", child_quantity: "0.57", pending_quantity: "0.2" });
  await f.restart_for_tests();
  assert.equal(f.place.run([], null).state, "conflict");
  assert.deepEqual(saved(), ["0.55", "0.37"]);
  assert.equal(f.db.prepare("SELECT 1 FROM orders WHERE exchange_order_id='43'").get(), undefined);
  assert.equal(f.place.notices_for_tests().filter(kind => kind === "manual_review").length, 1);
});

const ioc_parent = testnet_order_identity.parse({ role: "parent", cloid: `0x${"83".repeat(16)}`, quantity: "1", price: "100",
  side: "buy", reduce_only: true, time_in_force: "Ioc" });
const ioc_limit = { orderType: "Limit", triggerCondition: "N/A", tif: "Ioc" };

for (const owner of ["submission receipt", "saved order", "another attempt"] as const) {
  test(`Testnet IOC preserves an untyped OID conflict across restart (${owner})`, async t => {
    const f = await create_fixture_for_tests(t);
    const place = f.place_group_for_tests([ioc_parent]);
    const at = f.sent_at + 20;
    const typed = f.order_for_tests("filled", "0", at, { identity: ioc_parent, oid: 10, native: ioc_limit });
    if (owner === "submission receipt") place.record_receipt_for_tests([build_report_for_tests(ioc_parent, "10", false)]);
    if (owner === "saved order") assert.equal(place.run([typed], null).state, "succeeded");
    if (owner === "another attempt") assert.equal(f.place.run([f.order_for_tests("open", "1", at, { oid: 11 })], null).state, "succeeded");
    const saved = f.db.prepare("SELECT * FROM orders").all();
    const untyped = f.order_for_tests("filled", "0", at, { identity: ioc_parent, oid: 11, native: { ...ioc_limit, tif: undefined } });
    const fill = { ...f.fill_for_tests(at, "1"), oid: 10 };
    const conflict = place.run([untyped], [fill]);
    assert.equal(conflict.state, "conflict");
    assert.equal(conflict.history_complete, false);
    assert.equal(place.job(), "queued");
    assert.deepEqual(place.notices_for_tests(), ["manual_review"]);
    if (owner !== "another attempt") {
      assert.equal(f.db.prepare(`SELECT entry.value->>'$.observation.fact.exchange_order_id' oid
        FROM context_records r, json_each(r.content_json,'$.snapshots') entry
        WHERE r.source='hyperliquid:testnet:fill_conflict' AND r.scope_json->>'attempt_ref'=?`).get(place.attempt_ref)?.oid, "11");
    }

    await f.restart_for_tests();
    assert.equal(place.run([typed], [fill]).state, "conflict");
    assert.deepEqual(f.db.prepare("SELECT * FROM orders").all(), saved);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    assert.deepEqual(place.notices_for_tests(), ["manual_review"]);
  });
}

for (const owner of ["submission receipt", "saved order", "unconfirmed OID"] as const) {
  test(`Testnet IOC waits for type evidence and books only the verified OID (${owner})`, async t => {
    const f = await create_fixture_for_tests(t);
    const place = f.place_group_for_tests([ioc_parent]);
    const at = f.sent_at + 20;
    const typed = f.order_for_tests("filled", "0", at, { identity: ioc_parent, oid: 10, native: ioc_limit });
    if (owner === "submission receipt") place.record_receipt_for_tests([build_report_for_tests(ioc_parent, "10", false)]);
    if (owner === "saved order") assert.equal(place.run([typed], null).state, "succeeded");
    const saved = f.db.prepare("SELECT * FROM orders").all();
    const untyped = f.order_for_tests("filled", "0", at, { identity: ioc_parent, oid: owner === "unconfirmed OID" ? 11 : 10,
      native: { ...ioc_limit, tif: undefined } });
    const fill = { ...f.fill_for_tests(at, "1"), oid: 10 };
    const unrelated_fill = { ...f.fill_for_tests(at, "1", "100", 2), oid: 11 };
    const unknown = place.run([untyped], [fill, unrelated_fill]);
    assert.equal(unknown.state, "unknown");
    assert.equal(unknown.history_complete, false);
    assert.deepEqual(f.db.prepare("SELECT * FROM orders").all(), saved);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    assert.deepEqual(place.notices_for_tests(), []);

    await f.restart_for_tests();
    const resolved = place.run([typed]);
    assert.equal(resolved.state, "succeeded");
    assert.equal(resolved.history_complete, true);
    assert.deepEqual(f.db.prepare(`SELECT o.exchange_order_id oid,f.quantity FROM fills f JOIN orders o ON o.id=f.order_id`).all()
      .map(row => ({ ...row })), [{ oid: "10", quantity: "1" }]);
    assert.deepEqual(place.notices_for_tests(), ["fill"]);
  });
}

for (const resume of ["without restart", "after restart", "after upgrade"] as const) {
  test(`Testnet IOC retains missing type evidence through query timeouts ${resume}`, async t => {
    const f = await create_fixture_for_tests(t, { telegram: true });
    const place = f.place_group_for_tests([ioc_parent]);
    const at = f.sent_at + 20;
    const typed = f.order_for_tests("filled", "0", at, { identity: ioc_parent, oid: 10, native: ioc_limit });
    const untyped = f.order_for_tests("filled", "0", at, { identity: ioc_parent, oid: 10, native: { ...ioc_limit, tif: undefined } });
    const fill = { ...f.fill_for_tests(at, "1"), oid: 10 };
    assert.equal(place.run([typed], null).state, "succeeded");
    const saved = f.db.prepare("SELECT * FROM orders").all();

    function assert_pending_for_tests(summary: ReturnType<typeof place.run>, notices: string[] = []) {
      assert.deepEqual(summary, { state: "unknown", history_complete: false, protection: "not_requested", orders: [{ status: "unknown" }] });
      assert.equal(place.job(), "queued");
      assert.deepEqual(f.db.prepare("SELECT * FROM orders").all(), saved);
      assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
      assert.deepEqual(place.notices_for_tests(), notices);
    }

    assert_pending_for_tests(place.run([untyped], [fill]));
    if (resume === "after upgrade") {
      f.db.prepare("UPDATE jobs SET error_json=json_remove(error_json,'$.pending_ioc_type') WHERE attempt_id=?").run(place.attempt_ref);
    }
    if (resume !== "without restart") await f.restart_for_tests();
    assert_pending_for_tests(place.run([]));
    assert_pending_for_tests(place.run([untyped]), ["manual_review"]);
    assert_pending_for_tests(place.run([], null), ["manual_review"]);
    const foreign = { ...typed, scope: { ...f.scope, external_account_id: `0x${"98".repeat(20)}` } };
    assert_pending_for_tests(place.run([foreign]), ["manual_review"]);

    const verified = place.run([typed], null);
    assert.equal(verified.state, "succeeded");
    assert.equal(verified.history_complete, false);
    assert.deepEqual(place.notices_for_tests(), ["manual_review", "fill"]);
    const resolved = place.run([], [fill, fill]);
    assert.equal(resolved.state, "succeeded");
    assert.equal(resolved.history_complete, true);
    assert.equal(place.job(), "succeeded");
    assert.deepEqual(f.db.prepare(`SELECT o.exchange_order_id oid,f.quantity FROM fills f JOIN orders o ON o.id=f.order_id`).all()
      .map(row => ({ ...row })), [{ oid: "10", quantity: "1" }]);
    assert.deepEqual(place.notices_for_tests(), ["manual_review", "fill"]);
  });
}

test("Testnet GTC can book a fill from a saved order when the status query times out", async t => {
  const f = await create_fixture_for_tests(t);
  const at = f.sent_at + 20;
  const typed = f.order_for_tests("filled", "0", at, { native: { ...ioc_limit, tif: "Gtc" } });
  const untyped = f.order_for_tests("filled", "0", at, { native: { ...ioc_limit, tif: undefined } });
  assert.equal(f.place.run([typed], null).state, "succeeded");
  assert.equal(f.place.run([untyped], null).state, "succeeded");
  const resolved = f.place.run([], [f.fill_for_tests(at, "1")]);
  assert.equal(resolved.state, "succeeded");
  assert.equal(resolved.history_complete, true);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.deepEqual(f.place.notices_for_tests(), ["fill"]);
});

for (const tif of ["Ioc", undefined]) {
  test(`Testnet IOC rejects siblingFilledCanceled with ${tif ?? "missing TIF"} for a single order`, async t => {
    const f = await create_fixture_for_tests(t);
    const place = f.place_group_for_tests([ioc_parent]);
    const at = f.sent_at + 20;
    place.record_receipt_for_tests([build_report_for_tests(ioc_parent, "10", false)]);
    const impossible = f.order_for_tests("siblingFilledCanceled", "1", at, { identity: ioc_parent, oid: 10, native: { ...ioc_limit, tif } });
    assert.equal(place.run([impossible]).state, "conflict");
    await f.restart_for_tests();
    const valid = f.order_for_tests("filled", "0", at, { identity: ioc_parent, oid: 10, native: ioc_limit });
    assert.equal(place.run([valid], [{ ...f.fill_for_tests(at, "1"), oid: 10 }]).state, "conflict");
    assert.equal(f.db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    assert.deepEqual(place.notices_for_tests(), ["manual_review"]);
  });
}

for (const reverse of [false, true]) {
  test(`Testnet OID ownership rejects ${reverse ? "parent" : "child"} evidence when the echoed owner query times out`, async t => {
    const { db, ...f } = await create_fixture_for_tests(t, { grouped: true });
    const owner = reverse ? child : f.parent;
    const other = reverse ? f.parent : child;
    f.place.record_receipt_for_tests([build_report_for_tests(owner, "42")]);
    // A timed-out owner lookup is absent from the batch, just as in the reconciliation worker.
    const observation = f.order_for_tests(reverse ? "marginCanceled" : "rejected", "1", f.sent_at + 20, { identity: other });
    const summary = f.place.run([observation]);
    assert.equal(summary.state, "conflict");
    assert.equal(summary.history_complete, false);
    assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:rest_order_status'").get()?.n, 0);
    assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
    assert.ok(f.place.state()?.manual_review_requested_at);
    assert.equal(f.place.job(), "queued");
    assert.equal(f.place.run([observation]).state, "conflict");
    assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
  });

  test(`Testnet OID ownership checks a late ${reverse ? "child" : "parent"} receipt against saved facts without new status reads`, async t => {
    const { db, ...f } = await create_fixture_for_tests(t, { grouped: true });
    const owner = reverse ? child : f.parent;
    const other = reverse ? f.parent : child;
    const initial = f.place.run([f.order_for_tests(reverse ? "open" : "rejected", "1", f.sent_at + 20, { identity: other })]);
    assert.deepEqual(f.place.notices_for_tests(), []);
    assert.equal(initial.protection, "unknown");
    const saved = db.prepare("SELECT * FROM orders").all();
    assert.equal(saved.length, 1);
    f.place.record_receipt_for_tests([build_report_for_tests(owner, "42")]);
    const summary = f.place.run([]);
    assert.equal(summary.state, "conflict");
    assert.equal(summary.history_complete, false);
    assert.deepEqual(db.prepare("SELECT * FROM orders").all(), saved);
    assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
    assert.ok(f.place.state()?.manual_review_requested_at);
    assert.equal(f.place.job(), "queued");
  });
}

test("Testnet OID ownership rejects duplicate echoed owners in one receipt even when all status reads time out", async t => {
  const { db, ...f } = await create_fixture_for_tests(t, { grouped: true });
  f.place.record_receipt_for_tests([build_report_for_tests(f.parent, "42"), build_report_for_tests(child, "42")]);
  assert.equal(f.place.run([]).state, "conflict");
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
  assert.ok(f.place.state()?.manual_review_requested_at);
});

test("Testnet OID ownership rolls back all facts and notices from conflicting status reads in one batch", async t => {
  const { db, ...f } = await create_fixture_for_tests(t, { grouped: true });
  const summary = f.place.run([f.order_for_tests("marginCanceled", "1", f.sent_at + 20),
    f.order_for_tests("rejected", "1", f.sent_at + 20, { identity: child })]);
  assert.equal(summary.state, "conflict");
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
});

for (const echoed of [false, true]) {
  test(`Testnet OID ownership completes a group with ${echoed ? "matching echoed identities" : "reordered unbound array slots"}`, async t => {
    const { db, ...f } = await create_fixture_for_tests(t, { grouped: true });
    f.place.record_receipt_for_tests([build_report_for_tests(f.parent, echoed ? "42" : "43", echoed),
      build_report_for_tests(child, echoed ? "43" : "42", echoed)]);
    const at = f.sent_at + 20;
    const summary = f.place.run([f.order_for_tests("filled", "0", at),
      f.order_for_tests("rejected", "1", at, { identity: child, oid: 43 })], [f.fill_for_tests(at, "1")]);
    assert.equal(summary.state, "succeeded");
    assert.equal(summary.history_complete, true);
    assert.equal(f.place.job(), "succeeded");
    assert.equal(f.place.state()?.manual_review_requested_at, null);
    assert.equal(db.prepare("SELECT parent_order_id FROM orders WHERE exchange_order_id='43'").get()?.parent_order_id, f.order()?.id);
    assert.deepEqual(f.place.notices_for_tests().sort(), ["fill", "protection_failed"]);
  });
}

test("Testnet reports a verified child rejection after restart while the parent lookup keeps timing out", async t => {
  const f = await create_fixture_for_tests(t, { grouped: "both" });
  const at = f.sent_at + 20;
  const rejected = f.order_for_tests("rejected", "1", at, { identity: child, oid: 43 });
  f.place.record_receipt_for_tests([build_report_for_tests(f.parent, "42"), build_report_for_tests(stop_loss, "44")]);
  assert.equal(f.place.run([rejected], null).protection, "unknown");
  assert.deepEqual(f.place.notices_for_tests(), []);
  await f.restart_for_tests();
  const covered = f.place.run([]);
  assert.equal(covered.state, "unknown");
  assert.equal(covered.protection, "insufficient");
  assert.equal(covered.history_complete, false);
  assert.equal(f.place.job(), "queued");
  assert.deepEqual(f.place.notices_for_tests(), ["protection_failed"]);
  assert.equal(f.place.run([]).protection, "insufficient");
  assert.deepEqual(f.place.notices_for_tests(), ["protection_failed", "manual_review"]);
});

test("Testnet OID ownership reports a saved rejection once a distinct parent OID is verified", async t => {
  const { db, ...f } = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 20;
  const rejected = f.order_for_tests("rejected", "1", at, { identity: child, oid: 43 });
  const initial = f.place.run([rejected]);
  assert.deepEqual(f.place.notices_for_tests(), []);
  assert.equal(initial.protection, "unknown");

  const verified = f.place.run([f.order_for_tests("filled", "0", at)], [f.fill_for_tests(at, "1")]);
  assert.equal(verified.protection, "insufficient");
  assert.equal(verified.history_complete, true);
  assert.equal(f.place.job(), "succeeded");
  assert.equal(db.prepare("SELECT parent_order_id FROM orders WHERE exchange_order_id='43'").get()?.parent_order_id, f.order()?.id);
  assert.deepEqual(f.place.notices_for_tests().sort(), ["fill", "protection_failed"]);
});

for (const conflict of [false, true]) {
  test(`Testnet OID ownership rechecks a completed group when a ${conflict ? "conflicting" : "matching"} receipt arrives late`, async t => {
    const { db, ...f } = await create_fixture_for_tests(t, { grouped: true });
    const at = f.sent_at + 20;
    const initial = f.place.run([f.order_for_tests("filled", "0", at),
      f.order_for_tests("rejected", "1", at, { identity: child, oid: 43 })], [f.fill_for_tests(at, "1")]);
    assert.equal(initial.history_complete, true);
    assert.equal(f.place.job(), "succeeded");
    const prior = f.place.state();
    const saved = db.prepare("SELECT * FROM orders").all();
    f.place.record_receipt_for_tests([build_report_for_tests(f.parent, conflict ? "43" : "42")]);
    assert.equal(f.place.job(), "queued");
    assert.deepEqual(f.place.state(), prior);
    const summary = f.place.run([]);
    assert.equal(summary.state, conflict ? "conflict" : "succeeded");
    assert.equal(summary.history_complete, !conflict);
    assert.deepEqual(db.prepare("SELECT * FROM orders").all(), saved);
    assert.deepEqual(f.place.notices_for_tests().sort(), conflict ? ["fill", "manual_review", "protection_failed"] : ["fill", "protection_failed"]);
    const next_job = f.place.job();
    // A duplicate sender callback must neither replace the original receipt nor requeue settled work.
    f.place.record_receipt_for_tests([build_report_for_tests(f.parent, "99")]);
    assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:submission'").get()?.n, 1);
    assert.equal(f.place.job(), next_job);
  });
}

test("Testnet v15 reconciles a sent cancel through a converted open, partial and filled child across restart", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 10;
  const child = { identity: f.take_profit, oid: 43 };
  f.place.run([f.order_for_tests("filled", "0", at),
    f.order_for_tests("open", "1", at, { ...child, native: { orderType: "Take Profit Limit" } })], [f.fill_for_tests(at, "1")]);
  const cancel = f.cancel_protection_for_tests(child.identity, child.oid, at, "acknowledged");
  const activated_at = f.cancel_at + 10;
  const converted = { ...child, native: triggered_limit_for_tests(activated_at) };
  const opened = f.order_for_tests("open", "1", activated_at, converted);
  const partial = f.order_for_tests("open", "0.75", activated_at, converted);
  const count = () => f.db.prepare(`SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:cancel_target_status'`).get()?.n;
  assert.equal(cancel.run([opened]).state, "unknown");
  assert.equal(count(), 1);
  assert.equal(f.place.run([opened]).orders[1]?.status, "open");
  assert.equal(cancel.run([partial]).orders[0]?.status, "partially_filled");
  const partial_group = f.place.run([partial]);
  assert.equal(partial_group.state, "succeeded");
  assert.deepEqual(partial_group.orders[1], { status: "partially_filled", verified_fill_quantity: "0" });
  await f.restart_for_tests();
  const delayed_trigger = f.order_for_tests("triggered", "1", activated_at, converted);
  assert.deepEqual(f.place.run([delayed_trigger]), partial_group);
  assert.deepEqual(f.place.run([opened]), partial_group);
  assert.deepEqual(f.place.run([partial]), partial_group);
  assert.equal(cancel.run([delayed_trigger]).orders[0]?.status, "partially_filled");
  assert.equal(cancel.run([opened]).orders[0]?.status, "partially_filled");
  assert.equal(cancel.run([partial]).orders[0]?.status, "partially_filled");
  assert.equal(count(), 3);
  const filled = f.order_for_tests("filled", "0", activated_at + 20, converted);
  assert.equal(cancel.run([filled]).state, "failed");
  assert.equal(cancel.job(), "succeeded");
  assert.equal(count(), 4);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  const first_fill = { ...f.fill_for_tests(activated_at, "0.25", "120", 2), oid: child.oid, side: "A" };
  const last_fill = { ...first_fill, time: activated_at + 20, sz: "0.75", tid: 3 };
  const group = f.place.run([filled], [last_fill, first_fill, last_fill]);
  assert.equal(group.state, "succeeded");
  assert.equal(group.history_complete, true);
  assert.deepEqual(group.orders[1], { status: "filled", verified_fill_quantity: "1" });
  assert.deepEqual(f.place.notices_for_tests(), ["fill", "fill", "fill"]);
  assert.equal(f.register_place_for_tests(f.approve_next_place_for_tests())?.kind, "dispatch");
});

test("Testnet v15 archives only verified cancel conflict snapshots with their observation time and old evidence", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 10;
  const child = { identity: f.take_profit, oid: 43 };
  f.place.run([f.order_for_tests("filled", "0", at),
    f.order_for_tests("open", "1", at, { ...child, native: { orderType: "Take Profit Limit" } })], [f.fill_for_tests(at, "1")]);
  const cancel = f.cancel_protection_for_tests(child.identity, child.oid, at, "acknowledged");
  const activated_at = f.cancel_at + 10;
  assert.equal(cancel.run([f.order_for_tests("triggered", "1", activated_at, {
    ...child, native: triggered_limit_for_tests(activated_at),
  })]).state, "unknown");
  const old_ref = f.db.prepare(`SELECT id FROM context_records WHERE source='hyperliquid:testnet:cancel_target_status'`).get()?.id;
  assert.ok(old_ref);
  const original = f.db.prepare("SELECT * FROM orders WHERE exchange_order_id='43'").get();
  const observations = () => f.db.prepare(`SELECT s.value->>'$.observation.fact.native_status' status,
    s.value->>'$.observation.fact.remaining_quantity' remaining, s.value->>'$.observed_at_ms' observed_at
    FROM context_records r, json_each(r.content_json,'$.snapshots') s WHERE r.scope_json->>'attempt_ref'=?
      AND r.source='hyperliquid:testnet:fill_conflict' ORDER BY r.rowid`).all(cancel.attempt_ref).map(row => ({ ...row }));
  const observed_at = activated_at + 50;
  const incompatible = { ...child, observed_at, native: triggered_limit_for_tests(activated_at + 1) };
  const wrong_oid = f.order_for_tests("marginCanceled", "0.75", activated_at + 20, { ...incompatible, oid: 44 });
  const wrong_type = f.order_for_tests("marginCanceled", "0.75", activated_at + 20,
    { ...incompatible, native: triggered_limit_for_tests(activated_at + 1, "Stop Limit") });
  const canceled = f.order_for_tests("canceled", "0.75", activated_at + 20, incompatible);
  assert.equal(cancel.run([canceled]).state, "conflict");
  assert.deepEqual(observations(), [{ status: "canceled", remaining: "0.75", observed_at }]);
  const basis_refs = () => f.db.prepare(`SELECT content_json->'$.basis.order_observations' refs FROM context_records
    WHERE scope_json->>'attempt_ref'=? AND source='hyperliquid:testnet:fill_conflict' ORDER BY rowid`)
    .all(cancel.attempt_ref).map(row => JSON.parse(z.string().parse(row.refs)));
  assert.deepEqual(basis_refs(), [[original?.last_observation_id, old_ref]]);
  await f.restart_for_tests();
  for (const status of [wrong_oid, wrong_type, canceled]) assert.equal(cancel.run([status]).state, "conflict");
  const next = f.order_for_tests("marginCanceled", "0.75", activated_at + 21, { ...incompatible, observed_at: observed_at + 1 });
  assert.equal(cancel.run([next]).state, "conflict");
  assert.deepEqual(observations(), [{ status: "canceled", remaining: "0.75", observed_at },
    { status: "marginCanceled", remaining: "0.75", observed_at: observed_at + 1 }]);
  assert.deepEqual(basis_refs(), [[original?.last_observation_id, old_ref], [original?.last_observation_id, old_ref]]);
  assert.deepEqual(f.db.prepare("SELECT * FROM orders WHERE exchange_order_id='43'").get(), original);
  assert.equal(f.db.prepare("SELECT count(*) n FROM orders WHERE exchange_order_id='44'").get()?.n, 0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:cancel_target_status'").get()?.n, 1);
  assert.deepEqual(f.place.notices_for_tests(), ["fill"]);
  assert.deepEqual(cancel.notices_for_tests(), ["manual_review"]);
});

for (const { first, fill_offset } of [
  { first: "OID rejection", fill_offset: 10 }, { first: "deferred fill", fill_offset: 10 }, { first: "same CLOID round", fill_offset: 10 },
  { first: "OID rejection", fill_offset: 20 }, { first: "deferred fill", fill_offset: 25 }, { first: "same CLOID round", fill_offset: 25 },
] as const) {
  test(`Testnet v16 rejects an execution at ${fill_offset}ms with ${first} evidence`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const opened = f.sent_at + 20;
    const child = { identity: f.take_profit, oid: 43 };
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, child)]);
    const before = f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
    const early_fill = { ...f.fill_for_tests(opened + fill_offset, "0.25", "120", 2), oid: child.oid, side: "A" };
    const rejection = (by_oid: boolean) => f.order_for_tests("perpMarginRejected", "0.75", opened + 30,
      { ...child, by_oid, native: triggered_limit_for_tests(opened + 20) });
    if (first === "deferred fill") {
      assert.equal(f.place.run([], [early_fill]).orders[1]?.verified_fill_quantity, "0");
      assert.equal(JSON.parse(z.string().parse(f.db.prepare(`SELECT error_json FROM jobs WHERE attempt_id=?`)
        .get(f.place.attempt_ref)?.error_json)).pending_fills.length, 1);
    }
    if (first !== "same CLOID round") {
      assert.ok(f.record_cancel_preflight_for_tests(child.identity, child.oid, opened, rejection(true)));
    }
    await f.restart_for_tests();
    const result = f.place.run(first === "same CLOID round" ? [rejection(false)] : [],
      first === "deferred fill" ? [] : [early_fill]);
    assert.deepEqual([result.state, result.history_complete], ["conflict", false]);
    assert.deepEqual(f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all(), before);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
    const evidence = z.string().parse(f.db.prepare(`SELECT content_json FROM context_records
      WHERE source='hyperliquid:testnet:fill_conflict'`).get()?.content_json);
    assert.match(evidence, /"executed_at"/u);
    if (first !== "same CLOID round") {
      const ref = z.uuid().parse(f.db.prepare(`SELECT id FROM context_records WHERE source='hyperliquid:testnet:cancel_preflight_status'`).get()?.id);
      assert.ok(JSON.parse(evidence).basis.order_observations.includes(ref));
    }
    await f.restart_for_tests();
    assert.equal(f.place.run([]).state, "conflict");
    assert.equal(f.register_place_for_tests(f.approve_next_place_for_tests()), undefined);
  });
}

for (const rejection_first of [false, true]) {
  test(`Testnet v16 checks independent cumulative quantity against OID rejection (rejection first: ${rejection_first})`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const opened = f.sent_at + 20;
    const child = { identity: f.take_profit, oid: 43 };
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, child)], [f.fill_for_tests(opened, "1")]);
    const cancel = f.cancel_protection_for_tests(child.identity, child.oid, opened, "acknowledged");
    const converted = { ...child, native: triggered_limit_for_tests(f.cancel_at + 10) };
    const partial = f.order_for_tests("open", "0.75", f.cancel_at + 20, converted);
    const rejection = f.order_for_tests("perpMarginRejected", "0.75", f.cancel_at + 30, { ...converted, by_oid: true });
    const preflight = () => f.record_cancel_preflight_for_tests(child.identity, child.oid, opened, rejection);
    if (rejection_first) assert.ok(preflight());
    const independent = cancel.run([partial]);
    assert.equal(independent.state, rejection_first ? "conflict" : "unknown");
    if (!rejection_first) {
      assert.ok(preflight());
      assert.deepEqual(f.place.notices_for_tests(), ["fill", "manual_review"]);
      await f.restart_for_tests();
      assert.equal(f.place.run([]).state, "conflict");
    }
    assert.equal(f.db.prepare("SELECT status FROM orders WHERE exchange_order_id='43'").get()?.status, "open");
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
    assert.equal(f.register_place_for_tests(f.approve_next_place_for_tests()), undefined);
  });
}

for (const source of ["OID preflight", "CLOID group", "CLOID cancel"] as const) {
  for (const { name, first_offset, last_offset, status, conflict } of [
    { name: "first execution before conversion", first_offset: -1, last_offset: 0, status: "marginCanceled", conflict: true },
    { name: "first execution before conversion", first_offset: -1, last_offset: 0, status: "canceled", conflict: true },
    { name: "last execution after cancellation", first_offset: 0, last_offset: 11, status: "marginCanceled", conflict: true },
    { name: "executions at both boundaries", first_offset: 0, last_offset: 10, status: "marginCanceled", conflict: false },
    { name: "executions at both boundaries", first_offset: 0, last_offset: 10, status: "canceled", conflict: false },
  ] as const) {
    test(`Testnet v16 checks ${status} from ${source} with ${name}`, async t => {
      // Use one clock for the synthetic evidence, history cursor and reconciliation reads.
      t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
      const f = await create_fixture_for_tests(t, { grouped: true });
      const opened = f.sent_at + 20;
      const child = { identity: f.take_profit, oid: 43 };
      f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, child)], [f.fill_for_tests(opened, "1")]);
      const cancel = source === "CLOID cancel" ? f.cancel_protection_for_tests(child.identity, child.oid, opened, "acknowledged") : undefined;
      const converted_at = f.cancel_at + 10;
      const fills = [first_offset, last_offset].map((offset, index) => ({ ...f.fill_for_tests(converted_at + offset, "0.25", "120", index + 2),
        oid: child.oid, side: "A" }));
      assert.equal(f.place.run([], fills).orders[1]?.verified_fill_quantity, "0.5");
      const before = f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
      const terminal = f.order_for_tests(status, "0.5", converted_at + 10, {
        ...child, by_oid: source === "OID preflight", native: triggered_limit_for_tests(converted_at),
      });
      await f.restart_for_tests();
      if (source === "OID preflight") {
        assert.ok(f.record_cancel_preflight_for_tests(child.identity, child.oid, opened, terminal));
        assert.equal(f.place.notices_for_tests().includes("manual_review"), conflict);
      } else if (cancel) {
        assert.equal(cancel.run([terminal]).state, conflict ? "conflict" : status === "canceled" ? "succeeded" : "failed");
        assert.equal(cancel.job(), conflict ? "queued" : "succeeded");
        assert.equal(cancel.notices_for_tests().includes("manual_review"), conflict);
      } else {
        assert.equal(f.place.run([terminal]).state, conflict ? "conflict" : "succeeded");
      }
      assert.equal(f.place.notices_for_tests().includes("account_anomaly"), !conflict && status === "marginCanceled");
      assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 3);
      if (conflict || source !== "CLOID group") assert.deepEqual(f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all(), before);
    });
  }
}

for (const { trigger_offset, terminal_first } of [
  { trigger_offset: -10, terminal_first: false }, { trigger_offset: 0, terminal_first: false },
  { trigger_offset: 10, terminal_first: false }, { trigger_offset: -10, terminal_first: true },
  { trigger_offset: 0, terminal_first: true }, { trigger_offset: 10, terminal_first: true },
] as const) {
  test(`Testnet v16 reconciles acknowledged cancel with native trigger ${trigger_offset}ms from approval (terminal first: ${terminal_first})`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const opened = f.cancel_at - 100;
    const child = { identity: f.take_profit, oid: 43 };
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, child)], [f.fill_for_tests(opened, "1")]);
    const cancel = f.cancel_protection_for_tests(child.identity, child.oid, opened, "acknowledged");
    const triggered = f.order_for_tests("triggered", "1", opened + trigger_offset, child);
    const terminal = f.order_for_tests("canceled", "1", f.cancel_at + 20, child);
    if (terminal_first) {
      assert.equal(cancel.run([terminal]).state, "succeeded");
      const settled = cancel.state();
      await f.restart_for_tests();
      const before = f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
      const older_open = f.order_for_tests("open", "1", opened - 15, child);
      assert.equal(f.place.run([older_open]).state, "succeeded");
      const conflict = trigger_offset < 0;
      assert.equal(f.place.run([triggered]).state, conflict ? "conflict" : "succeeded");
      assert.deepEqual(f.place.notices_for_tests(), conflict ? ["fill", "manual_review"] : ["fill"]);
      if (conflict) {
        assert.deepEqual(f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all(), before);
        await f.restart_for_tests();
        assert.equal(f.place.run([]).state, "conflict");
        assert.equal(f.register_place_for_tests(f.approve_next_place_for_tests()), undefined);
      }
      assert.equal(cancel.job(), "succeeded");
      assert.deepEqual(cancel.state(), settled);
      return;
    }
    const first = cancel.run([triggered]);
    await f.restart_for_tests();
    const final = cancel.run([terminal]);
    const conflict = trigger_offset < 0;
    assert.deepEqual([first.state, final.state, cancel.job(), cancel.state()?.reconciliation_outcome, cancel.notices_for_tests()],
      conflict ? ["conflict", "conflict", "queued", "unknown", ["manual_review"]] : ["unknown", "succeeded", "succeeded", "succeeded", []]);
    if (conflict) assert.equal(f.register_place_for_tests(f.approve_next_place_for_tests()), undefined);
  });
}

for (const { source, native_status, fill_offset, conflict } of [
  { source: "independent", native_status: "perpMarginRejected", fill_offset: 0, conflict: true },
  { source: "independent", native_status: "canceled", fill_offset: 11, conflict: true },
  { source: "independent", native_status: "marginCanceled", fill_offset: -1, conflict: true },
  { source: "independent", native_status: "canceled", fill_offset: 10, conflict: false },
  { source: "preflight", native_status: "marginCanceled", fill_offset: 11, conflict: true },
  { source: "preflight", native_status: "marginCanceled", fill_offset: 10, conflict: false },
  { source: "group", native_status: "canceled", fill_offset: 11, conflict: true },
  { source: "group", native_status: "marginCanceled", fill_offset: 0, conflict: false },
] as const) {
  test(`Testnet compares a pending child fill at ${fill_offset}ms with ${source} ${native_status}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const opened = f.sent_at + 20;
    const target = { identity: f.take_profit, oid: 43 };
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target)]);
    const cancel = source === "independent" ? f.cancel_protection_for_tests(target.identity, target.oid, opened, "acknowledged") : undefined;
    const converted = f.cancel_at + 20;
    const terminal = f.order_for_tests(native_status, "0.75", converted + 10, { ...target, by_oid: source === "preflight",
      native: triggered_limit_for_tests(converted) });
    const fill = { ...f.fill_for_tests(converted + fill_offset, "0.25", "120", 2), oid: target.oid, side: "A" };
    assert.equal(f.place.run([], [fill, fill]).orders[1]?.verified_fill_quantity, "0");
    assert.equal(f.db.prepare("SELECT json_array_length(error_json,'$.pending_fills') n FROM jobs WHERE attempt_id=?")
      .get(f.place.attempt_ref)?.n, 1);
    const count_fills = () => f.db.prepare("SELECT count(*) n FROM fills").get()?.n;
    assert.equal(count_fills(), 0);
    await f.restart_for_tests();
    if (cancel) {
      assert.equal(cancel.run([terminal], null).state, conflict ? "conflict" : "succeeded");
      assert.equal(cancel.job(), conflict ? "queued" : "succeeded");
      assert.equal(cancel.notices_for_tests().includes("manual_review"), conflict);
      if (conflict) {
        assert.equal(cancel.state()?.reconciliation_outcome, "unknown");
        assert.equal(f.db.prepare("SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:cancel_target_status'").get()?.n, 0);
        assert.equal(f.db.prepare(`SELECT json_array_length(content_json,'$.fills') n FROM context_records
          WHERE source='hyperliquid:testnet:fill_conflict' AND scope_json->>'attempt_ref'=?`).get(cancel.attempt_ref)?.n, 1);
      }
    } else if (source === "preflight") {
      assert.ok(f.record_cancel_preflight_for_tests(target.identity, target.oid, opened, terminal));
      assert.equal(f.place.notices_for_tests().includes("manual_review"), conflict);
      await f.restart_for_tests();
      assert.equal(f.place.run([], null).state, conflict ? "conflict" : "succeeded");
    } else {
      assert.equal(f.place.run([terminal], null).state, conflict ? "conflict" : "succeeded");
    }
    assert.equal(count_fills(), 0);
    assert.equal(f.place.notices_for_tests().includes("account_anomaly"), !conflict && native_status === "marginCanceled");
    assert.equal(f.place.notices_for_tests().includes("protection_failed"), false);
    if (conflict) {
      await f.restart_for_tests();
      assert.equal(f.register_place_for_tests(f.approve_next_place_for_tests()), undefined);
      if (cancel) assert.equal(cancel.run([], null).state, "conflict");
    }
  });
}

for (const target_fill of [false, true]) {
  test(`Testnet checks a saturated millisecond without attributing a ${target_fill ? "target" : "sibling"} fill to the cancel`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const opened = f.sent_at + 20;
    const target = { identity: f.take_profit, oid: 43 };
    const sibling = { identity: f.stop, oid: 44 };
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target),
      f.order_for_tests("open", "1", opened, sibling)]);
    const cancel = f.cancel_protection_for_tests(target.identity, target.oid, opened, "acknowledged");
    const at = f.cancel_at + 40;
    const fill = { ...f.fill_for_tests(at, "0.25", target_fill ? "120" : "80", 2000), oid: target_fill ? target.oid : sibling.oid, side: "A" };
    const page = [fill, ...Array.from({ length: 1999 }, (_, tid) => ({ ...fill, coin: "ETH", tid }))];
    const progress = () => f.db.prepare(`SELECT error_json->>'$.first_saturated_ms' gap,
      json_array_length(error_json,'$.pending_fills') n FROM jobs WHERE attempt_id=?`).get(f.place.attempt_ref);
    for (let i = 0; i < 128 && progress()?.gap === null; i++) {
      assert.equal(f.place.run([], ({ start_ms, end_ms }) => start_ms <= at && at <= end_ms ? page : []).history_complete, false);
    }
    assert.deepEqual({ ...progress() }, { gap: at, n: 1 });
    await f.restart_for_tests();
    const terminal = f.order_for_tests("canceled", "1", at - 1, target);
    assert.equal(cancel.run([terminal], null).state, target_fill ? "conflict" : "succeeded");
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    assert.deepEqual(cancel.notices_for_tests(), target_fill ? ["manual_review"] : []);
    assert.deepEqual(f.place.notices_for_tests(), []);
  });
}

test("Testnet compares a deferred child fill beyond the placement job buffer with the independent terminal", async t => {
  const f = await create_fixture_for_tests(t, { grouped: "both", age_ms: day_ms + 5000 });
  const opened = f.sent_at + 20;
  const target = { identity: f.stop, oid: 44 };
  const sibling = { identity: f.take_profit, oid: 43 };
  const at = opened + day_ms;
  const phase_one = Array.from({ length: 1999 }, (_, tid) => ({ ...f.fill_for_tests(opened, "0.0004", "120", tid), oid: sibling.oid, side: "A" }));
  const phase_two = [at, at + 2].map((time, index) => ({ ...f.fill_for_tests(time, "0.1", "80", 2000 + index), oid: target.oid, side: "A" }));
  f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target),
    f.order_for_tests("open", "1", opened, sibling)], phase_one);
  const cancel = f.cancel_protection_for_tests(target.identity, target.oid, opened, "acknowledged");
  assert.equal(f.place.run([], phase_two).orders[2]?.verified_fill_quantity, "0");
  assert.equal(f.db.prepare(`SELECT json_array_length(error_json,'$.pending_fills') n FROM jobs WHERE attempt_id=?`)
    .get(f.place.attempt_ref)?.n, 2000);
  assert.equal(f.db.prepare(`SELECT content_json->>'$.fills[0].fact.executed_at' at FROM context_records
    WHERE source='hyperliquid:testnet:deferred_child_fills'`).get()?.at, at + 2);
  await f.restart_for_tests();
  const summary = cancel.run([f.order_for_tests("marginCanceled", "0.9", at + 1, target)], null);
  assert.equal(summary.state, "conflict");
  assert.equal(cancel.job(), "queued");
  assert.equal(cancel.state()?.reconciliation_outcome, "unknown");
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(f.place.notices_for_tests(), []);
  assert.deepEqual(cancel.notices_for_tests(), ["manual_review"]);
  assert.deepEqual(f.db.prepare(`SELECT entry.value->>'$.fact.executed_at' at FROM context_records r, json_each(r.content_json,'$.fills') entry
    WHERE r.source='hyperliquid:testnet:fill_conflict' ORDER BY at`).all().map(row => row.at), [at, at + 2]);
});

for (const observed_cancel_first of [false, true]) {
  test(`Testnet preserves a confirmed cancel when later evidence conflicts with the group (independent terminal first: ${observed_cancel_first})`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const opened = f.sent_at + 20;
    const target = { identity: f.take_profit, oid: 43 };
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target)]);
    const cancel = f.cancel_protection_for_tests(target.identity, target.oid, opened, "acknowledged");
    const at = f.cancel_at + 20;
    const terminal = f.order_for_tests("canceled", "1", at, target);
    if (observed_cancel_first) assert.equal(cancel.run([terminal], null).state, "succeeded");
    else assert.equal(f.place.run([terminal], null).state, "succeeded");
    await f.restart_for_tests();
    const late = { ...f.fill_for_tests(at + 1, "0.25", "120", 2), oid: target.oid, side: "A" };
    const queued = f.place.run([], [late]);
    assert.equal(queued.state, "conflict");
    assert.equal(queued.history_complete, false);
    assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    if (observed_cancel_first) {
      assert.equal(cancel.job(), "succeeded");
      assert.equal(cancel.state()?.reconciliation_outcome, "succeeded");
    } else {
      assert.equal(cancel.run([terminal], null).state, "conflict");
      assert.equal(cancel.job(), "queued");
      assert.equal(cancel.state()?.reconciliation_outcome, "unknown");
    }
  });
}

for (const cause of ["early trigger", "fill after terminal", "fill ID shared with an unrelated OID"] as const) {
  test(`Testnet holds an independent protected cancel after a group conflict from ${cause}`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const opened = f.cancel_at - 100;
    const target = { identity: f.take_profit, oid: 43 };
    const sibling = { identity: f.stop, oid: 44 };
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target),
      f.order_for_tests("open", "1", opened, sibling)], [f.fill_for_tests(opened, "1")]);
    const cancel = f.cancel_protection_for_tests(target.identity, target.oid, opened, "acknowledged");
    const sibling_cancel = f.cancel_protection_for_tests(sibling.identity, sibling.oid, opened, "acknowledged");
    const at = f.cancel_at + 20;
    const fill = { ...f.fill_for_tests(at + 1, "0.25", "120", 2), oid: target.oid, side: "A" };
    const before = f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
    const conflict = cause === "early trigger"
      ? f.place.run([f.order_for_tests("triggered", "1", opened - 10, target)], null)
      : cause === "fill after terminal" ? f.place.run([f.order_for_tests("filled", "0", at, target)], [fill])
        : f.place.run([], [fill, { ...fill, oid: 999, hash: `0x${"b".repeat(64)}` }]);
    assert.deepEqual([conflict.state, conflict.history_complete], ["conflict", false]);
    await f.restart_for_tests();
    const terminal = f.order_for_tests(cause === "fill after terminal" ? "marginCanceled" : "canceled", "0.75", at + 2, target);
    const sibling_terminal = f.order_for_tests("canceled", "1", at + 2, sibling);
    assert.equal(cancel.run([terminal], null).state, "conflict");
    assert.equal(sibling_cancel.run([sibling_terminal], null).state, "conflict");
    await f.restart_for_tests();
    assert.equal(cancel.run([terminal], null).state, "conflict");
    assert.equal(cancel.job(), "queued");
    assert.equal(sibling_cancel.job(), "queued");
    assert.equal(cancel.state()?.reconciliation_outcome, "unknown");
    assert.deepEqual(cancel.notices_for_tests(), ["manual_review"]);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "manual_review"]);
    assert.deepEqual(f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all(), before);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
    const records = f.db.prepare(`SELECT content_json FROM context_records WHERE source='hyperliquid:testnet:fill_conflict'`).all();
    assert.ok(records.length > 0);
    assert.ok(records.every(row => !String(row.content_json).includes('"exchange_order_id":"999"')));
    assert.equal(f.db.prepare(`SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:cancel_target_status'`).get()?.n, 0);
    assert.equal(f.register_place_for_tests(f.approve_next_place_for_tests()), undefined);
  });
}

for (const { trigger_offset, cancel_first, insufficient, native_status } of [
  { trigger_offset: -1, cancel_first: false, insufficient: false, native_status: "canceled" },
  { trigger_offset: -1, cancel_first: false, insufficient: true, native_status: "marginCanceled" },
  { trigger_offset: -1, cancel_first: true, insufficient: false, native_status: "canceled" },
  { trigger_offset: 0, cancel_first: false, insufficient: true, native_status: "canceled" },
] as const) {
  test(`Testnet reconciles a sibling cancel after an OID trigger at ${trigger_offset}ms (${native_status}, cancel first: ${cancel_first})`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const opened = f.cancel_at - 100;
    const newer_open = opened + 10;
    const target = { identity: f.take_profit, oid: 43 };
    const sibling = { identity: f.stop, oid: 44 };
    if (insufficient) {
      for (let i = 0; i < 3; i++) assert.equal(f.place.run([], null).state, "unknown");
    }
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target),
      f.order_for_tests("open", "1", opened, sibling)], [f.fill_for_tests(opened, "1")]);
    const cancel = f.cancel_protection_for_tests(target.identity, target.oid, opened);
    cancel.record_cancel_receipt_for_tests();
    assert.equal(cancel.run([f.order_for_tests("open", "1", opened, target)], null).state, "unknown");
    assert.equal(f.place.run([f.order_for_tests("open", "1", newer_open, sibling)], null).state, "succeeded");
    const terminal = f.order_for_tests(native_status, "1", f.cancel_at + 20, target);
    const settled = cancel_first ? cancel.run([terminal], null) : undefined;
    if (settled) assert.equal(settled.state, "succeeded");
    const before = cancel.state();
    const trigger = f.order_for_tests("triggered", "1", newer_open + trigger_offset, {
      ...sibling, by_oid: true, native: { orderType: "Stop Limit" },
    });
    assert.ok(f.record_cancel_preflight_for_tests(sibling.identity, sibling.oid, newer_open, trigger));
    const conflict = trigger_offset < 0;
    assert.deepEqual(f.db.prepare(`SELECT content_json->>'reason' reason FROM context_records
      WHERE source='hyperliquid:testnet:manual_review' AND scope_json->>'attempt_ref'=? ORDER BY rowid`)
      .all(f.place.attempt_ref).map(row => row.reason), [...(insufficient ? ["insufficient_evidence"] : []), ...(conflict ? ["conflict"] : [])]);
    assert.equal(f.db.prepare("SELECT error_json->>'reason' reason FROM jobs WHERE attempt_id=?").get(f.place.attempt_ref)?.reason,
      "missing_fill_page");
    await f.restart_for_tests();
    if (cancel_first) {
      assert.equal(cancel.job(), "succeeded");
      assert.deepEqual(cancel.state(), before);
    } else {
      const expected = conflict ? "conflict" : "succeeded";
      assert.equal(cancel.run([terminal], null).state, expected);
      assert.equal(cancel.job(), conflict ? "queued" : "succeeded");
      assert.equal(cancel.state()?.reconciliation_outcome, conflict ? "unknown" : "succeeded");
      assert.deepEqual(cancel.notices_for_tests(), conflict ? ["manual_review"] : []);
      assert.equal(f.db.prepare(`SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:cancel_target_status'
        AND scope_json->>'attempt_ref'=? AND content_json->>'$.fact.native_status'=?`).get(cancel.attempt_ref, native_status)?.n, conflict ? 0 : 1);
    }
    assert.equal(f.place.notices_for_tests().includes("account_anomaly"), false);
    if (conflict) assert.equal(f.register_place_for_tests(f.approve_next_place_for_tests()), undefined);
  });
}

for (const opened_offset of [-1, 0, 1]) {
  for (const preflight_first of [false, true]) {
    test(`Testnet compares an OID preflight open ${opened_offset}ms from a native trigger (preflight first: ${preflight_first})`, async t => {
      const f = await create_fixture_for_tests(t, { grouped: true });
      const opened = f.sent_at + 20;
      const at = opened + 10;
      const target = { identity: f.take_profit, oid: 43 };
      f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target)], [f.fill_for_tests(opened, "1")]);
      const order_type = { orderType: "Take Profit Limit" };
      const triggered = f.order_for_tests("triggered", "1", at, { ...target, native: order_type });
      const newer_open = f.order_for_tests("open", "1", at + opened_offset, { ...target, by_oid: true, native: order_type });
      const preflight = () => f.record_cancel_preflight_for_tests(target.identity, target.oid, opened, newer_open);
      if (preflight_first) assert.ok(preflight());
      else assert.equal(f.place.run([triggered], null).state, "succeeded");
      await f.restart_for_tests();
      if (!preflight_first) assert.ok(preflight());
      const conflict = opened_offset > 0;
      assert.equal(f.place.run(preflight_first ? [triggered] : [], null).state, conflict ? "conflict" : "succeeded");
      assert.deepEqual(f.place.notices_for_tests(), conflict ? ["fill", "manual_review"] : ["fill"]);
      assert.equal(f.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 1);
    });
  }
}

for (const order_conflict of [false, true]) {
  test(`Testnet checks a later group margin cancellation after an independent ${order_conflict ? "order fact" : "receipt"} conflict`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const opened = f.cancel_at - 100;
    const target = { identity: f.take_profit, oid: 43 };
    const sibling = { identity: f.stop, oid: 44 };
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target),
      f.order_for_tests("open", "1", opened, sibling)], [f.fill_for_tests(opened, "1")]);
    const cancel = f.cancel_protection_for_tests(target.identity, target.oid, opened, order_conflict ? "acknowledged" : "unresolved");
    const sibling_cancel = f.cancel_protection_for_tests(sibling.identity, sibling.oid, opened, "acknowledged");
    const at = f.cancel_at + 20;
    const native = triggered_limit_for_tests(at);
    const contradictory = order_conflict ? f.order_for_tests("triggered", "1", opened - 10, target)
      : f.order_for_tests("triggered", "1", at, { ...target, native: { ...native, orderType: undefined } });
    assert.equal(cancel.run([contradictory], null).state, "conflict");
    assert.deepEqual(cancel.notices_for_tests(), ["manual_review"]);
    await f.restart_for_tests();
    const terminal = f.order_for_tests("marginCanceled", "1", at + 1, order_conflict ? target : { ...target, native });
    assert.equal(f.place.run([terminal], null).state, order_conflict ? "conflict" : "succeeded");
    assert.deepEqual(f.place.notices_for_tests(), ["fill", order_conflict ? "manual_review" : "account_anomaly"]);
    assert.equal(sibling_cancel.run([f.order_for_tests("canceled", "1", at + 2, sibling)], null).state,
      order_conflict ? "conflict" : "succeeded");
  });
}

for (const source of ["placement reconciliation", "OID preflight", "independent CLOID"] as const) {
  test(`Testnet preserves a settled cancel when a late receipt reopens its job after a conflict from ${source}`, async t => {
    const independent = source === "independent CLOID";
    const f = await create_fixture_for_tests(t, { grouped: independent ? "both" : true });
    const opened = f.cancel_at - 100;
    const target = { identity: f.take_profit, oid: 43 };
    const sibling = { identity: f.stop, oid: 44 };
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target),
      ...(independent ? [f.order_for_tests("open", "1", opened, sibling)] : [])], [f.fill_for_tests(opened, "1")]);
    const cancel = f.cancel_protection_for_tests(target.identity, target.oid, opened);
    const terminal = f.order_for_tests("marginCanceled", "1", f.cancel_at + 10, target);
    const settled = cancel.run([terminal], null);
    assert.equal(settled.state, "failed");
    if (source === "OID preflight") {
      assert.ok(f.record_cancel_preflight_for_tests(target.identity, target.oid, opened, f.order_for_tests("triggered", "1", opened - 10,
        { ...target, by_oid: true, native: { orderType: "Take Profit Limit" } })));
    } else if (source === "independent CLOID") {
      const other_cancel = f.cancel_protection_for_tests(sibling.identity, sibling.oid, opened, "acknowledged");
      assert.equal(other_cancel.run([f.order_for_tests("triggered", "1", f.cancel_at + 20,
        { ...sibling, oid: 99, native: { orderType: "Stop Limit" } })], null).state, "conflict");
      assert.equal(f.place.run([terminal], null).state, "conflict");
    } else {
      assert.equal(f.place.run([f.order_for_tests("triggered", "1", opened - 10, target)], null).state, "conflict");
    }
    cancel.record_cancel_receipt_for_tests();
    assert.equal(cancel.job(), "queued");
    const state = cancel.state();
    await f.restart_for_tests();
    const replay = source === "OID preflight" ? f.order_for_tests("canceled", "1", f.cancel_at + 20, target) : terminal;
    assert.deepEqual(cancel.run([replay], null), settled);
    assert.deepEqual(cancel.state(), state);
    assert.equal(cancel.job(), "succeeded");
    assert.deepEqual(cancel.notices_for_tests(), []);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", "account_anomaly", "manual_review"]);
  });
}

for (const source of ["placement reconciliation", "OID preflight", "independent CLOID"] as const) test(`Testnet confines a conflict from ${source} to the original group and account`, async t => {
  const independent = source === "independent CLOID";
  const f = await create_fixture_for_tests(t, { grouped: independent ? "both" : true });
  const other = await create_fixture_for_tests(t, { grouped: true, db_path: f.path, address: `0x${"ac".repeat(20)}` });
  const opened = f.cancel_at - 100;
  const target = { identity: f.take_profit, oid: 43 };
  const sibling = { identity: f.stop, oid: 44 };
  f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target),
    ...(independent ? [f.order_for_tests("open", "1", opened, sibling)] : [])], [f.fill_for_tests(opened, "1")]);
  const blocked = f.cancel_protection_for_tests(target.identity, target.oid, opened, "acknowledged");

  const parent = { identity: { ...f.parent, cloid: `0x${"ad".repeat(16)}` }, oid: 52 };
  const sibling_group_target = { identity: { ...f.take_profit, cloid: `0x${"ae".repeat(16)}` }, oid: 53 };
  const group = f.place_group_for_tests([parent.identity, sibling_group_target.identity]);
  group.run([f.order_for_tests("filled", "0", opened, parent), f.order_for_tests("open", "1", opened, sibling_group_target)],
    [{ ...f.fill_for_tests(opened, "1", "100", 3), oid: parent.oid }]);
  const other_group_cancel = f.cancel_protection_for_tests(sibling_group_target.identity, sibling_group_target.oid, opened, "acknowledged", group.attempt_ref);

  const other_opened = other.cancel_at - 100;
  const other_target = { identity: other.take_profit, oid: target.oid };
  other.place.run([other.order_for_tests("filled", "0", other_opened), other.order_for_tests("open", "1", other_opened, other_target)],
    [other.fill_for_tests(other_opened, "1")]);
  const other_account_cancel = other.cancel_protection_for_tests(other_target.identity, other_target.oid, other_opened, "acknowledged");

  const at = f.cancel_at + 20;
  if (source === "OID preflight") {
    assert.ok(f.record_cancel_preflight_for_tests(target.identity, target.oid, opened, f.order_for_tests("triggered", "1", opened - 10,
      { ...target, by_oid: true, native: { orderType: "Take Profit Limit" } })));
  } else if (independent) {
    const contradictory = f.cancel_protection_for_tests(sibling.identity, sibling.oid, opened, "acknowledged");
    assert.equal(contradictory.run([f.order_for_tests("triggered", "1", at,
      { ...sibling, oid: sibling_group_target.oid, native: { orderType: "Stop Limit" } })], null).state, "conflict");
  } else {
    assert.equal(f.place.run([f.order_for_tests("triggered", "1", opened - 10, target)], null).state, "conflict");
  }
  await f.restart_for_tests();
  assert.equal(blocked.run([f.order_for_tests("canceled", "1", at, target)], null).state, "conflict");
  assert.equal(other_group_cancel.run([f.order_for_tests("canceled", "1", at, sibling_group_target)], null).state, "succeeded");
  assert.equal(other_account_cancel.run([other.order_for_tests("marginCanceled", "1", other.cancel_at + 20, other_target)], null).state, "failed");
  assert.deepEqual(other.place.notices_for_tests(), ["fill", "account_anomaly"]);
});

for (const { offset, group_first } of [{ offset: -1, group_first: false }, { offset: -1, group_first: true },
  { offset: 0, group_first: true }]) {
  test(`Testnet v20 shares an OID preflight review at ${offset}ms (group first: ${group_first})`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const opened = f.cancel_at - 100;
    const target = { identity: f.take_profit, oid: 43 };
    const sibling = { identity: f.stop, oid: 44 };
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target),
      f.order_for_tests("open", "1", opened, sibling)], [f.fill_for_tests(opened, "1")]);
    const cancel = f.cancel_protection_for_tests(sibling.identity, sibling.oid, opened, "acknowledged");
    const trigger = f.order_for_tests("triggered", "1", opened + offset,
      { ...target, by_oid: true, native: { orderType: "Take Profit Limit" } });
    assert.ok(f.record_cancel_preflight_for_tests(target.identity, target.oid, opened, trigger));
    const conflict = offset < 0;
    assert.deepEqual(f.place.notices_for_tests(), conflict ? ["fill", "manual_review"] : ["fill"]);
    const before = f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
    await f.restart_for_tests();
    const at = f.cancel_at + 20;
    const terminal = f.order_for_tests("marginCanceled", "1", at, sibling);
    const canceled = f.order_for_tests("canceled", "1", at + 1, sibling);
    if (conflict) {
      assert.equal(f.record_cancel_preflight_for_tests(sibling.identity, sibling.oid, opened,
        f.order_for_tests("marginCanceled", "1", at, { ...sibling, by_oid: true, native: { orderType: "Stop Limit" } })), undefined);
      assert.deepEqual(f.place.notices_for_tests(), ["fill", "manual_review"]);
    }
    if (!group_first) assert.equal(cancel.run([canceled], null).state, "conflict");
    const group_state = f.place.run([terminal], null).state;
    assert.deepEqual([group_state, f.place.notices_for_tests()], conflict
      ? ["conflict", ["fill", "manual_review"]] : ["succeeded", ["fill", "account_anomaly"]]);
    if (group_first) assert.equal(cancel.run([conflict ? canceled : terminal], null).state, conflict ? "conflict" : "failed");
    if (conflict) {
      assert.equal(cancel.job(), "queued");
      assert.deepEqual(f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all(), before);
    }
  });
}

for (const mode of ["bound first", "outside first", "bound previous page", "outside previous page", "saved outside fill",
  "known outside order on previous scan", "known outside order without replay collision",
  "saved parent fill", "identical facts", "unbound receipt", "unrelated facts"] as const) {
  test(`Testnet v20 checks a fill ID before its echoed child is linked (${mode})`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const opened = f.cancel_at - 100;
    const hidden = { identity: f.take_profit, oid: 43 };
    const sibling = { identity: f.stop, oid: 44 };
    const parent_fill = f.fill_for_tests(opened, "1");
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, sibling)], [parent_fill]);
    f.place.record_receipt_for_tests([build_report_for_tests(hidden.identity, String(hidden.oid), mode !== "unbound receipt")]);
    const cancel = f.cancel_protection_for_tests(sibling.identity, sibling.oid, opened, "acknowledged");
    const fill = { ...f.fill_for_tests(opened, "0.25", "120", mode === "saved parent fill" ? 1 : 2), oid: hidden.oid, side: "A" };
    const outside = { ...fill, oid: 99, hash: `0x${"b".repeat(64)}` };
    const known_outside = mode === "known outside order on previous scan" || mode === "known outside order without replay collision";
    if (mode === "saved outside fill" || known_outside) {
      const identity = testnet_order_identity.parse({ ...f.parent, cloid: `0x${"af".repeat(16)}`, price: "120", side: "sell" });
      const other = f.place_group_for_tests([identity]);
      assert.equal(other.run([f.order_for_tests("open", "0.75", opened, { identity, oid: outside.oid })],
        known_outside ? [] : [outside]).state, "succeeded");
    }
    const before = f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all();
    assert.equal(before.some(row => row.exchange_order_id === String(hidden.oid)), false);
    const saved_fills = f.db.prepare("SELECT * FROM fills ORDER BY exchange_fill_id").all();
    let page = [fill, outside];
    if (mode === "outside first") page.reverse();
    if (mode === "bound previous page" || mode === "outside previous page") {
      if (mode === "outside previous page") page.reverse();
      assert.equal(f.place.run([], page.splice(0, 1)).state, "succeeded");
      await f.restart_for_tests();
    }
    if (mode === "identical facts") page = [fill, fill];
    if (mode === "saved outside fill" || mode === "saved parent fill") page = [fill];
    if (mode === "unrelated facts") page = [outside, { ...outside, oid: 98 }];
    if (known_outside) {
      assert.equal(f.place.run([], [outside]).state, "succeeded");
      assert.deepEqual(f.db.prepare("SELECT * FROM fills ORDER BY exchange_fill_id").all(), saved_fills);
      const progress = f.db.prepare("SELECT error_json FROM jobs WHERE attempt_id=?").get(f.place.attempt_ref)?.error_json;
      assert.equal(typeof progress, "string");
      assert.doesNotMatch(String(progress), /"exchange_order_id":"99"|bbbbbbbb/u);
      await f.restart_for_tests();
      page = mode === "known outside order on previous scan" ? [fill] : [{ ...fill, tid: 3 }];
    }
    const conflict = mode !== "identical facts" && mode !== "unbound receipt" && mode !== "unrelated facts"
      && mode !== "known outside order without replay collision";
    const summary = f.place.run([], page);
    await f.restart_for_tests();
    const checked = cancel.run([f.order_for_tests("canceled", "1", f.cancel_at + 20, sibling)], null);
    assert.deepEqual([summary.state, summary.history_complete, checked.state, cancel.job()],
      conflict ? ["conflict", false, "conflict", "queued"] : ["succeeded", false, "succeeded", "succeeded"]);
    assert.deepEqual(f.db.prepare("SELECT * FROM orders ORDER BY exchange_order_id").all(), before);
    assert.deepEqual(f.db.prepare("SELECT * FROM fills ORDER BY exchange_fill_id").all(), saved_fills);
    assert.deepEqual(f.place.notices_for_tests(), conflict ? ["fill", "manual_review"] : ["fill"]);
    if (conflict) {
      assert.deepEqual(f.db.prepare(`SELECT entry.value->>'$.fact.exchange_order_id' oid FROM context_records r,
        json_each(r.content_json,'$.fills') entry WHERE r.source='hyperliquid:testnet:fill_conflict'
        AND r.scope_json->>'attempt_ref'=?`).all(f.place.attempt_ref).map(row => row.oid), ["43"]);
    }
  });
}

test("Testnet v21 bounds replay evidence and keeps it with the original group", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const other_account = await create_fixture_for_tests(t, { grouped: true, db_path: f.path, address: `0x${"ac".repeat(20)}` });
  const at = Math.max(f.sent_at, other_account.sent_at) + 500;
  const other_order = { identity: { ...f.parent, cloid: `0x${"ab".repeat(16)}` }, oid: 99 };
  const other_attempt = f.place_group_for_tests([other_order.identity]);
  other_attempt.run([f.order_for_tests("open", "1", at - 1, other_order)]);
  const outside = Array.from({ length: 2001 }, (_, index) => ({ ...f.fill_for_tests(at, "0.25", "100", index + 1), oid: other_order.oid }));
  f.place.run([f.order_for_tests("open", "1", at - 1)], outside.slice(0, 1001));
  const overflow = f.place.run([], outside.slice(1001));
  assert.deepEqual([overflow.state, overflow.history_complete, overflow.protection], ["succeeded", false, "unknown"]);
  const progress = z.object({ outside_fill_ids: z.string().array().length(2000), reason: z.literal("unretained_fill_evidence") })
    .parse(JSON.parse(String(f.db.prepare("SELECT error_json FROM jobs WHERE attempt_id=?").get(f.place.attempt_ref)?.error_json)));
  assert.equal(new Set(progress.outside_fill_ids).size, 2000);
  assert.equal(progress.outside_fill_ids.at(-1), `BTC:${at}:2000`);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
  await f.restart_for_tests();
  const dropped = f.fill_for_tests(at, "0.25", "100", 2001);
  assert.equal(f.place.run([], [dropped]).state, "succeeded");
  const retained = f.fill_for_tests(at, "0.25");
  assert.equal(f.place.run([], [retained]).state, "conflict");
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review", "fill"]);

  const other_parent = { identity: { ...f.parent, cloid: `0x${"ad".repeat(16)}` }, oid: 52 };
  const other_child = { ...f.take_profit, cloid: `0x${"ae".repeat(16)}` };
  const group = f.place_group_for_tests([other_parent.identity, other_child]);
  assert.equal(group.run([f.order_for_tests("open", "0.75", at, other_parent)], [{ ...retained, oid: other_parent.oid }]).state, "succeeded");
  assert.equal(other_account.place.run([other_account.order_for_tests("open", "0.75", at)], [retained]).state, "succeeded");
  assert.deepEqual(group.notices_for_tests(), ["fill"]);
  assert.deepEqual(other_account.place.notices_for_tests(), ["fill"]);
  const comparison = f.db.prepare(`SELECT content_json->>'$.comparison.kind' kind, content_json->>'$.comparison.exchange_fill_id' id,
    content_json->>'$.fills[0].fact.exchange_order_id' oid, json_array_length(content_json,'$.fills') versions
    FROM context_records WHERE source='hyperliquid:testnet:fill_conflict' AND scope_json->>'attempt_ref'=?`).get(f.place.attempt_ref);
  assert.deepEqual({ ...comparison }, { kind: "fill_id_ownership", id: `BTC:${at}:1`, oid: "42", versions: 1 });
});

for (const mode of ["all booked", "one booked", "another account", "previously truncated"] as const) {
  test(`Testnet v22 reclaims booked outside fill IDs (${mode})`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: true });
    const ledger = mode === "another account"
      ? await create_fixture_for_tests(t, { db_path: f.path, address: `0x${"ac".repeat(20)}` }) : f;
    const at = Math.max(f.sent_at, ledger.sent_at) + 500;
    const other = { identity: { ...f.parent, cloid: `0x${"ab".repeat(16)}` }, oid: 99 };
    const observed_other = f.place_group_for_tests([other.identity]);
    observed_other.run([f.order_for_tests("open", "1", at - 1, other)]);
    const outside = Array.from({ length: 2000 }, (_, index) => ({
      ...f.fill_for_tests(at, "0.0004", "100", index + 1), oid: other.oid,
    }));
    const id = (tid: number) => `BTC:${at}:${tid}`;
    const progress = () => z.object({ outside_fill_ids: z.string().array().optional(), reason: z.string().optional(),
      fill_evidence_truncated: z.boolean().optional() }).parse(JSON.parse(String(
      f.db.prepare("SELECT error_json FROM jobs WHERE attempt_id=?").get(f.place.attempt_ref)?.error_json)));
    const parent_fill = f.fill_for_tests(at, "0.25", "100", 3000);
    f.place.run([f.order_for_tests("open", "0.75", at)], [parent_fill, ...outside.slice(0, 1000)]);
    f.place.run([], outside.slice(1000));
    const original_ids = outside.map(fill => id(fill.tid));
    assert.deepEqual(progress(), { outside_fill_ids: original_ids });
    assert.deepEqual(f.place.notices_for_tests(), ["fill"]);
    const old_gap = mode === "previously truncated";
    if (old_gap) {
      f.place.run([], [{ ...outside[0], tid: 2001 }]);
      assert.deepEqual(progress(), { outside_fill_ids: original_ids, reason: "unretained_fill_evidence", fill_evidence_truncated: true });
    }
    const other_attempt = ledger === f ? observed_other : ledger.place_group_for_tests([other.identity]);
    const booked = mode === "one booked" ? outside.slice(0, 1) : outside;
    assert.equal(other_attempt.run([ledger.order_for_tests("open", "1", at - 1, other)], booked.slice(0, 1000)).state, "succeeded");
    if (booked.length > 1000) assert.equal(other_attempt.run([], booked.slice(1000)).state, "succeeded");
    assert.deepEqual(f.db.prepare(`SELECT f.exchange_fill_id FROM fills f JOIN orders o ON o.id=f.order_id
      WHERE f.account_id=? AND f.exchange_namespace='perp' AND o.attempt_id=? ORDER BY f.rowid`)
      .all(ledger.access.account_ref, other_attempt.attempt_ref).map(row => row.exchange_fill_id), booked.map(fill => id(fill.tid)));

    await f.restart_for_tests();
    const fresh = { ...outside[0], tid: old_gap ? 2002 : 2001 };
    const target = { identity: f.take_profit, oid: 43 };
    const overflow = old_gap || mode === "another account";
    const summary = f.place.run([f.order_for_tests("canceled", "0.75", at + 1), f.order_for_tests("canceled", "1", at + 1, target)],
      [parent_fill, ...outside.slice(0, 1), ...outside.slice(-1), fresh, fresh]);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", overflow ? "manual_review" : "protection_failed"]);
    assert.deepEqual([summary.state, summary.history_complete, summary.protection],
      ["succeeded", false, overflow ? "unknown" : "insufficient"]);
    const expected_ids = mode === "another account" ? original_ids
      : [...(mode === "one booked" ? original_ids.slice(1) : []), id(fresh.tid)];
    const remaining = progress();
    assert.equal(remaining.outside_fill_ids?.length, expected_ids.length);
    assert.deepEqual(remaining, { outside_fill_ids: expected_ids,
      ...(overflow ? { reason: "unretained_fill_evidence", fill_evidence_truncated: true } : {}) });
    if (!overflow) {
      const notice = f.db.prepare(`SELECT content_json->>'$.text' text FROM outbox_messages
        WHERE content_json->>'attempt_ref'=? AND content_json->>'kind'='protection_failed'`).get(f.place.attempt_ref);
      assert.match(String(notice?.text), /仍有 0\.25 未由组内保护成交平掉/u);
      assert.equal(f.place.state()?.manual_review_requested_at, null);
    }
    await f.restart_for_tests();
    assert.deepEqual(f.place.run([], [parent_fill, fresh]), summary);
    assert.deepEqual(f.place.notices_for_tests(), ["fill", overflow ? "manual_review" : "protection_failed"]);
    if (mode === "all booked") {
      assert.equal(f.place.run([], [{ ...outside[0], oid: parent_fill.oid }]).state, "conflict");
      assert.deepEqual(f.place.notices_for_tests(), ["fill", "protection_failed", "manual_review"]);
    }
  });
}

test("Testnet v22 keeps the outside claim of a fill booked by the group", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  const at = f.sent_at + 20;
  const other = { identity: { ...f.parent, cloid: `0x${"ab".repeat(16)}` }, oid: 99 };
  f.place_group_for_tests([other.identity]).run([f.order_for_tests("open", "1", at - 1, other)]);
  const local = f.fill_for_tests(at, "0.25");
  const parent = f.order_for_tests("open", "1", at - 1);
  assert.equal(f.place.run([parent], [{ ...local, oid: other.oid }]).state, "succeeded");

  // Model a group fill already booked by an older reconciliation path.
  const observation = parse_exchange_observation(f.scope, { scope: f.scope, market: "BTC", source: "rest_fills",
    aggregate_by_time: false, observed_at_ms: at, text: JSON.stringify([local]) });
  assert.equal(observation.kind, "fills");
  const [fact] = observation.fills;
  assert.ok(fact);
  const { order_ref, binding_ref } = z.object({ order_ref: z.uuid(), binding_ref: z.uuid() }).parse(f.db.prepare(`SELECT o.id order_ref,
    a.binding_id binding_ref FROM orders o JOIN order_attempts a ON a.id=o.attempt_id WHERE a.id=?`).get(f.place.attempt_ref));
  run_transaction(f.db, "write", 1, undefined, () => {
    const scope = { attempt_ref: f.place.attempt_ref, account_ref: f.access.account_ref, session_ref: f.session_ref, binding_ref };
    const ref = record_testnet_evidence(f.db, scope, "observation", "rest_fills", fact, at);
    f.db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,attribution_source,
      price,quantity,fee,fee_asset,observation_id,executed_at,recorded_at) VALUES (?,?,'perp',?,?,?,'submission',?,?,?,?,?,?,?)`)
      .run(randomUUID(), scope.account_ref, fact.exchange_fill_id, order_ref, scope.session_ref,
        fact.price, fact.quantity, fact.fee, fact.fee_asset, ref, fact.executed_at, at);
  });

  await f.restart_for_tests();
  assert.equal(f.place.run([], [{ ...local, oid: other.oid, tid: 2 }]).state, "succeeded");
  const stored = f.db.prepare(`SELECT error_json->'$.outside_fill_ids' ids FROM jobs WHERE attempt_id=?`).get(f.place.attempt_ref);
  assert.equal(stored?.ids, JSON.stringify([fact.exchange_fill_id, `BTC:${at}:2`]));
  await f.restart_for_tests();
  assert.equal(f.place.run([], [local, local]).state, "conflict");
  const comparison = f.db.prepare(`SELECT content_json->>'$.comparison.kind' kind, content_json->>'$.comparison.exchange_fill_id' id
    FROM context_records WHERE source='hyperliquid:testnet:fill_conflict' AND scope_json->>'attempt_ref'=?`).get(f.place.attempt_ref);
  assert.deepEqual({ ...comparison }, { kind: "fill_id_ownership", id: fact.exchange_fill_id });
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
});

test("Testnet v20 checks a fill ID before its echoed parent is linked", async t => {
  const f = await create_fixture_for_tests(t, { grouped: true });
  f.place.record_receipt_for_tests([build_report_for_tests(f.parent, "42")]);
  const fill = f.fill_for_tests(f.sent_at + 20, "0.25");
  assert.equal(f.place.run([], [fill]).state, "unknown");
  await f.restart_for_tests();
  assert.equal(f.place.run([], [{ ...fill, oid: 99 }]).state, "conflict");
  assert.equal(f.db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(f.place.notices_for_tests(), ["manual_review"]);
});

for (const mode of ["alternate OID", "unrelated shape", "missing receipt", "matching OID"] as const) {
  test(`Testnet v20 distinguishes an independent ${mode} before a group margin cancellation`, async t => {
    const f = await create_fixture_for_tests(t, { grouped: "both" });
    const opened = f.cancel_at - 100;
    const target = { identity: f.take_profit, oid: 43 };
    const sibling = { identity: f.stop, oid: 44 };
    f.place.run([f.order_for_tests("filled", "0", opened), f.order_for_tests("open", "1", opened, target),
      f.order_for_tests("open", "1", opened, sibling)], [f.fill_for_tests(opened, "1")]);
    const cancel = f.cancel_protection_for_tests(target.identity, target.oid, opened, mode === "missing receipt" ? undefined : "acknowledged");
    const sibling_cancel = f.cancel_protection_for_tests(sibling.identity, sibling.oid, opened, "acknowledged");
    const at = f.cancel_at + 20;
    const native = mode === "missing receipt" ? { ...triggered_limit_for_tests(at), orderType: undefined }
      : { orderType: "Take Profit Limit", ...(mode === "unrelated shape" && { limitPx: "121" }) };
    const response = f.order_for_tests(mode === "matching OID" ? "canceled" : "triggered", "1", at,
      { ...target, oid: mode === "matching OID" || mode === "missing receipt" ? target.oid : 99, native });
    assert.equal(cancel.run([response], null).state, mode === "matching OID" ? "succeeded" : "conflict");
    const marker = f.db.prepare("SELECT error_json->>'order_evidence_conflict' marker FROM jobs WHERE attempt_id=?").get(cancel.attempt_ref)?.marker;
    await f.restart_for_tests();
    const group_state = f.place.run([f.order_for_tests("marginCanceled", "1", at + 1, sibling)], null).state;
    const sibling_state = sibling_cancel.run([f.order_for_tests("marginCanceled", "1", at + 1, sibling)], null).state;
    assert.deepEqual([marker, group_state, sibling_state, f.place.notices_for_tests()], mode === "alternate OID"
      ? [1, "conflict", "conflict", ["fill", "manual_review"]] : [null, "succeeded", "failed", ["fill", "account_anomaly"]]);
    assert.equal(f.db.prepare("SELECT count(*) n FROM orders WHERE exchange_order_id='99'").get()?.n, 0);
    assert.equal(f.db.prepare(`SELECT count(*) n FROM context_records WHERE kind='observation' AND content_json LIKE '%"exchange_order_id":"99"%'`).get()?.n, 0);
  });
}

async function start_notice_outbox_for_tests(t: TestContext, fixture: Awaited<ReturnType<typeof create_fixture_for_tests>>,
  reject_once: ReadonlySet<string>) {
  const deliveries: string[] = [];
  const errors: unknown[] = [];
  const bot = `123:${"s".repeat(35)}`;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, `/bot${bot}/sendMessage`);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { text } = z.strictObject({ chat_id: z.literal(notice_topic.chat_id), message_thread_id: z.literal(71), text: z.string() })
        .parse(JSON.parse(Buffer.concat(chunks).toString()));
      const first = !deliveries.includes(text);
      deliveries.push(text);
      if (first && reject_once.has(text)) {
        res.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 3 } }));
      } else {
        res.end(JSON.stringify({ ok: true, result: { message_id: deliveries.length, chat: { id: Number(notice_topic.chat_id) },
          message_thread_id: 71 } }));
      }
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); assert.deepEqual(errors, []); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = create_telegram_client(bot, `http://127.0.0.1:${address.port}`);
  async function deliver_until_for_tests(condition: () => boolean) {
    const worker = await open_database(fixture.path);
    const shutdown = new AbortController();
    try {
      await worker.execute("recover_outbox", { account_ref: fixture.access.account_ref, now: Date.now() });
      const delivery = run_outbox(worker, client, { source: notice_origin.source, users: new Set([notice_origin.user_id]),
        chats: new Set([notice_topic.chat_id]) }, shutdown.signal, { testnet_access: fixture.access });
      try { await Promise.race([delivery, wait_for_for_tests(condition)]); }
      finally { shutdown.abort(); await delivery; }
    } finally { await worker.close(); }
  }
  return { deliveries, deliver_until_for_tests };
}

for (const mode of ["preflight before delivery", "preflight before retry", "independent before delivery", "independent before retry",
  "independent then original before delivery", "already sent", "HTTP history", "no conflict"] as const) {
  test(`Testnet v21 checks protected notices against their original group (${mode})`, async t => {
    const http = mode === "HTTP history";
    const app = http ? await create_core_fixture_for_tests(t) : undefined;
    const f = await create_fixture_for_tests(t, { grouped: "both", telegram: !http, ...(app && { db_path: app.db }) });
    const at = f.sent_at;
    const opened = at + 3;
    const target = { identity: f.take_profit, oid: 43, native: { orderType: "Take Profit Limit" } };
    const sibling = { identity: f.stop, oid: 44, native: { orderType: "Stop Limit" } };
    const parent_fill = f.fill_for_tests(at, "0.25");
    const first = f.place.run([f.order_for_tests("open", "0.625", at + 10), f.order_for_tests("open", "1", opened, target),
      f.order_for_tests("open", "1", opened, sibling)], [parent_fill]);
    assert.equal(first.state, "succeeded");
    const independent = mode.startsWith("independent");
    const cancel = independent ? f.cancel_protection_for_tests(target.identity, target.oid, opened, "acknowledged") : undefined;
    const second = f.place.run([f.order_for_tests("marginCanceled", "0.625", at + 50),
      f.order_for_tests("reduceOnlyRejected", "1", at + 20, target), f.order_for_tests("reduceOnlyRejected", "1", at + 5, sibling)],
      [parent_fill]);
    assert.equal(second.state, "succeeded");
    const history = () => get_session_history.run(f.db, f.session_ref)?.execution_notifications ?? [];
    const original = () => history().filter(notice => notice.attempt_ref === f.place.attempt_ref);
    const protection = original().filter(notice => notice.kind !== "fill");
    assert.deepEqual(protection.map(notice => notice.kind).sort(), ["account_anomaly", "order_update", "protection_failed"]);
    assert.ok(protection.every(notice => notice.delivery === (http ? "available" : "queued")));
    const protected_texts = new Set(protection.map(notice => notice.text));
    const risk_sends = (deliveries: string[]) => deliveries.filter(text => protected_texts.has(text)).sort();
    const retry = mode.endsWith("before retry");
    const deliver = http ? undefined : await start_notice_outbox_for_tests(t, f, retry ? protected_texts : new Set());
    const stored = () => f.db.prepare(`SELECT * FROM outbox_messages WHERE content_json->>'attempt_ref'=?
      AND content_json->>'kind'<>'fill' AND content_json->>'kind'<>'manual_review' ORDER BY rowid`).all(f.place.attempt_ref);
    const settled = () => !history().some(({ delivery }) => delivery === "queued" || delivery === "sending");
    if (mode === "already sent") await deliver?.deliver_until_for_tests(settled);
    if (retry) {
      await deliver?.deliver_until_for_tests(() => stored().every(row => row.status === "queued" && row.attempts === 1));
      assert.deepEqual(risk_sends(deliver?.deliveries ?? []), [...protected_texts].sort());
      assert.ok(stored().every(row => JSON.parse(String(row.delivery_result_json)).reason === "remote_rejected"));
    }
    const saved = stored();
    const prior_history = original();
    if (mode === "preflight before delivery") {
      const add_control = (grouped: boolean, parent_oid: number) => {
        const identity = { ...f.parent, cloid: `0x${String(parent_oid).repeat(16)}` };
        const child = { ...f.stop, cloid: `0x${String(parent_oid + 1).repeat(16)}` };
        const group = f.place_group_for_tests(grouped ? [identity, child] : [identity]);
        group.run([f.order_for_tests("marginCanceled", "0.75", at + 50, { identity, oid: parent_oid }),
          ...(grouped ? [f.order_for_tests("open", "1", opened, { identity: child, oid: parent_oid + 1 })] : [])],
          [{ ...parent_fill, oid: parent_oid, tid: parent_oid }]);
        assert.deepEqual(group.notices_for_tests().sort(), ["account_anomaly", "fill"]);
      };
      add_control(true, 52);
      add_control(false, 62);
    }
    if (cancel) {
      assert.equal(cancel.run([f.order_for_tests("canceled", "1", f.cancel_at + 20, { ...target, oid: 99 })], null).state, "conflict");
      assert.equal(f.db.prepare("SELECT error_json->>'order_evidence_conflict' marker FROM jobs WHERE attempt_id=?")
        .get(cancel.attempt_ref)?.marker, 1);
    } else if (mode !== "no conflict") {
      assert.ok(f.record_cancel_preflight_for_tests(target.identity, target.oid, opened,
        f.order_for_tests("canceled", "1", at + 40, { ...target, by_oid: true })));
      assert.equal(original().at(-1)?.kind, "manual_review");
    }
    const original_reason = () => f.db.prepare("SELECT error_json->>'reason' reason FROM jobs WHERE attempt_id=?").get(f.place.attempt_ref)?.reason;
    assert.equal(original_reason(), null);
    if (mode === "independent then original before delivery") assert.equal(f.place.run([], null).state, "conflict");
    await f.restart_for_tests();
    if (app) {
      await app.start();
      const api = await app.api(`/v1/sessions/${f.session_ref}?limit=100`);
      assert.equal(api.status, 200);
      const { execution_notifications } = session_history_page.parse(await api.json());
      assert.ok(execution_notifications);
      assert.deepEqual(execution_notifications.slice(0, -1), prior_history);
      assert.equal(execution_notifications.at(-1)?.kind, "manual_review");
      assert.equal(execution_notifications.at(-1)?.delivery, "available");
      assert.deepEqual(stored(), saved);
      return;
    }
    assert.ok(deliver);
    await deliver.deliver_until_for_tests(settled);
    const was_delivered = retry || mode === "already sent" || mode === "no conflict";
    const control_anomaly = protection.find(notice => notice.kind === "account_anomaly")?.text;
    const expected_sends = mode === "preflight before delivery" ? [control_anomaly, control_anomaly]
      : was_delivered ? [...protected_texts].sort() : [];
    assert.deepEqual(risk_sends(deliver.deliveries), expected_sends);
    const expected = mode === "already sent" || mode === "no conflict" ? "sent" : "cancelled";
    assert.deepEqual(stored().map(row => row.status), [expected, expected, expected]);
    if (mode === "already sent") assert.deepEqual(stored(), saved);
    assert.equal(deliver.deliveries.filter(text => /已核实一笔成交/u.test(text)).length, mode === "preflight before delivery" ? 3 : 1);
    assert.equal(deliver.deliveries.filter(text => /核对证据冲突/u.test(text)).length,
      mode === "no conflict" ? 0 : mode === "independent then original before delivery" ? 2 : 1);
    if (mode === "preflight before delivery") {
      assert.deepEqual(history().filter(notice => notice.attempt_ref !== f.place.attempt_ref).map(({ delivery }) => delivery),
        ["sent", "sent", "sent", "sent"]);
      assert.equal(deliver.deliveries.filter(text => /保证金原因取消/u.test(text)).length, 2);
    }
    assert.deepEqual(original().filter(notice => protected_texts.has(notice.text)),
      protection.map(notice => ({ ...notice, delivery: expected })));
  });
}

const cancel_cases = [
  { name: "clock skew", native: "canceled", offset: -40, reply: "acknowledged", expected: "unknown" },
  { name: "older cancellation", native: "canceled", offset: -200, reply: "acknowledged", expected: "unknown" },
  { name: "ordered acknowledgment", native: "canceled", offset: 20, reply: "acknowledged", expected: "succeeded" },
  { name: "fill wins", native: "filled", offset: -40, reply: "acknowledged", expected: "failed" },
  { name: "venue cancellation", native: "marginCanceled", offset: -40, reply: "acknowledged", expected: "failed" },
  { name: "explicit rejection", native: "open", offset: 20, reply: "rejected", expected: "failed" },
] as const;

for (const { name, native, offset, reply, expected } of cancel_cases) test(`Testnet cancel with ${name}`, async t => {
  const { db, ...f } = await create_fixture_for_tests(t);
  f.place.run([f.order_for_tests("open", "0.7", f.sent_at + 10)]);
  const cancel = f.cancel_for_tests(reply);
  const observation = f.order_for_tests(native, native === "filled" ? "0" : "0.7", f.cancel_at + offset);
  const summary = cancel.run([observation]);
  assert.equal(summary.state, expected);
  assert.equal(cancel.state()?.reconciliation_outcome, expected);
  assert.equal(summary.history_complete, false);
  if (expected === "unknown") {
    assert.equal(cancel.state()?.status, "response_lost");
    assert.equal(f.order()?.status, "cancelled");
    assert.equal(cancel.run([observation]).state, "unknown");
    assert.equal(cancel.run([observation]).state, "unknown");
    assert.ok(cancel.state()?.manual_review_requested_at);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
});
