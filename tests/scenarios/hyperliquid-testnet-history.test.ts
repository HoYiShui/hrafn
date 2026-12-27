import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { computeAddress } from "ethers";
import { z } from "zod";
import { create_telegram_client } from "../../src/adapters/telegram/client.js";
import { reconcile_due_testnet_attempt } from "../../src/bootstrap/testnet-reconciliation.js";
import { outbox_operations } from "../../src/delivery/outbox-store.js";
import { run_outbox } from "../../src/delivery/outbox-worker.js";
import { enqueue_testnet_notice_if_current } from "../../src/trading/hl-testnet-notices.js";
import { testnet_job } from "../../src/contracts/hl-testnet.js";
import { telegram_config_path, telegram_config_preview, telegram_config_receipt, telegram_config_status,
  type TelegramChange } from "../../src/contracts/telegram-config.js";
import { candle_interval_ms } from "../../src/contracts/market.js";
import { session_history_page } from "../../src/contracts/session-history.js";
import { market_watch_reply, market_watch_source } from "../../src/contracts/watch.js";
import { get_session_history } from "../../src/context/session.js";
import type { ItemRef } from "../../src/contracts/protocols.js";
import { order_confirmation, order_receipt } from "../../src/contracts/order-proposals.js";
import { connect_database } from "../../src/store/db-client.js";
import { open_database } from "../../src/store/db.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { preference_operations } from "../../src/store/preferences.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { account_read_operations } from "../../src/trading/account-read.js";
import type { testnet_reconciliation_operations } from "../../src/trading/hl-testnet-reconciliation.js";
import { record_testnet_evidence, testnet_request } from "../../src/trading/hl-testnet-records.js";
import { record_proposal_decision, seal_proposal_view } from "../../src/trading/proposal-views.js";
import { registration_operations } from "../../src/watch/lifecycle.js";
import { market_watch_operations } from "../../src/watch/market.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_testnet_credential_for_tests } from "./hyperliquid-testnet-credentials.js";
import { market, native_fill, native_order, shared_oid, wire_json } from "./hyperliquid-replay.js";
import { seed_telegram_credential_for_tests, telegram_message_for_tests } from "./telegram-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const account_address = `0x${"12".repeat(20)}`;
const cloid = `0x${"34".repeat(16)}`;
const cap = 2000;
const stop_loss_cloid = `0x${"78".repeat(16)}`;
const topic = { channel: "telegram", chat_id: "-100456", topic: { kind: "topic", topic_id: "71" } } as const;
const telegram_origin = { channel: "telegram", source: "telegram:123", user_id: "456", target: topic, raw: "Synthetic fill history" } as const;

async function create_history_fixture_for_tests(t: TestContext, age_ms = 4000,
  setup?: { path?: string; telegram: boolean; session_created_at?: number; wallet?: string;
    target?: Extract<SessionRequest["origin"], { channel: "telegram" }>["target"] }) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-tn-history-"));
  const path = setup?.path ?? join(dir, "synthetic.sqlite");
  const db = new DatabaseSync(path);
  await initialize_connection(db, 500);
  const open = () => connect_database<typeof testnet_reconciliation_operations>(
    new URL("../../src/bootstrap/reconcile-worker.ts", import.meta.url), path, {});
  let worker = await open();
  t.after(async () => { await worker.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const account_ref = randomUUID();
  const wallet = setup?.wallet ?? account_address;
  const access = { account_ref, account_address: wallet, read_revision: 1 };
  const configured = { account_ref, exchange: "hyperliquid", network: "TESTNET", external_account_id: wallet };
  const now = Date.now();
  const sent_at = now - age_ms;
  const attempt_ref = randomUUID();
  const result = z.object({ session_ref: z.uuid(), system_ref: z.uuid(), binding_ref: z.uuid().optional(),
    version_ref: z.uuid().optional(), watch_ref: z.uuid().optional(),
    approve: z.object({ kind: z.string(), args: z.unknown() }).optional() });
  function record_for_tests(operation: object, origin: SessionRequest["origin"] = { channel: "http" }, at = now) {
    const outcome = session_operations.record_session_command.run(db, { origin, request_id: randomUUID(), now: at, operation });
    assert.equal(outcome.kind, "receipt");
    return result.parse(JSON.parse(outcome.json).result);
  }
  const { session_ref, item_ref, scope_ref } = run_transaction(db, "write", 1, undefined, () => {
    account_read_operations.confirm_read_authorization.run(db, { account_ref, configured, now,
      confirmation: { action: "grant", confirmed: true, expected_revision: 0 } });
    const origin = setup?.telegram ? { ...telegram_origin, target: setup.target ?? topic } : undefined;
    const { session_ref, system_ref } = record_for_tests({ kind: "create", args: { name: "Synthetic fill history" } }, origin, setup?.session_created_at);
    const command = (value: object) => record_for_tests({ kind: "command", session_ref, command: value });
    const pending = command({ kind: "account_bind", account_ref });
    assert.ok(pending.approve);
    const binding_ref = z.uuid().parse(command(pending.approve).binding_ref);
    const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
    const proposal_ref = randomUUID();
    const view_ref = randomUUID();
    const decision_ref = randomUUID();
    const item_ref = z.custom<ItemRef>(value => z.uuid().safeParse(value).success).parse(randomUUID());
    const selection = order_confirmation.parse({ kind: "record_order_confirmation", args: { view_ref, decision: "approve", item_refs: [item_ref] } });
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
    const approval = input_for_tests("user_callback", selection);
    record_proposal_decision(db, approval, selection.args, proposal_ref, [item_ref], order_receipt.parse({
      state: "approved", decision_ref, proposal_ref, view_ref, item_refs: [item_ref], text: "Synthetic" }));
    db.prepare("UPDATE proposal_items SET status='executing',approval_decision_id=?,approved_view_id=? WHERE id=?")
      .run(decision_ref, view_ref, item_ref);
    const calculation = record_testnet_evidence(db, { attempt_ref, account_ref, session_ref, binding_ref }, "calculation", "synthetic", {}, now);
    const request = testnet_request.parse({ mode: "hyperliquid_testnet", operation_key: "place", market,
      scope: { exchange: configured.exchange, network: "testnet", external_account_id: account_address, account_id: account_ref },
      client_order_id: cloid, signer_address: `0x${"56".repeat(20)}`, grant: { grant_ref: randomUUID(), fingerprint: "0".repeat(64) },
      read_revision: 1, nonce: sent_at, expires_at_ms: now, notional_usdc: "1900", action_hash: "0".repeat(64),
      orders: [{ role: "parent", cloid, quantity: "1", price: "1900", side: "buy", reduce_only: false },
        ...(setup?.telegram ? [{ role: "stop_loss", cloid: stop_loss_cloid, quantity: "1", price: "1700", side: "sell",
          reduce_only: true, trigger_price: "1750" }] : [])] });
    db.prepare(`INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,request_json,
      calculation_record_id,status,schema_version,created_at,sent_at) VALUES (?,?,?,?,?,?,'place',?,?,'running',1,?,?)`)
      .run(attempt_ref, item_ref, account_ref, session_ref, binding_ref, cloid, JSON.stringify(request), calculation, sent_at, sent_at);
    db.prepare(`INSERT INTO jobs (id,kind,scope_id,item_id,attempt_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
      VALUES (?,'reconcile_order',?,?,?,?,?,1,'queued',?,1,?)`).run(randomUUID(), scope_ref, item_ref, attempt_ref,
        `reconcile_order:${attempt_ref}`, testnet_job, now, now);
    return { session_ref, item_ref, scope_ref };
  });
  return { db, sent_at, session_ref, item_ref, scope_ref, account_ref, access,
    record_market_close_for_tests(close: number) {
      run_transaction(db, "write", 1, undefined, () => {
        const registered_at = close - 1000;
        const command = (value: object) => record_for_tests({ kind: "command", session_ref, command: value }, undefined, registered_at);
        const version = command({ kind: "system_version", content: { trading_logic: "Observe the close",
          entry_exit_conditions: "Synthetic", position_management: "Synthetic" } });
        assert.ok(version.approve);
        const system_version_ref = z.uuid().parse(command(version.approve).version_ref);
        const trigger = { kind: "candle_close", instrument: "BTC", interval: "1h" } as const;
        const { watch_ref } = command({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
          system_version_ref, scope: { kind: "session", session_ref }, purpose: "Review the BTC close", trigger } } });
        const pending = registration_operations.list_pending_watches.run(db, undefined).find(watch => watch.watch_ref === watch_ref);
        assert.ok(pending);
        assert.ok(registration_operations.record_registration.run(db, { ...pending, now: registered_at, market_watch: true }));
        const tickets = market_watch_operations.list_due_market_watches.run(db, { slot: close });
        assert.deepEqual(tickets.map(ticket => ticket.watch_ref), [watch_ref]);
        const checked_at_ms = close + 11_000;
        market_watch_operations.record_market_watch_samples.run(db, { slot: close, checked_at_ms, tickets,
          readings: [{ query: { ...trigger, as_of_ms: close }, sample: { status: "current", kind: "candles", venue: "hyperliquid",
            network: "MAINNET", instrument: "BTC", instrument_type: "perpetual", basis: "perpetual_trade_ohlcv", interval: "1h",
            as_of_ms: close, observed_at_ms: checked_at_ms, source_time_ms: close, requested_count: 1, missing_count: 0,
            forming_excluded: false, candles: [{ open_time_ms: close - candle_interval_ms["1h"], close_time_ms: close,
              open: "100", high: "102", low: "99", close: "101", volume: "2" }] } }] });
      });
    },
    revoke() {
      account_read_operations.confirm_read_authorization.run(db, { account_ref, now: Date.now(),
        confirmation: { action: "revoke", confirmed: true, expected_revision: 1 } });
    },
    async restart() { await worker.close(); worker = await open(); },
    async reconcile(notify_telegram = false) {
      db.prepare("UPDATE jobs SET available_at=0 WHERE kind='reconcile_order' AND status='queued'").run();
      return reconcile_due_testnet_attempt(worker, access, AbortSignal.timeout(6000), notify_telegram);
    },
    summary() {
      return z.object({ state: z.string(), history_complete: z.boolean() }).parse(JSON.parse(z.string().parse(
        db.prepare("SELECT execution_json FROM proposal_items WHERE id=?").get(item_ref)?.execution_json)));
    },
  };
}

