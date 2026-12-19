import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { computeAddress, getBytes, keccak256, verifyTypedData } from "ethers";
import { z } from "zod";
import { prepare_cancel_action, prepare_place_action } from "../../src/adapters/exchanges/hyperliquid/actions.js";
import { positive_decimal } from "../../src/adapters/exchanges/hyperliquid/native.js";
import { build_agent_typed_data, encode_signing_input } from "../../src/adapters/exchanges/hyperliquid/signing.js";
import { create_testnet_sender } from "../../src/adapters/exchanges/hyperliquid/testnet-sender.js";
import { session_tools } from "../../src/contracts/conversation.js";
import { account_directory, account_directory_path, exchange_change, exchange_path, exchange_preview, exchange_receipt } from "../../src/contracts/exchange-connections.js";
import { testnet_grant_config, type TestnetGrant } from "../../src/contracts/hl-testnet.js";
import { order_publication } from "../../src/contracts/order-proposals.js";
import { session_confirmation } from "../../src/contracts/session.js";
import { session_history_page } from "../../src/contracts/session-history.js";
import { testnet_request, testnet_scope } from "../../src/trading/hl-testnet-records.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_testnet_credential_for_tests } from "./hyperliquid-testnet-credentials.js";

const master = `0x${"a1".repeat(20)}`;
const child_a = `0x${"b1".repeat(20)}`;
const child_b = `0x${"b2".repeat(20)}`;
const key = `0x${createHash("sha256").update("Hrafn C3 isolated synthetic signer").digest("hex")}`;
const signer = computeAddress(key).toLowerCase();
const entry = "tests/scenarios/hyperliquid-testnet-process.ts";
const model = "synthetic-c3-session";
const asset = { coin: "BTC", dex: "", network: "testnet", index: 0, szDecimals: 4 } as const;
const quantity = { kind: "absolute", quantity: "0.001", unit: "base" } as const;
const limit = { kind: "limit", price: "50000", time_in_force: "GTC" } as const;
const choice = z.object({ approve: session_confirmation });
const versioned = { schema_version: z.literal(1) };
const address = z.string().regex(/^0x[0-9a-f]{40}$/u);
const submission = z.object({ vaultAddress: address, nonce: z.int(), expiresAfter: z.int(),
  signature: z.object({ r: z.string(), s: z.string(), v: z.int() }), action: z.object({ type: z.enum(["order", "cancel"]) }).passthrough() });
type Intent = z.output<typeof testnet_request>;
type Leg = Extract<Intent, { operation_key: "place" }>["orders"][number];
type NativeOrder = { leg: Leg; oid: number; status: "open" | "filled" | "canceled"; created: number; updated: number };

for (const name of ["create_proposal", "replace_proposal_items"]) test(`C3 ${name} schema takes order terms without a target`, () => {
  const schema = JSON.stringify(session_tools.find(tool => tool.name === name)?.input_schema);
  for (const field of ["account_ref", "binding_ref", "signer_address", "vaultAddress"]) assert.ok(!schema.includes(`"${field}"`));
});

test("C3 grant arrays require one managed connection and one shared signer", () => {
  const legacy = { grant_ref: randomUUID(), account_ref: randomUUID(), account_address: child_a, signer_address: signer,
    read_revision: 1, starts_at_ms: 1, expires_at_ms: 10_000, market: "BTC", max_order_usdc: "100", max_total_usdc: "200",
    max_actions: 2, allow_cancel: true };
  const a = { ...legacy, connection_ref: randomUUID() };
  const b = { ...a, account_ref: randomUUID(), account_address: child_b, grant_ref: randomUUID() };
  const parses = (value: unknown) => testnet_grant_config.safeParse(JSON.stringify(value)).success;
  assert.equal(parses(legacy), true);
  assert.equal(parses([a, b]), true);
  for (const grants of [[legacy], [legacy, b], [a, { ...b, connection_ref: randomUUID() }],
    [a, { ...b, signer_address: master }], [a, { ...b, account_ref: a.account_ref }], [a, { ...b, account_address: a.account_address }]]) {
    assert.equal(parses(grants), false);
  }
});

