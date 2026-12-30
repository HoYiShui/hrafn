import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { computeAddress } from "ethers";
import { z } from "zod";
import { read_account } from "../../src/adapters/exchanges/account.js";
import { Finance } from "../../src/adapters/exchanges/wire.js";
import { native_order_status, parse_exchange_observation } from "../../src/adapters/exchanges/hyperliquid/observations.js";
import { testnet_freshness_ms, testnet_origin } from "../../src/adapters/exchanges/hyperliquid/testnet-info.js";
import { reconcile_due_testnet_attempt } from "../../src/bootstrap/testnet-reconciliation.js";
import { exchange_credential_purpose } from "../../src/config/exchange.js";
import { open_private_json } from "../../src/config/private-json.js";
import type { TestnetGrant } from "../../src/contracts/hl-testnet.js";
import { order_intent, order_publication } from "../../src/contracts/order-proposals.js";
import { connect_database } from "../../src/store/db-client.js";
import { testnet_execution_operations } from "../../src/trading/hl-testnet-execution.js";
import { enqueue_testnet_notice_if_current } from "../../src/trading/hl-testnet-notices.js";
import { testnet_reconciliation_operations } from "../../src/trading/hl-testnet-reconciliation.js";
import { record_testnet_evidence, testnet_request, testnet_scope } from "../../src/trading/hl-testnet-records.js";
import { present_order_proposal } from "../../src/trading/order-proposals.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_testnet_credential_for_tests } from "./hyperliquid-testnet-credentials.js";

const account_address = `0x${"a".repeat(40)}`;
const synthetic_key = `0x${createHash("sha256").update("offline Testnet approval preflight").digest("hex")}`;
const signer_address = computeAddress(synthetic_key).toLowerCase();
const json_object = z.looseObject({});
const approval_display = z.object({ approve: json_object });
const publication = z.object({ ...order_publication.shape, actionable_item_refs: z.array(z.uuid()) });
const cancel_basis = z.object({ items: z.array(z.object({ cancellation: z.object({ filled_quantity: z.string().optional() }).nullable() })) });
const oid = 71;
type TriggerStatus = { oid: number; original?: boolean; price?: string; time_offset?: number; activation_offset?: number; order_type?: string | null;
  status?: z.output<typeof native_order_status>; remaining?: string; cloid?: string;
  shape?: Record<string, unknown> };

async function create_preflight_fixture_for_tests(t: TestContext, { initial_remaining = "1", update_offset = 0,
  max_total_usdc = "200", place_first = true, first_protections = [] as object[], info = {} as Record<string, unknown>,
  initial_parent_terminal = undefined as "marginCanceled" | undefined, parent_fill_quantity = "0.4",
  hide_take_profit = false, reduction_executions = undefined as readonly string[] | undefined } = {}) {
  const app = await create_core_fixture_for_tests(t);
  const account_ref = randomUUID();
  const grant: TestnetGrant = { grant_ref: randomUUID(), account_ref, account_address, signer_address, read_revision: 1,
    starts_at_ms: Date.now() - 1000, expires_at_ms: Date.now() + 60_000, market: "BTC",
    max_order_usdc: "100", max_total_usdc, max_actions: 4, allow_cancel: true, allow_protection: true };
  const writes: unknown[] = [];
  const errors: unknown[] = [];
  const children = new Map<string, number>();
  const cancelled = new Set<number>();
  const cancelled_at = new Map<number, number>();
  const margin_cancelled = new Set<number>();
  const child_types = new Map<string, string | null>();
  const reductions = new Map<string, { oid: number; time: number; size: string; remaining: string; filled: string }>();
  let exit_position = new Finance(-1);
  let lose_cancel_reply: "before_apply" | "after_apply" | undefined;
  let lose_next_place_reply: "before_apply" | "after_apply" | undefined;
  let lost_place: { cloid: string; at: number } | undefined;
  let reject_lost_place = false;
  let reject_cancel = false;
  let late_parent_fill: string | undefined;
  let parent_terminal: "canceled" | "filled" | "marginCanceled" | undefined = initial_parent_terminal;
  let parent_terminal_at: number | undefined;
  let cancel_children = false;
  let hide_parent = false;
  let hide_stop = false;
  let fill_on_cancel: number | undefined;
  let wrong_activated_price = false;
  let omit_triggered_type = false;
  let child_filled_at: number | undefined;
  const pending_child_fills = new Map<number, { time: number; sz: string }>();
  let child_status_offset = 0;
  let include_children = false;
  let observe_active_children = false;
  let cancel_trigger: TriggerStatus | undefined;
  let hide_oid_after_trigger = false;
  const reconciled_triggers = new Map<number, TriggerStatus>();
  const child_open_offsets = new Map<number, number>();
  let timed_out_child: number | undefined;
  let group_timeouts = 0;
  let preflights = 0;
  let preflight_replies = 0;
  let read_delay_ms = 0;
  let in_flight = 0;
  let peak_reads = 0;
  const delayed_reads: { kind: string; started_at: number; closed_ms?: number; sent?: boolean }[] = [];
  let cloid = "";
  let created_at = 0;
  let reconciled_remaining = initial_remaining;
  let reconciled_offset = update_offset;
  let parent_fill = initial_parent_terminal !== undefined;
  let cancel_remaining = initial_remaining;
  let cancel_update_offset = update_offset;
  let cancel_unknown = false;
  let hold_cancel: Promise<void> | undefined;
  let release_cancel: (() => void) | undefined;
  let hold_cancel_reply: Promise<void> | undefined;
  let release_cancel_reply: (() => void) | undefined;
  let hold_status: Promise<void> | undefined;
  let release_status: (() => void) | undefined;
  const status_response = (remaining: string, offset: number, target_oid = oid, trigger?: TriggerStatus) => {
    const child = target_oid !== oid;
    const tp = target_oid === oid + 1;
    const target_cloid = child ? [...children].find(([, id]) => id === target_oid)?.[0] : cloid;
    const terminal = child ? undefined : parent_terminal;
    const activation_at = target_oid === fill_on_cancel ? child_filled_at : undefined;
    const triggered = activation_at !== undefined;
    const activated = triggered && !omit_triggered_type;
    const status = triggered ? (activated ? "filled" : "triggered") : cancelled.has(target_oid)
      ? margin_cancelled.has(target_oid) ? "marginCanceled" : child && child_filled_at !== undefined ? "siblingFilledCanceled" : "canceled"
      : terminal ?? "open";
    const type_key = `${target_oid}:${status}`;
    const order_type = child_types.has(type_key) ? child_types.get(type_key)
      : child && (!triggered || !omit_triggered_type) ? (tp ? "Take Profit Limit" : "Stop Limit") : undefined;
    const result = { status: "order", order: { status,
      statusTimestamp: (triggered ? activation_at + child_status_offset : cancelled_at.get(target_oid))
        ?? (terminal ? parent_terminal_at ?? created_at + 1 : created_at + (child ? child_open_offsets.get(target_oid) ?? 0 : offset)),
      order: { coin: "BTC", side: child ? "A" : "B", limitPx: activated && wrong_activated_price ? "59" : child ? (tp ? "60" : "39") : "50",
        sz: status === "filled" ? "0" : child ? "1" : remaining,
        origSz: "1", oid: target_oid, timestamp: activated ? activation_at : created_at, cloid: target_cloid,
        isTrigger: child && !activated, triggerPx: child && !activated ? (tp ? "61" : "40") : "0",
        ...(activated && { triggerCondition: "Triggered", tif: "Gtc" }),
        reduceOnly: child, orderType: order_type ?? undefined,
        isPositionTpsl: false,
        children: !child && include_children ? [...children].map(([cloid, oid]) => ({ cloid, oid })) : [] } } };
    if (trigger?.oid === target_oid) {
      const { original, price, time_offset, activation_offset, order_type, status = "triggered", remaining, cloid: reported_cloid, shape } = trigger;
      const at = created_at + (time_offset ?? 0);
      const canceled_after_activation = child && !original && status === "open" ? cancelled_at.get(target_oid) : undefined;
      Object.assign(result.order, { status: canceled_after_activation === undefined ? status : "canceled",
        statusTimestamp: canceled_after_activation ?? at });
      Object.assign(result.order.order, {
        ...(!original && { timestamp: created_at + (activation_offset ?? time_offset ?? 0),
          isTrigger: false, triggerPx: "0", triggerCondition: "Triggered", tif: "Gtc" }),
        ...(price !== undefined && { limitPx: price }), ...(order_type !== undefined && { orderType: order_type ?? undefined }),
        ...(status === "filled" && { sz: "0" }), ...(remaining !== undefined && { sz: remaining }),
        ...(reported_cloid !== undefined && { cloid: reported_cloid }), ...shape,
      });
    }
    return result;
  };
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const query = json_object.parse(JSON.parse(Buffer.concat(chunks).toString()));
      const respond = (body: unknown) => res.end(JSON.stringify(body));
      if (req.url === "/exchange") {
        const action = z.object({ type: z.enum(["order", "cancel"]) }).parse(query.action);
        writes.push(query.action);
        if (action.type === "cancel") {
          const [target] = z.object({ cancels: z.tuple([z.object({ a: z.literal(0), o: z.int() })]) }).parse(query.action).cancels;
          if (reject_cancel) {
            await hold_cancel_reply;
            return respond({ status: "ok", response: { type: "cancel", data: { statuses: [{ error: "Cancel rejected" }] } } });
          }
          if (lose_cancel_reply === "before_apply") { res.destroy(); return; }
          if (first_protections.length) {
            await setTimeout(5);
            const at = Date.now();
            const affected = cancel_children ? [target.o, ...children.values()]
              : fill_on_cancel === target.o ? [...children.values()] : [target.o];
            for (const id of affected) {
              cancelled.add(id);
              cancelled_at.set(id, at);
            }
            if (fill_on_cancel === target.o) child_filled_at = at;
            if (lose_cancel_reply) { res.destroy(); return; }
            if (fill_on_cancel === target.o) {
              return respond({ status: "ok", response: { type: "cancel", data: { statuses: [{ error: "Already filled" }] } } });
            }
          }
          return respond({ status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } });
        }
        if (reduction_executions) {
          const [order] = z.object({ orders: z.tuple([z.object({ c: z.string(), s: z.string(), b: z.literal(true), r: z.literal(true),
            t: z.object({ limit: z.object({ tif: z.literal("Ioc") }) }) })]) }).parse(query.action).orders;
          const filled = z.string().parse(reduction_executions[reductions.size]);
          const remaining = new Finance(order.s).minus(filled);
          assert.ok(remaining.gte(0));
          exit_position = exit_position.plus(filled);
          assert.ok(exit_position.lte(0));
          const next_oid = oid + reductions.size;
          reductions.set(order.c, { oid: next_oid, time: Date.now(), size: order.s, remaining: remaining.toFixed(), filled });
          return respond({ status: "ok", response: { type: "order", data: { statuses: [
            { filled: { oid: next_oid, avgPx: "50", totalSz: filled, cloid: order.c } },
          ] } } });
        }
        const { orders: [parent, ...protections] } = z.object({ orders: z.array(z.object({ c: z.string() })).min(1) }).parse(query.action);
        assert.ok(parent);
        if (lose_next_place_reply === "before_apply") {
          lose_next_place_reply = undefined;
          lost_place = { cloid: parent.c, at: Date.now() };
          res.destroy();
          return;
        }
        cloid = parent.c;
        created_at = Date.now() - update_offset;
        if (lose_next_place_reply === "after_apply") {
          lose_next_place_reply = undefined;
          res.destroy();
          return;
        }
        for (const [index, child] of protections.entries()) children.set(child.c, oid + index + 1);
        const statuses = [parent, ...protections].map(({ c }, index) => ({ resting: { oid: oid + index,
          ...(hide_take_profit && index === 1 && { cloid: c }) } }));
        return respond({ status: "ok", response: { type: "order", data: { statuses } } });
      }
      assert.equal(req.url, "/info");
      if (read_delay_ms && (query.type !== "userFillsByTime" || writes.length === 0) && (query.type !== "orderStatus" || query.oid === oid)) {
        const read: (typeof delayed_reads)[number] = { kind: z.string().parse(query.type), started_at: Date.now() };
        delayed_reads.push(read);
        res.once("close", () => {
          read.closed_ms = Date.now() - read.started_at;
          read.sent = res.writableFinished;
        });
        peak_reads = Math.max(peak_reads, ++in_flight);
        try { await setTimeout(read_delay_ms); } finally { in_flight--; }
      }
      if (query.type !== "metaAndAssetCtxs" && query.type !== "l2Book") assert.equal(query.user, account_address);
      if (typeof query.type === "string" && Object.hasOwn(info, query.type)) return respond(info[query.type]);
      switch (query.type) {
        case "userAbstraction": return respond("default");
        case "metaAndAssetCtxs": return respond([{ universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50" }]]);
        case "clearinghouseState": return respond({ time: Date.now(), withdrawable: "1000",
          assetPositions: reduction_executions && !exit_position.isZero() ? [{ position: { coin: "BTC", szi: exit_position.toFixed() } }] : [] });
        case "l2Book": return respond({ time: Date.now(), coin: "BTC", levels: [[{ px: "50", sz: "1" }], [{ px: "51", sz: "1" }]] });
        case "openOrders": return respond([]);
        case "extraAgents": return respond([{ address: signer_address, validUntil: Date.now() + 60_000 }]);
        case "userFillsByTime": {
          assert.equal(query.aggregateByTime, false);
          const fills = [
            ...[...reductions.values()].map(reduction => ({ side: "B", oid: reduction.oid,
              tid: reduction.oid, time: reduction.time, px: "50", sz: reduction.filled })),
            ...(parent_fill && parent_fill_quantity !== "0" ? [{ side: "B", tid: 1, oid,
              time: parent_terminal === "filled" && initial_remaining === "1" ? parent_terminal_at ?? created_at : created_at,
              px: "50", sz: parent_terminal === "filled" ? "1" : parent_fill_quantity }] : []),
            ...(child_filled_at === undefined || omit_triggered_type ? [] : [{ side: "A", tid: 2, oid: fill_on_cancel, time: child_filled_at,
              px: fill_on_cancel === oid + 1 ? "60" : "39", sz: "1" }]),
            ...(late_parent_fill === undefined ? [] : [{ side: "B", tid: 3, oid, time: created_at, px: "50", sz: late_parent_fill }]),
            ...[...pending_child_fills].map(([target_oid, fill]) => ({ ...fill, oid: target_oid, side: "A",
              tid: target_oid === oid + 1 ? 5 : 4, px: target_oid === oid + 1 ? "60" : "39" })),
          ];
          return respond(fills.filter(fill => fill.time >= Number(query.startTime) && fill.time <= Number(query.endTime))
            .map(fill => ({ ...fill, coin: "BTC", hash: `0x${"f".repeat(64)}`, fee: "0", feeToken: "USDC" })));
        }
        case "orderStatus": {
          if (reduction_executions) {
            const requested_cloid = z.string().parse(query.oid);
            const reduction = reductions.get(requested_cloid);
            if (!reduction) return respond({ status: "unknownOid" });
            return respond({ status: "order", order: { status: reduction.remaining === "0" ? "filled" : "canceled",
              statusTimestamp: reduction.time, order: { coin: "BTC", side: "B", limitPx: "50", sz: reduction.remaining,
                origSz: reduction.size, oid: reduction.oid, timestamp: reduction.time, cloid: requested_cloid, ...ioc_native,
                isTrigger: false, triggerPx: "0", isPositionTpsl: false, children: [] } } });
          }
          if (typeof query.oid === "number" && (query.oid === oid || [...children.values()].includes(query.oid))) {
            preflights++;
            await hold_cancel;
            preflight_replies++;
            if (cancel_unknown) return respond({ status: "unknownOid" });
            const status = status_response(cancel_remaining, cancel_update_offset, query.oid, cancel_trigger);
            if (hide_oid_after_trigger && query.oid === cancel_trigger?.oid) cancel_unknown = true;
            return respond(status);
          }
          const child = typeof query.oid === "string" ? children.get(query.oid) : undefined;
          if (child !== undefined && child === timed_out_child) {
            timed_out_child = undefined;
            await once(res, "close");
            group_timeouts++;
            return;
          }
          if (child) return respond((child !== oid + 2 || !hide_stop) && (child !== oid + 1 || !hide_take_profit)
            && (parent_terminal || observe_active_children || cancelled.has(child))
            ? status_response("1", 0, child, reconciled_triggers.get(child)) : { status: "unknownOid" });
          if (lost_place && query.oid === lost_place.cloid) {
            return respond(reject_lost_place ? { status: "order", order: { status: "rejected", statusTimestamp: lost_place.at,
              order: { ...status_response("1", 0).order.order, oid: oid + 3, timestamp: lost_place.at, cloid: lost_place.cloid } } }
              : { status: "unknownOid" });
          }
          assert.equal(query.oid, cloid);
          await hold_status;
          return respond(hide_parent ? { status: "unknownOid" }
            : status_response(reconciled_remaining, reconciled_offset, oid, reconciled_triggers.get(oid)));
        }
        default: assert.fail(`Unexpected query ${query.type}`);
      }
    } catch (error) {
      errors.push(error);
      res.statusCode = 500;
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    release_cancel?.();
    release_cancel_reply?.();
    release_status?.();
    server.closeAllConnections();
    server.close();
    assert.deepEqual(errors, []);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const credential = create_testnet_credential_for_tests(app.db, synthetic_key);
  const start = () => app.start({ ...credential, HRAFN_HL_TESTNET_EXECUTE: "true", HRAFN_HL_TESTNET_GRANT: JSON.stringify(grant),
    HL_TESTNET_FIXTURE_URL: `http://127.0.0.1:${address.port}`,
    HRAFN_HL_READ_REF: account_ref, HYPERLIQUID_NETWORK: "TESTNET", HYPERLIQUID_ACCOUNT_ADDRESS: account_address },
  "tests/scenarios/hyperliquid-testnet-process.ts");
  const core = await start();
  async function stop(process = core) {
    process.child.kill("SIGTERM");
    const result = await process.finished;
    assert.equal(result.status, 0, result.stderr);
  }
  const post = async (path: string, body: object, id: string = randomUUID()) => json_object.parse(await (await app.api(path,
    { method: "POST", body, id })).json());
  assert.equal((await post(`/v1/accounts/${account_ref}/read-authorization`,
    { action: "grant", expected_revision: 0, confirmed: true })).revision, 1);
  const session_ref = z.uuid().parse((await post("/v1/sessions", { name: "Offline Testnet preflight" })).session_ref);
  const path = `/v1/sessions/${session_ref}`;
  const system = approval_display.parse(await post(path, { kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }));
  const system_version_ref = z.uuid().parse((await post(path, system.approve)).version_ref);
  const binding = approval_display.parse(await post(path, { kind: "account_bind", account_ref }));
  const binding_ref = z.uuid().parse((await post(path, binding.approve)).binding_ref);
  const post_order = (...intents: object[]) => post(path, { kind: "order",
    items: intents.map(intent => ({ account_ref, binding_ref, ...intent })) });
  const propose = async (...intents: object[]) => publication.parse(await post_order(...intents));
  const approve = (proposal: z.output<typeof order_publication>, id?: string, item_refs = proposal.approve.args.item_refs) =>
    post(path, { ...proposal.approve, args: { ...proposal.approve.args, item_refs } }, id);
  const read_view = async (proposal: z.output<typeof order_publication>) =>
    json_object.parse(await (await app.api(`${path}/views/${proposal.approve.args.view_ref}`)).json());
  const db = new DatabaseSync(app.db, { readOnly: true });
  t.after(() => db.close());
  const quantity = { kind: "absolute", quantity: "1", unit: "base" };
  const reduce_intent_for_tests = (overrides: object = {}) => ({ action: "place", account_ref, binding_ref, system_version_ref, market: "BTC", side: "sell",
    position_effect: "reduce", account_impact: "synthetic", protections: [], quantity,
    method: { kind: "limit", price: "50", time_in_force: "GTC" }, ...overrides });
  const place = (protections: object[] = []) => propose({ action: "place", system_version_ref, market: "BTC", side: "buy",
    position_effect: "increase", account_impact: "synthetic", protections, quantity,
    method: { kind: "limit", price: "50", time_in_force: "GTC" } });
  const order = (target_oid = oid) => db.prepare(`SELECT o.id,o.status,o.filled_quantity,o.last_observation_id,o.parent_order_id,
    o.exchange_updated_at,r.observed_at,r.content_json->>'$.details.protection_order.order_type' order_type
    FROM orders o JOIN context_records r ON r.id=o.last_observation_id
    WHERE o.exchange_order_id=?`).get(String(target_oid));
  if (place_first) {
    assert.equal((await approve(await place(first_protections))).state, "approved");
    await wait_for_for_tests(() => !!order());
  }
  const cancel_intent = (target_oid = oid) => ({ action: "cancel", account_ref, binding_ref, order_ref: order(target_oid)?.id, reason: "synthetic cancellation" });
  const cancel = (...siblings: object[]) => propose(cancel_intent(), ...siblings);
  const revise = (proposal: z.output<typeof order_publication>, retained_item_refs: string[], replacements: object[]) =>
    post(path, { kind: "replace_proposal_items", args: { proposal_ref: proposal.proposal_ref,
      expected_view_ref: proposal.approve.args.view_ref, retained_item_refs, replacements } });
  const item = (ref: string) => db.prepare("SELECT status,execution_json FROM proposal_items WHERE id=?").get(ref);
  const job = (ref: string) => db.prepare("SELECT status,available_at,created_at FROM jobs WHERE kind='submit_order' AND item_id=?").get(ref);
  const attempts = () => db.prepare(`SELECT a.id,a.operation_key,a.request_json,a.status,a.revision,a.sent_at,a.finished_at,
    a.reconciliation_outcome,p.execution_json,r.content_json->>'state' receipt_state,r.source receipt_source
    FROM order_attempts a JOIN proposal_items p ON p.id=a.item_id
    LEFT JOIN context_records r ON r.id=a.receipt_record_id ORDER BY a.rowid`).all();
  const notices = () => db.prepare(`SELECT m.content_json->>'kind' kind,m.content_json->>'text' text,m.target_snapshot_json target
    FROM outbox_messages m WHERE m.dedupe_key GLOB 'testnet:notice:*' ORDER BY m.rowid`).all();
  const nonce = () => db.prepare("SELECT last_nonce FROM signer_nonces").get()?.last_nonce;
  const did_delay = (ref: string) => Number(job(ref)?.available_at) > Number(job(ref)?.created_at);
  const observation_time = () => z.int().parse(db.prepare("SELECT created_at FROM context_records WHERE id=?")
    .get(z.uuid().parse(order()?.last_observation_id))?.created_at);
  const seal_time = (proposal: z.output<typeof order_publication>) => z.int().parse(db.prepare("SELECT sealed_at FROM proposal_views WHERE id=?")
    .get(proposal.approve.args.view_ref)?.sealed_at);
  return { account_ref, approve, cancel, cancel_intent, propose, post_order, revise, place, read_view, order, item, job, attempts, nonce, writes, did_delay, notices,
    update_signing_key_for_tests(signing_key: string) {
      open_private_json(credential.HRAFN_CONFIG_DIR, exchange_credential_purpose).update(signer_address,
        { kind: "hyperliquid_testnet_signing", signing_key });
    },
    read_account_for_tests: () => read_account({ kind: "replay", port: address.port },
      { exchange: "hyperliquid", address: account_address }, new AbortController().signal),
    reject_for_tests: (proposal: z.output<typeof order_publication>) =>
      post(path, { ...proposal.approve, args: { ...proposal.approve.args, decision: "reject" } }),
    revoke_read_for_tests: () => post(`/v1/accounts/${account_ref}/read-authorization`,
      { action: "revoke", expected_revision: 1, confirmed: true }),
    hide_oid_after_trigger_for_tests() { hide_oid_after_trigger = true; },
    review_reasons_for_tests() {
      return db.prepare(`SELECT content_json->>'reason' reason FROM context_records
        WHERE source='hyperliquid:testnet:manual_review' ORDER BY rowid`).all().map(row => row.reason);
    },
    restore_insufficient_review_for_tests() {
      using isolated = new DatabaseSync(app.db);
      const attempt_ref = z.uuid().parse(attempts()[0]?.id);
      const now = Date.now();
      isolated.exec("BEGIN IMMEDIATE");
      record_testnet_evidence(isolated, { account_ref, session_ref, binding_ref, attempt_ref },
        "observation", "manual_review", { reason: "insufficient_evidence" }, now);
      enqueue_testnet_notice_if_current(isolated, { read_revision: grant.read_revision, telegram: false }, attempt_ref,
        "insufficient_evidence", { kind: "manual_review", reason: "insufficient_evidence" }, now);
      isolated.prepare("UPDATE order_attempts SET manual_review_requested_at=?,revision=revision+1 WHERE id=?").run(now, attempt_ref);
      isolated.exec("COMMIT");
    },
    end_parent_for_tests(status: typeof parent_terminal = "canceled", at = Math.max(Date.now(), created_at + 1)) {
      parent_terminal = status;
      parent_terminal_at = at;
      parent_fill = true;
    },
    cancel_group_for_tests() { cancel_children = true; parent_fill = true; hide_stop = true; },
    reveal_stop_for_tests() { hide_stop = false; },
    reject_cancel_for_tests(value = true) { reject_cancel = value; },
    hold_cancel_reply_for_tests() {
      hold_cancel_reply = new Promise<void>(resolve => { release_cancel_reply = resolve; });
    },
    release_cancel_reply_for_tests() { release_cancel_reply?.(); },
    hold_status_for_tests() {
      hold_status = new Promise<void>(resolve => { release_status = resolve; });
    },
    release_status_for_tests() { release_status?.(); },
    reveal_parent_fill_for_tests(quantity: string) { late_parent_fill = quantity; },
    reveal_pending_child_fill_for_tests(target_oid: number, sz = "0.25", time = Date.now()) {
      pending_child_fills.set(target_oid, { time, sz });
    },
    restore_pending_child_fill_for_tests(target_oid: number, quantity: string, executed_at: number, restore_legacy_progress: boolean) {
      const scope = testnet_scope.parse({ account_id: account_ref, external_account_id: account_address,
        exchange: "hyperliquid", network: "testnet" });
      const observed_at_ms = Date.now();
      const observation = parse_exchange_observation(scope, { scope, source: "rest_fills", market: "BTC", observed_at_ms,
        aggregate_by_time: false, text: JSON.stringify([{ oid: target_oid, side: "A", tid: 5, time: executed_at,
          coin: "BTC", px: "60", sz: quantity, hash: `0x${"f".repeat(64)}`, fee: "0", feeToken: "USDC" }]) });
      assert.equal(observation.kind, "fills");
      using isolated = new DatabaseSync(app.db);
      const result = isolated.prepare(`UPDATE jobs SET error_json=json_set(error_json,'$.pending_fills',json(?))
        WHERE kind='reconcile_order' AND attempt_id=? AND status='queued'`)
        .run(JSON.stringify(observation.fills.map(fact => ({ fact, observed_at_ms }))), z.uuid().parse(attempts()[0]?.id));
      assert.equal(result.changes, 1);
      if (restore_legacy_progress) isolated.prepare(`UPDATE jobs SET error_json=json_remove(error_json,'$.fills_covered_through')
        WHERE kind='reconcile_order' AND attempt_id=?`).run(z.uuid().parse(attempts()[0]?.id));
    },
    placement_fill_coverage_for_tests() {
      return db.prepare(`SELECT error_json->>'$.fills_covered_through' through FROM jobs WHERE kind='reconcile_order' AND attempt_id=?`)
        .get(z.uuid().parse(attempts()[0]?.id))?.through;
    },
    pending_fill_count_for_tests() {
      return db.prepare(`SELECT json_array_length(error_json,'$.pending_fills') n FROM jobs WHERE attempt_id=?`)
        .get(z.uuid().parse(attempts()[0]?.id))?.n;
    },
    delay_placement_reconciliation_for_tests() {
      using isolated = new DatabaseSync(app.db);
      const result = isolated.prepare(`UPDATE jobs SET available_at=? WHERE attempt_id=? AND kind='reconcile_order' AND status='queued'`)
        .run(grant.expires_at_ms, z.uuid().parse(attempts()[0]?.id));
      assert.equal(result.changes, 1);
    },
    async reconcile_placement_for_tests() {
      const worker = await connect_database<typeof testnet_reconciliation_operations>(
        new URL("../../src/bootstrap/reconcile-worker.ts", import.meta.url), app.db, {});
      const local_fetch = globalThis.fetch;
      const mock = t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        assert.equal(input, `${testnet_origin}/info`);
        return local_fetch(`http://127.0.0.1:${address.port}/info`, init);
      });
      try {
        using isolated = new DatabaseSync(app.db);
        isolated.prepare(`UPDATE jobs SET available_at=? WHERE attempt_id=? AND kind='reconcile_order' AND status='queued'`)
          .run(Date.now(), z.uuid().parse(attempts()[0]?.id));
        const access = { account_ref, account_address, read_revision: grant.read_revision };
        assert.equal(await reconcile_due_testnet_attempt(worker, access, AbortSignal.timeout(2000)), true);
      } finally {
        mock.mock.restore();
        await worker.close();
      }
    },
    fill_child_on_cancel_for_tests(target_oid: number, wrong_price = false) {
      fill_on_cancel = target_oid;
      wrong_activated_price = wrong_price;
    },
    observe_active_children_for_tests() { observe_active_children = true; },
    activate_before_cancel_for_tests(target_oid: number, options: Omit<TriggerStatus, "oid"> = {}) {
      cancel_trigger = { oid: target_oid, ...options };
    },
    reconcile_trigger_for_tests(target_oid: number, options: Omit<TriggerStatus, "oid">) {
      reconciled_triggers.set(target_oid, { oid: target_oid, ...options });
    },
    reconcile_open_child_for_tests(target_oid: number, offset: number) {
      reconciled_triggers.delete(target_oid);
      child_open_offsets.set(target_oid, offset);
    },
    hide_stop_for_tests() { hide_stop = true; },
    hide_parent_for_tests(value = true) { hide_parent = value; },
    anomaly_keys_for_tests() {
      return db.prepare(`SELECT dedupe_key FROM outbox_messages WHERE content_json->>'kind'='account_anomaly' ORDER BY rowid`)
        .all().map(row => row.dedupe_key);
    },
    return_armed_cancel_status_for_tests() { cancel_trigger = undefined; },
    time_out_child_status_for_tests(target_oid: number) { timed_out_child = target_oid; },
    get group_timeouts() { return group_timeouts; },
    fill_child_for_tests(target_oid: number, options: { omit_type?: boolean; wrong_price?: boolean } = {}) {
      fill_on_cancel = target_oid;
      omit_triggered_type = options.omit_type ?? false;
      wrong_activated_price = options.wrong_price ?? false;
      child_filled_at ??= Date.now();
      for (const id of children.values()) {
        if (id === target_oid) continue;
        cancelled.add(id);
        cancelled_at.set(id, child_filled_at);
      }
    },
    omit_triggered_type_for_tests(value: boolean) { omit_triggered_type = value; },
    set_child_type_for_tests(target_oid: number, status: string, order_type: string | null, status_offset = 0) {
      child_types.set(`${target_oid}:${status}`, order_type);
      child_status_offset = status_offset;
    },
    cancel_child_for_tests(target_oid: number, native_status: "canceled" | "marginCanceled" = "canceled") {
      cancelled.add(target_oid);
      cancelled_at.set(target_oid, Date.now());
      if (native_status === "marginCanceled") margin_cancelled.add(target_oid);
    },
    release_cancel_for_tests() { release_cancel?.(); },
    verified_fills_for_tests() { return db.prepare("SELECT exchange_fill_id,quantity,order_id FROM fills ORDER BY exchange_fill_id").all(); },
    include_children_for_tests() { include_children = true; },
    lose_cancel_reply_for_tests(when: typeof lose_cancel_reply = "after_apply") { lose_cancel_reply = when; },
    lose_place_reply_for_tests(when: typeof lose_next_place_reply = "before_apply") { lose_next_place_reply = when; },
    reject_lost_place_for_tests() { reject_lost_place = true; },
    evidence_count_for_tests(source: string) { return db.prepare("SELECT count(*) n FROM context_records WHERE source=?").get(`hyperliquid:testnet:${source}`)?.n; },
    cancel_conflict_evidence_for_tests() {
      return db.prepare(`SELECT r.content_json->>'$.lookup.value' oid,r.content_json->>'$.fact.native_status' native_status,
        r.content_json->>'$.fact.filled_quantity' filled_quantity,r.content_json->>'$.fact.remaining_quantity' remaining_quantity,
        r.content_json->>'$.details.is_trigger' is_trigger,r.content_json->>'$.details.protection_order.order_type' order_type
        FROM context_records review JOIN context_records r ON r.id=review.content_json->>'observation_ref'
          AND r.account_id=review.account_id AND r.session_id=review.session_id AND r.scope_json=review.scope_json
        WHERE review.source='hyperliquid:testnet:manual_review' AND review.content_json->>'reason'='conflict'
          AND r.source='hyperliquid:testnet:cancel_preflight_status' AND r.scope_json->>'attempt_ref'=?`)
        .get(z.uuid().parse(attempts()[0]?.id));
    },
    cancel_evidence_for_tests(ref: string, source = "cancel_preflight_status") {
      return db.prepare(`SELECT r.content_json->>'$.fact.exchange_order_id' oid,
        r.content_json->>'$.fact.native_status' native_status,r.content_json->>'$.fact.filled_quantity' filled_quantity,
        r.content_json->>'$.fact.remaining_quantity' remaining_quantity,r.content_json->>'$.details.is_trigger' is_trigger,
        r.content_json->>'$.details.protection_order.order_type' order_type
        FROM proposal_items p JOIN context_records r ON r.id=p.execution_json->>'$.observation_ref'
        WHERE p.id=? AND r.source=?`).get(ref, `hyperliquid:testnet:${source}`);
    },
    reduce: () => propose(reduce_intent_for_tests()), reduce_intent_for_tests,
    delay_reads_for_tests(ms: number) { read_delay_ms = ms; },
    delayed_reads, get peak_reads() { return peak_reads; },
    observation_time, seal_time, start, stop, get preflights() { return preflights; },
    get preflight_replies() { return preflight_replies; },
    count_decisions_for_tests() { return db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n; },
    present_cancel_at_for_tests(draft: z.output<typeof order_publication>, now: number) {
      using isolated = new DatabaseSync(app.db);
      const input = z.object({ scope_ref: z.uuid(), system_ref: z.uuid(), input_ref: z.uuid(), seq: z.int() }).parse(db.prepare(`
        SELECT e.scope_id scope_ref,s.system_id system_ref,e.id input_ref,e.seq FROM proposal_views v
        JOIN inbox_events e ON e.id=v.calculation_basis_json->>'input_ref' JOIN trading_sessions s ON s.id=v.session_id
        WHERE v.id=?`).get(draft.approve.args.view_ref));
      isolated.exec("BEGIN IMMEDIATE");
      try {
        const result = publication.parse(present_order_proposal(isolated,
          { ...input, session_ref, version_ref: system_version_ref, now, channel: "http", testnet: grant },
          [order_intent.parse(cancel_intent())]));
        isolated.exec("COMMIT");
        return result;
      } catch (error) {
        isolated.exec("ROLLBACK");
        throw error;
      }
    },
    saved_facts_for_tests() {
      const row = db.prepare("SELECT content_json FROM context_records WHERE source='hyperliquid:testnet:preflight' ORDER BY rowid DESC LIMIT 1").get();
      return row && json_object.parse(JSON.parse(z.string().parse(row.content_json))).facts;
    },
    register_place_for_tests(item_ref: string, mutate: (facts: Record<string, unknown>) => void) {
      using isolated = new DatabaseSync(app.db);
      const now = Math.max(Date.now(), z.int().parse(job(item_ref)?.available_at));
      const clock = t.mock.method(Date, "now", () => now);
      isolated.exec("BEGIN IMMEDIATE");
      try {
        const facts: Record<string, unknown> = { scope: { account_id: account_ref, external_account_id: account_address,
          exchange: "hyperliquid", network: "testnet" }, asset: { network: "testnet", dex: "", coin: "BTC", index: 0, szDecimals: 4 },
          observed_at: now, account_at: now, book_at: now, available: "1000", position: "0", bid: "50", ask: "51", mark: "50",
          open_orders: 0, signer_address, signer_valid_until: now + 60_000 };
        mutate(facts);
        const result = testnet_execution_operations.start_testnet_submission.run(isolated, { grant, item_ref, facts });
        if (!result) {
          assert.equal(isolated.prepare("SELECT count(*) n FROM signer_nonces").get()?.n, 0);
          assert.equal(isolated.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
        }
        return result;
      } finally { isolated.exec("ROLLBACK"); clock.mock.restore(); }
    },
    get_next_for_tests(now: number) {
      const clock = t.mock.method(Date, "now", () => now);
      try { return testnet_execution_operations.get_next_testnet_submission.run(db, grant); }
      finally { clock.mock.restore(); }
    },
    restore_legacy_trigger_history_for_tests(target_oid: number, observed_at_ms: number) {
      using isolated = new DatabaseSync(app.db);
      const attempt_ref = z.uuid().parse(attempts()[0]?.id);
      const order_ref = z.uuid().parse(order(target_oid)?.id);
      const scope = { account_ref, session_ref, binding_ref, attempt_ref };
      const exchange_scope = testnet_scope.parse({ account_id: account_ref, external_account_id: account_address,
        exchange: "hyperliquid", network: "testnet" });
      const target_cloid = z.string().parse([...children].find(([, id]) => id === target_oid)?.[0]);
      const save = (trigger?: TriggerStatus) => {
        const observation = parse_exchange_observation(exchange_scope, { scope: exchange_scope, source: "rest_order_status", market: "BTC",
          lookup: { kind: "cloid", value: target_cloid }, observed_at_ms, text: JSON.stringify(status_response("1", 0, target_oid, trigger)) });
        assert.equal(observation.kind, "orders");
        const [entry] = observation.orders;
        assert.ok(entry);
        const ref = record_testnet_evidence(isolated, scope, "observation", "rest_order_status", entry, observed_at_ms);
        isolated.prepare(`UPDATE orders SET status=?,last_observation_id=?,exchange_updated_at=?,revision=revision+1 WHERE id=?`)
          .run(entry.fact.status, ref, entry.fact.exchange_updated_at, order_ref);
        return ref;
      };
      isolated.exec("BEGIN IMMEDIATE");
      const trigger_ref = save({ oid: target_oid, original: true, time_offset: 1 });
      child_open_offsets.set(target_oid, 2);
      save();
      isolated.exec("COMMIT");
      return trigger_ref;
    },
    delay_cancel_at_for_tests(item_ref: string, now: number) {
      using isolated = new DatabaseSync(app.db);
      const clock = t.mock.method(Date, "now", () => now);
      isolated.exec("BEGIN IMMEDIATE");
      try {
        testnet_execution_operations.delay_testnet_submission.run(isolated, { grant, item_ref });
        isolated.exec("COMMIT");
      } finally { clock.mock.restore(); }
    },
    restore_legacy_view_for_tests(proposal: z.output<typeof order_publication>, missing: "fill" | "protection" | "warning" = "fill") {
      using isolated = new DatabaseSync(app.db);
      const trigger = z.string().parse(isolated.prepare("SELECT sql FROM sqlite_schema WHERE name='proposal_views_no_update'").get()?.sql);
      const { view_ref } = proposal.approve.args;
      isolated.exec("BEGIN IMMEDIATE; DROP TRIGGER proposal_views_no_update;");
      const legacy_text = missing === "fill" ? proposal.text.replace(" · 累计成交 0", "")
        : proposal.text.split("\n").filter(line => !line.includes("主动撤余")).join("\n");
      isolated.prepare("UPDATE proposal_views SET display_json=json_set(display_json,'$.text',?) WHERE id=?").run(legacy_text, view_ref);
      if (missing === "fill" || missing === "protection") isolated.prepare("UPDATE proposal_views SET calculation_basis_json=json_remove(calculation_basis_json,?) WHERE id=?")
        .run(missing === "protection" ? '$.items[0].cancellation.protection' : '$.items[0].cancellation.filled_quantity', view_ref);
      isolated.exec(trigger);
      isolated.exec("COMMIT");
    },
    reconcile_at_for_tests(now: number, remaining: string, attempt_ref?: string) {
      using isolated = new DatabaseSync(app.db);
      const clock = t.mock.method(Date, "now", () => now);
      isolated.exec("BEGIN IMMEDIATE");
      try {
        isolated.prepare(`UPDATE jobs SET available_at=CASE WHEN ? IS NULL OR attempt_id=? THEN ? ELSE max(available_at,?) END
          WHERE kind='reconcile_order' AND status='queued'`).run(attempt_ref ?? null, attempt_ref ?? null, now, now + 1);
        const access = { account_ref, account_address, read_revision: grant.read_revision };
        const { get_testnet_reconciliation, apply_testnet_reconciliation } = testnet_reconciliation_operations;
        const next = get_testnet_reconciliation.run(isolated, access);
        assert.ok(next);
        const target = next.request.operation_key === "cancel" ? next.request.target : undefined;
        apply_testnet_reconciliation.run(isolated, { access, attempt_ref: next.row.attempt_ref, revision: next.row.revision,
          fills_through: next.history.through_ms, observations: [
            { scope: next.request.scope, source: "rest_order_status", market: "BTC", observed_at_ms: now,
              lookup: { kind: "cloid", value: target?.identity.cloid ?? cloid },
              text: JSON.stringify(status_response(remaining, update_offset, target ? Number(target.oid) : oid)) },
            { scope: next.request.scope, source: "rest_fills", market: "BTC", observed_at_ms: now, aggregate_by_time: false, text: "[]" },
          ] });
        isolated.exec("COMMIT");
      } catch (error) {
        isolated.exec("ROLLBACK");
        throw error;
      } finally { clock.mock.restore(); }
    },
    propose_with_other_binding: () => post(path, { kind: "order", items: [{ ...cancel_intent(), binding_ref: randomUUID() }] }),
    set_cancel_remaining(remaining: string, offset = update_offset) {
      cancel_remaining = remaining;
      cancel_update_offset = offset;
    },
    set_reconciled_remaining(remaining: string, offset = update_offset) { reconciled_remaining = remaining; reconciled_offset = offset; },
    set_cancel_unknown(value = true) { cancel_unknown = value; },
    hold_cancel_for_tests() {
      hold_cancel = new Promise<void>(resolve => { release_cancel = resolve; });
    },
    run_cancel_preflight_for_tests(item_ref: string, { observed_at, account_id = account_ref, target_oid = oid, persist = false }:
      { observed_at: number; account_id?: string; target_oid?: number; persist?: boolean }) {
      using isolated = new DatabaseSync(app.db);
      isolated.exec("BEGIN IMMEDIATE");
      try {
        const now = Date.now();
        const scope = { account_id: account_ref, external_account_id: account_address, exchange: "hyperliquid", network: "testnet" };
        const result = testnet_execution_operations.start_testnet_submission.run(isolated, { grant, item_ref,
          facts: { scope, asset: { network: "testnet", dex: "", coin: "BTC", index: 0, szDecimals: 4 }, observed_at: now,
            account_at: now, book_at: now, available: "1000", position: "0", bid: "50", ask: "51", mark: "50",
            open_orders: 0, signer_address, signer_valid_until: now + 60_000 },
          cancel: { scope: { ...scope, account_id }, source: "rest_order_status", market: "BTC", observed_at_ms: observed_at,
            lookup: { kind: "oid", value: String(target_oid) },
            text: JSON.stringify(status_response(cancel_remaining, cancel_update_offset, target_oid, cancel_trigger)) },
        });
        if (persist) isolated.exec("COMMIT");
        return result;
      } finally { if (isolated.isTransaction) isolated.exec("ROLLBACK"); }
    } };
}

test("Testnet checks the current signing credential before registering the approved attempt", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { place_first: false });
  const different_key = `0x${createHash("sha256").update("different offline Testnet signer").digest("hex")}`;
  f.update_signing_key_for_tests(different_key);
  const proposal = await f.place();
  const [item_ref] = proposal.approve.args.item_refs;
  assert.ok(item_ref);
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(item_ref));
  assert.equal(f.writes.length, 0);
  assert.equal(f.attempts().length, 0);
  assert.equal(f.nonce(), undefined);
  f.update_signing_key_for_tests(synthetic_key);
  await wait_for_for_tests(() => !!f.order());
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
});