const fill_query = z.object({ startTime: z.int(), endTime: z.int().optional(), aggregateByTime: z.literal(false) });
type FillQuery = z.output<typeof fill_query>;
async function start_info_for_tests(t: TestContext, response: (query: FillQuery) => object[] | undefined,
  order: (lookup: string) => object) {
  const queries: FillQuery[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/info");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const query = z.object({ type: z.string(), user: z.literal(account_address) }).passthrough()
        .parse(JSON.parse(Buffer.concat(chunks).toString()));
      if (query.type === "orderStatus") {
        const oid = z.enum([cloid, stop_loss_cloid]).parse(query.oid);
        res.end(wire_json(order(oid)));
      } else {
        assert.equal(query.type, "userFillsByTime");
        const range = fill_query.parse(query);
        queries.push(range);
        const fills = response(range);
        if (fills === undefined) res.writeHead(503).end();
        else res.end(wire_json(fills));
      }
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const fetch_local = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const target = input instanceof URL ? input.href : input;
    if (typeof target === "string" && target.startsWith("http://127.0.0.1:")) return fetch_local(input, init);
    assert.equal(input, "https://api.hyperliquid-testnet.xyz/info");
    return fetch_local(`${url}/info`, init);
  });
  t.after(() => { server.closeAllConnections(); server.close(); assert.deepEqual(errors, []); });
  return { queries, url };
}

test("Testnet fills beyond an account-wide page restore the verified total after restart", async t => {
  const fixture = await create_history_fixture_for_tests(t);
  const first = fixture.sent_at - 2000;
  const last = first + 1000;
  const left = native_fill({ time: first, sz: "0.25", tid: 11 });
  const same_ms = native_fill({ time: first, sz: "0.25", tid: 12 });
  const right = native_fill({ time: last, sz: "0.5", tid: 13 });
  const fills = [left, same_ms, right];
  const account_fills = [left, same_ms, ...Array.from({ length: cap - 3 }, (_, tid) =>
    native_fill({ coin: "BTC", time: first + 1 + tid % 500, tid, oid: 5 })),
    native_fill({ coin: "BTC", time: first, tid: 11 }), left, right];
  const { queries } = await start_info_for_tests(t, ({ startTime, endTime }) => account_fills
    .filter(fill => Number(fill.time) >= startTime && Number(fill.time) <= (endTime ?? Infinity)).slice(0, cap).reverse(), () => ({
    status: "order", order: { status: "filled", statusTimestamp: last,
      order: native_order({ timestamp: first, sz: "0", cloid }) },
  }));
  assert.equal(await fixture.reconcile(), true);
  assert.equal(fixture.summary().history_complete, false);
  await fixture.restart();
  for (let i = 0; i < 20 && !fixture.summary().history_complete; i++) await fixture.reconcile();
  const recorded = fixture.db.prepare(`SELECT f.exchange_fill_id,f.quantity,f.origin_session_id,f.attribution_source,
    o.exchange_order_id,r.source FROM fills f JOIN orders o ON o.id=f.order_id JOIN context_records r ON r.id=f.observation_id
    ORDER BY f.exchange_fill_id`).all().map(row => Object.values(row));
  assert.deepEqual(recorded, fills.map((fill, index) => [`${market}:${fill.time}:${fill.tid}`, index < 2 ? "0.25" : "0.5",
    fixture.session_ref, "submission", String(shared_oid), "hyperliquid:testnet:rest_fills"]));
  assert.equal(fixture.summary().history_complete, true);
  assert.equal(fixture.db.prepare("SELECT status FROM jobs WHERE kind='reconcile_order'").get()?.status, "succeeded");
  assert.ok(queries.every(query => query.endTime !== undefined && query.endTime >= query.startTime));
  assert.equal(queries[0]?.startTime, first);
  assert.equal(queries[1]?.startTime, first);
  assert.ok((queries[1]?.endTime ?? Infinity) < (queries[0]?.endTime ?? 0));
  assert.ok(queries.some((query, index) => query.startTime === (queries[index - 1]?.endTime ?? Infinity) + 1));
});