test("C3 sender makes zero requests with a missing or changed registered target", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected exchange request"); });
  const scope = testnet_scope.parse({ exchange: "hyperliquid", network: "testnet", account_id: randomUUID(), external_account_id: child_a });
  const account = { kind: "vault_or_subaccount", scope, signer_address: signer } as const;
  const prepared = prepare_cancel_action({ account, asset, identity: { item_ref: randomUUID(), operation_key: "cancel" },
    order: { scope, market: "BTC", target: { kind: "oid", value: "70" } } });
  const now = Date.now();
  const input = encode_signing_input({ prepared, nonce: now, now_ms: now, expires_after: now + 5000 });
  const request = { scope, signer_address: signer, vault_address: child_a, nonce: now, expires_at_ms: input.expiresAfter,
    action_hash: createHash("sha256").update(input.action_json).digest("hex") };
  const send = create_testnet_sender(key, signer);
  const signal = new AbortController().signal;
  await assert.rejects(send(prepared, { ...request, vault_address: undefined }, signal), /signing input changed/u);
  await assert.rejects(send(prepared, { ...request, vault_address: child_b }, signal), /signing input changed/u);
  await assert.rejects(send(prepared, { ...request, scope: { ...scope, external_account_id: child_b } }, signal), /signing scope/u);
  await assert.rejects(send(prepared, { ...request, signer_address: master }, signal), /signing scope/u);
  await assert.rejects(send({ ...prepared, account: { ...account, kind: "direct" } }, request, signal), /signing input changed/u);
  assert.equal(fetch.mock.callCount(), 0);
});