test("Testnet settles an approved cancel when the open order becomes partially filled", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t);
  const original = await f.cancel();
  const [item_ref] = original.approve.args.item_refs;
  assert.ok(item_ref);
  const nonce = f.nonce();
  const approval_id = randomUUID();
  f.set_cancel_remaining("0.7");
  const accepted = await f.approve(original, approval_id);
  assert.equal(accepted.state, "approved");
  await wait_for_for_tests(() => f.item(item_ref)?.status !== "approved" || f.preflights >= 2).catch(error => {
    throw new Error(`cancel stayed ${f.item(item_ref)?.status}; submit job ${f.job(item_ref)?.status}; order ${f.order()?.status}`, { cause: error });
  });
  assert.equal(f.item(item_ref)?.status, "failed", `cancel stayed ${f.item(item_ref)?.status} after ${f.preflights} preflights`);
  const view = await f.read_view(original);
  const execution = z.object({ items: z.array(z.object({ execution: z.object({ state: z.literal("failed"),
    reason: z.literal("cancel_basis_changed"), requires_confirmation: z.literal(true), observation_ref: z.uuid() }) })) }).parse(view);
  assert.equal(execution.items[0]?.execution.observation_ref, f.order()?.last_observation_id);
  assert.equal(f.job(item_ref)?.status, "cancelled");
  assert.equal(f.order()?.filled_quantity, "0.3");
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.nonce(), nonce);
  assert.deepEqual(await f.approve(original, approval_id), accepted);
  assert.equal((await f.approve(original)).state, "refused");
  assert.equal(f.job(item_ref)?.status, "cancelled");
  const fresh = await f.cancel();
  assert.match(fresh.text, /partially_filled/u);
  assert.equal(f.writes.length, 1);
  assert.equal((await f.approve(fresh)).state, "approved");
  await wait_for_for_tests(() => f.writes.length === 2);
  assert.deepEqual(f.attempts().map(row => row.operation_key), ["place", "cancel"]);
  const request = testnet_request.parse(JSON.parse(z.string().parse(f.attempts()[1]?.request_json)));
  assert.equal(request.operation_key, "cancel");
  assert.equal(request.target.order_ref, f.order()?.id);
  assert.equal(request.target.oid, String(oid));
});

test("Testnet sends zero cancels when cumulative fill goes backwards from 0.3 to 0.1", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { initial_remaining: "0.7" });
  const original = await f.cancel();
  const [item_ref] = original.approve.args.item_refs;
  assert.ok(item_ref);
  const saved = f.order();
  const nonce = f.nonce();
  f.set_cancel_remaining("0.9");
  assert.equal((await f.approve(original)).state, "approved");
  await wait_for_for_tests(() => f.writes.length > 1 || Number(f.job(item_ref)?.available_at) > Number(f.job(item_ref)?.created_at));
  assert.equal(f.writes.length, 1, "an old 0.1 snapshot must leave the 0.3 order untouched and send zero cancels");
  assert.equal(f.attempts().length, 1);
  assert.equal(f.nonce(), nonce);
  assert.deepEqual(f.order(), saved);
  assert.equal(f.item(item_ref)?.status, "approved");
  assert.equal(f.job(item_ref)?.status, "queued");
});

test("Testnet settles a cancel when reconciliation advances a still-partial order", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { initial_remaining: "0.7" });
  const proposal = await f.cancel();
  const [ref] = proposal.approve.args.item_refs;
  assert.ok(ref);
  const nonce = f.nonce();
  f.set_cancel_unknown();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref));
  f.set_reconciled_remaining("0.5");
  await wait_for_for_tests(() => f.job(ref)?.status === "cancelled");
  assert.equal(f.order()?.filled_quantity, "0.5");
  assert.equal(f.item(ref)?.status, "failed");
  assert.match(z.string().parse(f.item(ref)?.execution_json), /cancel_basis_changed/u);
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.nonce(), nonce);
});

const ioc_method = { kind: "limit", price: "50", time_in_force: "IOC" };
const ioc_native = { orderType: "Limit", triggerCondition: "N/A", tif: "Ioc", reduceOnly: true };
function short_position_for_tests() {
  return { time: Date.now(), withdrawable: "0", assetPositions: [{ position: { coin: "BTC", szi: "-1.5" } }] };
}

const ioc_summary = z.object({ state: z.string(), history_complete: z.boolean(), orders: z.array(z.object({
  status: z.string(), verified_fill_quantity: z.string().optional(),
})) });

function get_ioc_summary_for_tests(f: Awaited<ReturnType<typeof create_preflight_fixture_for_tests>>) {
  const text = f.attempts()[0]?.execution_json;
  return typeof text === "string" ? ioc_summary.parse(JSON.parse(text)) : undefined;
}

test("Testnet IOC recovers a lost reply by CLOID, dedupes fills and preserves per-item approval across restart", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { place_first: false, info: { clearinghouseState: short_position_for_tests() } });
  const intent = f.reduce_intent_for_tests({ side: "buy", method: ioc_method });
  const proposal = await f.propose(intent, intent);
  const [ref, sibling] = proposal.approve.args.item_refs;
  assert.ok(ref && sibling);
  assert.match(proposal.text, /限价 50 IOC/u);
  assert.deepEqual(f.writes, []);
  f.lose_place_reply_for_tests("after_apply");
  f.reveal_parent_fill_for_tests("1");
  f.reconcile_trigger_for_tests(oid, { original: true, status: "filled", shape: { ...ioc_native, tif: undefined } });
  const input_id = randomUUID();
  const decision = await f.approve(proposal, input_id, [ref]);
  assert.equal(decision.state, "approved");
  await wait_for_for_tests(() => get_ioc_summary_for_tests(f)?.state === "unknown");
  const request = JSON.parse(z.string().parse(f.attempts()[0]?.request_json));
  assert.deepEqual(f.writes, [{ type: "order", grouping: "na", orders: [
    { a: 0, b: true, p: "50", s: "1", r: true, t: { limit: { tif: "Ioc" } }, c: request.client_order_id },
  ] }]);
  assert.equal(request.orders[0].time_in_force, "Ioc");
  assert.equal(request.notional_usdc, "51");
  assert.equal(f.attempts()[0]?.status, "response_lost");
  assert.equal(f.order(), undefined);
  assert.deepEqual(f.verified_fills_for_tests(), []);
  assert.equal(f.item(sibling)?.status, "proposed");
  assert.equal(f.job(sibling), undefined);
  const nonce = f.nonce();
  await f.stop();
  f.reconcile_trigger_for_tests(oid, { original: true, status: "filled", shape: ioc_native });
  const restarted = await f.start();
  await wait_for_for_tests(() => get_ioc_summary_for_tests(f)?.history_complete === true);
  assert.deepEqual(get_ioc_summary_for_tests(f)?.orders, [{ status: "filled", verified_fill_quantity: "1" }]);
  assert.equal(f.verified_fills_for_tests().length, 1);
  assert.deepEqual(await f.approve(proposal, input_id, [ref]), decision);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.writes.length, 1);
  assert.equal(f.nonce(), nonce);
  await f.stop(restarted);
});

test("Testnet exit confirms clearance with two independent account reads after separately approved reductions", { timeout: 20_000 }, async t => {
  const info: Record<string, unknown> = {};
  const f = await create_preflight_fixture_for_tests(t, { place_first: false, info, reduction_executions: ["0.4", "0.6"] });
  const intent = (quantity: string) => f.reduce_intent_for_tests({ side: "buy", method: ioc_method,
    quantity: { kind: "absolute", quantity, unit: "base" } });
  const first = await f.propose(intent("1"));
  const input_id = randomUUID();
  const initial_decision = await f.approve(first, input_id);
  assert.equal(initial_decision.state, "approved");
  await wait_for_for_tests(() => f.verified_fills_for_tests().some(fill => fill.quantity === "0.4"));
  assert.deepEqual(get_ioc_summary_for_tests(f)?.orders, [{ status: "cancelled", verified_fill_quantity: "0.4" }]);
  const readback = await f.read_account_for_tests();
  assert.equal(readback.positions.kind, "known");
  assert.deepEqual(readback.positions.value.map(({ quantity }) => quantity), ["0.6"]);
  assert.deepEqual(await f.approve(first, input_id), initial_decision);
  assert.equal(f.writes.length, 1);

  const evidence_time = () => z.object({ reduction_fills: z.object({ through: z.number() }) })
    .parse(f.saved_facts_for_tests()).reduction_fills.through;
  const first_evidence_at = evidence_time();
  const second = await f.propose(intent("0.6"));
  const [ref] = z.tuple([z.uuid()]).parse(second.approve.args.item_refs);
  info.clearinghouseState = { ...short_position_for_tests(), time: z.int().parse(f.attempts()[0]?.sent_at) };
  info.userFillsByTime = [];
  assert.equal((await f.approve(second)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 1);
  assert.equal(f.writes.length, 1, "a cached position cannot predate a verified fill even when the live page omits it");
  const delayed_until = z.int().parse(f.job(ref)?.available_at);
  delete info.clearinghouseState;
  delete info.userFillsByTime;
  info.openOrders = [{ oid: 900, coin: "BTC", side: "A", sz: "0.1", limitPx: "50" }];
  await wait_for_for_tests(() => Number(f.job(ref)?.available_at) > delayed_until || f.writes.length > 1);
  assert.equal(f.writes.length, 1);
  delete info.openOrders;
  await wait_for_for_tests(() => f.verified_fills_for_tests().some(fill => fill.quantity === "0.6"));
  assert.ok(evidence_time() > first_evidence_at);
  assert.equal(f.attempts().length, 2);
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.verified_fills_for_tests().map(fill => fill.quantity).sort(), ["0.4", "0.6"]);

  const is_clear = (snapshot: Awaited<ReturnType<typeof f.read_account_for_tests>>) =>
    snapshot.positions.kind === "known" && snapshot.positions.value.length === 0
    && snapshot.open_orders.kind === "known" && snapshot.open_orders.value.length === 0;
  assert.ok(is_clear(await f.read_account_for_tests()));
  info.openOrders = [{ oid: 901, coin: "ETH", side: "A", sz: "0.1", limitPx: "50" }];
  assert.equal(is_clear(await f.read_account_for_tests()), false, "an intervening account-wide open order invalidates a clear read");
  delete info.openOrders;
  const clear_first = await f.read_account_for_tests();
  await setTimeout(5);
  const clear_second = await f.read_account_for_tests();
  assert.ok(is_clear(clear_first) && is_clear(clear_second));
  assert.ok(clear_first.source_time_us !== null && clear_second.source_time_us !== null
    && clear_second.source_time_us > clear_first.source_time_us);
  assert.equal(f.writes.length, 2);
});