const day_ms = 86_400_000;

test("Testnet retries the exact missing page after restart even when saved fills already match the order", async t => {
  const fixture = await create_history_fixture_for_tests(t, day_ms + 4000);
  const first = fixture.sent_at - 2000;
  const boundary = first + day_ms - 1;
  const fill = native_fill({ time: boundary, sz: "1" });
  let unavailable = true;
  const { queries } = await start_info_for_tests(t, query => query.startTime === first ? [fill] : unavailable ? undefined : [], () => ({
    status: "order", order: { status: "filled", statusTimestamp: boundary,
      order: native_order({ timestamp: first, sz: "0", cloid }) },
  }));
  await fixture.reconcile();
  assert.equal(fixture.db.prepare("SELECT quantity FROM fills").get()?.quantity, "1");
  assert.equal(fixture.summary().history_complete, false);
  await fixture.reconcile();
  assert.equal(fixture.summary().history_complete, false);
  assert.equal(fixture.db.prepare("SELECT status FROM jobs WHERE kind='reconcile_order'").get()?.status, "queued");
  assert.equal(queries.length, 2);
  assert.equal(queries[0]?.endTime, boundary);
  assert.equal(queries[1]?.startTime, boundary + 1);
  await fixture.restart();
  unavailable = false;
  await fixture.reconcile();
  assert.equal(queries.length, 3);
  assert.deepEqual(queries[1], queries[2]);
  assert.equal(fixture.summary().history_complete, true);
});

test("Testnet keeps an uncovered millisecond pending while retaining later fills", async t => {
  const fixture = await create_history_fixture_for_tests(t);
  const first = fixture.sent_at - 2000;
  const last = first + 2;
  const crowded = Array.from({ length: cap }, (_, tid) => native_fill({ coin: "BTC", time: first, tid, oid: 5 }));
  const later = native_fill({ time: last, sz: "1" });
  let retain_crowded = true;
  const { queries } = await start_info_for_tests(t, ({ startTime, endTime }) => {
    const eligible = retain_crowded && startTime <= first ? crowded : [];
    return startTime <= last && last <= (endTime ?? Infinity) ? [...eligible, later].slice(0, cap) : eligible;
  }, () => ({ status: "order", order: { status: "filled", statusTimestamp: last,
    order: native_order({ timestamp: first, sz: "0", cloid }) } }));
  for (let i = 0; i < 20 && !fixture.db.prepare("SELECT 1 FROM fills").get(); i++) await fixture.reconcile();
  assert.ok(queries.some(query => query.startTime === first && query.endTime === first));
  assert.equal(fixture.db.prepare("SELECT quantity FROM fills").get()?.quantity, "1");
  assert.equal(fixture.summary().history_complete, false);
  await fixture.restart();
  retain_crowded = false;
  await fixture.reconcile();
  assert.equal(fixture.summary().history_complete, false);
  assert.equal(fixture.db.prepare("SELECT json_extract(error_json,'$.reason') reason FROM jobs WHERE kind='reconcile_order'").get()?.reason,
    "saturated_fill_millisecond");
});

test("Testnet makes reconciled fills and margin cancellations available in Session history", async t => {
  const fixture = await create_history_fixture_for_tests(t);
  const at = fixture.sent_at;
  await start_info_for_tests(t, () => [native_fill({ time: at, sz: "0.25" })], () => ({ status: "order", order: {
    status: "marginCanceled", statusTimestamp: at, order: native_order({ timestamp: at, sz: "0.75", cloid }),
  } }));
  await fixture.reconcile();
  assert.equal(fixture.db.prepare("SELECT quantity FROM fills").get()?.quantity, "0.25");
  assert.equal(fixture.db.prepare("SELECT status FROM orders").get()?.status, "cancelled");
  const notifications = () => get_session_history.run(fixture.db, fixture.session_ref)?.execution_notifications;
  assert.deepEqual(notifications()?.map(notice => notice.kind).sort(), ["account_anomaly", "fill"]);
  await fixture.restart();
  await fixture.reconcile();
  assert.equal(notifications()?.length, 2);
});

for (const parent_status of ["canceled", "marginCanceled"] as const) {
  test(`Testnet reports the original Topic outcome for ${parent_status} with cancelled attached protection`, async t => {
    const app = await create_core_fixture_for_tests(t);
    const fixture = await create_history_fixture_for_tests(t, 4000, { path: app.db, telegram: true });
    const { db, sent_at: at, access } = fixture;
    let confirmed = false;
    await start_info_for_tests(t, () => [native_fill({ time: at, sz: "0.25" })], lookup => {
      if (lookup === stop_loss_cloid) {
        return confirmed ? { status: "order", order: { status: "canceled", statusTimestamp: at + 20,
          order: native_order({ timestamp: at, oid: 42, cloid: lookup, side: "A", limitPx: "1700", sz: "1",
            triggerPx: "1750", isTrigger: true, reduceOnly: true, orderType: "Stop Limit" }) } } : { status: "unknownOid" };
      }
      return { status: "order", order: { status: confirmed ? parent_status : "open", statusTimestamp: at + 10,
        order: native_order({ timestamp: at, sz: "0.75", cloid }) } };
    });
    const notices = () => get_session_history.run(db, fixture.session_ref)?.execution_notifications ?? [];
    assert.equal(await fixture.reconcile(true), true);
    assert.deepEqual(notices().map(notice => notice.kind), ["fill"]);
    confirmed = true;
    assert.equal(await fixture.reconcile(true), true);
    const expected_kind = parent_status === "canceled" ? "protection_failed" : "account_anomaly";
    assert.deepEqual(notices().map(notice => notice.kind), ["fill", expected_kind]);
    assert.match(notices()[1]?.text ?? "", parent_status === "canceled" ? /保护不足.*0\.25.*组内保护覆盖为 0/u : /保证金原因取消.*累计成交量未知/u);

    const deliveries: string[] = [];
    const telegram = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { text } = z.strictObject({ chat_id: z.literal(topic.chat_id), message_thread_id: z.literal(71), text: z.string() })
          .parse(JSON.parse(Buffer.concat(chunks).toString()));
        deliveries.push(text);
        res.end(JSON.stringify({ ok: true, result: { message_id: deliveries.length, chat: { id: Number(topic.chat_id) }, message_thread_id: 71 } }));
      } catch (error) { t.diagnostic(String(error)); res.writeHead(500).end(); }
    });
    telegram.listen(0, "127.0.0.1");
    await once(telegram, "listening");
    t.after(() => { telegram.closeAllConnections(); telegram.close(); });
    const address = telegram.address();
    assert.ok(address && typeof address === "object");
    const client = create_telegram_client(`123:${"s".repeat(35)}`, `http://127.0.0.1:${address.port}`);
    const worker = await open_database(app.db);
    const shutdown = new AbortController();
    const delivery = run_outbox(worker, client, { source: telegram_origin.source, users: new Set([telegram_origin.user_id]),
      chats: new Set([topic.chat_id]) }, shutdown.signal, { testnet_access: access });
    try {
      await Promise.race([delivery, wait_for_for_tests(() => notices().at(-1)?.delivery === "sent")]);
      await fixture.restart();
      await fixture.reconcile(true);
      assert.deepEqual(notices().map(notice => notice.kind), ["fill", expected_kind]);
      assert.equal(deliveries.filter(text => text === notices()[1]?.text).length, 1);
    } finally { shutdown.abort(); await delivery.finally(() => worker.close()); }
  });
}

