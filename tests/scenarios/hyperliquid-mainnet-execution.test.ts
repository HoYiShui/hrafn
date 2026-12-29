import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { computeAddress, getBytes, keccak256, verifyTypedData } from "ethers";
import { z } from "zod";
import { prepare_cancel_action, prepare_place_action } from "../../src/adapters/exchanges/hyperliquid/actions.js";
import { build_agent_typed_data, encode_signing_input } from "../../src/adapters/exchanges/hyperliquid/signing.js";
import { mainnet_origin } from "../../src/adapters/exchanges/hyperliquid/testnet-info.js";
import { create_testnet_sender_from_config } from "../../src/adapters/exchanges/hyperliquid/testnet-sender.js";
import { Finance } from "../../src/adapters/exchanges/wire.js";
import type { TelegramClient } from "../../src/adapters/telegram/client.js";
import { poll_telegram } from "../../src/adapters/telegram/poll.js";
import { start_session_runtime } from "../../src/bootstrap/session-runtime.js";
import { exchange_credential_purpose } from "../../src/config/exchange.js";
import { open_private_json } from "../../src/config/private-json.js";
import { get_decision_review } from "../../src/context/decision-review.js";
import { mainnet_job, type TestnetGrant } from "../../src/contracts/hl-testnet.js";
import { order_intent, order_publication } from "../../src/contracts/order-proposals.js";
import { session_history_page } from "../../src/contracts/session-history.js";
import { run_outbox } from "../../src/delivery/outbox-worker.js";
import { open_database } from "../../src/store/db.js";
import type { SessionRequest } from "../../src/tool_runtime/session.js";
import { testnet_request } from "../../src/trading/hl-testnet-records.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";
import { record_topic_intent_for_tests } from "./telegram-intent-fixture.js";
import { seed_topic_session_for_tests } from "./topic-confirmation-fixture.js";

const master = `0x${"a1".repeat(20)}`;
const child = `0x${"b1".repeat(20)}`;
const other_child = `0x${"b2".repeat(20)}`;
const synthetic_key = `0x${createHash("sha256").update("offline Hrafn Mainnet execution test only").digest("hex")}`;
const signer = computeAddress(synthetic_key).toLowerCase();
const source = "telegram:781";
const target = { channel: "telegram", chat_id: String(chat_id), topic: { kind: "topic", topic_id: String(topic_id) } } as const;
const asset = { network: "mainnet", dex: "", coin: "BTC", index: 0, szDecimals: 4 } as const;
const wire_request = z.object({ vaultAddress: z.string(), nonce: z.int(), expiresAfter: z.int(), action: z.unknown(),
  signature: z.object({ r: z.string(), s: z.string(), v: z.int() }) });
const saved_attempt = z.object({ id: z.uuid(), request_json: z.string(), intent_json: z.string(), sent_at: z.int(),
  job_payload: z.literal(mainnet_job), approved_view_id: z.uuid(), source: z.literal(source),
  decision: z.literal("approve"), approval_kind: z.literal("user_callback"), outcome: z.literal("accepted") });
const command_result = z.object({ result: z.looseObject({ state: z.string() }) });
type Leg = Extract<z.output<typeof testnet_request>, { operation_key: "place" }>["orders"][number];
type NativeOrder = { leg: Leg; oid: number; status: "open" | "filled" | "canceled"; created: number; updated: number };

const base_quantity = (quantity: string) => ({ kind: "absolute", quantity, unit: "base" } as const);