for (const { variant, status, remaining, shape, fills, expected } of [
  { variant: "partial execution", status: "canceled", remaining: "0.6", shape: {}, fills: "0.4", expected: "succeeded" },
  { variant: "filled status without executions", status: "filled", remaining: "0", shape: {}, fills: undefined, expected: "succeeded" },
  { variant: "zero execution", status: "iocCancelRejected", remaining: "1", shape: {}, fills: undefined, expected: "failed" },
  { variant: "resting order", status: "open", remaining: "1", shape: {}, fills: undefined, expected: "conflict" },
  { variant: "wrong TIF", status: "filled", remaining: "0", shape: { tif: "Gtc" }, fills: "1", expected: "conflict" },
  { variant: "trigger shape", status: "filled", remaining: "0", shape: { triggerCondition: "Triggered" }, fills: "1", expected: "conflict" },
  { variant: "wrong order type", status: "filled", remaining: "0", shape: { orderType: "Stop Limit" }, fills: "1", expected: "conflict" },
  { variant: "attached child", status: "filled", remaining: "0", shape: { children: [{ oid: oid + 1 }] }, fills: "1", expected: "conflict" },
  { variant: "wrong quantity", status: "filled", remaining: "0", shape: { origSz: "2" }, fills: "1", expected: "conflict" },
  { variant: "wrong reduce-only", status: "filled", remaining: "0", shape: { reduceOnly: false }, fills: "1", expected: "conflict" },
  { variant: "wrong CLOID", status: "filled", remaining: "0", shape: { cloid: `0x${"18".repeat(16)}` }, fills: "1", expected: "unknown" },
  { variant: "conflicting OID", status: "filled", remaining: "0", shape: { oid: oid + 3 }, fills: "1", expected: "conflict" },
] as const) {
  test(`Testnet IOC independently reconciles ${variant}`, { timeout: 15_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { place_first: false, info: { clearinghouseState: short_position_for_tests() } });
    const proposal = await f.propose(f.reduce_intent_for_tests({ side: "buy", method: ioc_method }));
    if (fills) f.reveal_parent_fill_for_tests(fills);
    f.reconcile_trigger_for_tests(oid, { original: true, status, remaining, shape: { ...ioc_native, ...shape } });
    if (variant === "conflicting OID") f.hold_status_for_tests();
    assert.equal((await f.approve(proposal)).state, "approved");
    if (variant === "conflicting OID") {
      await wait_for_for_tests(() => f.attempts()[0]?.receipt_source === "hyperliquid:testnet:submission");
      f.release_status_for_tests();
    }
    await wait_for_for_tests(() => get_ioc_summary_for_tests(f)?.state === expected);
    const summary = get_ioc_summary_for_tests(f);
    assert.equal(summary?.history_complete, expected === "failed");
    if (expected === "succeeded" || expected === "failed") {
      const order_status = status === "canceled" ? "cancelled" : status === "filled" ? "filled" : "rejected";
      assert.deepEqual(summary?.orders, [{ status: order_status, verified_fill_quantity: fills ?? "0" }]);
    } else {
      assert.equal(f.order(), undefined);
      assert.equal(f.attempts()[0]?.status, "response_lost");
    }
    assert.deepEqual(f.verified_fills_for_tests().map(fill => fill.quantity), expected === "succeeded" && fills ? [fills] : []);
    assert.equal(f.writes.length, 1);
  });
}

test("Testnet IOC keeps the grant and reduction risk checks before allocating a nonce", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { place_first: false, max_total_usdc: "50",
    info: { clearinghouseState: short_position_for_tests(), openOrders: [{ coin: "BTC" }] } });
  const intent = f.reduce_intent_for_tests({ side: "buy", method: ioc_method });
  for (const unsupported of [{ ...intent, position_effect: "increase" }, { ...intent, protections: group },
    { ...intent, method: { ...ioc_method, time_in_force: "FOK" } }]) {
    assert.equal((await f.post_order(unsupported)).reason, "invalid_order_basis");
  }
  const proposal = await f.propose(intent);
  const [ref] = proposal.approve.args.item_refs;
  assert.ok(ref);
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref));
  const set_valid_facts = (facts: Record<string, unknown>) => {
    const now = facts.observed_at;
    const page = { scope: facts.scope, market: "BTC", source: "rest_fills", aggregate_by_time: false, observed_at_ms: now, text: "[]" };
    Object.assign(facts, { position: "-1.5", open_orders: 0, ask: "50", bid: "49",
      reduction_fills: { orders_observed_at: now, through: now, page } });
  };
  for (const overrides of [{ position: "1.5" }, { position: "-0.5" }, { open_orders: 1 }, { ask: "51" },
    { account_at: 0 }, { reduction_fills: undefined }]) {
    assert.equal(f.register_place_for_tests(ref, facts => { set_valid_facts(facts); Object.assign(facts, overrides); }), undefined);
  }
  assert.equal(f.register_place_for_tests(ref, set_valid_facts)?.kind, "dispatch");
  assert.equal(f.get_next_for_tests(Date.now() + 120_000), undefined);
  assert.deepEqual(f.attempts(), []);
  assert.deepEqual(f.writes, []);
  assert.equal(f.nonce(), undefined);
});

for (const fills of [null, "recent fill", "saturated page"] as const) {
  test(`Testnet reduction blocks ${fills ?? "an invalid fill page"} before nonce allocation`, { timeout: 15_000 }, async t => {
    const info: Record<string, unknown> = { clearinghouseState: short_position_for_tests(), userFillsByTime: fills === null ? null : [] };
    const f = await create_preflight_fixture_for_tests(t, { place_first: false, info });
    const time = Date.now();
    info.clearinghouseState = { ...short_position_for_tests(), time };
    const fill = { coin: "BTC", side: "B", tid: 1, oid, time, px: "50", sz: "0.1",
      hash: `0x${"f".repeat(64)}`, fee: "0", feeToken: "USDC" };
    if (fills === "recent fill") info.userFillsByTime = [fill];
    if (fills === "saturated page") info.userFillsByTime = Array.from({ length: 2000 }, (_, tid) => ({ ...fill, coin: "ETH", tid }));
    const proposal = await f.propose(f.reduce_intent_for_tests({ side: "buy", method: ioc_method }));
    const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
    f.reconcile_trigger_for_tests(oid, { original: true, status: "iocCancelRejected", shape: ioc_native });
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 0);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.attempts(), []);
    assert.equal(f.nonce(), undefined);
    delete info.userFillsByTime;
    info.clearinghouseState = short_position_for_tests();
    await wait_for_for_tests(() => f.writes.length === 1);
    assert.equal(f.attempts().length, 1);
  });
}

test("Testnet IOC replacement needs its own approval and the superseded GTC approval cannot send", { timeout: 15_000 }, async t => {
  const info = { clearinghouseState: short_position_for_tests(), openOrders: [{ coin: "BTC" }] };
  const f = await create_preflight_fixture_for_tests(t, { place_first: false, info });
  const original = await f.propose(f.reduce_intent_for_tests({ side: "buy" }));
  const [old_ref] = original.approve.args.item_refs;
  assert.ok(old_ref);
  const input_id = randomUUID();
  const decision = await f.approve(original, input_id);
  assert.equal(decision.state, "approved");
  await wait_for_for_tests(() => f.did_delay(old_ref));
  const replacement = publication.parse(await f.revise(original, [], [{ old_item_refs: [old_ref],
    new_items: [f.reduce_intent_for_tests({ side: "buy", method: ioc_method })], kind: "replace" }]));
  const [new_ref] = replacement.approve.args.item_refs;
  assert.ok(new_ref && new_ref !== old_ref);
  info.openOrders = [];
  assert.deepEqual(await f.approve(original, input_id), decision);
  assert.equal(f.job(old_ref)?.status, "cancelled");
  assert.equal(f.job(new_ref), undefined);
  assert.deepEqual(f.writes, []);
  f.reconcile_trigger_for_tests(oid, { original: true, status: "iocCancelRejected", remaining: "1", shape: ioc_native });
  assert.equal((await f.approve(replacement)).state, "approved");
  await wait_for_for_tests(() => f.writes.length === 1);
  assert.equal(f.attempts().length, 1);
});

test("Testnet keeps an approved 0.1 cancel from sending after reconciliation records 0.3 on a rolled-back clock", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { initial_remaining: "0.9" });
  assert.equal(f.order()?.filled_quantity, "0.1");
  const initial_at = f.observation_time();
  await wait_for_for_tests(() => Date.now() > initial_at + 20);
  const sealed = await f.cancel();
  const [ref] = sealed.approve.args.item_refs;
  assert.ok(ref);
  assert.match(sealed.text, /累计成交 0\.1/u);
  const before = await f.read_view(sealed);
  assert.equal(cancel_basis.parse(before.calculation_basis).items[0]?.cancellation?.filled_quantity, "0.1");
  const nonce = f.nonce();
  const approval_id = randomUUID();
  f.set_cancel_unknown();
  const approved = await f.approve(sealed, approval_id);
  assert.equal(approved.state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref));
  await f.stop();

  const due = z.int().parse(f.job(ref)?.available_at);
  assert.equal(f.get_next_for_tests(due)?.kind, "cancel");
  const sealed_at = f.seal_time(sealed);
  f.reconcile_at_for_tests(sealed_at - 1, "0.7");
  assert.equal(f.order()?.filled_quantity, "0.3");
  assert.ok(initial_at < f.observation_time() && f.observation_time() < sealed_at);
  assert.deepEqual(f.get_next_for_tests(due), { kind: "inapplicable", item_ref: ref });
  f.set_reconciled_remaining("0.7");
  f.set_cancel_remaining("0.7");
  f.set_cancel_unknown(false);
  await f.start();
  await wait_for_for_tests(() => f.job(ref)?.status !== "queued");
  assert.equal(f.job(ref)?.status, "cancelled", "the later 0.3 evidence must require a new approval");
  assert.equal(f.item(ref)?.status, "failed");
  assert.match(z.string().parse(f.item(ref)?.execution_json), /cancel_basis_changed/u);
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.nonce(), nonce);
  const historical = await f.read_view(sealed);
  assert.deepEqual(historical.calculation_basis, before.calculation_basis);
  assert.equal(historical.text, before.text);
  assert.deepEqual(await f.approve(sealed, approval_id), approved);
  assert.equal((await f.approve(sealed)).state, "refused");
  const fresh = await f.cancel();
  assert.match(fresh.text, /累计成交 0\.3/u);
  assert.equal(f.writes.length, 1);
  assert.equal((await f.approve(fresh)).state, "approved");
  await wait_for_for_tests(() => f.writes.length === 2);
  assert.deepEqual(f.attempts().map(attempt => attempt.operation_key), ["place", "cancel"]);
});

test("Testnet requires a replacement view when cumulative fill changes before approval", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { initial_remaining: "0.9" });
  const first = await f.cancel({ ...f.cancel_intent(), reason: "synthetic sibling" });
  const [ref, sibling] = z.tuple([z.uuid(), z.uuid()]).parse(first.approve.args.item_refs);
  assert.deepEqual(first.actionable_item_refs, [ref, sibling]);
  f.set_reconciled_remaining("0.7");
  f.set_cancel_remaining("0.7");
  await wait_for_for_tests(() => f.order()?.filled_quantity === "0.3");
  const selection = { ...first.approve, args: { ...first.approve.args, item_refs: [ref] } };
  assert.equal((await f.approve({ ...first, approve: selection })).reason, "binding_or_basis_changed");
  assert.equal(f.job(ref), undefined);
  const second = publication.parse(await f.revise(first, [ref], [{ kind: "remove", old_item_refs: [sibling] }]));
  assert.deepEqual(second.actionable_item_refs, []);
  assert.match(second.text, /原依据已变化/u);
  assert.equal((await f.approve(second)).reason, "binding_or_basis_changed");
  const third = publication.parse(await f.revise(second, [], [{ kind: "replace", old_item_refs: [ref], new_items: [f.cancel_intent()] }]));
  const [replacement] = z.tuple([z.uuid()]).parse(third.approve.args.item_refs);
  assert.notEqual(replacement, ref);
  assert.deepEqual(third.actionable_item_refs, [replacement]);
  assert.match(third.text, /累计成交 0\.3/u);
  assert.equal((await f.read_view(first)).text, first.text);
  assert.equal((await f.approve(second)).reason, "stale_view");
  assert.equal(f.job(replacement), undefined);
  assert.equal(f.writes.length, 1);
  assert.equal((await f.approve(third)).state, "approved");
  await wait_for_for_tests(() => f.writes.length === 2);
});

test("Testnet reads legacy cancels but never infers a missing cumulative fill", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t);
  const pending = await f.cancel();
  const approved = await f.cancel();
  const [pending_ref] = z.tuple([z.uuid()]).parse(pending.approve.args.item_refs);
  const [approved_ref] = z.tuple([z.uuid()]).parse(approved.approve.args.item_refs);
  const nonce = f.nonce();
  f.set_cancel_unknown();
  assert.equal((await f.approve(approved)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(approved_ref));
  await f.stop();
  f.restore_legacy_view_for_tests(pending);
  f.restore_legacy_view_for_tests(approved);
  assert.deepEqual(f.get_next_for_tests(z.int().parse(f.job(approved_ref)?.available_at)),
    { kind: "inapplicable", item_ref: approved_ref });
  f.set_cancel_unknown(false);
  await f.start();
  const history = await f.read_view(approved);
  assert.deepEqual(cancel_basis.parse(history.calculation_basis).items, [{ cancellation: {} }]);
  assert.doesNotMatch(z.string().parse(history.text), /累计成交/u);
  assert.equal((await f.approve(pending)).reason, "binding_or_basis_changed");
  assert.equal(f.job(pending_ref), undefined);
  await wait_for_for_tests(() => f.job(approved_ref)?.status === "cancelled");
  assert.match(z.string().parse(f.item(approved_ref)?.execution_json), /cancel_basis_changed/u);
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.nonce(), nonce);
  const after = await f.read_view(approved);
  assert.deepEqual(after.calculation_basis, history.calculation_basis);
  assert.equal(after.text, history.text);
});

test("Testnet rejects rollback, expired cancel evidence, and a different account or binding", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { initial_remaining: "0.7", update_offset: 100 });
  assert.equal((await f.propose_with_other_binding()).state, "refused");
  const proposal = await f.cancel();
  const [ref] = proposal.approve.args.item_refs;
  assert.ok(ref);
  const order = f.order();
  const nonce = f.nonce();
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  assert.equal(f.run_cancel_preflight_for_tests(ref, { observed_at: Date.now(), account_id: randomUUID() }), undefined);
  assert.equal(f.run_cancel_preflight_for_tests(ref, { observed_at: Date.now() - testnet_freshness_ms - 1 }), undefined);
  f.set_cancel_remaining("0.7", 0);
  assert.equal(f.run_cancel_preflight_for_tests(ref, { observed_at: Date.now() }), undefined);
  assert.equal(f.item(ref)?.status, "approved");
  assert.equal(f.job(ref)?.status, "queued");
  assert.deepEqual(f.order(), order);
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.nonce(), nonce);
});

function unified_info_for_tests() {
  return { metaAndAssetCtxs: [{ collateralToken: 0, universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50" }]],
    userAbstraction: "unifiedAccount", clearinghouseState: { time: Date.now(), withdrawable: "0", assetPositions: [] },
    spotClearinghouseState: { balances: [{ coin: "USDC", token: 0, total: "70", hold: "10" }], tokenToAvailableAfterMaintenance: [[0, "55"]] },
    activeAssetData: { user: account_address, coin: "BTC", availableToTrade: ["53", "51"], maxTradeSzs: ["1", "1"], markPx: "50" } };
}

for (const mode of [null, "portfolioMargin", "newMode"]) test(`Testnet mode ${mode} consumes zero nonce, Attempt and sends`, { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { place_first: false, info: { userAbstraction: mode } });
  const proposal = await f.place();
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 0);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.attempts(), []);
  assert.equal(f.nonce(), undefined);
});

for (const token of [undefined, null, "0", false, 1]) test(`Testnet unified metadata ${JSON.stringify(token)} queues revalidation without sending`, { timeout: 15_000 }, async t => {
  const info = { ...unified_info_for_tests(),
    metaAndAssetCtxs: [{ collateralToken: token, universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50" }]] };
  const f = await create_preflight_fixture_for_tests(t, { place_first: false, info });
  const proposal = await f.place();
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 0);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.attempts(), []);
  assert.equal(f.nonce(), undefined);
  assert.equal(f.job(ref)?.status, "queued");
  assert.equal(f.did_delay(ref), true);
  assert.equal(f.item(ref)?.status, "approved");
});

for (const scenario of [
  { effect: "reduce", latency: 1900, reads: 6 },
  { effect: "cancel", latency: 1550, reads: 6 },
  { effect: "legacy", latency: 1550, reads: 6 },
  { effect: "unified", latency: 1900, reads: 8 },
] as const) test(`Testnet bounded preflight submits ${scenario.effect} with ${scenario.latency}ms per read`, { timeout: 25_000 }, async t => {
  const info: Record<string, unknown> = scenario.effect === "unified" ? unified_info_for_tests() : {};
  if (scenario.effect === "reduce") {
    info.clearinghouseState = { time: Date.now(), withdrawable: "0", assetPositions: [{ position: { coin: "BTC", szi: "1" } }] };
    info.userAbstraction = "portfolioMargin";
    info.metaAndAssetCtxs = [{ collateralToken: 1, universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50" }]];
  }
  const f = await create_preflight_fixture_for_tests(t, { place_first: scenario.effect === "cancel", info });
  const proposal = scenario.effect === "cancel" ? await f.cancel() : scenario.effect === "reduce" ? await f.reduce() : await f.place();
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  const initial_writes = f.writes.length;
  f.delay_reads_for_tests(scenario.latency);
  const started_at = Date.now();
  // Keep two seconds of exchange lag at approval. Core startup is outside the measured read round.
  if (scenario.effect === "reduce" || scenario.effect === "unified") {
    info.clearinghouseState = { ...z.looseObject({ time: z.number() }).parse(info.clearinghouseState), time: started_at - 2000 };
  }
  try {
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > initial_writes, 18_000);
    assert.equal(f.did_delay(ref), false, "preflight must not postpone a valid approval for freshness");
  } finally {
    const observed_at = z.object({ time: z.number() }).safeParse(info.clearinghouseState).data?.time;
    const job = f.job(ref);
    t.diagnostic(JSON.stringify({ elapsed_ms: Date.now() - started_at, account_age_at_approval_ms: observed_at === undefined
      ? undefined : started_at - observed_at, job_status: job?.status, postponed: f.did_delay(ref),
    orders_sent: f.writes.length - initial_writes, attempts: f.attempts().length - initial_writes, peak_reads: f.peak_reads,
    reads: f.delayed_reads.map(({ started_at: at, ...read }) => ({ ...read, start_ms: at - started_at })) }));
  }
  assert.equal(f.writes.length, initial_writes + 1);
  assert.equal(f.attempts().length, initial_writes + 1);
  assert.equal(f.delayed_reads.length, scenario.reads, "one read per fact, including cancel target lookup");
  assert.ok(f.peak_reads >= 2 && f.peak_reads <= 3, `peak reads: ${f.peak_reads}`);
  const facts = z.object({ observed_at: z.number() }).parse(f.saved_facts_for_tests());
  const request = testnet_request.parse(JSON.parse(z.string().parse(f.attempts().at(-1)?.request_json)));
  assert.ok(request.expires_at_ms - request.nonce > 1000);
  assert.ok(request.expires_at_ms <= facts.observed_at + 10_000);
  assert.ok(request.nonce - facts.observed_at < 8000, "leave room for signing and the separate cancel read");
});

test("Testnet bounded preflight postpones a unified approval that loses its signing margin during reads", { timeout: 25_000 }, async t => {
  const info = unified_info_for_tests();
  const f = await create_preflight_fixture_for_tests(t, { place_first: false, info });
  const proposal = await f.place();
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  f.delay_reads_for_tests(1900);
  // Eight reads at concurrency three take at least three rounds. A 3.5 s old account
  // is initially fresh but cannot leave a full second for signing inside the 10 s window.
  info.clearinghouseState.time = Date.now() - 3500;
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 0, 18_000);
  assert.equal(f.delayed_reads.length, 8);
  assert.ok(f.delayed_reads.every(read => read.sent), "all eight preflight responses must finish");
  assert.ok(f.peak_reads >= 2 && f.peak_reads <= 3);
  assert.equal(f.did_delay(ref), true);
  // Core sets available_at two seconds after postponing the submission.
  const postponed_at = z.int().parse(f.job(ref)?.available_at) - 2000;
  assert.ok(postponed_at - info.clearinghouseState.time >= 9000);
  assert.equal(f.nonce(), undefined);
  assert.deepEqual(f.attempts(), []);
  assert.deepEqual(f.writes, []);
});

test("Testnet unified collateral exactly covers the approved notional and persists its basis", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { place_first: false, info: unified_info_for_tests() });
  const proposal = await f.place();
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 0);
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.ok(f.nonce());
  const facts = z.object({ available: z.literal("51"), collateral: z.object({ mode: z.literal("unifiedAccount"),
    spot: z.object({ text: z.string() }), active: z.object({ text: z.string() }) }) }).parse(f.saved_facts_for_tests());
  assert.deepEqual(JSON.parse(facts.collateral.active.text), unified_info_for_tests().activeAssetData);
});

test("Testnet cancel remains available when new collateral endpoints cannot prove an increase", { timeout: 15_000 }, async t => {
  const info: Record<string, unknown> = {};
  const f = await create_preflight_fixture_for_tests(t, { info });
  info.userAbstraction = "portfolioMargin";
  info.spotClearinghouseState = null;
  info.activeAssetData = null;
  assert.equal((await f.approve(await f.cancel())).state, "approved");
  await wait_for_for_tests(() => f.writes.length === 2);
  assert.deepEqual(f.attempts().map(row => row.operation_key), ["place", "cancel"]);
});

for (const problem of ["missing spot", "insufficient capacity"] as const) test(`Testnet ${problem} sends nothing`, { timeout: 15_000 }, async t => {
  const info: Record<string, unknown> = unified_info_for_tests();
  if (problem === "missing spot") info.spotClearinghouseState = null;
  else info.activeAssetData = { ...unified_info_for_tests().activeAssetData, availableToTrade: ["51", "50.999999999999999999"] };
  const f = await create_preflight_fixture_for_tests(t, { place_first: false, info });
  const proposal = await f.place();
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 0);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.attempts(), []);
  assert.equal(f.nonce(), undefined);
});

test("Testnet registration rechecks collateral against the approved increase before allocating a nonce", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { place_first: false, info: { openOrders: [{ coin: "BTC" }] } });
  const proposal = await f.place();
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref));
  await f.stop();
  const next = f.get_next_for_tests(z.int().parse(f.job(ref)?.available_at));
  assert.equal(f.register_place_for_tests(ref, () => {}), undefined, "legacy facts without mode evidence cannot authorize an increase");
  assert.equal(json_object.parse(next).position_effect, "increase");
  const info = unified_info_for_tests();
  const run = (change: (facts: Record<string, unknown>, evidence: Record<string, unknown>) => void) => f.register_place_for_tests(ref, facts => {
    const at = z.int().parse(facts.observed_at);
    const evidence: Record<string, unknown> = { origin: "https://api.hyperliquid-testnet.xyz", user: account_address, coin: "BTC", dex: "",
      observed_at: at, mode: "unifiedAccount", withdrawable: "0",
      meta: { observed_at: at, text: JSON.stringify(info.metaAndAssetCtxs) },
      spot: { observed_at: at, text: JSON.stringify(info.spotClearinghouseState) },
      active: { observed_at: at, text: JSON.stringify(info.activeAssetData) } };
    facts.available = "51";
    facts.collateral = evidence;
    change(facts, evidence);
  });
  assert.equal(run(() => {})?.kind, "dispatch", "equal collateral and quantity are sufficient");
  let source_deadline = 0;
  const bounded = run((_facts, evidence) => {
    const observed_at = z.int().parse(evidence.observed_at);
    source_deadline = observed_at + 2000;
    evidence.spot = { observed_at, text: JSON.stringify({ ...info.spotClearinghouseState, time: observed_at - 8000 }) };
  });
  assert.equal(bounded?.kind, "dispatch");
  if (bounded?.kind === "dispatch") assert.equal(bounded.request.expires_at_ms, source_deadline);
  const invalid: [string, (facts: Record<string, unknown>, evidence: Record<string, unknown>) => void][] = [
    ["missing active", (_f, e) => { delete e.active; }],
    ["missing metadata", (_f, e) => { delete e.meta; }],
    ["conflicting metadata", (_f, e) => { e.meta = { observed_at: e.observed_at, text: JSON.stringify([
      { collateralToken: 1, universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50" }]]) }; }],
    ["older metadata round", (_f, e) => { e.meta = { observed_at: Number(e.observed_at) - 1, text: JSON.stringify(info.metaAndAssetCtxs) }; }],
    ["unknown mode", (_f, e) => { e.mode = "portfolioMargin"; }],
    ["wrong origin", (_f, e) => { e.origin = "https://api.hyperliquid.xyz"; }],
    ["wrong user", (_f, e) => { e.user = signer_address; }],
    ["different read round", (_f, e) => { e.observed_at = Number(e.observed_at) - 1; }],
    ["stale facts", (f, e) => { f.observed_at = Number(f.observed_at) - 10_001; e.observed_at = f.observed_at; }],
    ["future active read", (_f, e) => { e.active = { observed_at: Date.now() + 60_000, text: JSON.stringify(info.activeAssetData) }; }],
    ["inflated summary", (f) => { f.available = "1000"; }],
    ["too small quantity", (_f, e) => { e.active = { observed_at: e.observed_at,
      text: JSON.stringify({ ...info.activeAssetData, maxTradeSzs: ["0.999999999999999999", "1"] }) }; }],
    ["too small notional", (f, e) => { f.available = "50.999999999999999999"; e.active = { observed_at: e.observed_at,
      text: JSON.stringify({ ...info.activeAssetData, availableToTrade: ["53", f.available] }) }; }],
  ];
  for (const [label, change] of invalid) assert.equal(run(change), undefined, label);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.attempts(), []);
  assert.equal(f.nonce(), undefined);
});

const protection = (purpose: string, trigger_price: string, limit_price: string) => ({
  purpose, trigger_basis: "mark", trigger_price, limit_price, quantity: { kind: "absolute", quantity: "1", unit: "base" },
});
const group = [protection("take_profit", "61", "60"), protection("stop_loss", "40", "39")];

test("Testnet warns on the initial protected order group approval display", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { place_first: false });
  const proposal = await f.place(group);
  assert.match(proposal.text, /父单部分成交.*主动撤余.*已成交部分.*失去附属保护.*保证金不足/u);
  const view = await f.read_view(proposal);
  assert.equal(view.text, proposal.text);
  assert.deepEqual(view.approve, proposal.approve);
  assert.deepEqual(f.writes, []);
});

test("Testnet keeps a legacy initial protected group with no warning read-only", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { place_first: false });
  const proposal = await f.place(group);
  f.restore_legacy_view_for_tests(proposal, "warning");
  const view = await f.read_view(proposal);
  assert.equal(view.current, true);
  assert.doesNotMatch(z.string().parse(view.text), /主动撤余/u);
  const decision = await f.approve(proposal);
  assert.deepEqual([view.actionable_item_refs, view.approve, decision.reason], [[], undefined, "binding_or_basis_changed"]);
  assert.equal(f.job(proposal.approve.args.item_refs[0]!), undefined);
  assert.deepEqual(f.writes, []);
});