test("Testnet preserves prior facts when late fills contradict a snapshot before protection rejection", async t => {
  const fixture = await create_history_fixture_for_tests(t, 4000, { telegram: true });
  const at = fixture.sent_at;
  const rows = [native_fill({ time: at, sz: "0.25" })];
  let confirmed = false;
  await start_info_for_tests(t, () => rows, lookup => {
    if (lookup === stop_loss_cloid) {
      return confirmed ? { status: "order", order: { status: "reduceOnlyRejected", statusTimestamp: at + 10,
        order: native_order({ timestamp: at, oid: 42, cloid: lookup, side: "A", limitPx: "1700", sz: "1",
          triggerPx: "1750", isTrigger: true, reduceOnly: true, orderType: "Stop Limit" }) } } : { status: "unknownOid" };
    }
    return { status: "order", order: { status: confirmed ? "marginCanceled" : "open", statusTimestamp: at + 10,
      order: native_order({ timestamp: at, sz: confirmed ? "0.625" : "0.75", cloid }) } };
  });
  const orders = () => fixture.db.prepare("SELECT status,filled_quantity,exchange_updated_at FROM orders").all()
    .map(row => [row.status, row.filled_quantity, row.exchange_updated_at]);
  const fills = () => fixture.db.prepare("SELECT quantity,executed_at FROM fills ORDER BY executed_at").all()
    .map(row => [row.quantity, row.executed_at]);
  const notices = () => (get_session_history.run(fixture.db, fixture.session_ref)?.execution_notifications ?? [])
    .map(({ kind, delivery }) => [kind, delivery]);
  assert.equal(await fixture.reconcile(), true);
  assert.deepEqual(orders(), [["partially_filled", "0.25", at + 10]]);
  assert.deepEqual(fills(), [["0.25", at]]);
  assert.deepEqual(notices(), [["fill", "cancelled"]]);

  confirmed = true;
  rows.push(native_fill({ time: at + 1, tid: 2, sz: "0.125" }));
  await fixture.restart();
  assert.equal(await fixture.reconcile(true), true);
  assert.deepEqual(fixture.summary(), { state: "conflict", history_complete: false });
  assert.deepEqual(orders(), [["partially_filled", "0.25", at + 10]]);
  assert.deepEqual(fills(), [["0.25", at]]);
  assert.deepEqual(notices(), [["fill", "cancelled"], ["manual_review", "queued"]]);
  const archived = fixture.db.prepare(`SELECT content_json->>'$.fills[0].fact.quantity' quantity,
    content_json->>'$.fills[0].fact.executed_at' executed_at FROM context_records
    WHERE source='hyperliquid:testnet:fill_conflict'`).all().map(row => [row.quantity, row.executed_at]);
  assert.deepEqual(archived, [["0.125", at + 1]]);
});