test("Mainnet executes only a delivered Telegram approval on the bound subaccount", { timeout: 35_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const db = await open_database(app.db, { busy_timeout_ms: 1000, max_attempts: 3 });
  using sql = new DatabaseSync(app.db, { timeout: 1000 });
  sql.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;");
  const account = randomUUID();
  const foreign_account = randomUUID();
  const connection = randomUUID();
  const now = Date.now();
  sql.prepare(`INSERT INTO exchange_connections (id,exchange,network,master_address,state,desired_version,effective_version)
    VALUES (?,'hyperliquid','MAINNET',?,'active',1,1)`).run(connection, master);
  for (const [ref, address] of [[account, child], [foreign_account, other_child]] as const) {
    sql.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,
      capabilities_json,read_authorization_json,schema_version,created_at)
      VALUES (?,'hyperliquid','MAINNET',?,'core:hyperliquid:read','{"read_only":true}','{"account_facts":true,"revision":1}',1,?)`)
      .run(ref, address, now);
    sql.prepare(`INSERT INTO exchange_connection_accounts (account_id,connection_id,role,present)
      VALUES (?,?,'sub',1)`).run(ref, connection);
  }
  const grant: TestnetGrant = { network: "MAINNET", account_ref: account, account_address: child, connection_ref: connection,
    grant_ref: randomUUID(), signer_address: signer, read_revision: 1, market: "BTC", starts_at_ms: now - 1000,
    expires_at_ms: now + 60_000, max_order_usdc: "100", max_total_usdc: "350", max_actions: 6,
    allow_cancel: true, allow_protection: true };
  const directory = `${app.db}.config`;
  open_private_json(directory, exchange_credential_purpose).create(signer, { kind: "hyperliquid_mainnet_signing", signing_key: synthetic_key });
  const get_send = create_testnet_sender_from_config(directory, signer, [grant]);
  const writes: { item_ref: string; attempt_ref: string; view_ref: string; request: z.output<typeof testnet_request> }[] = [];
  const failures: unknown[] = [];
  const orders = new Map<number, NativeOrder>();
  let position = new Finance(0);
  let return_wrong_account = false;
  let exchange_reads = 0;

  function respond_for_tests(url: URL, body: Record<string, unknown>) {
    const at = Date.now();
    if (url.pathname === "/exchange") {
      const wire = wire_request.parse(body);
      assert.equal(wire.vaultAddress, child);
      const row = saved_attempt.parse(sql.prepare(`SELECT a.id,a.request_json,a.sent_at,i.intent_json,i.approved_view_id,
        j.payload_json job_payload,e.source,e.kind approval_kind,d.action decision,d.outcome FROM order_attempts a
        JOIN proposal_items i ON i.id=a.item_id JOIN proposal_decisions d ON d.id=i.approval_decision_id
        JOIN inbox_events e ON e.id=d.input_id JOIN jobs j ON j.attempt_id=a.id AND j.kind='reconcile_order'
        WHERE a.account_id=? AND a.request_json->>'nonce'=? AND a.status='running'`).get(account, wire.nonce));
      const request = testnet_request.parse(JSON.parse(row.request_json));
      const intent = order_intent.parse(JSON.parse(row.intent_json));
      const item_ref = z.uuid().parse(sql.prepare("SELECT item_id FROM order_attempts WHERE id=?").get(row.id)?.item_id);
      assert.equal(request.mode, "hyperliquid_mainnet");
      assert.deepEqual(request.scope, { account_id: account, external_account_id: child, exchange: "hyperliquid", network: "mainnet" });
      assert.equal(request.vault_address, child);
      assert.equal(wire.expiresAfter, request.expires_at_ms);
      assert.equal(sql.prepare("SELECT payload_json FROM jobs WHERE item_id=? AND kind='submit_order' AND status='succeeded'")
        .get(item_ref)?.payload_json, mainnet_job);
      const execution_account = { kind: "vault_or_subaccount", scope: request.scope, signer_address: signer } as const;
      const identity = { item_ref, operation_key: request.operation_key };
      const prepared = request.operation_key === "cancel" ? prepare_cancel_action({ account: execution_account, asset, identity,
        order: { scope: request.scope, market: "BTC", target: { kind: "oid", value: request.target.oid } } }) : (() => {
        assert.equal(intent.action, "place");
        assert.equal(intent.method.kind, "limit");
        assert.equal(intent.quantity.kind, "absolute");
        const tif = z.enum(["GTC", "IOC"]).parse(intent.method.time_in_force);
        return prepare_place_action({ account: execution_account, asset, identity, order: { market: "BTC", side: intent.side,
          position_effect: intent.position_effect, quantity: intent.quantity.quantity, limit_price: intent.method.price,
          time_in_force: tif, protections: intent.protections.map(leg => {
            assert.equal(leg.quantity.kind, "absolute");
            assert.equal(leg.trigger_basis, "mark");
            assert.ok(leg.limit_price);
            return { ...leg, trigger_basis: "mark", limit_price: leg.limit_price, quantity: leg.quantity.quantity };
          }) } });
      })();
      const input = encode_signing_input({ prepared, nonce: wire.nonce, now_ms: row.sent_at, expires_after: wire.expiresAfter });
      const typed = build_agent_typed_data(input, bytes => getBytes(keccak256(bytes)));
      assert.equal(typed.message.source, "a");
      assert.deepEqual(wire.action, JSON.parse(input.action_json));
      assert.equal(createHash("sha256").update(input.action_json).digest("hex"), request.action_hash);
      assert.equal(verifyTypedData(typed.domain, { Agent: [...typed.types.Agent] }, typed.message, wire.signature).toLowerCase(), signer);
      writes.push({ item_ref, attempt_ref: row.id, view_ref: row.approved_view_id, request });
      if (request.operation_key === "cancel") {
        const order = orders.get(Number(request.target.oid));
        assert.ok(order);
        assert.equal(order.status, "open");
        for (const open of orders.values()) if (open.status === "open") Object.assign(open, { status: "canceled", updated: at });
        return { status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } };
      }
      const statuses = request.orders.map(leg => {
        const oid = 71 + orders.size;
        const filled = request.orders.length === 1;
        orders.set(oid, { leg, oid, status: filled ? "filled" : "open", created: at, updated: at });
        if (filled) {
          position = leg.side === "buy" ? position.plus(leg.quantity) : position.minus(leg.quantity);
          return { filled: { oid, cloid: leg.cloid, avgPx: leg.price, totalSz: leg.quantity } };
        }
        return { resting: { oid, cloid: leg.cloid } };
      });
      return { status: "ok", response: { type: "order", data: { statuses } } };
    }
    assert.equal(url.pathname, "/info");
    exchange_reads++;
    const { type, user } = body;
    switch (type) {
      case "metaAndAssetCtxs": return [{ universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50000" }]];
      case "l2Book": return { time: at, coin: "BTC", levels: [[{ px: "50000", sz: "1" }], [{ px: "50001", sz: "1" }]] };
      case "userRole":
        if (user === master) return { role: "user" };
        if (user === signer) return { role: "agent", data: { user: master } };
        assert.equal(user, child);
        return { role: "subAccount", data: { master } };
      case "subAccounts":
        assert.equal(user, master);
        return [child, other_child].map(subAccountUser => ({ master, subAccountUser }));
      case "extraAgents":
        assert.equal(user, master);
        return [{ address: signer, validUntil: at + 60_000 }];
    }
    assert.equal(user, child);
    switch (type) {
      case "userAbstraction": return "default";
      case "clearinghouseState": return { time: at, user: return_wrong_account ? other_child : child, withdrawable: "1000",
        assetPositions: position.isZero() ? [] : [{ position: { coin: "BTC", szi: position.toFixed() } }] };
      case "openOrders": return [...orders.values()].filter(order => order.status === "open").map(() => ({ coin: "BTC" }));
      case "orderStatus": {
        const found = [...orders.values()].find(order => order.oid === body.oid || order.leg.cloid === body.oid);
        if (!found) return { status: "unknownOid" };
        const { leg } = found;
        return { status: "order", order: { status: found.status, statusTimestamp: found.updated, order: { coin: "BTC",
          side: leg.side === "buy" ? "B" : "A", limitPx: leg.price, sz: found.status === "filled" ? "0" : leg.quantity,
          origSz: leg.quantity, oid: found.oid, timestamp: found.created, cloid: leg.cloid,
          isTrigger: !!leg.trigger_price, triggerPx: leg.trigger_price ?? "0", reduceOnly: leg.reduce_only, isPositionTpsl: false,
          children: [], ...(leg.trigger_price && { orderType: leg.role === "take_profit" ? "Take Profit Limit" : "Stop Limit" }),
          ...(leg.time_in_force && { orderType: "Limit", tif: "Ioc", triggerCondition: "N/A" }),
        } } };
      }
      case "userFillsByTime":
        assert.equal(body.aggregateByTime, false);
        return [...orders.values()].filter(order => order.status === "filled" && order.created >= Number(body.startTime)
          && order.created <= Number(body.endTime)).map(({ leg, oid, created }) => ({ coin: "BTC", side: leg.side === "buy" ? "B" : "A",
          oid, tid: oid, time: created, px: leg.price, sz: leg.quantity, hash: `0x${"f".repeat(64)}`, fee: "0", feeToken: "USDC" }));
      default: return assert.fail(`Unexpected Hyperliquid query ${String(type)}`);
    }
  }
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit) => {
    try {
      const url = new URL(input);
      assert.equal(url.origin, mainnet_origin);
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      const body = z.looseObject({}).parse(JSON.parse(z.string().parse(init.body)));
      const response = Response.json(respond_for_tests(url, body));
      Object.defineProperty(response, "url", { value: url.href });
      return response;
    } catch (error) {
      failures.push(error);
      throw error;
    }
  });
  await using sessions = await start_session_runtime(app.db, undefined, undefined, undefined,
    { grants: [grant], get_send, notify_telegram: true });
  const end = new AbortController();
  const access = { source, users: new Set([String(user_id)]), chats: new Set([String(chat_id)]) };
  const updates: Awaited<ReturnType<TelegramClient["get_updates"]>> = [];
  const messages = new Map<number, Record<string, unknown>>();
  let next_update = 0;
  let next_message = 700;
  const telegram: TelegramClient = {
    async get_updates(offset) { return updates.filter(update => update.update_id >= (offset ?? 0)); },
    async request(method, args) {
      assert.equal(method, "sendMessage");
      const message = z.looseObject({ chat_id: z.literal(String(chat_id)), message_thread_id: z.literal(topic_id) }).parse(args);
      messages.set(++next_message, message);
      return { kind: "ok", value: { message_id: next_message, chat: { id: chat_id }, message_thread_id: topic_id } };
    },
  };
  const tasks = [poll_telegram(db, telegram, access, { connected: false, last_poll_at: null }, sessions, end.signal),
    run_outbox(db, telegram, access, end.signal, sessions.order_mode),
    run_outbox(db, telegram, access, end.signal, { testnet_access: {
      network: "MAINNET", account_ref: account, account_address: child, read_revision: grant.read_revision,
    } }), sessions.run_testnet(end.signal)].map(task => task.catch(error => { if (!end.signal.aborted) failures.push(error); }));
  const command = async (id: number, operation: SessionRequest["operation"], origin: SessionRequest["origin"]) => {
    const reply = await sessions.record({ operation, origin, now: Date.now(), request_id: String(id) });
    assert.equal(reply.kind, "receipt");
    return command_result.parse(JSON.parse(reply.json)).result;
  };
  const advance_until = (condition: () => boolean) => wait_for_for_tests(() => {
    assert.deepEqual(failures, []);
    return condition();
  }, 6500);
  const result_for_update = (id: number) => {
    const raw = sql.prepare("SELECT processing_json FROM inbox_events WHERE source=? AND source_event_id=?").get(source, String(id))?.processing_json;
    return typeof raw === "string" ? command_result.parse(JSON.parse(raw)).result : undefined;
  };
  const delivered_id = async (view_ref: string) => {
    const delivered = () => sql.prepare("SELECT result_remote_message_id FROM outbox_messages WHERE view_id=? AND status='sent'").get(view_ref);
    await advance_until(() => !!delivered());
    return Number(delivered()?.result_remote_message_id);
  };
  const approve = async (view_ref: string, message_id: number, data = `session:approve:${view_ref}`) => {
    const id = ++next_update;
    const update = telegram_message_for_tests(id, "", { thread: topic_id });
    updates.push({ update_id: id, callback_query: { id: `offline-${id}`, from: update.message.from, data,
      message: { ...update.message, from: { id: 781, is_bot: true }, message_id } } });
    await advance_until(() => !!result_for_update(id));
    return result_for_update(id)!;
  };
  const setup = z.object({ approve: z.object({ args: z.object({ view_ref: z.uuid() }) }) });
  const item_attempt = (item_ref: string) => sql.prepare("SELECT id,status FROM order_attempts WHERE item_id=?").get(item_ref);
  const assert_receipt = (item_ref: string) => {
    const row = sql.prepare(`SELECT r.source,r.account_id FROM order_attempts a JOIN context_records r ON r.id=a.receipt_record_id
      WHERE a.item_id=?`).get(item_ref);
    assert.equal(row?.source, "hyperliquid:mainnet:submission");
    assert.equal(row?.account_id, account);
  };
  try {
    const session_ref = seed_topic_session_for_tests(app.db, "Offline Mainnet", topic_id, user_id, ++next_update);
    const draft = (cmd: Extract<SessionRequest["operation"], { kind: "command" }>["command"]) =>
      command(++next_update, { kind: "command", session_ref, command: cmd }, { channel: "http" });
    // Use the original Telegram buttons for the system and binding as well as for each order.
    const setup_command = async (text: string, intent: object) => {
      const receipt = record_topic_intent_for_tests(app.db, ++next_update, text, intent);
      const { view_ref } = setup.parse(command_result.parse(JSON.parse(receipt)).result).approve.args;
      return approve(view_ref, await delivered_id(view_ref));
    };
    const version = await setup_command("确认交易系统", { kind: "system_version", content: { trading_logic: "synthetic",
      entry_exit_conditions: "synthetic", position_management: "synthetic" } });
    const binding = await setup_command("绑定主网子账户", { kind: "account_bind", account_ref: account });
    const binding_ref = z.uuid().parse(binding.binding_ref);
    const place = { action: "place", account_ref: account, binding_ref, market: "BTC", side: "buy", position_effect: "increase",
      system_version_ref: z.uuid().parse(version.version_ref), quantity: base_quantity("0.001"),
      method: { kind: "limit", price: "50000", time_in_force: "GTC" }, protections: [], account_impact: "synthetic" } as const;
    const propose = async (raw: unknown) => {
      const view = z.object(order_publication.shape).parse(await draft({ kind: "order", items: [order_intent.parse(raw)] }));
      const item_ref = z.uuid().parse(view.approve.args.item_refs[0]);
      const { view_ref } = view.approve.args;
      assert.match(view.text, /主网实盘/u);
      assert.ok(view.text.includes(child));
      const message_id = await delivered_id(view_ref);
      assert.equal(messages.get(message_id)?.text, view.text);
      const keyboard = z.object({ inline_keyboard: z.array(z.array(z.object({ callback_data: z.string() }))) })
        .parse(messages.get(message_id)?.reply_markup).inline_keyboard.flat();
      const button = keyboard.find(entry => entry.callback_data === `session:approve:${view_ref}:1`);
      assert.ok(button);
      return { view, item_ref, view_ref, message_id, callback: button.callback_data };
    };
    const confirm = async ({ view_ref, message_id, callback }: Awaited<ReturnType<typeof propose>>) => {
      assert.equal((await approve(view_ref, message_id, callback)).state, "approved");
    };
    const completed = async (item_ref: string) => {
      await advance_until(() => item_attempt(item_ref)?.status === "succeeded").catch(error => {
        const jobs = sql.prepare(`SELECT j.kind,j.status,j.error_json FROM jobs j
          LEFT JOIN order_attempts a ON a.id=j.attempt_id WHERE j.item_id=? OR a.item_id=?`).all(item_ref, item_ref);
        throw new Error(`Attempt ${item_ref} did not succeed: ${JSON.stringify({ attempt: item_attempt(item_ref), jobs })}`, { cause: error });
      });
      assert_receipt(item_ref);
    };

    assert.equal((await draft({ kind: "order", items: [order_intent.parse({ ...place, account_ref: foreign_account })] })).reason,
      "invalid_order_basis");
    const pair = z.object(order_publication.shape).parse(await draft({ kind: "order",
      items: [order_intent.parse(place), order_intent.parse({ ...place, method: { ...place.method, price: "49000" } })] }));
    const pair_ref = pair.approve.args.view_ref;
    const pair_message = await delivered_id(pair_ref);
    const pair_buttons = z.object({ inline_keyboard: z.array(z.array(z.object({ callback_data: z.string() }))) })
      .parse(messages.get(pair_message)?.reply_markup).inline_keyboard.flat().map(button => button.callback_data);
    assert.deepEqual(pair_buttons.filter(data => data.startsWith("session:approve:")),
      [`session:approve:${pair_ref}:1`, `session:approve:${pair_ref}:2`]);
    assert.equal((await approve(pair_ref, pair_message)).reason, "button_required");
    for (const ref of pair.approve.args.item_refs) assert.equal(sql.prepare("SELECT 1 FROM jobs WHERE item_id=?").get(ref), undefined);
    const group = await propose({ ...place, protections: [
      { purpose: "take_profit", trigger_basis: "mark", trigger_price: "55000", limit_price: "54900", quantity: place.quantity },
      { purpose: "stop_loss", trigger_basis: "mark", trigger_price: "47000", limit_price: "46900", quantity: place.quantity },
    ] });
    assert.equal((await draft(group.view.approve)).reason, "button_required");
    assert.equal((await approve(group.view_ref, group.message_id - 1, group.callback)).reason, "invalid_display");
    assert.equal(sql.prepare("SELECT 1 FROM jobs WHERE item_id=?").get(group.item_ref), undefined);
    assert.equal(item_attempt(group.item_ref), undefined);
    assert.equal(exchange_reads, 0);
    assert.equal(writes.length, 0);

    return_wrong_account = true;
    await confirm(group);
    await advance_until(() => !!sql.prepare("SELECT 1 FROM jobs WHERE item_id=? AND available_at>created_at").get(group.item_ref));
    assert.ok(exchange_reads > 0);
    assert.equal(item_attempt(group.item_ref), undefined);
    assert.equal(sql.prepare("SELECT count(*) n FROM signer_nonces").get()?.n, 0);
    assert.equal(writes.length, 0);
    return_wrong_account = false;
    await completed(group.item_ref);
    assert.equal(writes[0]?.view_ref, group.view_ref);
    const grouped_request = writes[0]?.request;
    assert.equal(grouped_request?.operation_key, "place");
    assert.deepEqual(grouped_request.orders.map(leg => [leg.role, leg.reduce_only]),
      [["parent", false], ["take_profit", true], ["stop_loss", true]]);

    const parent = z.uuid().parse(sql.prepare("SELECT id FROM orders WHERE account_id=? AND exchange_order_id='71'").get(account)?.id);
    const cancel = await propose({ action: "cancel", account_ref: account, binding_ref, order_ref: parent, reason: "synthetic cancel" });
    await confirm(cancel);
    await completed(cancel.item_ref);
    await advance_until(() => sql.prepare("SELECT status FROM orders WHERE id=?").get(parent)?.status === "cancelled");
    assert.equal(writes[1]?.request.operation_key, "cancel");

    const entry = await propose(place);
    await confirm(entry);
    await completed(entry.item_ref);
    for (const [quantity, remaining] of [["0.0004", "0.0006"], ["0.0006", "0"]] as const) {
      const exit = await propose({ ...place, side: "sell", position_effect: "reduce", quantity: base_quantity(quantity),
        method: { ...place.method, time_in_force: "IOC" } });
      await confirm(exit);
      await completed(exit.item_ref);
      const request = writes.at(-1)?.request;
      assert.equal(request?.operation_key, "place");
      assert.equal(request.orders[0]?.reduce_only, true);
      assert.equal(request.orders[0]?.time_in_force, "Ioc");
      assert.equal(position.toFixed(), remaining);
    }
    await advance_until(() => [...messages.values()].filter(message => typeof message.text === "string"
      && message.text.startsWith("Hyperliquid 主网：主单已核实一笔成交")).length === 3);
    const page = await sessions.history_page({ session_ref, limit: 100 }, end.signal);
    assert.equal(page.kind, "page");
    const history = session_history_page.parse({ schema_version: 1, ...page.body });
    assert.equal(history.execution_notifications?.filter(notice => notice.kind === "fill" && notice.network === "MAINNET"
      && notice.delivery === "sent").length, 3);
    const multi = z.object(order_publication.shape).parse(await draft({ kind: "order", items: [order_intent.parse(place),
      order_intent.parse({ ...place, method: { ...place.method, price: "49990" } })] }));
    const multi_ref = multi.approve.args.view_ref;
    const multi_message = await delivered_id(multi_ref);
    const keys = z.object({ inline_keyboard: z.array(z.array(z.object({ callback_data: z.string() }))) })
      .parse(messages.get(multi_message)?.reply_markup).inline_keyboard;
    assert.deepEqual(keys.map(row => row[0]?.callback_data), [`session:approve:${multi_ref}:1`, `session:approve:${multi_ref}:2`]);
    assert.equal((await approve(multi_ref, multi_message)).reason, "button_required");
    for (const item of multi.approve.args.item_refs) assert.equal(item_attempt(item), undefined);
    assert.equal(writes.length, 5);
    const [first, second] = multi.approve.args.item_refs;
    assert.ok(first && second);
    assert.equal((await approve(multi_ref, multi_message, keys[1]![0]!.callback_data)).state, "approved");
    await completed(second);
    assert.equal(item_attempt(first), undefined);
    assert.deepEqual(writes.slice(5).map(write => write.item_ref), [second]);
    assert.equal(sql.prepare("SELECT count(*) n FROM order_attempts WHERE account_id=?").get(foreign_account)?.n, 0);
    assert.deepEqual(sql.prepare("SELECT network FROM signer_nonces").all().map(row => row.network), ["mainnet"]);

    // Replay the actual native observations through the private decision-review operation.
    end.abort();
    await Promise.all(tasks);
    sql.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?").run('{"channel":"http"}', session_ref);
    const review = (as_of_ms?: number) => {
      const result = get_decision_review.run(sql, { session_ref, ...(as_of_ms !== undefined && { as_of_ms }) });
      assert.ok(result);
      return result;
    };
    const legs = () => review().order_item_reviews.filter(row => row.refs.view_ref === multi_ref);
    const [missing, executed] = legs();
    assert.partialDeepStrictEqual(missing, { refs: { item_ref: first }, decision_state: "proposed",
      execution_state: "not_sent", actual_base_quantity: null, executions: [] });
    assert.partialDeepStrictEqual(executed, { refs: { item_ref: second }, decision_state: "approved", account_access: "authorized",
      mode: "mainnet", target_base_quantity: "0.001", visible_base_quantity: "0.001", quantity_delta: "0",
      execution_state: "confirmed", actual_base_quantity: "0.001", actual_quantity_delta: "0" });
    const fill = executed!.executions[0]!;
    assert.partialDeepStrictEqual(fill, { source: "hyperliquid:mainnet:rest_fills", adverse_limit_delta: "0",
      refs: { view_ref: multi_ref, item_ref: second, attempt_ref: writes.at(-1)?.attempt_ref } });
    assert.equal(review(fill.known_at_ms - 1).timeline.some(row => row.refs.fill_ref === fill.refs.fill_ref), false);

    const insert_observation = sql.prepare(`INSERT INTO context_records
      (id,kind,session_id,account_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
      SELECT ?,kind,session_id,?,scope_json,source,revision,json_patch(content_json,?),schema_version,observed_at,created_at
      FROM context_records WHERE id=?`);
    const insert_fill = sql.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,
      attribution_source,price,quantity,fee,fee_asset,observation_id,executed_at,recorded_at)
      SELECT ?,account_id,exchange_namespace,?,order_id,origin_session_id,attribution_source,price,quantity,fee,fee_asset,?,executed_at,recorded_at
      FROM fills WHERE id=?`);
    const wrong = [
      { patch: { market: "ETH" }, source_account: account, visible: true },
      { patch: { exchange_order_id: "999" }, source_account: account, visible: true },
      { patch: { account_id: foreign_account }, source_account: foreign_account, visible: false },
    ];
    for (const [index, mismatch] of wrong.entries()) {
      const ref = randomUUID(), source_ref = randomUUID(), exchange_fill_id = String(900 + index);
      insert_observation.run(source_ref, mismatch.source_account, JSON.stringify({ ...mismatch.patch, exchange_fill_id }), fill.refs.record_ref!);
      insert_fill.run(ref, exchange_fill_id, source_ref, fill.refs.fill_ref!);
      const unmatched = review().timeline.find(row => row.refs.fill_ref === ref);
      assert.equal(!!unmatched, mismatch.visible);
      if (unmatched) {
        assert.deepEqual(unmatched.refs, { fill_ref: ref, record_ref: source_ref });
        assert.equal(unmatched.deviation, "unknown");
        assert.equal(unmatched.episode_ref, null);
      }
      assert.deepEqual(legs(), [missing, executed]);
    }
    const grant_json = sql.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?");
    for (const [json, account_access] of [['{"account_facts":false,"revision":2}', "revoked"], ["{}", "not_authorized"]] as const) {
      grant_json.run(json, account);
      const [still_missing, denied] = legs();
      assert.equal(still_missing?.decision_state, "proposed");
      assert.partialDeepStrictEqual(denied, { account_access, execution_state: "unavailable", visible_base_quantity: null,
        actual_base_quantity: null, executions: [], terminal_order: null, submission: { state: "unavailable", refs: {} } });
      assert.equal(review(fill.known_at_ms).timeline.some(row => row.kind === "fill"), false);
    }
    grant_json.run('{"account_facts":true,"revision":3}', account);
    assert.partialDeepStrictEqual(legs()[1], { account_access: "authorized", execution_state: "unknown",
      actual_base_quantity: null, terminal_order: null, executions: [] });
  } finally {
    end.abort();
    await Promise.all(tasks);
    await db.close();
    assert.deepEqual(failures, []);
  }
});