for (const legacy of ["group warning", "cancel warning", "cancel protection"] as const) {
  test(`Testnet settles a queued legacy approval without ${legacy} after restart`, { timeout: 15_000 }, async t => {
    const place = legacy === "group warning";
    const info = place ? { openOrders: null } : {};
    const f = await create_preflight_fixture_for_tests(t, { place_first: !place, first_protections: place ? [] : group,
      initial_remaining: "0.6", info });
    const proposal = await (place ? f.place(group) : f.cancel());
    const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
    const nonce = f.nonce();
    const approval_id = randomUUID();
    f.set_cancel_unknown();
    const decision = await f.approve(proposal, approval_id);
    assert.equal(decision.state, "approved");
    await wait_for_for_tests(() => f.did_delay(ref));
    await f.stop();
    f.restore_legacy_view_for_tests(proposal, legacy === "cancel protection" ? "protection" : "warning");
    delete info.openOrders;
    f.set_cancel_unknown(false);
    const preflights = f.preflights;
    const writes_before = f.writes.slice();
    const due = z.int().parse(f.job(ref)?.available_at);
    const restarted = await f.start();
    const view = await f.read_view(proposal);
    assert.deepEqual([view.current, view.actionable_item_refs, view.approve], [true, [], undefined]);
    assert.doesNotMatch(z.string().parse(view.text), /主动撤余/u);
    await wait_for_for_tests(() => f.job(ref)?.status !== "queued" || Number(f.job(ref)?.available_at) > due);
    assert.equal(f.job(ref)?.status, "cancelled", "legacy approval must settle instead of retrying");
    assert.equal(f.item(ref)?.status, "failed");
    assert.match(z.string().parse(f.item(ref)?.execution_json), /"requires_confirmation":true/u);
    assert.equal(f.get_next_for_tests(Date.now() + 3000), undefined);
    assert.equal(f.preflights, preflights);
    assert.deepEqual(f.writes, writes_before);
    assert.deepEqual(f.attempts().map(row => row.operation_key), place ? [] : ["place"]);
    assert.equal(f.nonce(), nonce);
    assert.deepEqual(await f.approve(proposal, approval_id), decision);
    await f.stop(restarted);
  });
}

test("Testnet supplements an untyped open child at the same exchange time after restart", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 1;
  f.set_child_type_for_tests(child_oid, "open", null);
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order()?.status === "filled" && f.order(child_oid)?.status === "open");
  const untyped = f.order(child_oid);
  assert.equal(untyped?.order_type, null);
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  await f.stop();
  const revision = Number(f.attempts()[0]?.revision);
  f.set_child_type_for_tests(child_oid, "open", "Take Profit Limit");
  const restarted = await f.start();
  await wait_for_for_tests(() => f.order(child_oid)?.order_type !== null || Number(f.attempts()[0]?.revision) >= revision + 2);
  const typed = f.order(child_oid);
  assert.equal(typed?.order_type, "Take Profit Limit");
  assert.equal(typed?.exchange_updated_at, untyped?.exchange_updated_at);
  assert.notEqual(typed?.last_observation_id, untyped?.last_observation_id);
  const proposal = await f.propose(f.cancel_intent(child_oid));
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  f.set_child_type_for_tests(child_oid, "open", null);
  const observed_revision = Number(f.attempts()[0]?.revision);
  await wait_for_for_tests(() => Number(f.attempts()[0]?.revision) > observed_revision);
  assert.equal(f.order(child_oid)?.last_observation_id, typed?.last_observation_id);
  const nonce = f.nonce();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 1);
  assert.equal(f.writes.length, 1, "a fresh preflight with a missing type must not send");
  assert.equal(f.nonce(), nonce);
  f.set_child_type_for_tests(child_oid, "open", "Take Profit Limit");
  await wait_for_for_tests(() => f.writes.length === 2);
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: child_oid }] }]);
  await f.stop(restarted);
});

for (const order_type of [null, "Stop Limit"] as const) {
  test(`Testnet reconciles a sent child cancel with ${order_type ?? "missing"} terminal type across restart`, { timeout: 20_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
    const child_oid = oid + 1;
    f.end_parent_for_tests("filled");
    await wait_for_for_tests(() => f.order()?.status === "filled" && f.order(child_oid)?.status === "open");
    const proposal = await f.propose(f.cancel_intent(child_oid));
    const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
    const state = () => json_object.safeParse(JSON.parse(String(f.item(ref)?.execution_json ?? "null"))).data?.state;
    f.set_child_type_for_tests(child_oid, "canceled", order_type);
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => state() === "succeeded" || state() === "conflict");
    const expected = order_type === null ? "succeeded" : "conflict";
    assert.equal(state(), expected);
    const evidence = order_type === null ? 1 : 0;
    assert.equal(f.evidence_count_for_tests("cancel_target_status"), evidence);
    const nonce = f.nonce();
    await f.stop();
    const revision = Number(f.attempts()[0]?.revision);
    const restarted = await f.start();
    await wait_for_for_tests(() => Number(f.attempts()[0]?.revision) > revision);
    assert.equal(state(), expected);
    assert.equal(f.order(child_oid)?.status, order_type === null ? "cancelled" : "open");
    if (order_type === null) {
      const untyped = f.order(child_oid);
      assert.equal(untyped?.order_type, null);
      f.set_child_type_for_tests(child_oid, "canceled", "Take Profit Limit");
      await wait_for_for_tests(() => f.order(child_oid)?.order_type === "Take Profit Limit");
      const typed = f.order(child_oid);
      assert.equal(typed?.exchange_updated_at, untyped?.exchange_updated_at);
      f.set_child_type_for_tests(child_oid, "canceled", null);
      const typed_revision = Number(f.attempts()[0]?.revision);
      await wait_for_for_tests(() => Number(f.attempts()[0]?.revision) > typed_revision);
      assert.deepEqual(f.order(child_oid), typed);
    }
    assert.equal(f.evidence_count_for_tests("cancel_target_status"), evidence);
    assert.equal(f.nonce(), nonce);
    assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: child_oid }] }]);
    await f.stop(restarted);
  });
}

test("Testnet can cancel an unchanged stop observed again after its parent fills", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const stop_oid = oid + 2;
  f.observe_active_children_for_tests();
  await wait_for_for_tests(() => f.order(stop_oid)?.parent_order_id === f.order()?.id && !!f.order(stop_oid));
  const stop = f.order(stop_oid);
  assert.equal((await f.post_order(f.cancel_intent(stop_oid))).reason, "invalid_order_basis");
  const parent_filled_at = Date.now();
  assert.ok(parent_filled_at > Number(stop?.observed_at));
  f.end_parent_for_tests("filled", parent_filled_at);
  await wait_for_for_tests(() => f.order()?.status === "filled");
  const revision = Number(f.attempts()[0]?.revision);
  await wait_for_for_tests(() => Number(f.attempts()[0]?.revision) >= revision + 3);
  const refreshed = f.order(stop_oid);
  assert.ok(Number(refreshed?.observed_at) >= parent_filled_at, "subsequent identical reads must observe the stop after the parent fill");
  assert.equal(refreshed?.exchange_updated_at, stop?.exchange_updated_at);
  assert.equal(refreshed?.filled_quantity, "0");
  const proposal = await f.propose(f.cancel_intent(stop_oid));
  const snapshots = f.evidence_count_for_tests("rest_order_status");
  await wait_for_for_tests(() => Number(f.attempts()[0]?.revision) > revision + 3);
  assert.equal(f.evidence_count_for_tests("rest_order_status"), snapshots, "repeated reads of the same basis remain deduplicated");
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.writes.length === 2);
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: stop_oid }] }]);
});

for (const scenario of ["terminal first", "partial first", "no verified fills"] as const) {
  test(`Testnet margin-cancelled parent with ${scenario} evidence gates single-leg cancellation`, { timeout: 20_000 }, async t => {
    const prior_partial = scenario === "partial first";
    const has_fill = scenario !== "no verified fills";
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.75",
      initial_parent_terminal: prior_partial ? undefined : "marginCanceled", parent_fill_quantity: has_fill ? "0.25" : "0" });
    if (prior_partial) {
      assert.equal(f.order()?.filled_quantity, "0.25");
      f.end_parent_for_tests("marginCanceled");
    }
    const stop_oid = oid + 2;
    await wait_for_for_tests(() => f.order()?.status === "cancelled" && f.order(stop_oid)?.status === "open"
      && (!has_fill || f.verified_fills_for_tests().length === 1));
    const saved_quantity = prior_partial ? "0.25" : null;
    assert.equal(f.order()?.filled_quantity, saved_quantity);
    assert.deepEqual(f.verified_fills_for_tests().map(row => row.quantity), has_fill ? ["0.25"] : []);
    if (!has_fill) {
      assert.equal((await f.post_order(f.cancel_intent(stop_oid))).reason, "invalid_order_basis");
      assert.equal(f.writes.length, 1);
      return;
    }
    const proposal = await f.propose(f.cancel_intent(stop_oid));
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.writes.length === 2);
    assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: stop_oid }] }]);
    assert.equal(f.order()?.filled_quantity, saved_quantity);
    assert.equal(f.order(oid + 1)?.status, "open");
  });
}

const protection_summary = z.object({ protection_coverage: z.object({ fills_covered_through_ms: z.int().nonnegative(),
  remaining_group_quantity: z.string(), legs: z.array(z.object({ role: z.string(), covered_quantity: z.string().nullable() })) }).optional() });

test("Testnet caps both active protection legs by the independently verified partial parent", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.75",
    initial_parent_terminal: "marginCanceled", parent_fill_quantity: "0.25" });
  const coverage = () => protection_summary.parse(JSON.parse(String(f.attempts()[0]?.execution_json))).protection_coverage;
  await wait_for_for_tests(() => f.order(oid + 2)?.status === "open" && f.placement_fill_coverage_for_tests() !== undefined);
  assert.deepEqual(coverage(), { fills_covered_through_ms: f.placement_fill_coverage_for_tests(), remaining_group_quantity: "0.25", legs: [
    { role: "take_profit", covered_quantity: "0.25" }, { role: "stop_loss", covered_quantity: "0.25" },
  ] });

  const triggered_at = z.int().parse(f.order()?.exchange_updated_at) + 9;
  f.reconcile_trigger_for_tests(oid + 1, { original: true, status: "triggered", time_offset: 10 });
  await wait_for_for_tests(() => coverage()?.legs[0]?.covered_quantity === null);
  assert.equal(coverage()?.legs[1]?.covered_quantity, "0.25");
  assert.equal(f.notices().filter(notice => notice.kind === "protection_failed").length, 0);

  f.reconcile_trigger_for_tests(oid + 1, { status: "open", remaining: "0.9", time_offset: 10 });
  f.reveal_pending_child_fill_for_tests(oid + 1, "0.1", triggered_at);
  f.reconcile_trigger_for_tests(oid + 2, { original: true, status: "badTriggerPxRejected", time_offset: 11 });
  await wait_for_for_tests(() => f.verified_fills_for_tests().some(fill => fill.quantity === "0.1")
    && f.notices().some(notice => notice.kind === "protection_failed"));
  assert.deepEqual(coverage(), { fills_covered_through_ms: f.placement_fill_coverage_for_tests(), remaining_group_quantity: "0.15", legs: [
    { role: "take_profit", covered_quantity: "0.15" }, { role: "stop_loss", covered_quantity: "0" },
  ] });
  assert.equal(f.order(oid + 1)?.status, "partially_filled");
  assert.equal(f.order(oid + 2)?.status, "rejected");
  const failures = f.notices().filter(notice => notice.kind === "protection_failed");
  assert.equal(failures.length, 1);
  assert.match(z.string().parse(failures[0]?.text), /拒绝止损子单/u);
  assert.equal(f.writes.length, 1);
});

for (const [timing, fill_offset] of [["before", 2], ["in the same millisecond as", 0]] as const) {
  test(`Testnet leaves stop coverage unknown when the open snapshot is ${timing} its partial fill`, { timeout: 15_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.75",
      initial_parent_terminal: "marginCanceled", parent_fill_quantity: "0.25" });
    const stop_oid = oid + 2;
    const summary = () => protection_summary.parse(JSON.parse(String(f.attempts()[0]?.execution_json))).protection_coverage;
    await wait_for_for_tests(() => summary()?.legs[1]?.covered_quantity === "0.25");

    const created_at = z.int().parse(f.order()?.exchange_updated_at) - 1;
    const activation_offset = 8;
    const fill_at = created_at + activation_offset + fill_offset;
    f.reconcile_trigger_for_tests(stop_oid, { status: "open", activation_offset, time_offset: activation_offset });
    f.reconcile_trigger_for_tests(oid + 1, { original: true, status: "badTriggerPxRejected", time_offset: 5 });
    f.reveal_pending_child_fill_for_tests(stop_oid, "0.1", fill_at);
    await wait_for_for_tests(() => f.verified_fills_for_tests().length === 2 && f.order(oid + 1)?.status === "rejected");
    assert.deepEqual(f.verified_fills_for_tests().map(fill => [fill.order_id, fill.quantity]), [[f.order()?.id, "0.25"], [f.order(stop_oid)?.id, "0.1"]]);
    const coverages = [summary()];
    const first_through = z.int().parse(f.placement_fill_coverage_for_tests());
    await wait_for_for_tests(() => Number(f.placement_fill_coverage_for_tests()) > first_through);
    coverages.push(summary());
    const second_through = z.int().parse(f.placement_fill_coverage_for_tests());
    assert.equal(f.order(stop_oid)?.exchange_updated_at, created_at + activation_offset);
    assert.equal(f.order(stop_oid)?.filled_quantity, "0");

    f.reconcile_trigger_for_tests(stop_oid, { status: "canceled", remaining: "0.9", activation_offset, time_offset: 12 });
    await wait_for_for_tests(() => f.order(stop_oid)?.status === "cancelled");
    coverages.push(summary());
    const terminal_through = z.int().parse(f.placement_fill_coverage_for_tests());
    assert.deepEqual(coverages, [first_through, second_through, terminal_through].map((fills_covered_through_ms, index) => ({
      fills_covered_through_ms, remaining_group_quantity: "0.15", legs: [
        { role: "take_profit", covered_quantity: "0" }, { role: "stop_loss", covered_quantity: index < 2 ? null : "0" },
      ],
    })));
    assert.deepEqual(f.review_reasons_for_tests(), []);
    assert.equal(f.writes.length, 1);
  });
}

for (const evidence of ["preflight", "saved reconciliation"] as const) {
  test(`Testnet settles an unsent protected cancel when ${evidence} verifies the child filled`, { timeout: 20_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
    const child_oid = oid + 1;
    f.end_parent_for_tests("filled");
    await wait_for_for_tests(() => f.order()?.status === "filled" && f.order(child_oid)?.status === "open");
    const proposal = await f.propose(f.cancel_intent(child_oid));
    const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
    const nonce = f.nonce();
    f.hold_cancel_for_tests();
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.preflights > 0).catch(error => {
      throw new Error(`expected preflight, item ${f.item(ref)?.status}, job ${f.job(ref)?.status}, child ${f.order(child_oid)?.status}`, { cause: error });
    });
    if (evidence === "saved reconciliation") f.set_cancel_unknown();
    f.fill_child_for_tests(child_oid);
    f.release_cancel_for_tests();
    if (evidence === "saved reconciliation") {
      await wait_for_for_tests(() => f.did_delay(ref) || f.item(ref)?.status === "failed");
      const first_available = Number(f.job(ref)?.available_at);
      await wait_for_for_tests(() => f.item(ref)?.status === "failed" || Number(f.job(ref)?.available_at) > first_available);
    } else {
      await wait_for_for_tests(() => f.item(ref)?.status === "failed" || f.did_delay(ref));
    }
    assert.equal(f.item(ref)?.status, "failed");
    assert.equal(f.job(ref)?.status, "cancelled");
    const execution = json_object.parse(JSON.parse(z.string().parse(f.item(ref)?.execution_json)));
    assert.equal(execution.reason, "target_already_terminal");
    assert.equal(execution.target_status, "filled");
    if (evidence === "preflight") assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 1);
    else assert.equal(execution.observation_ref, f.order(child_oid)?.last_observation_id);
    await wait_for_for_tests(() => f.order(child_oid)?.status === "filled").catch(error => {
      throw new Error(`expected reconciled fill, child ${f.order(child_oid)?.status}, placement ${f.attempts()[0]?.execution_json}`, { cause: error });
    });
    const preflights = f.preflights;
    await f.stop();
    const restarted = await f.start();
    assert.equal(f.get_next_for_tests(Date.now() + 3000), undefined);
    assert.equal(f.preflights, preflights);
    assert.equal(f.writes.length, 1);
    assert.equal(f.attempts().length, 1);
    assert.equal(f.nonce(), nonce);
    await f.stop(restarted);
  });
}

for (const evidence of ["preflight", "saved reconciliation"] as const) {
  test(`Testnet settles an unsent child cancel with an untyped terminal status via ${evidence}`, { timeout: 20_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
    const child_oid = oid + 1;
    f.end_parent_for_tests("filled");
    await wait_for_for_tests(() => f.order()?.status === "filled" && f.order(child_oid)?.status === "open");
    const proposal = await f.propose(f.cancel_intent(child_oid));
    const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
    const nonce = f.nonce();
    f.hold_cancel_for_tests();
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.preflights > 0);
    if (evidence === "saved reconciliation") f.set_cancel_unknown();
    f.set_child_type_for_tests(child_oid, "canceled", null);
    f.cancel_child_for_tests(child_oid);
    f.release_cancel_for_tests();
    await wait_for_for_tests(() => f.job(ref)?.status === "cancelled");
    assert.equal(f.item(ref)?.status, "failed");
    const execution = json_object.parse(JSON.parse(z.string().parse(f.item(ref)?.execution_json)));
    assert.equal(execution.reason, "target_already_terminal");
    assert.equal(execution.target_status, "cancelled");
    if (evidence === "preflight") assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 1);
    else assert.equal(execution.observation_ref, f.order(child_oid)?.last_observation_id);
    assert.equal(f.writes.length, 1);
    assert.equal(f.attempts().length, 1);
    assert.equal(f.nonce(), nonce);
  });
}

test("Testnet reconciles a sent cancel through a triggered status without orderType", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, max_total_usdc: "300" });
  const child_oid = oid + 1;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order()?.status === "filled" && f.order(child_oid)?.status === "open");
  const proposal = await f.propose(f.cancel_intent(child_oid));
  f.fill_child_on_cancel_for_tests(child_oid);
  f.omit_triggered_type_for_tests(true);
  f.lose_cancel_reply_for_tests();
  assert.equal((await f.approve(proposal)).state, "approved");
  const cancel_state = () => json_object.safeParse(JSON.parse(String(f.attempts()[1]?.execution_json ?? "null"))).data?.state;
  await wait_for_for_tests(() => f.order(child_oid)?.status === "unknown"
    && (cancel_state() === "conflict" || f.evidence_count_for_tests("cancel_target_status") === 1));
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  assert.equal(f.writes.length, 2);
  f.omit_triggered_type_for_tests(false);
  await wait_for_for_tests(() => f.order(child_oid)?.status === "filled" && (cancel_state() === "failed" || cancel_state() === "conflict"));
  assert.equal(cancel_state(), "failed");
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.quantity), ["1", "1"]);
  const next = await f.place();
  assert.equal((await f.approve(next)).state, "approved");
  await wait_for_for_tests(() => f.writes.length === 3 || f.did_delay(next.approve.args.item_refs[0]!));
  assert.deepEqual(f.attempts().map(row => row.operation_key), ["place", "cancel", "place"]);
});

test("Testnet replaces a same-millisecond preflight quantity once the placement verifies more", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  const first = await f.cancel();
  f.set_cancel_remaining("0.5");
  assert.equal((await f.approve(first)).state, "approved");
  await wait_for_for_tests(() => f.item(first.approve.args.item_refs[0]!)?.status === "failed");
  assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 1);
  assert.equal((await f.post_order(f.cancel_intent())).reason, "invalid_order_basis");
  const exchange_time = f.order()?.exchange_updated_at;
  f.set_reconciled_remaining("0.4");
  await wait_for_for_tests(() => f.order()?.filled_quantity === "0.6");
  assert.equal(f.order()?.exchange_updated_at, exchange_time);
  const second = await f.cancel();
  assert.match(second.text, /累计成交 0.6/u);
  f.set_cancel_remaining("0.4");
  assert.equal((await f.approve(second)).state, "approved");
  await wait_for_for_tests(() => f.writes.length === 2);
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: oid }] }]);
});

test("Testnet waits for late fills below the protected preflight lower bound before reporting a shortfall", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  const first = await f.cancel();
  f.set_cancel_remaining("0.5");
  assert.equal((await f.approve(first)).state, "approved");
  await wait_for_for_tests(() => f.item(first.approve.args.item_refs[0]!)?.status === "failed");
  assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 1);
  f.cancel_group_for_tests();
  f.reveal_stop_for_tests();
  f.end_parent_for_tests();
  f.cancel_child_for_tests(oid + 1);
  f.cancel_child_for_tests(oid + 2);
  const shortfalls = () => f.notices().filter(notice => notice.kind === "protection_failed");
  await wait_for_for_tests(() => f.order(oid + 2)?.status === "cancelled" && f.verified_fills_for_tests().length === 1);
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.quantity), ["0.4"]);
  assert.equal(shortfalls().length, 0);
  f.reveal_parent_fill_for_tests("0.1");
  await wait_for_for_tests(() => shortfalls().length === 1);
  assert.match(String(shortfalls()[0]?.text), /保护不足.*0\.5/u);
  assert.equal(f.writes.length, 1);
});

test("Testnet waits for the explicit type of a converted filled child after sending cancel", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, max_total_usdc: "300" });
  const child_oid = oid + 1;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order()?.status === "filled" && f.order(child_oid)?.status === "open");
  const proposal = await f.propose(f.cancel_intent(child_oid));
  f.fill_child_on_cancel_for_tests(child_oid);
  f.set_child_type_for_tests(child_oid, "filled", null);
  assert.equal((await f.approve(proposal)).state, "approved");
  const state = (index: number) => json_object.safeParse(JSON.parse(String(f.attempts()[index]?.execution_json ?? "null"))).data?.state;
  await wait_for_for_tests(() => state(1) === "unknown" || state(1) === "conflict");
  assert.equal(state(0), "succeeded");
  assert.equal(state(1), "unknown");
  assert.equal(f.order(child_oid)?.status, "open");
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.quantity), ["1"]);
  assert.equal(f.evidence_count_for_tests("protection_type_pending"), 1);
  const nonce = f.nonce();
  await f.stop();
  f.set_child_type_for_tests(child_oid, "filled", "Take Profit Limit", 1);
  const restarted = await f.start();
  await wait_for_for_tests(() => state(1) === "failed" && f.order(child_oid)?.status === "filled");
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: child_oid }] }]);
  assert.deepEqual(f.attempts().map(row => row.operation_key), ["place", "cancel"]);
  assert.equal(f.nonce(), nonce);
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.quantity), ["1", "1"]);
  const next = await f.place();
  assert.equal((await f.approve(next)).state, "approved");
  await wait_for_for_tests(() => f.writes.length === 3);
  await f.stop(restarted);
});

test("Testnet settles a second sealed cancel approval after a rejected send leaves the target active", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  const first = await f.cancel();
  const second = await f.cancel();
  const [ref] = second.approve.args.item_refs;
  assert.ok(ref);
  f.hold_cancel_for_tests();
  f.reject_cancel_for_tests();
  assert.equal((await f.approve(first)).state, "approved");
  await wait_for_for_tests(() => f.preflights > 0);
  assert.equal((await f.approve(second)).state, "approved");
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.attempts()[1]?.status === "failed" && (f.item(ref)?.status === "failed" || f.did_delay(ref)));
  assert.equal(f.order()?.status, "partially_filled");
  assert.equal(f.item(ref)?.status, "failed");
  assert.match(String(f.item(ref)?.execution_json), /cancel_already_sent/u);
  assert.equal(f.job(ref)?.status, "cancelled");
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: oid }] }]);
  assert.deepEqual(f.attempts().map(row => row.operation_key), ["place", "cancel"]);
});

test("Testnet requires a reconciled failure before a new protected cancel approval", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  f.hold_cancel_reply_for_tests();
  f.reject_cancel_for_tests();
  const first = await f.cancel();
  const stale = await f.cancel();
  const approval_id = randomUUID();
  const decision = await f.approve(first, approval_id);
  assert.equal(decision.state, "approved");
  await wait_for_for_tests(() => f.writes.length === 2);
  assert.equal(f.attempts()[1]?.status, "running");
  const nonce = f.nonce();
  assert.equal((await f.post_order(f.cancel_intent())).reason, "invalid_order_basis");
  assert.deepEqual((await f.read_view(stale)).actionable_item_refs, []);

  f.hold_status_for_tests();
  f.release_cancel_reply_for_tests();
  await wait_for_for_tests(() => f.attempts()[1]?.receipt_state === "rejected");
  assert.equal(f.attempts()[1]?.status, "response_lost");
  assert.equal((await f.post_order(f.cancel_intent())).reason, "invalid_order_basis");
  f.release_status_for_tests();
  await wait_for_for_tests(() => f.attempts()[1]?.reconciliation_outcome === "failed");
  await f.stop();
  const restarted = await f.start();

  const decisions = f.count_decisions_for_tests();
  assert.deepEqual(await f.approve(first, approval_id), decision);
  assert.equal(f.count_decisions_for_tests(), decisions);
  assert.deepEqual((await f.read_view(stale)).actionable_item_refs, []);
  assert.equal((await f.approve(stale)).reason, "binding_or_basis_changed");
  assert.equal(f.writes.length, 2);
  assert.equal(f.attempts().length, 2);
  assert.equal(f.nonce(), nonce);

  for (const [index, skew] of [0, -1].entries()) {
    const failed = f.attempts()[index + 1];
    const sealed_at = z.int().parse(failed?.sent_at) + skew;
    const retry = f.present_cancel_at_for_tests(stale, sealed_at);
    assert.equal(f.seal_time(retry), sealed_at);
    assert.ok(sealed_at <= z.int().parse(failed?.finished_at));
    assert.ok(retry.text.includes(`先前撤单已核对为失败（提交记录 ${failed?.id}）`));
    assert.equal(f.writes.length, index + 2);
    f.reject_cancel_for_tests(skew === 0);
    assert.equal((await f.approve(retry)).state, "approved");
    await wait_for_for_tests(() => f.attempts()[index + 2]?.reconciliation_outcome === (skew === 0 ? "failed" : "succeeded"));
  }
  assert.deepEqual(f.writes.slice(1), Array.from({ length: 3 }, () => ({ type: "cancel", cancels: [{ a: 0, o: oid }] })));
  await f.stop(restarted);
});