test("A muted market Watch preserves Testnet notifications to the original Topic across restarts", { timeout: 40_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const hour = candle_interval_ms["1h"];
  const close = Math.floor((Date.now() - 11_000) / hour) * hour;
  const fixture = await create_history_fixture_for_tests(t, 4000,
    { path: app.db, telegram: true, session_created_at: close - 2000 });
  const at = fixture.sent_at;
  const rows = [native_fill({ time: at, sz: "0.25" })];
  let confirmed = false;
  const { url, queries } = await start_info_for_tests(t, () => rows, lookup => {
    if (lookup === stop_loss_cloid) {
      return confirmed ? { status: "order", order: { status: "reduceOnlyRejected", statusTimestamp: at + 10,
        order: native_order({ timestamp: at, oid: 42, cloid: lookup, side: "A", limitPx: "1700", sz: "1",
          triggerPx: "1750", isTrigger: true, reduceOnly: true, orderType: "Stop Limit" }) } } : { status: "unknownOid" };
    }
    return { status: "order", order: { status: confirmed ? "marginCanceled" : "open", statusTimestamp: confirmed ? at + 10 : at,
      order: native_order({ timestamp: at, sz: confirmed ? "0.555" : "0.75", cloid }) } };
  });
  const deliveries: string[] = [];
  const errors: unknown[] = [];
  let core_online = false;
  const bot = `123:${"s".repeat(35)}`;
  const telegram = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      if (core_online && req.url === `/bot${bot}/getUpdates`) {
        req.resume();
        res.end('{"ok":true,"result":[]}');
        return;
      }
      assert.equal(req.url, `/bot${bot}/sendMessage`);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { text } = z.strictObject({ chat_id: z.literal(topic.chat_id), message_thread_id: z.literal(71), text: z.string() })
        .parse(JSON.parse(Buffer.concat(chunks).toString()));
      if (text.startsWith("Hyperliquid Testnet")) deliveries.push(text);
      else assert.ok(core_online && text.startsWith("已建立 Synthetic fill history"));
      assert.ok(!text.includes(account_address) && !text.includes(cloid) && !text.includes(String(shared_oid)));
      if (text.includes("0.125")) { res.destroy(); return; }
      res.end(JSON.stringify({ ok: true, result: { message_id: deliveries.length + 100, chat: { id: Number(topic.chat_id) }, message_thread_id: 71 } }));
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  telegram.listen(0, "127.0.0.1");
  await once(telegram, "listening");
  const address = telegram.address();
  assert.ok(address && typeof address === "object");
  t.after(() => { telegram.closeAllConnections(); telegram.close(); assert.deepEqual(errors, []); });
  const entry = "tests/scenarios/hyperliquid-testnet-process.ts";
  const reconcile_env = { HRAFN_DB_PATH: app.db, HL_TESTNET_FIXTURE_URL: url, TSX_DISABLE_CACHE: "1",
    HRAFN_HL_TESTNET_READ: JSON.stringify(fixture.access) };
  const env = { ...reconcile_env, ...seed_telegram_credential_for_tests(app.db, bot, `http://127.0.0.1:${address.port}`),
    TELEGRAM_ALLOWED_USER_IDS: telegram_origin.user_id, TELEGRAM_ALLOWED_CHAT_IDS: topic.chat_id };
  async function start_for_tests(notify?: "true") {
    const process = run_entry_for_tests(entry, ["--roles=reconciler"], { ...reconcile_env, HRAFN_HL_TESTNET_NOTIFY: notify });
    t.after(async () => { process.child.kill("SIGTERM"); await process.finished; });
    await wait_for_for_tests(() => process.stdout.includes('"kind":"reconciler_ready"'));
    return async () => {
      process.child.kill("SIGTERM");
      const stopped = await process.finished;
      assert.equal(stopped.status, 0, stopped.stderr);
    };
  }
  async function start_delivery_for_tests(user: string = telegram_origin.user_id) {
    core_online = true;
    const delivery = await app.start({ ...env, HRAFN_HL_TESTNET_NOTIFY: "true", TELEGRAM_ALLOWED_USER_IDS: user }, entry);
    return async () => {
      delivery.child.kill("SIGTERM");
      const stopped = await delivery.finished;
      assert.equal(stopped.status, 0, stopped.stderr);
      core_online = false;
    };
  }
  const history = () => get_session_history.run(fixture.db, fixture.session_ref)?.execution_notifications ?? [];
  const notices = () => history().map(({ kind, delivery }) => [kind, delivery]);
  let stop = await start_for_tests();
  await wait_for_for_tests(() => notices().length === 1);
  assert.deepEqual(notices(), [["fill", "cancelled"]]);
  assert.deepEqual(deliveries, []);
  await stop();

  confirmed = true;
  rows.push(native_fill({ time: at + 1, tid: 2, sz: "0.125" }));
  fixture.db.prepare("UPDATE jobs SET available_at=0 WHERE kind='reconcile_order' AND status='queued'").run();
  stop = await start_for_tests("true");
  await wait_for_for_tests(() => notices().length === 4);
  assert.deepEqual(notices().slice(1).sort(), [["account_anomaly", "queued"], ["fill", "queued"], ["protection_failed", "queued"]]);
  assert.deepEqual(deliveries, []);
  await stop();
  const queued = history();
  const scope = { kind: "session", session_ref: fixture.session_ref } as const;
  const mute = run_transaction(fixture.db, "write", 1, undefined, () => preference_operations.update_preference.run(fixture.db,
    { scope, request_id: "mute-ordinary", change: { action: "set", key: "ordinary_reminders", value: false, expected_version: 0, confirmed: true } }));
  assert.equal(mute.kind, "applied");

  fixture.record_market_close_for_tests(close);
  const { db, scope_ref } = fixture;
  const watch = db.prepare(`SELECT id,semantic_status FROM inbox_events WHERE scope_id=? AND source=? AND source_event_id=? AND kind='watch'`)
    .get(scope_ref, market_watch_source, `${fixture.session_ref}:${close}`);
  assert.equal(watch?.semantic_status, "pending");
  const watch_input = z.uuid().parse(watch?.id);
  const llm = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  core_online = true;
  const watch_core = await app.start({ ...env, ...tools }, entry);
  const agent = run_entry_for_tests(entry, ["--roles=agent"], { ...tools, ...llm.env, HRAFN_DB_PATH: app.db,
    HL_TESTNET_FIXTURE_URL: url, TSX_DISABLE_CACHE: "1" });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const step = await llm.next(0);
  const model_input = z.object({ inputs: z.array(z.object({ kind: z.string(), active: z.boolean(),
    event: z.object({ kind: z.string() }) })) });
  const request = model_input.parse(JSON.parse(z.string().parse(step.body.messages[0]?.content)));
  assert.deepEqual(request.inputs.filter(input => input.active), [{ kind: "watch", active: true, event: { kind: "market_observation" } }]);
  const change_mute = (action: "clear" | "set", expected_version: number) => run_transaction(db, "write", 1, undefined, () =>
    preference_operations.update_preference.run(db, { scope, request_id: `${action}-mute`, change: action === "clear"
      ? { action, expected_version, key: "ordinary_reminders", confirmed: true }
      : { action, expected_version, key: "ordinary_reminders", value: false, confirmed: true } }));
  assert.equal(change_mute("clear", 1).kind, "applied");
  step.send([tool("ordinary-watch", "record_input_processing", { kind: "done", basis: "Synthetic close",
    outcome: { kind: "reply", reply: { content: "Synthetic muted analysis" } } })]);
  const disposition = () => db.prepare(`SELECT e.semantic_status, e.processing_json->>'$.outcome.kind' outcome,
    e.processing_json->>'$.message_ref' message_ref, c.tool_name, c.status FROM inbox_events e
    JOIN tool_calls c ON c.input_id=e.id AND c.id=e.processing_json->>'$.tool_call_ref' WHERE e.id=?`).get(watch_input);
  await wait_for_for_tests(() => disposition()?.status === "succeeded");
  const muted_ref = z.uuid().parse(disposition()?.message_ref);
  const saved_disposition = { semantic_status: "processed", outcome: "reply", message_ref: muted_ref,
    tool_name: "record_input_processing", status: "succeeded" };
  assert.deepEqual({ ...disposition() }, saved_disposition);
  const watch_replies = () => db.prepare(`SELECT id,status,result_remote_message_id,delivery_result_json FROM outbox_messages
    WHERE scope_id=? AND dedupe_key GLOB ?`).all(scope_ref, `${market_watch_reply}*`).map(row => ({ ...row }));
  const muted_receipts = [{ id: muted_ref, status: "cancelled", result_remote_message_id: null,
    delivery_result_json: '{"kind":"cancelled","reason":"ordinary_reminders_muted"}' }];
  assert.deepEqual(watch_replies(), muted_receipts);
  assert.equal(change_mute("set", 2).kind, "applied");
  assert.deepEqual(get_session_history.run(db, fixture.session_ref)?.follow_up, []);
  assert.deepEqual(history(), queued);
  assert.deepEqual(deliveries, []);
  agent.child.kill("SIGTERM");
  const stopped_agent = await agent.finished;
  assert.equal(stopped_agent.status, 0, stopped_agent.stderr);
  watch_core.child.kill("SIGTERM");
  const stopped_watch_core = await watch_core.finished;
  assert.equal(stopped_watch_core.status, 0, stopped_watch_core.stderr);
  core_online = false;

  stop = await start_delivery_for_tests();
  await wait_for_for_tests(() => notices().length === 4 && notices().every(([, status]) => status !== "queued" && status !== "sending"));
  assert.deepEqual(notices().slice(1).sort(), [["account_anomaly", "sent"], ["fill", "response_lost"], ["protection_failed", "sent"]]);
  assert.deepEqual(deliveries.slice().sort(), history().slice(1).map(notice => notice.text).sort());
  assert.ok(deliveries.some(text => /已核实一笔成交。数量 0\.125/u.test(text)));
  assert.ok(deliveries.some(text => /保证金原因取消。最终累计成交量未知/u.test(text)));
  assert.ok(deliveries.some(text => /已确认拒绝止损子单。该腿有效保护量为 0/u.test(text)));
  await stop();

  const delivered = history();
  const queried = queries.length;
  const next_reconciliation = () => z.int().parse(db.prepare("SELECT available_at FROM jobs WHERE kind='reconcile_order'").get()?.available_at);
  const scheduled = next_reconciliation();
  stop = await start_for_tests("true");
  await wait_for_for_tests(() => queries.length > queried && next_reconciliation() > scheduled);
  await stop();
  assert.equal(deliveries.length, 3);
  assert.deepEqual(history(), delivered);
  assert.deepEqual({ ...disposition() }, saved_disposition);
  assert.deepEqual(watch_replies(), muted_receipts);

  const signing_key = `0x${"0".repeat(63)}1`;
  const credential = create_testnet_credential_for_tests(app.db, signing_key);
  core_online = true;
  rows.push(native_fill({ time: at + 2, tid: 3, sz: "0.05" }));
  const core = await app.start({ ...env, ...credential, HRAFN_HL_TESTNET_EXECUTE: "true", HRAFN_HL_TESTNET_NOTIFY: "true",
    HRAFN_HL_TESTNET_GRANT: JSON.stringify({ ...fixture.access,
      grant_ref: randomUUID(), signer_address: computeAddress(signing_key).toLowerCase(), starts_at_ms: at,
      expires_at_ms: at + 60_000, market, max_order_usdc: "100", max_total_usdc: "100", max_actions: 1, allow_cancel: false }) }, entry);
  await wait_for_for_tests(() => notices().length === 5 && notices().at(-1)?.[1] === "sent");
  assert.equal(deliveries.length, 4);
  const api = await app.api(`/v1/sessions/${fixture.session_ref}?limit=100`);
  assert.equal(api.status, 200);
  assert.deepEqual(session_history_page.parse(await api.json()).execution_notifications, history());
  const cli = await app.cli(["session", fixture.session_ref]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(session_history_page.pick({ execution_notifications: true }).parse(JSON.parse(cli.stdout)).execution_notifications, history());
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  core_online = false;

  rows.push(native_fill({ time: at + 3, tid: 4, sz: "0.01" }));
  await fixture.reconcile(true);
  assert.deepEqual(notices().at(-1), ["fill", "queued"]);
  stop = await start_delivery_for_tests("457");
  await wait_for_for_tests(() => notices().at(-1)?.[1] === "cancelled");
  await stop();
  assert.equal(deliveries.length, 4);

  rows.push(native_fill({ time: at + 4, tid: 5, sz: "0.01" }));
  await fixture.reconcile(true);
  assert.deepEqual(notices().at(-1), ["fill", "queued"]);
  fixture.revoke();
  stop = await start_delivery_for_tests();
  await wait_for_for_tests(() => fixture.db.prepare(`SELECT status FROM outbox_messages WHERE dedupe_key GLOB 'testnet:notice:*'
    ORDER BY rowid DESC LIMIT 1`).get()?.status === "cancelled");
  await stop();
  assert.deepEqual(history(), []);
  assert.equal(deliveries.length, 4);
  assert.equal(fixture.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
});

test("Testnet preserves cancellation fills and a conflicting identity across restarts", async t => {
  const fixture = await create_history_fixture_for_tests(t);
  const at = fixture.sent_at;
  const fill = native_fill({ time: at, sz: "0.25" });
  let rows = [fill];
  await start_info_for_tests(t, () => rows, () => ({ status: "order", order: { status: "canceled", statusTimestamp: at,
    order: native_order({ timestamp: at, sz: "0.75", cloid }) } }));
  await fixture.reconcile();
  assert.equal(fixture.summary().history_complete, false);
  assert.deepEqual({ ...fixture.db.prepare("SELECT status,filled_quantity FROM orders").get() },
    { status: "cancelled", filled_quantity: null });
  assert.equal(fixture.db.prepare("SELECT quantity FROM fills").get()?.quantity, "0.25");
  await fixture.restart();
  rows = [native_fill({ time: at, sz: "0.25", oid: 42 })];
  await fixture.reconcile();
  assert.deepEqual(fixture.summary(), { state: "conflict", history_complete: false });
  await fixture.restart();
  rows = [fill];
  await fixture.reconcile();
  assert.deepEqual(fixture.summary(), { state: "conflict", history_complete: false });
  assert.deepEqual(fixture.db.prepare("SELECT quantity FROM fills").all().map(row => row.quantity), ["0.25"]);
  assert.equal(fixture.db.prepare(`SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:manual_review'
    AND content_json->>'reason'='conflict'`).get()?.n, 1);
  const notices = get_session_history.run(fixture.db, fixture.session_ref)?.execution_notifications;
  assert.deepEqual(notices?.map(notice => notice.kind), ["fill", "manual_review"]);
  assert.match(notices?.[1]?.text ?? "", /核对证据冲突，执行结果未知/u);
});

test("Testnet rechecks a rate-limited protection risk notice after restart", { timeout: 25_000 }, async t => {
  for (const evidence of ["confirmed", "conflicting"] as const) {
    await t.test(evidence, async t => {
      const app = await create_core_fixture_for_tests(t);
      const fixture = await create_history_fixture_for_tests(t, 4000, { path: app.db, telegram: true });
      const { db, access } = fixture;
      const mute = run_transaction(db, "write", 1, undefined, () => preference_operations.update_preference.run(db,
        { scope: { kind: "session", session_ref: fixture.session_ref }, request_id: "mute-ordinary", change: {
          action: "set", key: "ordinary_reminders", value: false, expected_version: 0, confirmed: true,
        } }));
      assert.equal(mute.kind, "applied");
      const at = fixture.sent_at;
      const rows: object[] = [];
      await start_info_for_tests(t, () => rows, lookup => ({ status: "order", order: lookup === stop_loss_cloid
        ? { status: "reduceOnlyRejected", statusTimestamp: at + 10, order: native_order({ timestamp: at, oid: 42,
          cloid: lookup, side: "A", limitPx: "1700", sz: "1", triggerPx: "1750", isTrigger: true, reduceOnly: true, orderType: "Stop Limit" }) }
        : { status: "open", statusTimestamp: at, order: native_order({ timestamp: at, sz: "0.75", cloid }) } }));
      const fixture_fetch = globalThis.fetch;
      t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        fixture_fetch(input instanceof URL ? input.href : input, init));
      assert.equal(await fixture.reconcile(true), true);
      const outbox = z.object({ id: z.uuid(), dedupe_key: z.string(), status: z.string(), attempts: z.int(),
        next_attempt_at: z.int(), delivery_result_json: z.string().nullable() });
      const get_notice_for_tests = (key: string) => outbox.parse(db.prepare(`SELECT id,dedupe_key,status,attempts,next_attempt_at,
        delivery_result_json FROM outbox_messages WHERE dedupe_key GLOB ?`).get(key));
      const risk = get_notice_for_tests("testnet:notice:*:order_update:*");
      assert.equal(risk.status, "queued");
      const stop_risk = /报告拒绝止损子单.*成交明细未核齐/u;
      const sibling_risk = /报告拒绝止盈子单.*成交明细未核齐/u;
      const confirmation = /已确认拒绝止损子单/u;
      const conflict = /核对证据冲突/u;
      const deliveries: string[] = [];
      const errors: unknown[] = [];
      const bot = `123:${"s".repeat(35)}`;
      const telegram = createServer(async (req, res) => {
        try {
          assert.equal(req.method, "POST");
          assert.equal(req.url, `/bot${bot}/sendMessage`);
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const { text } = z.strictObject({ chat_id: z.literal(topic.chat_id), message_thread_id: z.literal(71), text: z.string() })
            .parse(JSON.parse(Buffer.concat(chunks).toString()));
          deliveries.push(text);
          if (deliveries.length === 1 && stop_risk.test(text)) {
            res.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 60 } }));
            return;
          }
          res.end(JSON.stringify({ ok: true, result: { message_id: deliveries.length, chat: { id: Number(topic.chat_id) }, message_thread_id: 71 } }));
        } catch (error) {
          errors.push(error);
          res.writeHead(500).end();
        }
      });
      telegram.listen(0, "127.0.0.1");
      await once(telegram, "listening");
      const address = telegram.address();
      assert.ok(address && typeof address === "object");
      t.after(() => { telegram.closeAllConnections(); telegram.close(); assert.deepEqual(errors, []); });
      const client = create_telegram_client(bot, `http://127.0.0.1:${address.port}`);
      async function deliver_until_for_tests(condition: () => boolean) {
        const worker = await open_database(app.db);
        const shutdown = new AbortController();
        try {
          await worker.execute("recover_outbox", { account_ref: access.account_ref, now: Date.now() });
          const delivery = run_outbox(worker, client, { source: telegram_origin.source,
            users: new Set([telegram_origin.user_id]), chats: new Set([topic.chat_id]) }, shutdown.signal, { testnet_access: access });
          try {
            await Promise.race([delivery, wait_for_for_tests(condition)]);
          } finally {
            shutdown.abort();
            await delivery;
          }
        } finally {
          await worker.close();
        }
      }
      const read_risk = () => get_notice_for_tests(risk.dedupe_key);
      await deliver_until_for_tests(() => {
        const notice = read_risk();
        return notice.attempts === 1 && notice.status !== "sending";
      });
      const backed_off = read_risk();
      assert.equal(backed_off.status, "queued");
      assert.ok(backed_off.next_attempt_at > Date.now());
      assert.deepEqual(JSON.parse(z.string().parse(backed_off.delivery_result_json)),
        { kind: "rejected", reason: "remote_rejected", retry_at: backed_off.next_attempt_at });
      assert.equal(deliveries.length, 1);
      assert.match(deliveries[0] ?? "", stop_risk);

      rows.push(native_fill({ time: at, sz: "0.25" }));
      if (evidence === "conflicting") rows.push(native_fill({ time: at + 1, sz: "0.1", side: "A", oid: 42, tid: 2 }));
      assert.equal(await fixture.reconcile(true), true);
      const newer_kind = evidence === "confirmed" ? "protection_failed" : "manual_review";
      const newer = get_notice_for_tests(`testnet:notice:*:${newer_kind}:*`);
      assert.equal(newer.status, "queued");
      if (evidence === "confirmed") {
        const attempt_ref = z.uuid().parse(db.prepare("SELECT id FROM order_attempts").get()?.id);
        run_transaction(db, "write", 1, undefined, () => enqueue_testnet_notice_if_current(db,
          { read_revision: access.read_revision, telegram: true }, attempt_ref, randomUUID(),
          { kind: "order_update", role: "take_profit" }, Date.now()));
      } else {
        assert.equal(fixture.summary().state, "conflict");
      }
      const has_pending_notices = (excluded_ref: string) => db.prepare(`SELECT 1 FROM outbox_messages
        WHERE dedupe_key GLOB 'testnet:notice:*' AND id<>? AND status IN ('queued','sending')`).get(excluded_ref);
      await deliver_until_for_tests(() => !has_pending_notices(risk.id));
      const sent = get_notice_for_tests(newer.dedupe_key);
      assert.equal(sent.status, "sent");
      assert.equal(deliveries.filter(text => (evidence === "confirmed" ? confirmation : conflict).test(text)).length, 1);
      assert.equal(deliveries.filter(text => sibling_risk.test(text)).length, evidence === "confirmed" ? 1 : 0);
      assert.deepEqual(read_risk(), backed_off);

      await fixture.restart();
      assert.ok(read_risk().next_attempt_at > Date.now());
      db.prepare("UPDATE outbox_messages SET next_attempt_at=? WHERE id=?").run(Date.now(), risk.id);
      await deliver_until_for_tests(() => !has_pending_notices(""));
      assert.equal(deliveries.filter(text => stop_risk.test(text)).length, 1, "only the initial 429 may reach Telegram");
      assert.equal(read_risk().status, "cancelled");
      assert.deepEqual(get_notice_for_tests(newer.dedupe_key), sent);
    });
  }
});