test("C3 isolates two sub-accounts sharing a signer across dispatch, revocation, exit and recovery", { timeout: 100_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const management_token = randomUUID();
  const positions = new Map([[child_a, "0"], [child_b, "0"]]);
  const orders = new Map([[child_a, new Map<number, NativeOrder>()], [child_b, new Map<number, NativeOrder>()]]);
  const calls: { type: string; user?: string | undefined }[] = [];
  const sends: { account: string; action: string; nonce: number; legs: number }[] = [];
  const failures: unknown[] = [];
  let overlap: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let proof_gate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let proof_started = false;
  let signer_link = false;
  let permits_transfer = true;
  let permission_expiry = 0;
  let unified_funds = "0";
  let hide_ioc = true;
  const fills = new Map<string, { order: NativeOrder; time: number }>();
  let model_intent: object | undefined;
  const mock = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      res.setHeader("content-type", "application/json");
      const reply = (data: unknown) => res.end(JSON.stringify(data));
      const now = Date.now();
      if (req.url === "/v1/messages") {
        assert.equal(body.model, model);
        assert.ok(model_intent);
        const intent = model_intent;
        model_intent = undefined;
        return reply({ model, id: randomUUID(), type: "message", role: "assistant", stop_reason: "tool_use",
          usage: { input_tokens: 10, output_tokens: 8 }, content: [{ type: "tool_use", id: "c3-draft", name: "create_proposal",
            input: { items: [{ kind: "order", intent }] } }] });
      }
      if (req.url === "/permissions") {
        assert.equal(body.network, "testnet");
        assert.equal(body.master_address, master);
        assert.equal(body.signer_address, signer);
        assert.ok(orders.has(body.account_address));
        calls.push({ type: "permissions", user: body.account_address });
        if (proof_gate && body.account_address === child_b) {
          proof_started = true;
          await proof_gate.promise;
        }
        permission_expiry = Date.now() + 3800;
        return reply({ ...body, expires_at_ms: permission_expiry, actions: ["order", "cancel"],
          can_withdraw: false, can_transfer: body.account_address === child_a && permits_transfer });
      }
      if (req.url === "/exchange") {
        const wire = submission.parse(body);
        const scoped = orders.get(wire.vaultAddress);
        assert.ok(scoped, "unexpected write target");
        using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
        const row = z.object({ request_json: z.string(), item_id: z.uuid(), sent_at: z.int(), intent_json: z.string(), status: z.literal("running") })
          .parse(db.prepare(`SELECT a.request_json,a.item_id,a.sent_at,a.status,i.intent_json FROM order_attempts a JOIN proposal_items i ON i.id=a.item_id
            WHERE a.request_json->>'nonce'=?`).get(wire.nonce));
        const saved = testnet_request.parse(JSON.parse(row.request_json));
        const intent = JSON.parse(row.intent_json);
        assert.equal(saved.scope.external_account_id, wire.vaultAddress);
        assert.equal(saved.vault_address, wire.vaultAddress);
        assert.ok(wire.expiresAfter <= permission_expiry);
        assert.equal(wire.expiresAfter, saved.expires_at_ms);
        const account = { kind: "vault_or_subaccount", scope: saved.scope, signer_address: signer } as const;
        const identity = { item_ref: row.item_id, operation_key: saved.operation_key };
        const prepared = saved.operation_key === "place" ? prepare_place_action({ account, asset, identity, order: {
          market: "BTC", side: intent.side, position_effect: intent.position_effect, quantity: positive_decimal.parse(intent.quantity.quantity),
          limit_price: positive_decimal.parse(intent.method.price), time_in_force: intent.method.time_in_force,
          protections: intent.protections.map((leg: { quantity: typeof quantity }) => ({ ...leg, quantity: leg.quantity.quantity })),
        } }) : prepare_cancel_action({ account, asset, identity,
          order: { scope: saved.scope, market: "BTC", target: { kind: "oid", value: saved.target.oid } } });
        const sign_input = { nonce: wire.nonce, expires_after: wire.expiresAfter, now_ms: row.sent_at };
        const input = encode_signing_input({ ...sign_input, prepared });
        assert.equal(input.vaultAddress, wire.vaultAddress);
        assert.deepEqual(JSON.parse(input.action_json), wire.action);
        const recover_signer = (typed_input: typeof input) => {
          const typed = build_agent_typed_data(typed_input, bytes => getBytes(keccak256(bytes)));
          return verifyTypedData(typed.domain, { Agent: [...typed.types.Agent] }, typed.message, wire.signature).toLowerCase();
        };
        assert.equal(recover_signer(input), signer);
        assert.notEqual(recover_signer(encode_signing_input({ ...sign_input, prepared: { ...prepared,
          account: { ...account, kind: "direct" } } })), signer);
        assert.notEqual(recover_signer(encode_signing_input({ ...sign_input, prepared: { ...prepared,
          account: { ...account, scope: { ...saved.scope, external_account_id: wire.vaultAddress === child_a ? child_b : child_a } } } })), signer);
        sends.push({ account: wire.vaultAddress, action: wire.action.type, nonce: wire.nonce,
          legs: saved.operation_key === "place" ? saved.orders.length : 1 });
        if (saved.operation_key === "cancel") {
          const target = scoped.get(Number(saved.target.oid));
          assert.ok(target);
          target.status = "canceled";
          target.updated = now;
          return reply({ status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } });
        }
        const reports = saved.orders.map((leg, index) => {
          const oid = leg.time_in_force === "Ioc" ? 90 : 70 + index;
          assert.ok(!scoped.has(oid));
          const filled = leg.time_in_force === "Ioc" || (wire.vaultAddress === child_a && leg.role === "parent");
          const order: NativeOrder = { leg, oid, status: filled ? "filled" : "open", created: now, updated: now };
          scoped.set(oid, order);
          if (filled) {
            if (leg.time_in_force === "Ioc") assert.equal(leg.reduce_only, true);
            positions.set(wire.vaultAddress, leg.reduce_only ? "0" : leg.quantity);
            fills.set(wire.vaultAddress, { order, time: now });
            return { filled: { oid, cloid: leg.cloid, totalSz: leg.quantity, avgPx: leg.price } };
          }
          return { resting: { oid, cloid: leg.cloid } };
        });
        if (overlap) {
          if (sends.length === 2) overlap.resolve();
          await overlap.promise;
        }
        if (saved.orders[0]?.time_in_force === "Ioc") return req.socket.destroy();
        return reply({ status: "ok", response: { type: "order", data: { statuses: reports } } });
      }
      assert.equal(req.url, "/info");
      const { type, user } = body;
      calls.push({ type, user });
      if (type === "metaAndAssetCtxs") return reply([{ universe: [{ name: "BTC", szDecimals: 4 }], collateralToken: 0 }, [{ markPx: "50000" }]]);
      if (type === "l2Book") return reply({ time: now, coin: "BTC", levels: [[{ px: "50000", sz: "1" }], [{ px: "50001", sz: "1" }]] });
      if (type === "userRole") {
        if (user === master) return reply({ role: "user" });
        assert.equal(user, signer);
        return reply({ role: "agent", data: { user: signer_link ? master : child_a } });
      }
      if (type === "subAccounts") {
        assert.equal(user, master);
        return reply([child_a, child_b].map((subAccountUser, i) => ({ master, subAccountUser, name: `Synthetic ${i}` })));
      }
      if (type === "extraAgents") {
        assert.equal(user, master);
        return reply([{ address: signer, validUntil: now + 60_000 }]);
      }
      const scoped = orders.get(user);
      assert.ok(scoped, `wrong account for ${type}`);
      if (type === "userAbstraction") return reply(user === child_a ? "default" : "unifiedAccount");
      if (type === "spotClearinghouseState") return reply({ user, balances: [{ coin: "USDC", token: 0, total: "1000", hold: "0" }],
        tokenToAvailableAfterMaintenance: [[0, "1000"]] });
      if (type === "activeAssetData") return reply({ user, coin: "BTC", availableToTrade: [unified_funds, unified_funds] });
      if (type === "clearinghouseState") return reply({ time: now, withdrawable: user === child_a ? "1000" : "0",
        assetPositions: [{ position: { coin: "BTC", szi: positions.get(user) } }] });
      if (type === "openOrders") return reply([...scoped.values()].filter(order => order.status === "open").map(() => ({ coin: "BTC" })));
      if (type === "orderStatus") {
        const seen = [...scoped.values()].find(order => order.oid === body.oid || order.leg.cloid === body.oid);
        if (!seen || (seen.leg.time_in_force && hide_ioc)) return reply({ status: "unknownOid" });
        const { leg } = seen;
        return reply({ status: "order", order: { status: seen.status, statusTimestamp: seen.updated, order: {
          coin: "BTC", side: leg.side === "buy" ? "B" : "A", limitPx: leg.price, sz: seen.status === "filled" ? "0" : leg.quantity,
          oid: seen.oid, timestamp: seen.created, origSz: leg.quantity, cloid: leg.cloid, isTrigger: !!leg.trigger_price,
          triggerPx: leg.trigger_price ?? "0", reduceOnly: leg.reduce_only, isPositionTpsl: false, children: [],
          ...(leg.time_in_force && { tif: "Ioc", orderType: "Limit", triggerCondition: "N/A" }),
        } } });
      }
      assert.equal(type, "userFillsByTime");
      assert.equal(body.aggregateByTime, false);
      const fill = fills.get(user);
      if ((user === child_b && hide_ioc) || !fill || fill.time < body.startTime || fill.time > body.endTime) return reply([]);
      return reply([{ coin: "BTC", side: fill.order.leg.side === "buy" ? "B" : "A", px: fill.order.leg.price,
        sz: fill.order.leg.quantity, oid: fill.order.oid, time: fill.time, tid: 9,
        hash: `0x${(user === child_a ? "f1" : "f2").repeat(32)}`, fee: "0.01", feeToken: "USDC" }]);
    } catch (error) {
      failures.push(error);
      res.statusCode = 500;
      res.end();
    }
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const port = mock.address();
  assert.ok(port && typeof port !== "string");
  t.after(() => { proof_gate?.resolve(); overlap?.resolve(); mock.closeAllConnections(); mock.close(); assert.deepEqual(failures, []); });
  const fixture = { HL_TESTNET_FIXTURE_URL: `http://127.0.0.1:${port.port}` };
  const start = (extra: NodeJS.ProcessEnv = {}) => app.start({ ...fixture, CONFIG_AUTH_TOKEN: management_token, HL_C3_FIXTURE_CORE: "true", ...extra }, entry);
  let core = await start();
  const stop_core = async () => {
    core.child.kill("SIGTERM");
    assert.equal((await core.finished).status, 0);
  };
  const post = async (path: string, body: object, id = randomUUID()) => {
    const res = await app.api(path, { method: "POST", body, id });
    assert.equal(res.status, 200, await res.clone().text());
    return z.looseObject({}).parse(await res.json());
  };
  const manage = async (path: string, body?: object) => {
    const res = await fetch(`http://127.0.0.1:${app.port}${path}`, { method: body ? "POST" : "GET", headers: {
      Authorization: `Bearer ${management_token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID(),
    }, ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(6000) });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  const change = async (edit: object) => {
    const preview = exchange_preview.extend(versioned).parse(await manage(`${exchange_path}/preview`, edit));
    const result = exchange_receipt.extend(versioned).parse(await manage(exchange_path, exchange_change.parse({ edit: preview.edit,
      preview_id: preview.preview_id, expected_version: preview.expected_version, confirmed: true })));
    assert.equal(result.apply_state, "applied");
    return result.connection_ref;
  };
  const connection = await change({ action: "connect", target: { exchange: "hyperliquid", network: "TESTNET", master_address: master } });
  await change({ action: "sync", connection_ref: connection });
  const accounts = account_directory.extend(versioned).parse(await manage(account_directory_path)).accounts;
  const read_auth = (ref: string, action: "grant" | "revoke", expected_revision: number) =>
    post(`/v1/accounts/${ref}/read-authorization`, { action, expected_revision, confirmed: true });
  async function bind(address: string) {
    const row = accounts.find(account => account.address === address);
    assert.ok(row);
    assert.equal((await read_auth(row.account_ref, "grant", 0)).revision, 1);
    const { session_ref } = await post("/v1/sessions", { name: `Synthetic ${row.role}` });
    const path = `/v1/sessions/${session_ref}`;
    const system = choice.parse(await post(path, { kind: "system_version", content: { trading_logic: "synthetic",
      entry_exit_conditions: "synthetic", position_management: "synthetic" } }));
    const { version_ref } = await post(path, system.approve);
    const binding = choice.parse(await post(path, { kind: "account_bind", account_ref: row.account_ref }));
    const { binding_ref } = await post(path, binding.approve);
    const target = { account_ref: row.account_ref, binding_ref: z.uuid().parse(binding_ref) };
    return { path, target, place: { ...target, action: "place", market: "BTC", side: "buy", position_effect: "increase",
      system_version_ref: z.uuid().parse(version_ref), quantity, method: limit, protections: [], account_impact: "synthetic" } };
  }
  const [a, b, main] = await Promise.all([bind(child_a), bind(child_b), bind(master)]);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const accesses = [a, b, main].map((s, i) => ({ account_ref: s.target.account_ref, account_address: [child_a, child_b, master][i]!, read_revision: 1 }));
  const grants: TestnetGrant[] = accesses.map(access => ({ ...access, grant_ref: randomUUID(), signer_address: signer,
    connection_ref: connection, starts_at_ms: Date.now() - 1000, expires_at_ms: Date.now() + 90_000,
    market: "BTC", max_order_usdc: "100", max_total_usdc: "350", max_actions: 6, allow_cancel: true, allow_protection: true }));
  const credential = create_testnet_credential_for_tests(app.db, key);
  const write_env = () => ({ ...credential, HRAFN_HL_TESTNET_EXECUTE: "true", HRAFN_HL_TESTNET_GRANT: JSON.stringify(grants) });
  const propose = (path: string, intent: object) => post(path, { kind: "order", items: [intent] });
  const approve = async (path: string, intent: object, id = randomUUID()) => {
    const view = z.object(order_publication.shape).parse(await propose(path, intent));
    assert.equal((await post(path, view.approve, id)).state, "approved");
    return { view, id, item: view.approve.args.item_refs[0]! };
  };
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const status = (item: string) => db.prepare("SELECT status FROM order_attempts WHERE item_id=?").get(item)?.status;
  const was_delayed = (item: string) => !!db.prepare("SELECT 1 FROM jobs WHERE item_id=? AND available_at>created_at").get(item);
  const count_nonces = () => db.prepare("SELECT count(*) n FROM signer_nonces").get()?.n;
  const request_count = () => sends.length;

  await stop_core();
  core = await start(write_env());
  assert.equal((await propose(a.path, a.place)).state, "refused");
  const facts = z.object({ account: z.object({ status: z.string() }) }).parse(await (await app.api(`${a.path}/facts?refresh=1`)).json());
  assert.equal(facts.account.status, "current");
  assert.equal(request_count(), 0);
  await stop_core();
  const signing_env = () => ({ ...write_env(), ...tools, HL_C3_FIXTURE_PERMISSIONS: "true" });
  core = await start(signing_env());
  assert.equal((await propose(a.path, { ...a.place, ...b.target })).state, "refused");
  assert.equal((await propose(main.path, main.place)).state, "refused");
  const blocked_a = await approve(a.path, a.place);
  await wait_for_for_tests(() => was_delayed(blocked_a.item));
  assert.equal(calls.filter(call => call.type === "permissions").length, 0);
  signer_link = true;
  await wait_for_for_tests(() => calls.some(call => call.type === "permissions" && call.user === child_a));
  const blocked_b = await approve(b.path, b.place);
  await wait_for_for_tests(() => was_delayed(blocked_b.item));
  assert.equal(request_count(), 0);
  assert.equal(count_nonces(), 0);
  assert.deepEqual([status(blocked_a.item), status(blocked_b.item)], [undefined, undefined]);
  for (const [s, blocked] of [[a, blocked_a], [b, blocked_b]] as const) {
    const pick = blocked.view.approve;
    assert.equal((await post(s.path, { ...pick, args: { ...pick.args, decision: "reject" } })).state, "rejected");
  }

  permits_transfer = false;
  unified_funds = "1000";
  overlap = Promise.withResolvers<void>();
  const group = { ...a.place, protections: [{ purpose: "take_profit", trigger_basis: "mark", trigger_price: "55000", limit_price: "54900", quantity },
    { purpose: "stop_loss", trigger_basis: "mark", trigger_price: "47000", limit_price: "46900", quantity }] };
  const { account_ref: _account, binding_ref: _binding, ...terms } = group;
  model_intent = terms;
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    TEST_MODEL_URL: fixture.HL_TESTNET_FIXTURE_URL, TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  const session_a = a.path.split("/").at(-1);
  const input = await app.api(`/v1/messages?scope=session:${session_a}`, { method: "POST", id: randomUUID(), body: { text: "Draft the synthetic protection group." } });
  assert.equal(input.status, 201);
  const draft = () => db.prepare("SELECT result_json FROM tool_calls WHERE tool_name='create_proposal' AND status='succeeded'").get();
  await wait_for_for_tests(() => !!draft(), 8000);
  const grouped = z.object(order_publication.shape).parse(JSON.parse(z.string().parse(draft()?.result_json)));
  assert.match(grouped.text, new RegExp(a.target.binding_ref));
  assert.doesNotMatch(grouped.text, new RegExp(b.target.binding_ref));
  const [, placement] = await Promise.all([post(a.path, grouped.approve).then(result => assert.equal(result.state, "approved")),
    approve(b.path, b.place)]);
  await wait_for_for_tests(() => sends.length === 2, 8000);
  overlap = undefined;
  await wait_for_for_tests(() => status(grouped.approve.args.item_refs[0]!) === "succeeded" && status(placement.item) === "succeeded", 8000);
  agent.child.kill("SIGTERM");
  assert.equal((await agent.finished).status, 0);
  assert.deepEqual(sends.map(({ account, legs }) => [account, legs]).sort(), [[child_a, 3], [child_b, 1]]);
  assert.equal(count_nonces(), 1);
  assert.deepEqual(db.prepare(`SELECT network,signer_identity,last_nonce FROM signer_nonces`).get(),
    Object.assign(Object.create(null), { network: "testnet", signer_identity: signer, last_nonce: Math.max(...sends.map(send => send.nonce)) }));
  assert.equal(new Set(sends.map(send => send.nonce)).size, 2);
  const order_b = z.uuid().parse(db.prepare("SELECT id FROM orders WHERE account_id=? AND exchange_order_id='70'").get(b.target.account_ref)?.id);
  assert.equal((await propose(a.path, { ...a.target, action: "cancel", reason: "wrong account", order_ref: order_b })).state, "refused");

  const cancel = { ...b.target, action: "cancel", reason: "synthetic exit", order_ref: order_b };
  proof_gate = Promise.withResolvers<void>();
  const stale = await approve(b.path, cancel);
  await wait_for_for_tests(() => proof_started);
  assert.equal((await read_auth(b.target.account_ref, "revoke", 1)).revision, 2);
  proof_gate.resolve();
  proof_gate = undefined;
  await wait_for_for_tests(() => was_delayed(stale.item));
  assert.equal(request_count(), 2);
  assert.equal(status(stale.item), undefined);
  assert.equal((await read_auth(b.target.account_ref, "grant", 2)).revision, 3);
  grants.find(grant => grant.account_address === child_b)!.read_revision = 3;
  accesses.find(access => access.account_address === child_b)!.read_revision = 3;
  await stop_core();
  core = await start(signing_env());
  assert.equal((await post(b.path, stale.view.approve, stale.id)).state, "approved");
  assert.equal((await post(b.path, stale.view.approve)).state, "refused");
  const canceled = await approve(b.path, cancel);
  await wait_for_for_tests(() => status(canceled.item) === "succeeded", 8000);
  assert.equal(status(stale.item), undefined);
  assert.equal(request_count(), 3);

  positions.set(child_b, "0.001");
  const modes_before_exit = calls.filter(call => call.type === "userAbstraction" && call.user === child_b).length;
  const reduction = await approve(b.path, { ...b.place, side: "sell", position_effect: "reduce", method: { ...limit, time_in_force: "IOC" } });
  await wait_for_for_tests(() => status(reduction.item) === "response_lost", 8000);
  assert.equal(calls.filter(call => call.type === "userAbstraction" && call.user === child_b).length, modes_before_exit);
  assert.equal(request_count(), 4);
  assert.equal(sends[2]?.account, child_b);
  assert.equal(sends[2]?.action, "cancel");
  assert.equal(sends[3]?.account, child_b);
  await stop_core();
  hide_ioc = false;
  const reconciler = run_entry_for_tests(entry, ["--roles=reconciler"], { ...fixture, HRAFN_DB_PATH: app.db,
    HRAFN_HL_TESTNET_READ: JSON.stringify(accesses.filter(access => access.account_address !== master)) });
  t.after(async () => { reconciler.child.kill("SIGTERM"); await reconciler.finished; });
  await wait_for_for_tests(() => reconciler.stdout.includes("reconciler_ready") && status(reduction.item) === "succeeded", 8000);
  assert.equal(request_count(), 4);
  const fill_ids = db.prepare(`SELECT f.exchange_fill_id,o.exchange_order_id FROM fills f JOIN orders o ON o.id=f.order_id
    WHERE f.account_id=? AND o.account_id=f.account_id`);
  for (const [account_ref, wallet] of [[a.target.account_ref, child_a], [b.target.account_ref, child_b]] as const) {
    const observed = fills.get(wallet);
    assert.ok(observed);
    assert.deepEqual(fill_ids.all(account_ref).map(row => [row.exchange_fill_id, row.exchange_order_id]),
      [[`BTC:${observed.time}:9`, String(observed.order.oid)]]);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM orders WHERE account_id=?").get(main.target.account_ref)?.n, 0);
  reconciler.child.kill("SIGTERM");
  assert.equal((await reconciler.finished).status, 0);
  core = await start(signing_env());
  const notifications = async (path: string) => session_history_page.pick({ execution_notifications: true })
    .parse(await (await app.api(path)).json()).execution_notifications;
  for (const [path, item_ref] of [[a.path, grouped.approve.args.item_refs[0]], [b.path, reduction.item]] as const) {
    const notices = (await notifications(path))?.filter(notice => notice.kind === "fill");
    assert.deepEqual(notices?.map(notice => [notice.item_ref, notice.delivery]), [[item_ref, "available"]]);
  }
  assert.equal((await post(b.path, reduction.view.approve, reduction.id)).state, "approved");
  const clear = choice.parse(await post(b.path, { kind: "account_unbind", binding_ref: b.target.binding_ref }));
  assert.equal((await post(b.path, clear.approve)).state, "closing");
  await wait_for_for_tests(() => db.prepare("SELECT status FROM account_bindings WHERE id=?").get(b.target.binding_ref)?.status === "closed");
  assert.equal(request_count(), 4);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 4);
  assert.ok(sends.slice(2).every(send => send.nonce > Math.max(sends[0]!.nonce, sends[1]!.nonce)));
});