test("Testnet preserves a reconciled protected cancel failure across a late receipt", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  f.hold_cancel_reply_for_tests();
  f.reject_cancel_for_tests();
  const first = await f.cancel();
  const stale = await f.cancel();
  assert.equal((await f.approve(first)).state, "approved");
  await wait_for_for_tests(() => f.writes.length === 2);
  const attempt_ref = z.uuid().parse(f.attempts()[1]?.id);
  const now = Date.now();
  f.end_parent_for_tests("filled", now);
  f.reconcile_at_for_tests(now, "0", attempt_ref);
  assert.equal(f.attempts()[1]?.reconciliation_outcome, "failed");
  assert.equal(f.attempts()[1]?.receipt_source, "hyperliquid:testnet:reconciled");

  const revision = z.int().parse(f.attempts()[1]?.revision);
  f.release_cancel_reply_for_tests();
  await wait_for_for_tests(() => f.attempts()[1]?.receipt_state === "rejected" && f.order()?.status === "filled"
    && Number(f.attempts()[1]?.revision) >= revision + 2);
  assert.equal(f.attempts()[1]?.status, "failed");
  assert.equal(f.attempts()[1]?.reconciliation_outcome, "failed");
  assert.equal(f.evidence_count_for_tests("manual_review"), 0);
  assert.equal(f.notices().filter(notice => notice.kind === "manual_review").length, 0);
  assert.deepEqual((await f.read_view(stale)).actionable_item_refs, []);
  assert.equal((await f.post_order(f.cancel_intent())).reason, "invalid_order_basis");
  assert.equal(f.writes.length, 2);
  assert.equal(f.attempts().length, 2);
});

test("Testnet reports a confirmed shortfall after cancelling a partial parent and all attached protection", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  f.cancel_group_for_tests();
  const proposal = await f.cancel();
  assert.equal((await f.approve(proposal)).state, "approved");
  const shortfalls = () => f.notices().filter(notice => notice.kind === "protection_failed");
  await wait_for_for_tests(() => f.order(oid + 1)?.status === "cancelled" && f.attempts()[1]?.status === "succeeded");
  assert.equal(f.order(oid + 2), undefined);
  assert.equal(shortfalls().length, 0);
  assert.equal(protection_summary.parse(JSON.parse(String(f.attempts()[0]?.execution_json))).protection_coverage, undefined);
  f.reveal_stop_for_tests();
  await wait_for_for_tests(() => f.order(oid + 2)?.status === "cancelled" && shortfalls().length > 0);
  assert.deepEqual(f.verified_fills_for_tests().map(row => [row.order_id, row.quantity]), [[f.order()?.id, "0.4"]]);
  assert.equal(shortfalls().length, 1);
  const group_result = json_object.parse(JSON.parse(z.string().parse(f.attempts()[0]?.execution_json)));
  assert.equal(group_result.protection, "insufficient");
  assert.equal(group_result.uncovered_quantity, "0.4");
  assert.deepEqual(group_result.protection_coverage, { fills_covered_through_ms: f.placement_fill_coverage_for_tests(),
    remaining_group_quantity: "0.4", legs: [
    { role: "take_profit", covered_quantity: "0" }, { role: "stop_loss", covered_quantity: "0" },
  ] });
  assert.match(z.string().parse(shortfalls()[0]?.text), /保护不足.*0\.4/u);
  assert.equal(shortfalls()[0]?.target, '{"channel":"http"}');
  await f.stop();
  const revision = Number(f.attempts()[0]?.revision);
  const restarted = await f.start();
  await wait_for_for_tests(() => Number(f.attempts()[0]?.revision) > revision);
  assert.equal(shortfalls().length, 1);
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: oid }] }]);
  await f.stop(restarted);
});

test("Testnet reconciles a protected child fill racing its cancel without freezing the cancel check", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  const child_oid = oid + 1;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order()?.status === "filled" && f.order(child_oid)?.status === "open" && f.order(oid + 2)?.status === "open");
  const proposal = await f.propose(f.cancel_intent(child_oid));
  f.fill_child_on_cancel_for_tests(child_oid);
  const input_id = randomUUID();
  const decision = await f.approve(proposal, input_id);
  assert.equal(decision.state, "approved");
  const cancel_state = () => json_object.parse(JSON.parse(z.string().parse(f.attempts()[1]?.execution_json))).state;
  await wait_for_for_tests(() => f.order(child_oid)?.status === "filled" && f.order(oid + 2)?.status === "cancelled"
    && !!f.attempts()[1]?.execution_json && cancel_state() !== "unknown");
  assert.equal(cancel_state(), "failed");
  assert.equal(f.attempts()[1]?.receipt_state, "rejected");
  assert.equal(f.evidence_count_for_tests("cancel_target_status"), 1);
  assert.deepEqual(f.verified_fills_for_tests().map(row => [row.order_id, row.quantity]), [[f.order()?.id, "1"], [f.order(child_oid)?.id, "1"]]);
  assert.deepEqual(f.notices().map(notice => notice.kind), ["fill", "fill"]);
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  await f.stop();
  const restarted = await f.start();
  assert.deepEqual(await f.approve(proposal, input_id), decision);
  assert.equal(cancel_state(), "failed");
  assert.equal(f.evidence_count_for_tests("cancel_target_status"), 1);
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: child_oid }] }]);
  await f.stop(restarted);
});

test("Testnet preserves a genuine protected cancel conflict on a converted child with the wrong price", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  const child_oid = oid + 1;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order()?.status === "filled" && f.order(child_oid)?.status === "open");
  const proposal = await f.propose(f.cancel_intent(child_oid));
  f.fill_child_on_cancel_for_tests(child_oid, true);
  assert.equal((await f.approve(proposal)).state, "approved");
  const state = (attempt: number) => json_object.safeParse(JSON.parse(String(f.attempts()[attempt]?.execution_json ?? "null"))).data?.state;
  await wait_for_for_tests(() => state(0) === "conflict" && state(1) === "conflict");
  assert.equal(f.order(child_oid)?.status, "open");
  assert.equal(f.evidence_count_for_tests("cancel_target_status"), 0);
  assert.deepEqual(f.verified_fills_for_tests().map(row => [row.order_id, row.quantity]), [[f.order()?.id, "1"]]);
  await f.stop();
  const revision = Number(f.attempts()[1]?.revision);
  const restarted = await f.start();
  await wait_for_for_tests(() => Number(f.attempts()[1]?.revision) > revision);
  assert.equal(state(1), "conflict");
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: child_oid }] }]);
  await f.stop(restarted);
});

test("Testnet approves only the zero-fill protected parent and reconciles its children independently", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  assert.equal(f.order()?.status, "open");
  assert.equal(f.order()?.filled_quantity, "0");
  assert.equal((await f.propose_with_other_binding()).reason, "invalid_order_basis");
  const proposal = await f.cancel();
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  assert.match(proposal.text, /撤销零成交父单.*外部订单 71/u);
  assert.match(proposal.text, /累计成交 0/u);
  assert.match(proposal.text, /余量 1/u);
  assert.match(proposal.text, /附属 TP\/SL 的状态须独立查询/u);
  const nonce = f.nonce();
  f.restore_legacy_view_for_tests(proposal, "fill");
  assert.equal((await f.approve(proposal)).reason, "binding_or_basis_changed");
  const fresh = await f.cancel();
  assert.notEqual((await f.approve(fresh, undefined, [ref])).state, "approved");
  assert.equal(f.writes.length, 1);
  assert.equal(f.nonce(), nonce);

  assert.equal((await f.approve(fresh)).state, "approved");
  await wait_for_for_tests(() => f.attempts()[1]?.status === "succeeded" && f.order()?.status === "cancelled");
  const request = testnet_request.parse(JSON.parse(z.string().parse(f.attempts()[1]?.request_json)));
  assert.equal(request.operation_key, "cancel");
  if (request.operation_key !== "cancel") assert.fail();
  assert.equal(request.target.oid, String(oid));
  assert.equal(request.target.filled_quantity, "0");
  assert.equal(request.target.protection?.attempt_ref, f.attempts()[0]?.id);
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: oid }] }]);
  assert.equal(f.order(oid + 1), undefined);
  assert.equal(f.order(oid + 2), undefined);
  assert.match(String(f.attempts()[0]?.execution_json), /"history_complete":false/u);

  f.observe_active_children_for_tests();
  f.cancel_child_for_tests(oid + 1);
  await wait_for_for_tests(() => f.order(oid + 1)?.status === "cancelled" && f.order(oid + 2)?.status === "open");
  assert.deepEqual(f.verified_fills_for_tests(), []);
  assert.deepEqual(f.notices(), []);
  assert.equal((await f.post_order(f.cancel_intent(oid + 2))).reason, "invalid_order_basis");
  assert.equal(f.writes.length, 2);
});

for (const event of ["partial", "filled", "child_trigger"] as const) {
  test(`Testnet invalidates a zero-fill protected parent approval on ${event} before dispatch`, { timeout: 15_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
    const proposal = await f.cancel();
    const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
    const nonce = f.nonce();
    const id = randomUUID();
    if (event === "child_trigger") f.set_cancel_unknown();
    else f.hold_cancel_for_tests();
    const decision = await f.approve(proposal, id);
    assert.equal(decision.state, "approved");
    await wait_for_for_tests(() => f.preflights > 0);
    if (event === "partial") f.set_cancel_remaining("0.6", 1);
    if (event === "filled") f.end_parent_for_tests("filled");
    if (event === "child_trigger") {
      await wait_for_for_tests(() => f.did_delay(ref));
      f.observe_active_children_for_tests();
      f.reconcile_trigger_for_tests(oid + 1, { original: true, time_offset: 1 });
      await wait_for_for_tests(() => f.order(oid + 1)?.status === "unknown");
      f.set_cancel_unknown(false);
    }
    f.release_cancel_for_tests();
    await wait_for_for_tests(() => f.item(ref)?.status === "failed");
    const execution = json_object.parse(JSON.parse(z.string().parse(f.item(ref)?.execution_json)));
    assert.equal(execution.reason, event === "filled" ? "target_already_terminal" : "cancel_basis_changed");
    assert.equal(execution.requires_confirmation, event === "filled" ? undefined : true);
    assert.equal(f.job(ref)?.status, "cancelled");
    assert.equal(f.writes.length, 1);
    assert.equal(f.attempts().length, 1);
    assert.equal(f.nonce(), nonce);
    assert.deepEqual(await f.approve(proposal, id), decision);
    if (event === "partial") {
      f.set_reconciled_remaining("0.6", 1);
      await wait_for_for_tests(() => f.order()?.filled_quantity === "0.4");
      const fresh = await f.cancel();
      assert.match(fresh.text, /撤销部分成交父单余量.*累计成交 0\.4/u);
      assert.equal(f.writes.length, 1);
    } else {
      assert.equal((await f.post_order(f.cancel_intent())).reason, "invalid_order_basis");
    }
  });
}

test("Testnet blocks a zero-fill protected parent cancel while a child fill is pending", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  f.observe_active_children_for_tests();
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const child = f.order(child_oid);
  assert.equal(child?.filled_quantity, "0");
  assert.equal(child?.parent_order_id, f.order()?.id);
  assert.equal(f.order()?.status, "open");
  assert.equal(f.order()?.filled_quantity, "0");

  const proposal = await f.cancel();
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  const nonce = f.nonce();
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  f.reveal_pending_child_fill_for_tests(child_oid);
  await f.reconcile_placement_for_tests();
  await wait_for_for_tests(() => f.pending_fill_count_for_tests() === 1);
  assert.deepEqual(f.order(child_oid), child);
  assert.deepEqual(f.verified_fills_for_tests(), []);
  assert.equal(f.preflight_replies, 0);

  const publication = await f.post_order(f.cancel_intent());
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.preflight_replies === 1
    && (f.did_delay(ref) || f.job(ref)?.status === "cancelled" || f.writes.length > 1));
  assert.deepEqual({ display_reason: publication.reason, writes: f.writes.slice(1), attempts: f.attempts().length, nonce: f.nonce() },
    { display_reason: "invalid_order_basis", writes: [], attempts: 1, nonce });
  assert.equal(f.pending_fill_count_for_tests(), 1);
  assert.deepEqual(f.verified_fills_for_tests(), []);
  assert.deepEqual(f.order(child_oid), child);
  assert.equal(f.order()?.status, "open");
  assert.equal(f.order()?.filled_quantity, "0");
  assert.deepEqual(f.review_reasons_for_tests(), []);
  assert.doesNotMatch(String(f.item(ref)?.execution_json), /target_already_triggered/u);
});

test("Testnet allows a zero-fill protected parent cancel with a pending fill outside its group", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const proposal = await f.cancel();
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  f.reveal_pending_child_fill_for_tests(oid + 99);
  await f.reconcile_placement_for_tests();
  assert.equal(f.pending_fill_count_for_tests(), 1);
  assert.equal((await f.cancel()).actionable_item_refs.length, 1);
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.writes.length === 2);
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: oid }] }]);
  assert.deepEqual(f.verified_fills_for_tests(), []);
});

test("Testnet only reads after losing a zero-fill protected parent cancel reply across restart", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const proposal = await f.cancel();
  const id = randomUUID();
  f.lose_cancel_reply_for_tests();
  const decision = await f.approve(proposal, id);
  assert.equal(decision.state, "approved");
  await wait_for_for_tests(() => f.attempts()[1]?.status === "response_lost" && f.order()?.status === "cancelled");
  const nonce = f.nonce();
  const attempt = f.attempts()[1];
  assert.ok(attempt);
  await f.stop();
  const restarted = await f.start();
  await wait_for_for_tests(() => Number(f.attempts()[1]?.revision) > Number(attempt.revision));
  assert.deepEqual(await f.approve(proposal, id), decision);
  assert.equal((await f.post_order(f.cancel_intent())).reason, "invalid_order_basis");
  assert.equal(f.attempts()[1]?.id, attempt.id);
  assert.equal(f.attempts()[1]?.status, "response_lost");
  assert.equal(f.attempts().length, 2);
  assert.equal(f.nonce(), nonce);
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: oid }] }]);
  await f.stop(restarted);
});

for (const revoke of ["approval", "read"] as const) {
  test(`Testnet does not dispatch a zero-fill protected parent cancel after ${revoke} revocation`, { timeout: 15_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
    const proposal = await f.cancel();
    const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
    const nonce = f.nonce();
    f.hold_cancel_for_tests();
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.preflights > 0);
    if (revoke === "approval") assert.equal((await f.reject_for_tests(proposal)).state, "rejected");
    else assert.equal((await f.revoke_read_for_tests()).revision, 2);
    f.set_cancel_remaining("0.6", 1);
    f.release_cancel_for_tests();
    if (revoke === "approval") {
      await wait_for_for_tests(() => f.evidence_count_for_tests("cancel_preflight_status") === 1);
      assert.equal(f.item(ref)?.status, "rejected");
      assert.equal(f.job(ref)?.status, "cancelled");
    } else {
      await wait_for_for_tests(() => f.did_delay(ref));
      assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 0);
      assert.equal(f.get_next_for_tests(Date.now() + 3000), undefined);
    }
    await f.stop();
    assert.equal(f.writes.length, 1);
    assert.equal(f.attempts().length, 1);
    assert.equal(f.nonce(), nonce);
  });
}

test("Testnet separately approves and sends only the partial protected parent remainder", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  assert.equal(f.order()?.filled_quantity, "0.4");
  f.include_children_for_tests();
  const proposal = await f.cancel();
  const [ref] = proposal.approve.args.item_refs;
  assert.ok(ref);
  assert.equal(f.writes.length, 1);
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.writes.length > 1 || f.did_delay(ref));
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: oid }] }]);
  assert.match(proposal.text, /主动撤余.*已成交部分.*失去附属保护/u);
  assert.match(proposal.text, /保证金不足/u);
  await wait_for_for_tests(() => f.attempts()[1]?.status === "succeeded" && f.order()?.status === "cancelled");
  assert.equal(f.evidence_count_for_tests("cancel_target_status"), 1);
  assert.equal(f.order()?.filled_quantity, "0.4");
  assert.equal(f.order(oid + 1), undefined);
  assert.equal(f.order(oid + 2), undefined);
  assert.match(z.string().parse(f.item(ref)?.execution_json), /"history_complete":false/u);
});

test("Testnet protected cancellation rejects legacy approval and reapproves a changed remainder", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  for (const missing of ["protection", "warning"] as const) {
    const legacy = await f.cancel();
    f.restore_legacy_view_for_tests(legacy, missing);
    const view = await f.read_view(legacy);
    assert.equal(view.current, true);
    assert.equal(view.text, legacy.text.split("\n").filter(line => !line.includes("主动撤余")).join("\n"));
    assert.deepEqual(view.actionable_item_refs, [], missing);
    assert.equal(view.approve, undefined, missing);
    assert.equal((await f.approve(legacy)).reason, "binding_or_basis_changed", missing);
  }
  assert.equal(f.writes.length, 1);
  const proposal = await f.cancel();
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  f.set_cancel_remaining("0.5", 1);
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.item(ref)?.status === "failed");
  assert.match(z.string().parse(f.item(ref)?.execution_json), /cancel_basis_changed/u);
  assert.equal(f.writes.length, 1);
  f.set_reconciled_remaining("0.5", 1);
  await wait_for_for_tests(() => f.order()?.filled_quantity === "0.5");
  const revised = await f.cancel();
  assert.notEqual(revised.approve.args.view_ref, proposal.approve.args.view_ref);
  assert.match(revised.text, /累计成交 0.5/u);
  assert.equal((await f.approve(revised)).state, "approved");
  await wait_for_for_tests(() => f.writes.length === 2);
});

test("Testnet refuses protected child cancellation before parent termination and while only triggered status is known", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  const child_oid = oid + 2;
  f.observe_active_children_for_tests();
  await wait_for_for_tests(() => f.order(child_oid)?.parent_order_id === f.order()?.id);
  assert.equal(f.order()?.status, "partially_filled");
  assert.equal(f.order(child_oid)?.status, "open");
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  assert.equal(f.writes.length, 1);

  f.end_parent_for_tests();
  await wait_for_for_tests(() => f.order()?.status === "cancelled");
  const proposal = await f.propose(f.cancel_intent(child_oid));
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  assert.match(proposal.text, /止损.*卖出/u);
  const stale = await f.propose(f.cancel_intent(child_oid));
  f.activate_before_cancel_for_tests(child_oid);
  const nonce = f.nonce();
  const input_id = randomUUID();
  const decision = await f.approve(proposal, input_id);
  assert.equal(decision.state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref) || f.job(ref)?.status === "cancelled" || f.writes.length > 1);
  assert.ok(f.preflights > 0);
  assert.equal(f.writes.length, 1);
  const exchange_time = f.order(child_oid)?.exchange_updated_at;
  await f.stop();
  f.return_armed_cancel_status_for_tests();
  const restarted = await f.start();
  await wait_for_for_tests(() => f.job(ref)?.status === "cancelled" || f.writes.length > 1);
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.nonce(), nonce);
  assert.equal(f.order(child_oid)?.status, "open");
  assert.equal(f.order(child_oid)?.exchange_updated_at, exchange_time);
  assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 1);
  assert.match(String(f.item(ref)?.execution_json), /target_already_triggered/u);
  assert.deepEqual(await f.approve(proposal, input_id), decision);
  assert.equal((await f.approve(stale)).reason, "binding_or_basis_changed");
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  await f.stop(restarted);
});

for (const original of [true, false]) {
  for (const first of ["preflight", "placement reconciliation"] as const) {
    const shape = original ? "native" : "converted";
    test(`Testnet settles a ${shape} trigger when ${first} observes it first`, { timeout: 20_000 }, async t => {
      const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
      const child_oid = oid + 2;
      const sibling_oid = oid + 1;
      f.end_parent_for_tests("filled");
      await wait_for_for_tests(() => f.order(child_oid)?.status === "open" && f.order(sibling_oid)?.status === "open");
      if (original && first === "placement reconciliation") {
        // Seal against the newer open so the historical trigger is the first blocker after approval.
        const opened_at = z.int().parse(f.order(child_oid)?.exchange_updated_at);
        f.reconcile_open_child_for_tests(child_oid, 2);
        await wait_for_for_tests(() => f.order(child_oid)?.exchange_updated_at === opened_at + 2);
      }
      const approved_open = f.order(child_oid);
      const proposal = await f.propose(f.cancel_intent(child_oid));
      const second = await f.propose(f.cancel_intent(child_oid));
      const stale = await f.propose(f.cancel_intent(child_oid));
      const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
      const [second_ref] = z.tuple([z.uuid()]).parse(second.approve.args.item_refs);
      const input_id = randomUUID();
      const nonce = f.nonce();
      const trigger = { original, time_offset: original ? 0 : 1 };
      f.hold_cancel_for_tests();
      const decision = await f.approve(proposal, input_id);
      assert.equal(decision.state, "approved");
      await wait_for_for_tests(() => f.preflights === 1);
      assert.equal((await f.approve(second)).state, "approved");
      if (first === "placement reconciliation") {
        f.set_cancel_unknown();
        f.release_cancel_for_tests();
        await wait_for_for_tests(() => f.did_delay(ref));
        assert.equal(f.item(ref)?.status, "approved");
        const first_retry = Number(f.job(ref)?.available_at);
        f.reconcile_trigger_for_tests(sibling_oid, { original: true, time_offset: 1 });
        await wait_for_for_tests(() => f.order(sibling_oid)?.status === "unknown");
        await wait_for_for_tests(() => f.job(ref)?.status === "cancelled" || Number(f.job(ref)?.available_at) > first_retry);
        assert.equal(f.item(ref)?.status, "approved");
        assert.equal(f.item(second_ref)?.status, "approved");
        assert.deepEqual(f.order(child_oid), approved_open);
        f.reconcile_trigger_for_tests(child_oid, trigger);
      } else {
        f.hide_stop_for_tests();
        f.activate_before_cancel_for_tests(child_oid, trigger);
        f.release_cancel_for_tests();
      }
      await wait_for_for_tests(() => f.job(ref)?.status === "cancelled");
      assert.equal(f.job(ref)?.status, "cancelled");
      const execution = json_object.parse(JSON.parse(z.string().parse(f.item(ref)?.execution_json)));
      assert.equal(f.item(ref)?.status, "failed");
      assert.equal(f.job(second_ref)?.status, "cancelled");
      assert.deepEqual(f.item(second_ref), f.item(ref));
      assert.equal(execution.reason, "target_already_triggered");
      assert.equal(execution.target_status, "unknown");
      assert.equal(execution.requires_confirmation, undefined);
      const source = first === "preflight" ? "cancel_preflight_status" : original ? "protection_original" : "rest_order_status";
      assert.deepEqual({ ...f.cancel_evidence_for_tests(ref, source) }, { oid: String(child_oid), native_status: "triggered",
        is_trigger: Number(original), order_type: "Stop Limit", filled_quantity: null, remaining_quantity: "1" });
      if (first === "placement reconciliation") assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 0);
      if (source === "rest_order_status") {
        assert.equal(execution.observation_ref, f.order(child_oid)?.last_observation_id);
      } else {
        assert.deepEqual(f.order(child_oid), approved_open);
        assert.notEqual(execution.observation_ref, f.order(child_oid)?.last_observation_id);
      }
      const settled = f.item(ref);
      f.return_armed_cancel_status_for_tests();
      await f.stop();
      f.set_cancel_unknown(false);
      const preflights = f.preflights;
      const restarted = await f.start();
      const decisions = f.count_decisions_for_tests();
      assert.deepEqual(await f.approve(proposal, input_id), decision);
      assert.equal(f.count_decisions_for_tests(), decisions);
      assert.equal((await f.approve(stale)).reason, "binding_or_basis_changed");
      assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
      assert.equal(f.get_next_for_tests(Date.now() + 3000), undefined);
      assert.equal(f.job(ref)?.status, "cancelled");
      assert.equal(f.job(second_ref)?.status, "cancelled");
      assert.deepEqual(f.item(ref), settled);
      assert.deepEqual(f.item(second_ref), settled);
      assert.equal(f.preflights, preflights);
      assert.deepEqual(f.attempts().map(attempt => attempt.operation_key), ["place"]);
      assert.equal(f.writes.length, 1);
      assert.equal(f.nonce(), nonce);
      assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
      if (original && first === "preflight") {
        f.reveal_stop_for_tests();
        f.reconcile_trigger_for_tests(child_oid, trigger);
        await wait_for_for_tests(() => f.order(child_oid)?.status === "unknown");
        const triggered = f.order(child_oid);
        const history = Number(f.evidence_count_for_tests("protection_original"));
        f.reconcile_open_child_for_tests(child_oid, 2);
        await wait_for_for_tests(() => Number(f.evidence_count_for_tests("protection_original")) > history);
        assert.deepEqual(f.order(child_oid), triggered);
      }
      await f.stop(restarted);
    });
  }
}