test("managed Telegram recovers two Testnet Outboxes and keeps both original Topics through Bot rotation", { timeout: 45_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const a = await create_history_fixture_for_tests(t, 4000, { path: app.db, telegram: true });
  const b = await create_history_fixture_for_tests(t, 4000, { path: app.db, telegram: true, wallet: `0x${"23".repeat(20)}`,
    target: { ...topic, topic: { kind: "topic", topic_id: "72" } } });
  const fixtures = [a, b];
  const read_notice_status = (f: typeof a, key: string) => f.db.prepare(`SELECT status,attempts FROM outbox_messages
    WHERE scope_id=? AND dedupe_key GLOB ?`).get(f.scope_ref, `testnet:notice:*:${key}`);
  function enqueue(f: typeof a, key: string, notice: Parameters<typeof enqueue_testnet_notice_if_current>[4]) {
    run_transaction(f.db, "write", 1, undefined, () => {
      const attempt = z.uuid().parse(f.db.prepare("SELECT id FROM order_attempts WHERE item_id=?").get(f.item_ref)?.id);
      enqueue_testnet_notice_if_current(f.db, { read_revision: f.access.read_revision, telegram: true }, attempt, key, notice, Date.now());
    });
  }
  for (const f of fixtures) {
    f.db.prepare("UPDATE jobs SET available_at=? WHERE kind='reconcile_order' AND item_id=?").run(Date.now() + 60_000, f.item_ref);
    enqueue(f, "interrupted", { kind: "fill", role: "parent", quantity: "1", price: "1900" });
  }
  const mute = run_transaction(b.db, "write", 1, undefined, () => preference_operations.update_preference.run(b.db, {
    scope: { kind: "session", session_ref: b.session_ref }, request_id: randomUUID(),
    change: { action: "set", key: "ordinary_reminders", value: false, expected_version: 0, confirmed: true },
  }));
  assert.equal(mute.kind, "applied");

  const admin = randomUUID();
  const bot_id = 123;
  const old_token = [bot_id, randomUUID()].join(":");
  const new_token = [bot_id, randomUUID()].join(":");
  const poll_started = Promise.withResolvers<void>();
  const release_poll = Promise.withResolvers<void>();
  const send_started = Promise.withResolvers<void>();
  const release_send = Promise.withResolvers<void>();
  const updates = [71, 72].map((thread, i) => telegram_message_for_tests(i + 1, "查询最近的成交", {
    thread, chat: Number(topic.chat_id), user: Number(telegram_origin.user_id),
  }));
  const deliveries: { bot: "old" | "new"; thread: number; text: string }[] = [];
  const errors: unknown[] = [];
  let block_poll = false;
  let active_polls = 0;
  let max_polls = 0;
  let new_polls = 0;
  let message_id = 100;
  const telegram = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      const token = req.url?.split("/")[1];
      const bot = token === `bot${old_token}` ? "old" : token === `bot${new_token}` ? "new" : null;
      assert.ok(bot, "unexpected Telegram or exchange request");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const args = JSON.parse(Buffer.concat(chunks).toString());
      let result: unknown;
      switch (req.url?.split("/")[2]) {
        case "getMe": result = { id: 123, is_bot: true }; break;
        case "sendChatAction":
          assert.equal(args.chat_id, topic.chat_id);
          assert.ok([71, 72].includes(args.message_thread_id));
          assert.equal(args.action, "typing");
          result = true;
          break;
        case "getUpdates": {
          max_polls = Math.max(max_polls, ++active_polls);
          try {
            if (bot === "new") new_polls++;
            if (block_poll && bot === "old") {
              poll_started.resolve();
              await release_poll.promise;
            }
            result = updates.filter(update => update.update_id >= Number(args.offset ?? 0));
          } finally { active_polls--; }
          break;
        }
        case "sendMessage": {
          const text = z.string().parse(args.text);
          const thread = z.union([z.literal(71), z.literal(72)]).parse(args.message_thread_id);
          assert.equal(args.chat_id, topic.chat_id);
          deliveries.push({ bot, thread, text });
          if (text.includes("需要人工核对")) {
            send_started.resolve();
            await release_send.promise;
          }
          result = { message_id: ++message_id, chat: { id: Number(topic.chat_id) }, message_thread_id: thread };
          break;
        }
        default: assert.fail("unexpected loopback request method");
      }
      if (!res.destroyed) res.end(JSON.stringify({ ok: true, result }));
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  telegram.listen(0, "127.0.0.1");
  await once(telegram, "listening");
  const address = telegram.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => {
    release_poll.resolve(); release_send.resolve();
    telegram.closeAllConnections(); telegram.close();
    assert.deepEqual(errors, []);
  });
  const base = `http://127.0.0.1:${address.port}`;
  const secret = `0x${"47".repeat(32)}`;
  const connection_ref = randomUUID();
  const grants = fixtures.map(({ access }) => ({ ...access, connection_ref, grant_ref: randomUUID(),
    signer_address: computeAddress(secret).toLowerCase(), starts_at_ms: Date.now(), expires_at_ms: Date.now() + 60_000,
    market, max_order_usdc: "2000", max_total_usdc: "2000", max_actions: 1, allow_cancel: false }));
  const credential = create_testnet_credential_for_tests(app.db, secret);
  const telegram_env = seed_telegram_credential_for_tests(app.db, old_token, base);
  const start = (notify: "true" | "false") => app.start({ ...telegram_env, ...credential, CONFIG_AUTH_TOKEN: admin, HL_TESTNET_FIXTURE_URL: base,
    HRAFN_HL_TESTNET_EXECUTE: "true", HRAFN_HL_TESTNET_NOTIFY: notify, HRAFN_HL_TESTNET_GRANT: JSON.stringify(grants),
    TELEGRAM_ALLOWED_CHAT_IDS: topic.chat_id, TELEGRAM_ALLOWED_USER_IDS: telegram_origin.user_id,
  }, "tests/scenarios/hyperliquid-testnet-process.ts");
  const critical = () => deliveries.filter(({ text }) => text.startsWith("Hyperliquid Testnet："));
  const disabled = await start("false");
  // With no Agent running, both Topics should still receive their pending input notices.
  const pending = () => deliveries.filter(({ text }) => text.startsWith("收到，")).map(({ thread }) => thread);
  await wait_for_for_tests(() => pending().length === 2);
  assert.deepEqual(pending().sort(), [71, 72]);
  assert.deepEqual(critical(), []);
  for (const f of fixtures) assert.equal(read_notice_status(f, "interrupted")?.attempts, 0);
  disabled.child.kill("SIGTERM");
  assert.equal((await disabled.finished).status, 0);

  function interrupt_notice(f: typeof a, key: string) {
    const claim = outbox_operations.claim_outbox_message.run(f.db, { owner: randomUUID(), now: Date.now(), account_ref: f.account_ref });
    assert.ok(claim);
    assert.equal(read_notice_status(f, key)?.status, "sending");
  }
  for (const f of fixtures) {
    interrupt_notice(f, "interrupted");
    enqueue(f, "before-rotation", { kind: "fill", role: "parent", quantity: "2", price: "1900" });
  }
  await start("true");
  const versioned = { schema_version: z.literal(1) };
  async function manage(path: string, body?: object, expected = 200) {
    const response = await fetch(`http://127.0.0.1:${app.port}${telegram_config_path}${path}`, {
      method: body ? "POST" : "GET", headers: { authorization: `Bearer ${admin}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(4000),
    });
    assert.equal(response.status, expected);
    return response.json();
  }
  async function change(operation: TelegramChange) {
    const { expected_version, preview_id, conflicts } = telegram_config_preview.extend(versioned).parse(await manage("/preview", operation));
    assert.deepEqual(conflicts, []);
    return telegram_config_receipt.extend(versioned).parse(await manage("", { operation, expected_version, preview_id }));
  }
  const config_status = async () => telegram_config_status.extend(versioned).parse(await manage(""));
  const imported = await change({ action: "import" });
  const import_deadline = AbortSignal.timeout(5000);
  while ((await config_status()).effective_version !== imported.desired_version) {
    await setTimeout(20, undefined, { signal: import_deadline });
  }
  await wait_for_for_tests(() => fixtures.every(f => read_notice_status(f, "before-rotation")?.status === "sent"));
  for (const f of fixtures) assert.equal(read_notice_status(f, "interrupted")?.status, "response_lost");
  const { HRAFN_TELEGRAM_CREDENTIAL_REF: credential_ref } = seed_telegram_credential_for_tests(app.db, new_token, base);
  block_poll = true;
  await poll_started.promise;
  assert.equal((await config_status()).effective_version, imported.desired_version);
  enqueue(a, "during-rotation", { kind: "manual_review", reason: "insufficient_evidence" });
  await send_started.promise;
  const rotated = await change({ action: "rotate", credential_ref });
  assert.equal(rotated.state, "pending");
  await wait_for_for_tests(() => read_notice_status(a, "during-rotation")?.status === "response_lost", 2500);
  assert.equal((await config_status()).state, "pending");
  assert.equal(new_polls, 0);
  for (const f of fixtures) {
    enqueue(f, "interrupted-during-rotation", { kind: "fill", role: "parent", quantity: "4", price: "1900" });
    interrupt_notice(f, "interrupted-during-rotation");
  }
  release_send.resolve();
  release_poll.resolve();
  await wait_for_for_tests(() => new_polls > 0);
  assert.equal((await config_status()).effective_version, rotated.desired_version);
  for (const f of fixtures) assert.equal(read_notice_status(f, "interrupted-during-rotation")?.status, "response_lost");
  for (const f of fixtures) enqueue(f, "after-rotation", { kind: "protection_failed", parent_filled: "2", uncovered: "2" });
  await wait_for_for_tests(() => fixtures.every(f => read_notice_status(f, "after-rotation")?.status === "sent"));
  b.revoke();
  enqueue(b, "revoked", { kind: "fill", role: "parent", quantity: "3", price: "1900" });
  await wait_for_for_tests(() => read_notice_status(b, "revoked")?.status === "cancelled");
  assert.equal(max_polls, 1);
  assert.deepEqual(critical().filter(({ bot }) => bot === "old").map(({ thread, text }) =>
    [thread, text.includes("需要人工核对") ? "review" : text.includes("数量 2，") ? "fill" : text]).sort(),
  [[71, "fill"], [71, "review"], [72, "fill"]]);
  assert.deepEqual(critical().filter(({ bot }) => bot === "new").map(({ thread, text }) => [thread, /保护不足.*保护覆盖为 0/u.test(text)]).sort(),
    [[71, true], [72, true]]);
});