test("Testnet keeps approvals settled by a newer open when a native trigger arrives late", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const opened_at = z.int().parse(f.order(child_oid)?.exchange_updated_at);
  const first = await f.propose(f.cancel_intent(child_oid));
  const second = await f.propose(f.cancel_intent(child_oid));
  const stale = await f.propose(f.cancel_intent(child_oid));
  const [first_ref] = z.tuple([z.uuid()]).parse(first.approve.args.item_refs);
  const [second_ref] = z.tuple([z.uuid()]).parse(second.approve.args.item_refs);
  const input_id = randomUUID();
  const nonce = f.nonce();
  f.hold_cancel_for_tests();
  const decision = await f.approve(first, input_id);
  assert.equal(decision.state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  assert.equal((await f.approve(second)).state, "approved");
  f.set_cancel_unknown();
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.did_delay(first_ref));
  assert.equal(f.item(first_ref)?.status, "approved");
  assert.equal(f.item(second_ref)?.status, "approved");

  f.reconcile_open_child_for_tests(child_oid, 2);
  await wait_for_for_tests(() => f.job(first_ref)?.status === "cancelled" && f.job(second_ref)?.status === "cancelled");
  const updated_open = f.order(child_oid);
  assert.equal(updated_open?.status, "open");
  assert.equal(updated_open?.exchange_updated_at, opened_at + 2);
  const settled = f.item(first_ref);
  const expected_execution = { network: "TESTNET", state: "failed", reason: "cancel_basis_changed", order_ref: updated_open?.id,
    target_status: "open", observation_ref: updated_open?.last_observation_id, requires_confirmation: true };
  assert.equal(settled?.status, "failed");
  assert.deepEqual(JSON.parse(z.string().parse(settled?.execution_json)), expected_execution);
  assert.deepEqual(f.item(second_ref), settled);
  assert.deepEqual({ ...f.cancel_evidence_for_tests(first_ref, "rest_order_status") }, { oid: String(child_oid), native_status: "open",
    is_trigger: 1, order_type: "Stop Limit", filled_quantity: "0", remaining_quantity: "1" });
  assert.equal((await f.approve(stale)).reason, "binding_or_basis_changed");

  const renewed = await f.propose(f.cancel_intent(child_oid));
  const renewed_stale = await f.propose(f.cancel_intent(child_oid));
  const [renewed_ref] = z.tuple([z.uuid()]).parse(renewed.approve.args.item_refs);
  assert.deepEqual((await f.read_view(renewed_stale)).actionable_item_refs, renewed_stale.approve.args.item_refs);
  assert.equal((await f.approve(renewed)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(renewed_ref));
  assert.equal(f.item(renewed_ref)?.status, "approved");
  assert.equal(f.evidence_count_for_tests("protection_original"), 0);
  f.reconcile_trigger_for_tests(child_oid, { original: true, time_offset: 0 });
  await wait_for_for_tests(() => f.job(renewed_ref)?.status === "cancelled");
  const triggered = f.item(renewed_ref);
  const execution = json_object.parse(JSON.parse(z.string().parse(triggered?.execution_json)));
  const trigger_ref = z.uuid().parse(execution.observation_ref);
  assert.equal(triggered?.status, "failed");
  assert.deepEqual(execution, { network: "TESTNET", state: "failed", reason: "target_already_triggered", order_ref: updated_open?.id,
    target_status: "unknown", observation_ref: trigger_ref });
  assert.notEqual(trigger_ref, updated_open?.last_observation_id);
  const trigger_evidence = { oid: String(child_oid), native_status: "triggered", is_trigger: 1, order_type: "Stop Limit",
    filled_quantity: null, remaining_quantity: "1" };
  assert.deepEqual({ ...f.cancel_evidence_for_tests(renewed_ref, "protection_original") }, trigger_evidence);
  assert.equal(f.evidence_count_for_tests("protection_original"), 1);
  assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 0);
  assert.deepEqual(f.order(child_oid), updated_open);
  assert.deepEqual(f.item(first_ref), settled);
  assert.deepEqual(f.item(second_ref), settled);
  assert.deepEqual((await f.read_view(renewed_stale)).actionable_item_refs, []);
  assert.equal((await f.approve(renewed_stale)).reason, "binding_or_basis_changed");
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  assert.equal(f.writes.length, 1);

  await f.stop();
  const preflights = f.preflights;
  const revision = Number(f.attempts()[0]?.revision);
  f.reconcile_open_child_for_tests(child_oid, 2);
  f.set_cancel_unknown(false);
  const restarted = await f.start();
  await wait_for_for_tests(() => Number(f.attempts()[0]?.revision) > revision);
  const decisions = f.count_decisions_for_tests();
  assert.deepEqual(await f.approve(first, input_id), decision);
  assert.equal(f.count_decisions_for_tests(), decisions);
  assert.equal((await f.approve(stale)).reason, "binding_or_basis_changed");
  assert.deepEqual((await f.read_view(renewed_stale)).actionable_item_refs, []);
  assert.equal((await f.approve(renewed_stale)).reason, "binding_or_basis_changed");
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  assert.equal(f.get_next_for_tests(Date.now() + 3000), undefined);
  assert.deepEqual([f.item(first_ref), f.item(second_ref), f.item(renewed_ref)], [settled, settled, triggered]);
  for (const ref of [first_ref, second_ref, renewed_ref]) assert.equal(f.job(ref)?.status, "cancelled");
  assert.deepEqual({ ...f.cancel_evidence_for_tests(renewed_ref, "protection_original") }, trigger_evidence);
  assert.equal(f.evidence_count_for_tests("protection_original"), 1);
  assert.deepEqual(f.order(child_oid), updated_open);
  assert.equal(f.preflights, preflights);
  assert.deepEqual(f.attempts().map(attempt => attempt.operation_key), ["place"]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.nonce(), nonce);
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
  await f.stop(restarted);
});

for (const withdrawn of [false, true]) {
  test(`Testnet invalidates two old approvals on a newer untyped original open (first withdrawn: ${withdrawn})`, { timeout: 20_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
    const child_oid = oid + 2;
    f.end_parent_for_tests("filled");
    await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
    const original = f.order(child_oid);
    const first = await f.propose(f.cancel_intent(child_oid));
    const second = await f.propose(f.cancel_intent(child_oid));
    const [first_ref, second_ref] = z.tuple([z.uuid(), z.uuid()]).parse([...first.approve.args.item_refs, ...second.approve.args.item_refs]);
    const replay_id = randomUUID();
    const nonce = f.nonce();
    f.hold_cancel_for_tests();
    const approved = await f.approve(first, replay_id);
    assert.equal(approved.state, "approved");
    await wait_for_for_tests(() => f.preflights === 1);
    assert.equal((await f.approve(second)).state, "approved");
    if (withdrawn) assert.equal((await f.reject_for_tests(first)).state, "rejected");
    const withdrawn_item = f.item(first_ref);
    f.hide_stop_for_tests();
    f.hide_oid_after_trigger_for_tests();
    f.activate_before_cancel_for_tests(child_oid, { original: true, status: "open", time_offset: 1, order_type: null });
    f.release_cancel_for_tests();
    await wait_for_for_tests(() => f.did_delay(second_ref) || f.job(second_ref)?.status === "cancelled");
    const saved = f.evidence_count_for_tests("cancel_preflight_status");
    await f.stop();
    f.return_armed_cancel_status_for_tests();
    f.set_cancel_unknown(false);
    f.reveal_stop_for_tests();
    const restarted = await f.start();
    await wait_for_for_tests(() => f.writes.length > 1 || f.job(second_ref)?.status === "cancelled");
    assert.deepEqual([saved, f.writes.length, f.job(first_ref)?.status, f.job(second_ref)?.status], [1, 1, "cancelled", "cancelled"]);
    assert.equal(f.item(second_ref)?.status, "failed");
    assert.match(String(f.item(second_ref)?.execution_json), /cancel_basis_changed/u);
    assert.deepEqual({ ...f.cancel_evidence_for_tests(second_ref) }, { oid: String(child_oid), native_status: "open",
      is_trigger: 1, order_type: null, filled_quantity: "0", remaining_quantity: "1" });
    assert.deepEqual(f.item(first_ref), withdrawn ? withdrawn_item : f.item(second_ref));
    assert.deepEqual(f.order(child_oid), original);
    assert.deepEqual(await f.approve(first, replay_id), approved);
    assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
    assert.deepEqual(f.review_reasons_for_tests(), []);
    assert.equal(f.attempts().length, 1);
    assert.equal(f.nonce(), nonce);
    await f.stop(restarted);
  });
}

test("Testnet freezes a group after a confirmed cancel and a late native trigger", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const opened_at = z.int().parse(f.order(child_oid)?.exchange_updated_at);
  f.reconcile_open_child_for_tests(child_oid, 2);
  await wait_for_for_tests(() => f.order(child_oid)?.exchange_updated_at === opened_at + 2);
  const proposal = await f.propose(f.cancel_intent(child_oid));
  const input_id = randomUUID();
  const approval = await f.approve(proposal, input_id);
  assert.equal(approval.state, "approved");
  await wait_for_for_tests(() => f.attempts()[1]?.reconciliation_outcome === "succeeded");
  const decision = f.attempts()[1];
  assert.equal(decision?.receipt_state, "acknowledged");
  await f.stop();
  f.reconcile_trigger_for_tests(child_oid, { original: true, time_offset: 1 });
  const restarted = await f.start();
  await wait_for_for_tests(() => f.review_reasons_for_tests().includes("conflict"));
  assert.match(String(f.attempts()[0]?.execution_json), /"state":"conflict"/u);
  assert.deepEqual(f.attempts()[1], decision);
  assert.deepEqual(await f.approve(proposal, input_id), approval);
  const nonce = f.nonce();
  const next = await f.place();
  const [ref] = z.tuple([z.uuid()]).parse(next.approve.args.item_refs);
  assert.equal((await f.approve(next)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 2);
  assert.equal(f.writes.length, 2);
  assert.equal(f.attempts().length, 2);
  assert.equal(f.nonce(), nonce);
  await f.stop(restarted);
});

test("Testnet holds an unsent protected cancel after its original group conflicts", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  const sibling_oid = oid + 1;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open" && f.order(sibling_oid)?.status === "open");
  const proposal = await f.propose(f.cancel_intent(child_oid));
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  const nonce = f.nonce();
  const earlier = z.int().parse(f.order(sibling_oid)?.exchange_updated_at) - 1;
  f.reconcile_trigger_for_tests(sibling_oid, { time_offset: 1, shape: { timestamp: earlier } });
  await wait_for_for_tests(() => String(f.attempts()[0]?.execution_json).includes('"state":"conflict"'));
  f.activate_before_cancel_for_tests(child_oid, { original: true, status: "marginCanceled", time_offset: 2 });
  assert.deepEqual(f.get_next_for_tests(Date.now() + 3000), { kind: "inapplicable", item_ref: ref });
  assert.equal(f.run_cancel_preflight_for_tests(ref, { target_oid: child_oid, observed_at: Date.now(), persist: true }), undefined);
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.did_delay(ref) || f.job(ref)?.status === "cancelled");
  await f.stop();
  const restarted = await f.start();
  assert.equal(f.item(ref)?.status, "approved");
  assert.equal(f.job(ref)?.status, "queued");
  assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 0);
  assert.deepEqual(f.anomaly_keys_for_tests(), []);
  assert.deepEqual(f.review_reasons_for_tests(), ["conflict"]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.nonce(), nonce);
  await f.stop(restarted);
});

test("Testnet blocks a contradictory OID terminal using a pending child fill from loopback history", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, parent_fill_quantity: "0" });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const proposal = await f.propose(f.cancel_intent(child_oid));
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  f.hold_cancel_for_tests();
  const nonce = f.nonce();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  f.reveal_pending_child_fill_for_tests(child_oid);
  await wait_for_for_tests(() => f.pending_fill_count_for_tests() === 1);
  assert.deepEqual(f.verified_fills_for_tests(), []);
  f.hide_stop_for_tests();
  f.activate_before_cancel_for_tests(child_oid, { original: true, status: "marginCanceled", time_offset: 2 });
  assert.deepEqual(f.get_next_for_tests(Date.now() + 3000), { kind: "inapplicable", item_ref: ref });
  assert.deepEqual(f.run_cancel_preflight_for_tests(ref, { target_oid: child_oid, observed_at: Date.now(), persist: true }), { kind: "settled" });
  f.release_cancel_for_tests();
  assert.equal(f.job(ref)?.status, "cancelled");
  assert.deepEqual(f.review_reasons_for_tests(), ["conflict"]);
  assert.deepEqual(f.anomaly_keys_for_tests(), []);
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.nonce(), nonce);
  assert.deepEqual(f.verified_fills_for_tests(), []);
  await f.stop();
});

test("Testnet keeps a preflight trigger while another cancel response is lost", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const sibling_oid = oid + 1;
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(sibling_oid)?.status === "open" && f.order(child_oid)?.status === "open");
  const sibling = await f.propose(f.cancel_intent(sibling_oid));
  const target = await f.propose(f.cancel_intent(child_oid));
  const [ref] = z.tuple([z.uuid()]).parse(target.approve.args.item_refs);
  f.lose_cancel_reply_for_tests("before_apply");
  assert.equal((await f.approve(sibling)).state, "approved");
  await wait_for_for_tests(() => f.attempts()[1]?.status === "response_lost");
  const blocked_nonce = f.nonce();
  const preflights = f.preflights;
  f.activate_before_cancel_for_tests(child_oid, { time_offset: 1 });
  assert.equal((await f.approve(target)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref) || f.job(ref)?.status === "cancelled");
  assert.equal(f.preflights, preflights + 1);
  assert.equal(f.attempts()[1]?.status, "response_lost");
  assert.equal(f.writes.length, 2);
  assert.equal(f.order(child_oid)?.status, "open");
  const saved_before_restart = f.evidence_count_for_tests("cancel_preflight_status");
  await f.stop();

  f.return_armed_cancel_status_for_tests();
  f.cancel_child_for_tests(sibling_oid, "marginCanceled");
  const restarted = await f.start();
  await wait_for_for_tests(() => f.attempts()[1]?.reconciliation_outcome === "failed" && f.order(sibling_oid)?.status === "cancelled");
  await wait_for_for_tests(() => f.writes.length > 2
    || (f.job(ref)?.status === "cancelled" && f.get_next_for_tests(Date.now() + 3000) === undefined));
  assert.deepEqual({ writes: f.writes.slice(1), saved_before_restart, status: f.job(ref)?.status }, {
    writes: [{ type: "cancel", cancels: [{ a: 0, o: sibling_oid }] }], saved_before_restart: 1, status: "cancelled",
  });
  assert.deepEqual({ ...f.cancel_evidence_for_tests(ref) }, { oid: String(child_oid), native_status: "triggered",
    is_trigger: 0, order_type: "Stop Limit", filled_quantity: null, remaining_quantity: "1" });
  assert.match(String(f.item(ref)?.execution_json), /target_already_triggered/u);
  assert.deepEqual(f.attempts().map(attempt => attempt.status), ["succeeded", "failed"]);
  assert.equal(f.order(child_oid)?.status, "open");
  assert.equal(f.nonce(), blocked_nonce);
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
  await f.stop(restarted);
});

test("Testnet keeps an older OID trigger for two approvals sealed against a newer CLOID open", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const original_time = z.int().parse(f.order(child_oid)?.exchange_updated_at);
  f.reconcile_open_child_for_tests(child_oid, 2);
  await wait_for_for_tests(() => f.order(child_oid)?.exchange_updated_at === original_time + 2);
  const first = await f.propose(f.cancel_intent(child_oid));
  const second = await f.propose(f.cancel_intent(child_oid));
  const stale = await f.propose(f.cancel_intent(child_oid));
  const [first_ref] = z.tuple([z.uuid()]).parse(first.approve.args.item_refs);
  const [second_ref] = z.tuple([z.uuid()]).parse(second.approve.args.item_refs);
  const nonce = f.nonce();
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(first)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  assert.equal((await f.approve(second)).state, "approved");
  f.activate_before_cancel_for_tests(child_oid, { original: true, time_offset: 1 });
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.did_delay(first_ref) || f.job(first_ref)?.status === "cancelled");
  assert.equal(f.order(child_oid)?.exchange_updated_at, original_time + 2);
  assert.equal(f.writes.length, 1);
  const saved_before_restart = f.evidence_count_for_tests("cancel_preflight_status");
  await f.stop();

  f.return_armed_cancel_status_for_tests();
  const restarted = await f.start();
  await wait_for_for_tests(() => f.writes.length > 1
    || (f.job(first_ref)?.status === "cancelled" && f.job(second_ref)?.status === "cancelled"));
  assert.deepEqual({ writes: f.writes.slice(1), saved_before_restart, first: f.job(first_ref)?.status, second: f.job(second_ref)?.status }, {
    writes: [], saved_before_restart: 1, first: "cancelled", second: "cancelled",
  });
  assert.deepEqual(f.item(first_ref), f.item(second_ref));
  assert.match(String(f.item(first_ref)?.execution_json), /target_already_triggered/u);
  assert.deepEqual({ ...f.cancel_evidence_for_tests(first_ref) }, { oid: String(child_oid), native_status: "triggered",
    is_trigger: 1, order_type: "Stop Limit", filled_quantity: null, remaining_quantity: "1" });
  await wait_for_for_tests(() => f.evidence_count_for_tests("manual_review") === 1);
  assert.equal((await f.approve(stale)).reason, "binding_or_basis_changed");
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  assert.deepEqual(f.attempts().map(attempt => attempt.operation_key), ["place"]);
  assert.equal(f.order(child_oid)?.status, "open");
  assert.equal(f.nonce(), nonce);
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
  await f.stop(restarted);
});

test("Testnet holds an acknowledged sibling cancel after an older OID trigger puts the placement in review", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const sent_oid = oid + 1;
  const unsent_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(sent_oid)?.status === "open" && f.order(unsent_oid)?.status === "open");
  const opened = z.int().parse(f.order(unsent_oid)?.exchange_updated_at);
  f.reconcile_trigger_for_tests(sent_oid, { original: true, status: "open" });
  assert.equal((await f.approve(await f.propose(f.cancel_intent(sent_oid)))).state, "approved");
  await wait_for_for_tests(() => f.attempts()[1]?.receipt_state === "acknowledged");
  const sent = z.uuid().parse(f.attempts()[1]?.id);
  assert.equal(f.attempts()[1]?.status, "response_lost");
  f.reconcile_open_child_for_tests(unsent_oid, 2);
  await wait_for_for_tests(() => f.order(unsent_oid)?.exchange_updated_at === opened + 2);
  const unsent = await f.propose(f.cancel_intent(unsent_oid));
  const ref = z.uuid().parse(unsent.approve.args.item_refs[0]);
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(unsent)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 2);
  const nonce = f.nonce();
  f.activate_before_cancel_for_tests(unsent_oid, { original: true, time_offset: 1 });
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.evidence_count_for_tests("cancel_preflight_status") === 1);
  assert.deepEqual(f.review_reasons_for_tests(), ["conflict"]);
  assert.equal(f.job(ref)?.status, "cancelled");
  assert.match(String(f.item(ref)?.execution_json), /target_already_triggered/u);
  assert.equal(f.attempts()[1]?.status, "response_lost");
  await f.stop();

  f.reconcile_at_for_tests(Date.now(), "1", sent);
  assert.equal(f.attempts()[1]?.reconciliation_outcome, "unknown");
  assert.match(String(f.attempts()[1]?.execution_json), /"state":"conflict"/u);
  const restarted = await f.start();
  assert.equal(f.attempts()[1]?.status, "response_lost");
  assert.equal(f.order(unsent_oid)?.exchange_updated_at, opened + 2);
  assert.equal(f.nonce(), nonce);
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: sent_oid }] }]);
  assert.deepEqual(f.anomaly_keys_for_tests(), []);
  await f.stop(restarted);
});

for (const scenario of ["another lost cancel", "newer CLOID open", "normal chronology"] as const) {
  for (const status of ["filled", "open"] as const) {
    test(`Testnet v13 fences OID conversion ${status} with ${scenario}`, { timeout: 20_000 }, async t => {
      const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
      const sibling_oid = oid + 1;
      const child_oid = oid + 2;
      f.end_parent_for_tests("filled");
      await wait_for_for_tests(() => f.order(sibling_oid)?.status === "open" && f.order(child_oid)?.status === "open");
      if (scenario === "another lost cancel") {
        f.lose_cancel_reply_for_tests("before_apply");
        assert.equal((await f.approve(await f.propose(f.cancel_intent(sibling_oid)))).state, "approved");
        await wait_for_for_tests(() => f.attempts()[1]?.status === "response_lost");
      } else if (scenario === "newer CLOID open") {
        const at = Number(f.order(child_oid)?.exchange_updated_at);
        f.reconcile_open_child_for_tests(child_oid, 2);
        await wait_for_for_tests(() => f.order(child_oid)?.exchange_updated_at === at + 2);
      }
      const first = await f.propose(f.cancel_intent(child_oid));
      const second = scenario === "newer CLOID open" ? await f.propose(f.cancel_intent(child_oid)) : undefined;
      const stale = await f.propose(f.cancel_intent(child_oid));
      const ref = z.uuid().parse(first.approve.args.item_refs[0]);
      const refs = [ref];
      const nonce = f.nonce();
      const writes_before = f.writes.slice();
      const preflights_before = f.preflights;
      f.hold_cancel_for_tests();
      assert.equal((await f.approve(first)).state, "approved");
      await wait_for_for_tests(() => f.preflights > preflights_before);
      if (second) {
        assert.equal((await f.approve(second)).state, "approved");
        refs.push(z.uuid().parse(second.approve.args.item_refs[0]));
      }
      f.activate_before_cancel_for_tests(child_oid, { status, time_offset: 1 });
      f.release_cancel_for_tests();
      await wait_for_for_tests(() => f.did_delay(ref) || f.job(ref)?.status === "cancelled");
      const saved_before_restart = f.evidence_count_for_tests("cancel_preflight_status");
      await f.stop();

      f.return_armed_cancel_status_for_tests();
      if (scenario === "another lost cancel") f.cancel_child_for_tests(sibling_oid, "marginCanceled");
      const restarted = await f.start();
      if (scenario === "another lost cancel") {
        await wait_for_for_tests(() => f.attempts()[1]?.reconciliation_outcome === "failed" && f.order(sibling_oid)?.status === "cancelled");
      }
      await wait_for_for_tests(() => f.writes.length > writes_before.length || refs.every(id => f.job(id)?.status === "cancelled"));
      assert.deepEqual({ writes: f.writes, saved_before_restart, jobs: refs.map(id => f.job(id)?.status) },
        { writes: writes_before, saved_before_restart: 1, jobs: refs.map(() => "cancelled") });
      for (const id of refs) {
        assert.match(String(f.item(id)?.execution_json), status === "filled" ? /target_already_terminal/u : /target_already_triggered/u);
        assert.deepEqual({ ...f.cancel_evidence_for_tests(id) }, { oid: String(child_oid), native_status: status, is_trigger: 0,
          order_type: "Stop Limit", filled_quantity: status === "filled" ? "1" : "0", remaining_quantity: status === "filled" ? "0" : "1" });
      }
      assert.equal((await f.approve(stale)).reason, "binding_or_basis_changed");
      assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
      assert.deepEqual(f.review_reasons_for_tests(), scenario === "newer CLOID open" ? ["conflict"] : []);
      assert.equal(f.order(child_oid)?.status, "open");
      assert.equal(f.nonce(), nonce);
      assert.equal(f.attempts().length, writes_before.length);
      assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
      await f.stop(restarted);
    });
  }
}

test("Testnet v13 verifies every converted limit field before blocking an old approval", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const open = f.order(child_oid);
  const proposal = await f.propose(f.cancel_intent(child_oid));
  const ref = z.uuid().parse(proposal.approve.args.item_refs[0]);
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  const conversion = { status: "open", time_offset: 1, remaining: "0.75" } as const;
  for (const fields of [{ oid: child_oid + 1 }, { cloid: `0x${"0".repeat(32)}` }, { orderType: undefined },
    { orderType: "Take Profit Limit" }, { isTrigger: true }, { triggerPx: "1" }, { triggerCondition: "N/A" }, { tif: "Ioc" },
    { reduceOnly: false }, { isPositionTpsl: true }, { children: [{}] }, { limitPx: "38" }, { origSz: "2" }, { side: "B" }]) {
    f.activate_before_cancel_for_tests(child_oid, { ...conversion, shape: fields });
    assert.equal(f.run_cancel_preflight_for_tests(ref, { observed_at: Date.now(), target_oid: child_oid }), undefined, JSON.stringify(fields));
  }
  f.activate_before_cancel_for_tests(child_oid, { ...conversion, time_offset: -1 });
  assert.equal(f.run_cancel_preflight_for_tests(ref, { observed_at: Date.now(), target_oid: child_oid }), undefined);
  f.activate_before_cancel_for_tests(child_oid, conversion);
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.job(ref)?.status === "cancelled");
  assert.deepEqual({ ...f.cancel_evidence_for_tests(ref) }, { oid: String(child_oid), native_status: "open", is_trigger: 0,
    order_type: "Stop Limit", filled_quantity: "0.25", remaining_quantity: "0.75" });
  const result = JSON.parse(z.string().parse(f.item(ref)?.execution_json));
  assert.equal(result.target_status, "unknown");
  assert.deepEqual(f.order(child_oid), open);
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
  assert.equal(f.writes.length, 1);
});

for (const conflicting_time of [false, true]) {
  test(`Testnet ${conflicting_time ? "holds a conflicting activation timestamp" : "offers a fresh view for a reconciled converted open"}`,
    { timeout: 20_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
    const child_oid = oid + 2;
    f.end_parent_for_tests("filled");
    await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
    const proposal = await f.propose(f.cancel_intent(child_oid));
    const ref = z.uuid().parse(proposal.approve.args.item_refs[0]);
    const nonce = f.nonce();
    f.hold_cancel_for_tests();
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.preflights === 1);
    f.reconcile_trigger_for_tests(child_oid, { time_offset: 1 });
    f.set_cancel_unknown();
    f.release_cancel_for_tests();
    await wait_for_for_tests(() => f.job(ref)?.status === "cancelled" && f.order(child_oid)?.status === "unknown");
    const activated_at = z.int().parse(f.order(child_oid)?.exchange_updated_at);
    f.reconcile_trigger_for_tests(child_oid, { status: "open", time_offset: 2, remaining: "0.75",
      shape: { timestamp: activated_at + Number(conflicting_time) } });
    await wait_for_for_tests(() => f.order(child_oid)?.status === "partially_filled" || f.review_reasons_for_tests().includes("conflict"));
    assert.deepEqual(f.review_reasons_for_tests(), conflicting_time ? ["conflict"] : []);
    assert.equal(f.order(child_oid)?.status, conflicting_time ? "unknown" : "partially_filled");
    assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 0);
    assert.equal(f.cancel_evidence_for_tests(ref, "rest_order_status")?.native_status, "triggered");
    const next = await f.post_order(f.cancel_intent(child_oid));
    if (conflicting_time) assert.equal(next.reason, "invalid_order_basis");
    else assert.match(publication.parse(next).text, /已触发.*余量/u);
    assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
    assert.equal(f.writes.length, 1);
    assert.equal(f.nonce(), nonce);
  });
}

for (const revoke_read of [false, true]) {
  test(`Testnet v13 handles a pending OID trigger after ${revoke_read ? "read revocation" : "approval withdrawal"}`,
    { timeout: 20_000 }, async t => {
      const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
      const child_oid = oid + 2;
      f.end_parent_for_tests("filled");
      await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
      const first = await f.propose(f.cancel_intent(child_oid));
      const second = await f.propose(f.cancel_intent(child_oid));
      const first_ref = z.uuid().parse(first.approve.args.item_refs[0]);
      const second_ref = z.uuid().parse(second.approve.args.item_refs[0]);
      const nonce = f.nonce();
      f.hold_cancel_for_tests();
      assert.equal((await f.approve(first)).state, "approved");
      await wait_for_for_tests(() => f.preflights === 1);
      assert.equal((await f.approve(second)).state, "approved");
      assert.equal((await f.reject_for_tests(first)).state, "rejected");
      if (revoke_read) assert.equal((await f.revoke_read_for_tests()).revision, 2);
      const withdrawn = f.item(first_ref);
      f.activate_before_cancel_for_tests(child_oid, { original: true, time_offset: 1 });
      if (revoke_read) assert.equal(f.run_cancel_preflight_for_tests(first_ref, { observed_at: Date.now(), target_oid: child_oid }), undefined);
      f.hide_oid_after_trigger_for_tests();
      f.release_cancel_for_tests();
      await wait_for_for_tests(() => revoke_read ? f.preflight_replies === 1
        : f.did_delay(second_ref) || f.job(second_ref)?.status === "cancelled");
      const saved_before_restart = f.evidence_count_for_tests("cancel_preflight_status");
      await f.stop();

      f.return_armed_cancel_status_for_tests();
      f.set_cancel_unknown(false);
      const restarted = await f.start();
      if (!revoke_read) await wait_for_for_tests(() => f.writes.length > 1 || f.job(second_ref)?.status === "cancelled");
      else assert.equal(f.get_next_for_tests(Date.now() + 3000), undefined);
      assert.deepEqual(f.item(first_ref), withdrawn);
      assert.equal(f.job(first_ref)?.status, "cancelled");
      assert.deepEqual({ saved_before_restart, writes: f.writes.length, second: f.job(second_ref)?.status },
        { saved_before_restart: revoke_read ? 0 : 1, writes: 1, second: revoke_read ? "queued" : "cancelled" });
      if (!revoke_read) assert.match(String(f.item(second_ref)?.execution_json), /target_already_triggered/u);
      assert.equal(f.nonce(), nonce);
      assert.equal(f.attempts().length, 1);
      await f.stop(restarted);
    });
}

for (const { status, withdraw } of [
  { status: "canceled", withdraw: true }, { status: "marginCanceled", withdraw: true },
  { status: "canceled", withdraw: false }, { status: "marginCanceled", withdraw: false },
] as const) {
  test(`Testnet v14 retains converted ${status} across restart with ${withdraw ? "withdrawn" : "single"} approval`,
    { timeout: 20_000 }, async t => {
      const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
      const child_oid = oid + 2;
      f.end_parent_for_tests("filled");
      await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
      const open = f.order(child_oid);
      const nonce = f.nonce();
      const first = await f.propose(f.cancel_intent(child_oid));
      const second = withdraw ? await f.propose(f.cancel_intent(child_oid)) : first;
      const [first_ref] = z.tuple([z.uuid()]).parse(first.approve.args.item_refs);
      const [second_ref] = z.tuple([z.uuid()]).parse(second.approve.args.item_refs);
      f.hold_cancel_for_tests();
      assert.equal((await f.approve(first)).state, "approved");
      await wait_for_for_tests(() => f.preflights === 1);
      if (withdraw) {
        assert.equal((await f.approve(second)).state, "approved");
        assert.equal((await f.reject_for_tests(first)).state, "rejected");
      }
      const original_item = f.item(first_ref);
      f.hide_stop_for_tests();
      f.hide_oid_after_trigger_for_tests();
      f.activate_before_cancel_for_tests(child_oid, { status, time_offset: 1, remaining: "0.75" });
      f.release_cancel_for_tests();
      await wait_for_for_tests(() => f.did_delay(second_ref) || f.job(second_ref)?.status === "cancelled");
      const saved = f.evidence_count_for_tests("cancel_preflight_status");
      await f.stop();

      f.return_armed_cancel_status_for_tests();
      f.set_cancel_unknown(false);
      const restarted = await f.start();
      await wait_for_for_tests(() => f.writes.length > 1 || f.job(second_ref)?.status === "cancelled");
      assert.deepEqual({ saved, writes: f.writes.slice(1), job: f.job(second_ref)?.status }, { saved: 1, writes: [], job: "cancelled" });
      if (withdraw) assert.deepEqual(f.item(first_ref), original_item);
      assert.match(String(f.item(second_ref)?.execution_json), /target_already_terminal/u);
      assert.deepEqual({ ...f.cancel_evidence_for_tests(second_ref) }, { oid: String(child_oid), native_status: status,
        is_trigger: 0, order_type: "Stop Limit", filled_quantity: null, remaining_quantity: "0.75" });
      assert.equal(f.nonce(), nonce);
      assert.equal(f.attempts().length, 1);
      assert.deepEqual(f.order(child_oid), open);
      assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
      assert.equal(f.anomaly_keys_for_tests().length, status === "marginCanceled" ? 1 : 0);
      await f.stop(restarted);
    });
}

for (const { status, conflicting_time } of [
  { status: "canceled", conflicting_time: false },
  { status: "marginCanceled", conflicting_time: false },
  { status: "perpMarginRejected", conflicting_time: false },
  { status: "marginCanceled", conflicting_time: true },
] as const) {
  test(`Testnet v15 commits OID ${status} then reads the same CLOID terminal with ${conflicting_time ? "contradictory" : "matching"} chronology`,
    { timeout: 20_000 }, async t => {
      const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
      const child_oid = oid + 2;
      f.end_parent_for_tests("filled");
      await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
      if (conflicting_time) {
        const at = Number(f.order(child_oid)?.exchange_updated_at);
        f.reconcile_open_child_for_tests(child_oid, 2);
        await wait_for_for_tests(() => f.order(child_oid)?.exchange_updated_at === at + 2);
      }
      const armed = f.order(child_oid);
      const proposal = await f.propose(f.cancel_intent(child_oid));
      const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
      const nonce = f.nonce();
      const terminal = { status, time_offset: 1, remaining: "0.75" };
      f.hide_stop_for_tests();
      f.activate_before_cancel_for_tests(child_oid, terminal);
      assert.equal((await f.approve(proposal)).state, "approved");
      await wait_for_for_tests(() => f.job(ref)?.status === "cancelled");
      assert.deepEqual({ ...f.cancel_evidence_for_tests(ref) }, { oid: String(child_oid), native_status: status,
        is_trigger: 0, order_type: "Stop Limit", filled_quantity: null, remaining_quantity: "0.75" });
      assert.deepEqual(f.order(child_oid), armed);
      const keys = f.anomaly_keys_for_tests();
      f.reconcile_trigger_for_tests(child_oid, terminal);
      f.reveal_stop_for_tests();
      const expected = status === "perpMarginRejected" ? "rejected" : "cancelled";
      await wait_for_for_tests(() => f.order(child_oid)?.status === expected || f.review_reasons_for_tests().includes("conflict"));
      assert.deepEqual({ review: f.review_reasons_for_tests(), status: f.order(child_oid)?.status, anomalies: keys.length }, {
        review: conflicting_time ? ["conflict"] : [], status: conflicting_time ? "open" : expected,
        anomalies: status === "marginCanceled" && !conflicting_time ? 1 : 0,
      });
      assert.deepEqual(f.anomaly_keys_for_tests(), keys);
      assert.equal(f.order(child_oid)?.filled_quantity, "0");
      assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
      assert.equal(f.writes.length, 1);
      assert.equal(f.nonce(), nonce);
    });
}

for (const { status, remaining, order_type, reason } of [
  { status: "open", remaining: "0.6", order_type: "Stop Limit", reason: "cancel_basis_changed" },
  { status: "open", remaining: "0.6", order_type: null, reason: "cancel_basis_changed" },
  { status: "filled", remaining: "0", order_type: "Stop Limit", reason: "target_already_terminal" },
] as const) {
  test(`Testnet v16 keeps native child ${status} (${order_type ?? "missing type"}) across rollback and restart`, { timeout: 20_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
    const child_oid = oid + 2;
    f.end_parent_for_tests("filled");
    await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
    const original = f.order(child_oid);
    const first = await f.propose(f.cancel_intent(child_oid));
    const second = await f.propose(f.cancel_intent(child_oid));
    const [first_ref] = z.tuple([z.uuid()]).parse(first.approve.args.item_refs);
    const [second_ref] = z.tuple([z.uuid()]).parse(second.approve.args.item_refs);
    const nonce = f.nonce();
    f.hold_cancel_for_tests();
    assert.equal((await f.approve(first)).state, "approved");
    await wait_for_for_tests(() => f.preflights === 1);
    assert.equal((await f.approve(second)).state, "approved");
    assert.equal((await f.reject_for_tests(first)).state, "rejected");
    const withdrawn = f.item(first_ref);
    f.hide_stop_for_tests();
    f.hide_oid_after_trigger_for_tests();
    f.activate_before_cancel_for_tests(child_oid, { original: true, status, time_offset: 1, remaining, order_type });
    f.release_cancel_for_tests();
    await wait_for_for_tests(() => f.did_delay(second_ref) || f.job(second_ref)?.status === "cancelled");
    const saved = f.evidence_count_for_tests("cancel_preflight_status");
    await f.stop();
    f.return_armed_cancel_status_for_tests();
    f.set_cancel_unknown(false);
    const restarted = await f.start();
    await wait_for_for_tests(() => f.writes.length > 1 || f.job(second_ref)?.status === "cancelled");
    assert.deepEqual({ saved, writes: f.writes.slice(1), job: f.job(second_ref)?.status }, { saved: 1, writes: [], job: "cancelled" });
    assert.deepEqual(f.item(first_ref), withdrawn);
    assert.equal(JSON.parse(z.string().parse(f.item(second_ref)?.execution_json)).reason, reason);
    assert.deepEqual({ ...f.cancel_evidence_for_tests(second_ref) }, { oid: String(child_oid), native_status: status,
      is_trigger: 1, order_type, filled_quantity: status === "filled" ? "1" : "0.4", remaining_quantity: remaining });
    assert.deepEqual(f.order(child_oid), original);
    assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
    assert.equal(f.nonce(), nonce);
    assert.equal(f.attempts().length, 1);
    assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
    await f.stop(restarted);
  });
}

test("Testnet v16 settles a queued approval once the group confirms a native filled child", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const proposal = await f.propose(f.cancel_intent(child_oid));
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  const nonce = f.nonce();
  f.set_cancel_unknown();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.did_delay(ref));
  f.reconcile_trigger_for_tests(child_oid, { original: true, status: "filled", time_offset: 1 });
  await wait_for_for_tests(() => f.order(child_oid)?.status === "filled");
  assert.deepEqual({ job: f.job(ref)?.status, quantity: f.order(child_oid)?.filled_quantity }, { job: "cancelled", quantity: "1" });
  assert.equal(JSON.parse(z.string().parse(f.item(ref)?.execution_json)).reason, "target_already_terminal");
  assert.equal(f.cancel_evidence_for_tests(ref, "rest_order_status")?.native_status, "filled");
  assert.equal(f.writes.length, 1);
  assert.equal(f.nonce(), nonce);
});

for (const scenario of ["restart and reapproval", "group shortfall", "another order pending"]) {
  test(`Testnet v14 keeps the withdrawn parent quantity for ${scenario}`,
    { timeout: 20_000 }, async t => {
      const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6", max_total_usdc: "300" });
      const shortfall = scenario === "group shortfall";
      const other_pending = scenario === "another order pending";
      if (other_pending) {
        f.lose_place_reply_for_tests();
        assert.equal((await f.approve(await f.place())).state, "approved");
        await wait_for_for_tests(() => f.attempts()[1]?.status === "response_lost");
      }
      const writes_before = f.writes.length;
      const first = await f.cancel();
      const second = await f.cancel();
      const [first_ref] = z.tuple([z.uuid()]).parse(first.approve.args.item_refs);
      const [second_ref] = z.tuple([z.uuid()]).parse(second.approve.args.item_refs);
      const nonce = f.nonce();
      f.hold_cancel_for_tests();
      assert.equal((await f.approve(first)).state, "approved");
      await wait_for_for_tests(() => f.preflights === 1);
      assert.equal((await f.approve(second)).state, "approved");
      assert.equal((await f.reject_for_tests(first)).state, "rejected");
      const withdrawn = f.item(first_ref);
      f.hide_parent_for_tests();
      f.hide_oid_after_trigger_for_tests();
      f.activate_before_cancel_for_tests(oid, { original: true, status: "open", time_offset: 1, remaining: "0.5" });
      f.release_cancel_for_tests();
      await wait_for_for_tests(() => f.did_delay(second_ref) || f.job(second_ref)?.status === "cancelled");
      const saved = f.evidence_count_for_tests("cancel_preflight_status");
      if (other_pending) assert.equal(f.attempts()[1]?.status, "response_lost");
      await f.stop();
      f.return_armed_cancel_status_for_tests();
      const shortfalls = () => f.notices().filter(notice => notice.kind === "protection_failed");
      if (shortfall) {
        f.hide_parent_for_tests(false);
        f.end_parent_for_tests();
        f.cancel_child_for_tests(oid + 1);
        f.cancel_child_for_tests(oid + 2);
      } else f.set_cancel_unknown(false);
      const restarted = await f.start();
      if (shortfall) {
        await wait_for_for_tests(() => f.order(oid + 2)?.status === "cancelled" && f.verified_fills_for_tests().length === 1);
        assert.deepEqual({ notices: shortfalls().map(notice => notice.text), saved }, { notices: [], saved: 1 });
        f.reveal_parent_fill_for_tests("0.1");
        await wait_for_for_tests(() => shortfalls().length === 1);
        assert.match(String(shortfalls()[0]?.text), /保护不足.*0\.5/u);
      } else {
        if (other_pending) {
          f.reject_lost_place_for_tests();
          await wait_for_for_tests(() => f.attempts()[1]?.reconciliation_outcome === "failed");
        }
        await wait_for_for_tests(() => f.writes.length > writes_before || f.job(second_ref)?.status === "cancelled");
        assert.deepEqual({ saved, writes: f.writes.slice(writes_before), job: f.job(second_ref)?.status },
          { saved: 1, writes: [], job: "cancelled" });
        assert.match(String(f.item(second_ref)?.execution_json), /cancel_basis_changed/u);
        assert.equal(f.cancel_evidence_for_tests(second_ref)?.filled_quantity, "0.5");
        assert.equal(f.order()?.filled_quantity, "0.4");
        assert.equal((await f.post_order(f.cancel_intent())).reason, "invalid_order_basis");
      }
      assert.deepEqual(f.item(first_ref), withdrawn);
      assert.equal(f.nonce(), nonce);
      assert.equal(f.attempts().length, writes_before);
      assert.equal(f.writes.length, writes_before);
      if (!shortfall) {
        f.set_reconciled_remaining("0.5", 1);
        f.hide_parent_for_tests(false);
        await wait_for_for_tests(() => f.order()?.filled_quantity === "0.5");
        const fresh = await f.cancel();
        assert.match(fresh.text, /累计成交 0\.5/u);
        f.set_cancel_remaining("0.5", 1);
        assert.equal((await f.approve(fresh)).state, "approved");
        await wait_for_for_tests(() => f.writes.length === writes_before + 1);
        assert.deepEqual(f.writes.slice(writes_before), [{ type: "cancel", cancels: [{ a: 0, o: oid }] }]);
      }
      await f.stop(restarted);
    });
}

test("Testnet v14 verifies every adapter terminal in a converted leg against newer original open", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const at = Number(f.order(child_oid)?.exchange_updated_at);
  f.reconcile_open_child_for_tests(child_oid, 2);
  await wait_for_for_tests(() => f.order(child_oid)?.exchange_updated_at === at + 2);
  const original = f.order(child_oid);
  const proposal = await f.propose(f.cancel_intent(child_oid));
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  const nonce = f.nonce();
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  for (const status of native_order_status.options) {
    if (status === "open" || status === "triggered") continue;
    const evidence = { status, time_offset: 1, remaining: status === "filled" ? "0" : "0.75" };
    f.activate_before_cancel_for_tests(child_oid, { ...evidence, cloid: `0x${"0".repeat(32)}` });
    assert.equal(f.run_cancel_preflight_for_tests(ref, { target_oid: child_oid, observed_at: Date.now() }), undefined, status);
    f.activate_before_cancel_for_tests(child_oid, evidence);
    assert.deepEqual(f.run_cancel_preflight_for_tests(ref, { target_oid: child_oid, observed_at: Date.now() }), { kind: "settled" }, status);
  }
  f.activate_before_cancel_for_tests(child_oid, { status: "scheduledCancel", time_offset: 1, remaining: "0.75" });
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.job(ref)?.status === "cancelled");
  assert.deepEqual(f.review_reasons_for_tests(), ["conflict"]);
  assert.equal(f.cancel_evidence_for_tests(ref)?.native_status, "scheduledCancel");
  assert.equal(f.cancel_evidence_for_tests(ref)?.filled_quantity, null);
  assert.equal(f.cancel_evidence_for_tests(ref)?.remaining_quantity, "0.75");
  assert.match(String(f.item(ref)?.execution_json), /target_already_terminal/u);
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  assert.deepEqual(f.order(child_oid), original);
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.nonce(), nonce);
});

for (const target_oid of [oid, oid + 2]) {
  test(`Testnet v14 discards in-flight ${target_oid === oid ? "parent progress" : "converted terminal"} after read revocation`,
    { timeout: 20_000 }, async t => {
      const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
      if (target_oid !== oid) {
        f.end_parent_for_tests("filled");
        await wait_for_for_tests(() => f.order(target_oid)?.status === "open");
      }
      const first = await f.propose(f.cancel_intent(target_oid));
      const second = await f.propose(f.cancel_intent(target_oid));
      const [first_ref] = z.tuple([z.uuid()]).parse(first.approve.args.item_refs);
      const [second_ref] = z.tuple([z.uuid()]).parse(second.approve.args.item_refs);
      const nonce = f.nonce();
      f.hold_cancel_for_tests();
      assert.equal((await f.approve(first)).state, "approved");
      await wait_for_for_tests(() => f.preflights === 1);
      assert.equal((await f.approve(second)).state, "approved");
      assert.equal((await f.reject_for_tests(first)).state, "rejected");
      const withdrawn = f.item(first_ref);
      assert.equal((await f.revoke_read_for_tests()).revision, 2);
      f.activate_before_cancel_for_tests(target_oid, target_oid === oid ? { original: true, status: "open", time_offset: 1, remaining: "0.5" }
        : { status: "marginCanceled", time_offset: 1, remaining: "0.75" });
      assert.equal(f.run_cancel_preflight_for_tests(first_ref, { target_oid, observed_at: Date.now() }), undefined);
      f.release_cancel_for_tests();
      await wait_for_for_tests(() => f.preflight_replies === 1);
      await f.stop();
      const restarted = await f.start();
      assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 0);
      assert.deepEqual(f.anomaly_keys_for_tests(), []);
      assert.deepEqual(f.item(first_ref), withdrawn);
      assert.equal(f.job(second_ref)?.status, "queued");
      assert.equal(f.get_next_for_tests(Date.now() + 3000), undefined);
      assert.equal(f.writes.length, 1);
      assert.equal(f.attempts().length, 1);
      assert.equal(f.nonce(), nonce);
      await f.stop(restarted);
    });
}

test("Testnet v14 reports an independently reconciled margin cancellation with the original group key", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const proposal = await f.propose(f.cancel_intent(child_oid));
  const order_ref = z.uuid().parse(f.order(child_oid)?.id);
  const parent_attempt = z.uuid().parse(f.attempts()[0]?.id);
  f.hide_stop_for_tests();
  f.lose_cancel_reply_for_tests("before_apply");
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.attempts()[1]?.status === "response_lost");
  const cancel_attempt = z.uuid().parse(f.attempts()[1]?.id);
  const nonce = f.nonce();
  await f.stop();

  f.cancel_child_for_tests(child_oid, "marginCanceled");
  f.reconcile_at_for_tests(Date.now(), "1", cancel_attempt);
  assert.equal(f.attempts()[1]?.reconciliation_outcome, "failed");
  assert.equal(f.evidence_count_for_tests("cancel_target_status"), 1);
  assert.equal(f.order(child_oid)?.status, "open");
  const key = `testnet:notice:${f.account_ref}:${parent_attempt}:account_anomaly:${order_ref}`;
  assert.deepEqual(f.anomaly_keys_for_tests(), [key]);
  const restarted = await f.start();
  assert.deepEqual(f.anomaly_keys_for_tests(), [key]);
  f.reveal_stop_for_tests();
  await wait_for_for_tests(() => f.order(child_oid)?.status === "cancelled");
  assert.deepEqual(f.anomaly_keys_for_tests(), [key]);
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: child_oid }] }]);
  assert.equal(f.nonce(), nonce);
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
  await f.stop(restarted);
});

test("Testnet v13 retains a preflight margin cancellation while the group cannot find the leg", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const first = await f.propose(f.cancel_intent(child_oid));
  const second = await f.propose(f.cancel_intent(child_oid));
  const first_ref = z.uuid().parse(first.approve.args.item_refs[0]);
  const second_ref = z.uuid().parse(second.approve.args.item_refs[0]);
  const nonce = f.nonce();
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(first)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  assert.equal((await f.approve(second)).state, "approved");
  f.hide_stop_for_tests();
  f.activate_before_cancel_for_tests(child_oid, { original: true, status: "marginCanceled", time_offset: 1 });
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.job(first_ref)?.status === "cancelled");
  await wait_for_for_tests(() => f.did_delay(second_ref) || f.job(second_ref)?.status === "cancelled");
  const before = f.notices().filter(notice => notice.kind === "account_anomaly");
  await f.stop();

  f.return_armed_cancel_status_for_tests();
  const restarted = await f.start();
  assert.deepEqual({ notices: before.map(notice => notice.kind), second: f.job(second_ref)?.status },
    { notices: ["account_anomaly"], second: "cancelled" });
  assert.deepEqual(f.item(second_ref), f.item(first_ref));
  assert.match(String(f.item(second_ref)?.execution_json), /target_already_terminal/u);
  assert.equal(f.cancel_evidence_for_tests(second_ref)?.filled_quantity, null);
  assert.equal(f.order(child_oid)?.status, "open");
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  f.reconcile_trigger_for_tests(child_oid, { original: true, status: "marginCanceled", time_offset: 1 });
  f.reveal_stop_for_tests();
  await wait_for_for_tests(() => f.order(child_oid)?.status === "cancelled");
  assert.deepEqual(f.notices().filter(notice => notice.kind === "account_anomaly"), before);
  assert.equal(f.nonce(), nonce);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.writes.length, 1);
  await f.stop(restarted);
});

test("Testnet v13 records a preflight conflict after an earlier insufficient review without a second notice", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const at = Number(f.order(child_oid)?.exchange_updated_at);
  f.reconcile_open_child_for_tests(child_oid, 2);
  await wait_for_for_tests(() => f.order(child_oid)?.exchange_updated_at === at + 2);
  f.restore_insufficient_review_for_tests();
  const proposal = await f.propose(f.cancel_intent(child_oid));
  const item_ref = z.uuid().parse(proposal.approve.args.item_refs[0]);
  f.activate_before_cancel_for_tests(child_oid, { original: true, time_offset: 1 });
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.job(item_ref)?.status === "cancelled");
  assert.deepEqual(f.review_reasons_for_tests(), ["insufficient_evidence", "conflict"]);
  await f.stop();
  const restarted = await f.start();
  const place = await f.place();
  assert.equal((await f.approve(place)).state, "approved");
  const place_ref = z.uuid().parse(place.approve.args.item_refs[0]);
  await wait_for_for_tests(() => f.did_delay(place_ref) || f.writes.length > 1);
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.deepEqual(f.review_reasons_for_tests(), ["insufficient_evidence", "conflict"]);
  assert.equal(f.notices().filter(notice => notice.kind === "manual_review").length, 1);
  await f.stop(restarted);
});

test("Testnet retires approvals from legacy trigger history with a newer open projection across rollback and restart", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
  const first = await f.propose(f.cancel_intent(child_oid));
  const second = await f.propose(f.cancel_intent(child_oid));
  const stale = await f.propose(f.cancel_intent(child_oid));
  const [first_ref] = z.tuple([z.uuid()]).parse(first.approve.args.item_refs);
  const [second_ref] = z.tuple([z.uuid()]).parse(second.approve.args.item_refs);
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(first)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  assert.equal((await f.approve(second)).state, "approved");
  await f.stop();
  f.release_cancel_for_tests();
  const nonce = f.nonce();
  const rollback_at = Date.now();
  const trigger_ref = f.restore_legacy_trigger_history_for_tests(child_oid, rollback_at + 1);
  const open = f.order(child_oid);
  assert.equal(open?.status, "open");
  assert.notEqual(open?.last_observation_id, trigger_ref);
  f.delay_cancel_at_for_tests(first_ref, rollback_at);
  assert.equal(f.job(first_ref)?.status, "cancelled");
  assert.equal(f.job(second_ref)?.status, "cancelled");

  const count = f.evidence_count_for_tests("rest_order_status");
  const revision = Number(f.attempts()[0]?.revision);
  f.reconcile_trigger_for_tests(child_oid, { original: true, time_offset: 1 });
  const restarted = await f.start();
  await wait_for_for_tests(() => f.job(second_ref)?.status === "cancelled" && Number(f.attempts()[0]?.revision) > revision);
  assert.equal(f.evidence_count_for_tests("rest_order_status"), count);
  assert.deepEqual(f.order(child_oid), open);
  assert.deepEqual(f.item(second_ref), f.item(first_ref));
  assert.match(String(f.item(second_ref)?.execution_json), /target_already_triggered/u);
  assert.equal(JSON.parse(z.string().parse(f.item(second_ref)?.execution_json)).observation_ref, trigger_ref);
  assert.equal((await f.approve(stale)).reason, "binding_or_basis_changed");
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  assert.equal(f.preflights, 1);
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.nonce(), nonce);
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.order_id), [f.order()?.id]);
  await f.stop(restarted);
});

for (const order_type of ["Stop Limit", null]) {
  test(`Testnet keeps an original trigger with ${order_type ?? "missing type"} across a group timeout and restart`, { timeout: 20_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
    const child_oid = oid + 2;
    f.end_parent_for_tests("filled");
    await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
    const proposal = await f.propose(f.cancel_intent(child_oid));
    const stale = await f.propose(f.cancel_intent(child_oid));
    const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
    const nonce = f.nonce();
    const input_id = randomUUID();
    const remaining = order_type === null ? "0" : "1";
    f.activate_before_cancel_for_tests(child_oid, { original: true, order_type, time_offset: 1, remaining });
    const decision = await f.approve(proposal, input_id);
    assert.equal(decision.state, "approved");
    await wait_for_for_tests(() => f.did_delay(ref) || f.job(ref)?.status === "cancelled");
    assert.equal(f.writes.length, 1);
    const preflights = f.preflights;
    await f.stop();

    f.return_armed_cancel_status_for_tests();
    f.time_out_child_status_for_tests(child_oid);
    const restarted = await f.start();
    await wait_for_for_tests(() => f.group_timeouts === 1, 9000);
    await wait_for_for_tests(() => f.job(ref)?.status === "cancelled" || f.writes.length > 1);
    assert.equal(f.writes.length, 1);
    assert.equal(f.preflights, preflights);
    assert.deepEqual({ ...f.cancel_evidence_for_tests(ref) }, { oid: String(child_oid), native_status: "triggered",
      is_trigger: 1, order_type, filled_quantity: null, remaining_quantity: remaining });
    assert.match(String(f.item(ref)?.execution_json), /target_already_triggered/u);
    assert.equal(f.order(child_oid)?.status, "open");
    assert.equal(f.order(child_oid)?.filled_quantity, "0");
    assert.equal(f.attempts().length, 1);
    assert.equal(f.nonce(), nonce);
    const decisions = f.count_decisions_for_tests();
    assert.deepEqual(await f.approve(proposal, input_id), decision);
    assert.equal(f.count_decisions_for_tests(), decisions);
    assert.equal((await f.approve(stale)).reason, "binding_or_basis_changed");
    assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
    assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 1);
    await f.stop(restarted);
  });
}

for (const update of [{ price: "38" }, { time_offset: -1 }, { order_type: null },
  { original: true, order_type: "Take Profit Limit" }, { original: true, order_type: "Limit" },
  { original: true, cloid: `0x${"0".repeat(32)}` }, { original: true, remaining: "2" }]) {
  test(`Testnet rejects invalid preflight conversion evidence ${JSON.stringify(update)}`, { timeout: 15_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
    const child_oid = oid + 2;
    f.end_parent_for_tests("filled");
    await wait_for_for_tests(() => f.order(child_oid)?.status === "open");
    const proposal = await f.propose(f.cancel_intent(child_oid));
    const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
    f.activate_before_cancel_for_tests(child_oid, update);
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.did_delay(ref) || f.job(ref)?.status === "cancelled" || f.writes.length > 1);
    assert.equal(f.writes.length, 1);
    assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 0);
    f.return_armed_cancel_status_for_tests();
    await wait_for_for_tests(() => f.writes.length === 2);
    assert.deepEqual(f.writes[1], { type: "cancel", cancels: [{ a: 0, o: child_oid }] });
  });
}

test("Testnet protected leg separately cancels after parent termination and only reconciles a lost reply across restart", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  f.end_parent_for_tests();
  await wait_for_for_tests(() => f.order(oid + 1)?.parent_order_id === f.order()?.id && f.order(oid + 2)?.status === "open");
  await assert.rejects(() => f.propose(f.cancel_intent(oid + 1), f.cancel_intent(oid + 2)), z.ZodError);
  const proposal = await f.propose(f.cancel_intent(oid + 1));
  assert.match(proposal.text, /撤销单个保护子单/u);
  f.lose_cancel_reply_for_tests();
  const input_id = randomUUID();
  const decision = await f.approve(proposal, input_id);
  assert.equal(decision.state, "approved");
  await wait_for_for_tests(() => f.attempts()[1]?.status === "response_lost");
  const nonce = f.nonce();
  await f.stop();
  f.restore_legacy_view_for_tests(proposal, "protection");
  const restarted = await f.start();
  await wait_for_for_tests(() => f.evidence_count_for_tests("cancel_target_status") === 1 && f.order(oid + 1)?.status === "cancelled");
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  assert.equal(f.job(ref)?.status, "succeeded");
  assert.equal(f.nonce(), nonce);
  assert.deepEqual(await f.approve(proposal, input_id), decision);
  assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: oid + 1 }] }]);
  assert.equal(f.attempts()[1]?.status, "response_lost");
  assert.equal(f.order(oid + 2)?.status, "open");
  assert.equal(f.order()?.filled_quantity, "0.4");
  assert.deepEqual(f.verified_fills_for_tests().map(row => [row.order_id, row.quantity]), [[f.order()?.id, "0.4"]]);
  await f.stop(restarted);
});

for (const remaining of ["1", "0.75"]) {
  test(`Testnet separately approves an activated child cancel with ${remaining} remaining`, { timeout: 20_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { first_protections: group });
    const child_oid = oid + 2;
    f.end_parent_for_tests("filled");
    await wait_for_for_tests(() => f.order(child_oid)?.parent_order_id === f.order()?.id && f.order(child_oid)?.status === "open");
    const old = await f.propose(f.cancel_intent(child_oid));
    const stale = await f.propose(f.cancel_intent(child_oid));
    const [old_ref] = z.tuple([z.uuid()]).parse(old.approve.args.item_refs);
    const activation = { status: "open", remaining, time_offset: 2 } as const;
    const nonce = f.nonce();
    f.activate_before_cancel_for_tests(child_oid, activation);
    const input_id = randomUUID();
    const old_decision = await f.approve(old, input_id);
    assert.equal(old_decision.state, "approved");
    await wait_for_for_tests(() => f.job(old_ref)?.status === "cancelled");
    assert.match(String(f.item(old_ref)?.execution_json), /target_already_triggered/u);
    assert.deepEqual(f.attempts().map(row => row.operation_key), ["place"]);
    assert.equal(f.nonce(), nonce);
    assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");

    const armed_observation = f.order(child_oid)?.last_observation_id;
    f.reconcile_trigger_for_tests(child_oid, activation);
    await wait_for_for_tests(() => f.order(child_oid)?.last_observation_id !== armed_observation);
    const candidate = await f.post_order(f.cancel_intent(child_oid));
    assert.equal(candidate.state, "presented");
    const proposal = publication.parse(candidate);
    assert.match(proposal.text, /已触发.*仅减仓 GTC/u);
    assert.ok(proposal.text.includes(`余量 ${remaining}`));
    assert.match(proposal.text, /失去.*保护/u);
    assert.equal((await f.post_order(f.cancel_intent(child_oid), f.cancel_intent(oid + 1))).reason, "invalid_order_basis");
    assert.equal((await f.approve(stale)).reason, "binding_or_basis_changed");
    assert.deepEqual(await f.approve(old, input_id), old_decision);
    assert.equal(f.writes.length, 1);

    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.attempts()[1]?.status === "succeeded");
    assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: child_oid }] }]);
    const request = testnet_request.parse(JSON.parse(z.string().parse(f.attempts()[1]?.request_json)));
    assert.equal(request.operation_key, "cancel");
    assert.equal(request.target.protection?.version, 2);
    assert.equal(request.target.filled_quantity, remaining === "1" ? "0" : "0.25");
    assert.equal(f.attempts()[1]?.reconciliation_outcome, "succeeded");
    assert.equal(f.order(oid + 1)?.status, "open");
  });
}

async function create_activated_cancel_for_tests(t: TestContext, { parent_fill_quantity, remaining = "1" }:
  { parent_fill_quantity?: string; remaining?: string } = {}) {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, parent_fill_quantity });
  const child_oid = oid + 2;
  f.end_parent_for_tests("filled");
  await wait_for_for_tests(() => f.order(child_oid)?.parent_order_id === f.order()?.id && f.order(child_oid)?.status === "open");
  const armed_at = z.int().parse(f.order(child_oid)?.exchange_updated_at);
  const activation = { status: "open", time_offset: 2, activation_offset: 1, remaining } as const;
  f.reconcile_trigger_for_tests(child_oid, activation);
  f.activate_before_cancel_for_tests(child_oid, activation);
  await wait_for_for_tests(() => f.order(child_oid)?.exchange_updated_at === armed_at + 2);
  const proposal = await f.propose(f.cancel_intent(child_oid));
  const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
  return { f, proposal, ref, child_oid, activation };
}

for (const remaining of ["1", "0.75"]) {
  test(`Testnet requires another activated cancel approval after a newer ${remaining} remainder`, { timeout: 20_000 }, async t => {
    const { f, proposal, ref, child_oid, activation } = await create_activated_cancel_for_tests(t);
    const nonce = f.nonce();
    const changed = { ...activation, time_offset: 3, remaining };
    f.activate_before_cancel_for_tests(child_oid, changed);
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.job(ref)?.status === "cancelled");
    assert.match(String(f.item(ref)?.execution_json), /cancel_basis_changed/u);
    assert.match(String(f.item(ref)?.execution_json), /"requires_confirmation":true/u);
    assert.equal(f.writes.length, 1);
    assert.equal(f.nonce(), nonce);
    assert.equal(f.attempts().length, 1);
    assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");

    const at = z.int().parse(f.order(child_oid)?.exchange_updated_at);
    f.reconcile_trigger_for_tests(child_oid, changed);
    await wait_for_for_tests(() => f.order(child_oid)?.exchange_updated_at === at + 1);
    const next = await f.propose(f.cancel_intent(child_oid));
    assert.notEqual(next.approve.args.view_ref, proposal.approve.args.view_ref);
    assert.ok(next.text.includes(`余量 ${remaining}`));
    assert.equal((await f.approve(next)).state, "approved");
    await wait_for_for_tests(() => f.attempts()[1]?.reconciliation_outcome === "succeeded");
    assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: child_oid }] }]);
  });
}

test("Testnet requires a verified terminal parent with a fill and refreshes its unchanged activated child", { timeout: 20_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, initial_remaining: "0.6" });
  const child_oid = oid + 2;
  f.observe_active_children_for_tests();
  await wait_for_for_tests(() => f.order(child_oid)?.parent_order_id === f.order()?.id);
  const armed_at = z.int().parse(f.order(child_oid)?.exchange_updated_at);
  f.reconcile_trigger_for_tests(child_oid, { status: "open", time_offset: 2 });
  await wait_for_for_tests(() => f.order(child_oid)?.exchange_updated_at === armed_at + 2);
  assert.equal(f.order()?.status, "partially_filled");
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  const before = f.order(child_oid)?.last_observation_id;
  f.end_parent_for_tests();
  await wait_for_for_tests(() => f.order()?.status === "cancelled" && f.order(child_oid)?.last_observation_id !== before);
  const proposal = await f.propose(f.cancel_intent(child_oid));
  assert.match(proposal.text, /已触发.*余量/u);
  assert.equal(f.writes.length, 1);
});

test("Testnet retains a conflicting activated creation time and holds its approval", { timeout: 20_000 }, async t => {
  const { f, proposal, ref, child_oid, activation } = await create_activated_cancel_for_tests(t);
  const nonce = f.nonce();
  f.activate_before_cancel_for_tests(child_oid, { ...activation, activation_offset: 2 });
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.review_reasons_for_tests().includes("conflict"));
  f.activate_before_cancel_for_tests(child_oid, activation);
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  assert.equal(f.item(ref)?.status, "approved");
  assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 1);
  assert.equal(f.nonce(), nonce);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.writes.length, 1);
});

test("Testnet keeps expired, rolled back and unsupported activated preflight read-only", { timeout: 20_000 }, async t => {
  const { f, proposal, ref, child_oid, activation } = await create_activated_cancel_for_tests(t);
  const nonce = f.nonce();
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.preflights > 0);
  for (const unsupported of [{ order_type: null }, { shape: { tif: "Ioc" } }, { shape: { reduceOnly: false } },
    { shape: { triggerCondition: "N/A" } }, { status: "triggered" }, { time_offset: 1 }, { price: "38" }] as const) {
    f.activate_before_cancel_for_tests(child_oid, { ...activation, ...unsupported });
    assert.equal(f.run_cancel_preflight_for_tests(ref, { observed_at: Date.now(), target_oid: child_oid, persist: true }), undefined);
  }
  f.activate_before_cancel_for_tests(child_oid, activation);
  assert.equal(f.run_cancel_preflight_for_tests(ref, { observed_at: Date.now() - testnet_freshness_ms - 1,
    target_oid: child_oid, persist: true }), undefined);
  f.set_cancel_unknown();
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.did_delay(ref));
  assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 0);
  assert.equal(f.item(ref)?.status, "approved");
  assert.equal(f.nonce(), nonce);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.writes.length, 1);
});

test("Testnet retains an untyped original fill against activated cancel approval on retry", { timeout: 20_000 }, async t => {
  const { f, proposal, ref, child_oid, activation } = await create_activated_cancel_for_tests(t);
  const nonce = f.nonce();
  assert.match(proposal.text, /已触发.*余量/u);
  assert.equal(f.order(child_oid)?.filled_quantity, "0");
  f.delay_placement_reconciliation_for_tests();
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  f.activate_before_cancel_for_tests(child_oid, { original: true, status: "open", remaining: "0.75", time_offset: 3, order_type: null });
  const conflicting = f.run_cancel_preflight_for_tests(ref, { observed_at: Date.now(), target_oid: child_oid, persist: true });
  f.activate_before_cancel_for_tests(child_oid, activation);
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 1);
  assert.deepEqual({ outcome: conflicting?.kind, evidence: f.evidence_count_for_tests("cancel_preflight_status"),
    reviews: f.review_reasons_for_tests(), status: f.item(ref)?.status, attempts: f.attempts().length, writes: f.writes.length, nonce: f.nonce() },
  { outcome: "settled", evidence: 1, reviews: ["conflict"], status: "approved", attempts: 1, writes: 1, nonce });
});

for (const { title, tp_remaining, tp_filled, blocked } of [
  { title: "holds activated SL registration on a sibling preflight quantity conflict", tp_remaining: "0.2", tp_filled: "0.8", blocked: true },
  { title: "registers activated SL at the group quantity limit without double-counting cumulative fills", tp_remaining: "0.25", tp_filled: "0.75", blocked: false },
]) {
  test(`Testnet ${title}`, { timeout: 20_000 }, async t => {
    const { f, proposal, ref, child_oid, activation } = await create_activated_cancel_for_tests(t, { remaining: "0.75" });
    const tp_oid = oid + 1;
    assert.equal(f.order()?.filled_quantity, "1");
    assert.equal(f.order(child_oid)?.filled_quantity, "0.25");
    f.delay_placement_reconciliation_for_tests();
    const tp = await f.propose(f.cancel_intent(tp_oid));
    const [tp_ref] = z.tuple([z.uuid()]).parse(tp.approve.args.item_refs);
    const nonce = f.nonce();
    f.hold_cancel_for_tests();
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.preflights === 1);
    assert.equal((await f.approve(tp)).state, "approved");
    f.activate_before_cancel_for_tests(tp_oid, { ...activation, time_offset: 3, remaining: tp_remaining });
    assert.equal(f.run_cancel_preflight_for_tests(tp_ref, { observed_at: Date.now(), target_oid: tp_oid, persist: true })?.kind, "settled");
    assert.equal(f.cancel_evidence_for_tests(tp_ref)?.filled_quantity, tp_filled);
    assert.equal(f.order(tp_oid)?.filled_quantity, "0");
    assert.deepEqual(f.review_reasons_for_tests(), []);
    f.activate_before_cancel_for_tests(child_oid, activation);
    f.release_cancel_for_tests();
    await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 1);
    if (blocked) {
      assert.deepEqual({ status: f.item(ref)?.status, attempts: f.attempts().length, writes: f.writes.length, nonce: f.nonce() },
        { status: "approved", attempts: 1, writes: 1, nonce });
    } else {
      assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: child_oid }] }]);
      assert.deepEqual(f.attempts().map(row => row.operation_key), ["place", "cancel"]);
    }
  });
}

async function create_margin_cancelled_group_for_tests(t: TestContext) {
  const f = await create_preflight_fixture_for_tests(t, { first_protections: group, update_offset: 100,
    initial_parent_terminal: "marginCanceled", parent_fill_quantity: "0.55", hide_take_profit: true });
  const tp_oid = oid + 1;
  const sl_oid = oid + 2;
  await wait_for_for_tests(() => f.order()?.status === "cancelled" && f.verified_fills_for_tests()[0]?.quantity === "0.55");
  assert.equal(f.order()?.filled_quantity, null);
  const parent_terminal_at = z.int().parse(f.order()?.exchange_updated_at);
  const activation = { status: "open", time_offset: 4, activation_offset: 2, remaining: "0.63" } as const;
  f.reconcile_trigger_for_tests(sl_oid, activation);
  f.activate_before_cancel_for_tests(sl_oid, activation);
  f.reveal_pending_child_fill_for_tests(sl_oid, "0.37", parent_terminal_at + 2);
  await wait_for_for_tests(() => f.order(sl_oid)?.filled_quantity === "0.37");
  assert.equal(f.order(tp_oid), undefined);
  assert.deepEqual(f.verified_fills_for_tests().map(row => row.quantity), ["0.55", "0.37"]);
  return { f, tp_oid, sl_oid, parent_terminal_at, activation };
}

for (const { variant, original, conflicting_fill } of [
  { variant: "filled", original: { status: "filled", remaining: "0", time_offset: 5 }, conflicting_fill: "1" },
  { variant: "open with the approved cumulative fill", original: { status: "open", remaining: "0.63", time_offset: 4 }, conflicting_fill: "0.37" },
  { variant: "older zero-fill open", original: { status: "open", remaining: "1", time_offset: 1 }, conflicting_fill: null },
  { variant: "filled with the wrong CLOID", original: { status: "filled", remaining: "0", time_offset: 5, cloid: `0x${"18".repeat(16)}` },
    conflicting_fill: null },
] as const) {
  test(`Testnet retries an activated SL after untyped original ${variant} in OID preflight`, { timeout: 20_000 }, async t => {
    const { f, tp_oid, sl_oid, parent_terminal_at, activation } = await create_margin_cancelled_group_for_tests(t);
    const proposal = await f.propose(f.cancel_intent(sl_oid));
    const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
    const nonce = f.nonce();
    const activated_observation = f.order(sl_oid)?.last_observation_id;
    f.delay_placement_reconciliation_for_tests();
    f.hold_cancel_for_tests();
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.preflights === 1);
    f.restore_pending_child_fill_for_tests(tp_oid, "0.18", parent_terminal_at + 4, false);
    f.activate_before_cancel_for_tests(sl_oid, { ...original, original: true, order_type: null });
    f.release_cancel_for_tests();
    await wait_for_for_tests(() => f.did_delay(ref));
    assert.equal(f.writes.length, 1);
    assert.equal(f.attempts().length, 1);
    assert.equal(f.nonce(), nonce);
    assert.equal(f.order(sl_oid)?.last_observation_id, activated_observation);
    const first_evidence = f.cancel_conflict_evidence_for_tests();
    const first_retry_at = Number(f.job(ref)?.available_at);

    f.activate_before_cancel_for_tests(sl_oid, activation);
    await wait_for_for_tests(() => Number(f.job(ref)?.available_at) > first_retry_at || f.writes.length > 1);
    if (conflicting_fill === null) {
      assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: sl_oid }] }]);
      assert.deepEqual(f.attempts().map(row => row.operation_key), ["place", "cancel"]);
      assert.equal(f.preflight_replies, 2);
      assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 0);
      assert.deepEqual(f.review_reasons_for_tests(), []);
      return;
    }

    assert.deepEqual({ evidence: first_evidence && { ...first_evidence }, attempts: f.attempts().map(row => row.operation_key),
      writes: f.writes.length, nonce: f.nonce() },
    { evidence: { oid: String(sl_oid), native_status: original.status, filled_quantity: conflicting_fill,
      remaining_quantity: original.remaining, is_trigger: 1, order_type: null }, attempts: ["place"], writes: 1, nonce });
    const retry_at = Number(f.job(ref)?.available_at);
    await f.stop();
    const restarted = await f.start();
    await wait_for_for_tests(() => Number(f.job(ref)?.available_at) > retry_at || f.writes.length > 1);
    await f.stop(restarted);
    assert.deepEqual(f.attempts().map(row => row.operation_key), ["place"]);
    assert.equal(f.nonce(), nonce);
    assert.equal(f.writes.length, 1);
    assert.equal(f.preflight_replies, 1);
    assert.deepEqual(f.cancel_conflict_evidence_for_tests(), first_evidence);
    assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 1);
    assert.deepEqual(f.review_reasons_for_tests(), ["conflict"]);
    assert.equal(f.item(ref)?.status, "approved");
    assert.equal(f.job(ref)?.status, "queued");
    assert.equal(f.pending_fill_count_for_tests(), 1);
    assert.equal(f.order(sl_oid)?.last_observation_id, activated_observation);
    assert.equal(f.order(tp_oid), undefined);
  });
}

for (const path of ["reconciliation", "registration", "registration with legacy progress"] as const) {
  for (const sibling_quantity of ["0.20", "0.18"]) {
    test(`Testnet checks receipt-linked sibling quantity ${sibling_quantity} during ${path}`, { timeout: 20_000 }, async t => {
      const { f, tp_oid, sl_oid, parent_terminal_at } = await create_margin_cancelled_group_for_tests(t);
      const nonce = f.nonce();
      const blocked = sibling_quantity === "0.20";
      if (path === "reconciliation") {
        f.reveal_pending_child_fill_for_tests(tp_oid, sibling_quantity, parent_terminal_at + 4);
        await wait_for_for_tests(() => f.pending_fill_count_for_tests() === 1 || f.review_reasons_for_tests().includes("conflict"));
        assert.deepEqual(f.review_reasons_for_tests(), blocked ? ["conflict"] : []);
        assert.equal(f.evidence_count_for_tests("fill_conflict"), blocked ? 1 : 0);
        assert.equal(f.order(tp_oid), undefined);
        assert.deepEqual(f.verified_fills_for_tests().map(row => row.quantity), ["0.55", "0.37"]);
        return;
      }

      const proposal = await f.propose(f.cancel_intent(sl_oid));
      const [ref] = z.tuple([z.uuid()]).parse(proposal.approve.args.item_refs);
      f.delay_placement_reconciliation_for_tests();
      f.hold_cancel_for_tests();
      assert.equal((await f.approve(proposal)).state, "approved");
      await wait_for_for_tests(() => f.preflights === 1);
      const sibling_fill_at = parent_terminal_at + 4;
      const legacy = path === "registration with legacy progress";
      f.restore_pending_child_fill_for_tests(tp_oid, sibling_quantity, sibling_fill_at, legacy);
      const coverage = f.placement_fill_coverage_for_tests();
      if (legacy) assert.equal(coverage, null);
      else assert.ok(z.int().parse(coverage) >= sibling_fill_at);
      assert.equal(f.pending_fill_count_for_tests(), 1);
      f.release_cancel_for_tests();
      await wait_for_for_tests(() => f.did_delay(ref) || f.writes.length > 1);
      if (blocked) {
        assert.deepEqual({ status: f.item(ref)?.status, attempts: f.attempts().length, writes: f.writes.length, nonce: f.nonce() },
          { status: "approved", attempts: 1, writes: 1, nonce });
        assert.equal(f.pending_fill_count_for_tests(), 1);
        assert.deepEqual(f.review_reasons_for_tests(), []);
      } else {
        assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: sl_oid }] }]);
        assert.deepEqual(f.attempts().map(row => row.operation_key), ["place", "cancel"]);
      }
    });
  }
}

test("Testnet holds activated cancel when an unresolved fill contradicts the approved remainder", { timeout: 20_000 }, async t => {
  const { f, proposal, ref, child_oid } = await create_activated_cancel_for_tests(t, { parent_fill_quantity: "0" });
  const nonce = f.nonce();
  f.hold_cancel_for_tests();
  assert.equal((await f.approve(proposal)).state, "approved");
  await wait_for_for_tests(() => f.preflights === 1);
  f.hide_stop_for_tests();
  f.reveal_pending_child_fill_for_tests(child_oid);
  // Let group reconciliation retain the fill before retrying with a matching OID response.
  f.set_cancel_unknown();
  f.release_cancel_for_tests();
  await wait_for_for_tests(() => Number(f.pending_fill_count_for_tests()) === 1);
  f.set_cancel_unknown(false);
  f.delay_cancel_at_for_tests(ref, Date.now());
  assert.equal(f.get_next_for_tests(Date.now() + 3000)?.kind, "inapplicable");
  assert.equal(f.run_cancel_preflight_for_tests(ref, { observed_at: Date.now(), target_oid: child_oid, persist: true }), undefined);
  assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
  assert.equal(f.nonce(), nonce);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.writes.length, 1);
});

for (const revoke of ["approval", "read"] as const) {
  test(`Testnet sends no activated child cancel after ${revoke} revocation`, { timeout: 20_000 }, async t => {
    const { f, proposal, ref } = await create_activated_cancel_for_tests(t);
    const nonce = f.nonce();
    f.hold_cancel_for_tests();
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.preflights === 1);
    if (revoke === "approval") assert.equal((await f.reject_for_tests(proposal)).state, "rejected");
    else assert.equal((await f.revoke_read_for_tests()).revision, 2);
    f.release_cancel_for_tests();
    await wait_for_for_tests(() => f.preflight_replies === 1 && (revoke === "approval" || f.did_delay(ref)));
    await f.stop();
    assert.equal(f.item(ref)?.status, revoke === "approval" ? "rejected" : "approved");
    assert.equal(f.evidence_count_for_tests("cancel_preflight_status"), 0);
    assert.equal(f.nonce(), nonce);
    assert.equal(f.attempts().length, 1);
    assert.equal(f.writes.length, 1);
  });
}

for (const when of ["before_apply", "after_apply"] as const) {
  test(`Testnet only reconciles an activated cancel lost ${when} across restart`, { timeout: 20_000 }, async t => {
    const { f, proposal, child_oid } = await create_activated_cancel_for_tests(t);
    f.lose_cancel_reply_for_tests(when);
    const id = randomUUID();
    const decision = await f.approve(proposal, id);
    assert.equal(decision.state, "approved");
    const status = when === "after_apply" ? "cancelled" : "open";
    await wait_for_for_tests(() => f.attempts()[1]?.status === "response_lost" && f.order(child_oid)?.status === status
      && f.evidence_count_for_tests("cancel_target_status") === 1);
    const nonce = f.nonce();
    const attempt = f.attempts()[1];
    await f.stop();
    const restarted = await f.start();
    await wait_for_for_tests(() => Number(f.attempts()[1]?.revision) > Number(attempt?.revision));
    assert.deepEqual(await f.approve(proposal, id), decision);
    assert.equal((await f.post_order(f.cancel_intent(child_oid))).reason, "invalid_order_basis");
    assert.equal(f.attempts()[1]?.id, attempt?.id);
    assert.equal(f.attempts()[1]?.status, "response_lost");
    assert.equal(f.attempts().length, 2);
    assert.equal(f.nonce(), nonce);
    assert.deepEqual(f.writes.slice(1), [{ type: "cancel", cancels: [{ a: 0, o: child_oid }] }]);
    await f.stop(restarted);
  });
}

for (const scenario of [{ cap: "149.99", protections: group },
  { cap: "300", protections: [protection("take_profit", "121", "120")] }]) {
  test(`Testnet sends no protected order when a grant limit fails at total cap ${scenario.cap}`, { timeout: 15_000 }, async t => {
    const f = await create_preflight_fixture_for_tests(t, { place_first: false, max_total_usdc: scenario.cap });
    const proposal = await f.place(scenario.protections);
    const [ref] = proposal.approve.args.item_refs;
    assert.ok(ref);
    assert.equal((await f.approve(proposal)).state, "approved");
    await wait_for_for_tests(() => f.writes.length > 0 || f.did_delay(ref));
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.attempts(), []);
    assert.equal(f.nonce(), undefined);
  });
}

test("Testnet spends exactly 150 USDC across three legs and carries that spend into a later approval", { timeout: 15_000 }, async t => {
  const f = await create_preflight_fixture_for_tests(t, { place_first: false, max_total_usdc: "150" });
  assert.equal((await f.approve(await f.place(group))).state, "approved");
  await wait_for_for_tests(() => f.attempts()[0]?.status === "succeeded");
  const request = testnet_request.parse(JSON.parse(z.string().parse(f.attempts()[0]?.request_json)));
  assert.equal(request.operation_key, "place");
  assert.equal(request.notional_usdc, "51");
  assert.deepEqual(request.orders.map(order => order.price), ["50", "60", "39"]);
  const nonce = f.nonce();
  const next = await f.place();
  const [ref] = next.approve.args.item_refs;
  assert.ok(ref);
  assert.equal((await f.approve(next)).state, "approved");
  await wait_for_for_tests(() => f.writes.length > 1 || f.did_delay(ref));
  assert.equal(f.writes.length, 1);
  assert.equal(f.attempts().length, 1);
  assert.equal(f.nonce(), nonce);
});
