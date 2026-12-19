import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { computeAddress } from "ethers";
import { LosslessNumber, parse, stringify } from "lossless-json";
import { z } from "zod";
import type { TestnetGrant } from "../../src/contracts/hl-testnet.js";
import { order_publication } from "../../src/contracts/order-proposals.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_testnet_credential_for_tests } from "./hyperliquid-testnet-credentials.js";

const account_address = `0x${"a".repeat(40)}`;
const synthetic_key = `0x${createHash("sha256").update("offline cancel preflight fixture").digest("hex")}`;
const signer_address = computeAddress(synthetic_key).toLowerCase();
const oid = "9007199254741001";
const entry = "tests/scenarios/hyperliquid-testnet-process.ts";
const response_body = z.looseObject({});
const publication = z.object(order_publication.shape);
const approval_display = z.object({ approve: response_body });
const cases = ["filled", "marginCanceled", "already-recorded", "missing", "conflict", "wrong-order", "network", "revoked"] as const;

for (const scenario of cases) test(`Testnet cancel preflight: ${scenario}`, { timeout: 20_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const account_ref = randomUUID();
  const grant: TestnetGrant = { grant_ref: randomUUID(), account_ref, account_address, signer_address, read_revision: 1,
    starts_at_ms: Date.now() - 1000, expires_at_ms: Date.now() + 60_000, market: "BTC",
    max_order_usdc: "100", max_total_usdc: "100", max_actions: 2, allow_cancel: true };
  const filled = scenario === "filled";
  const terminal = filled || scenario === "marginCanceled" || scenario === "already-recorded";
  const native_terminal = filled ? "filled" : "marginCanceled";
  let created_at = 0;
  let terminal_at = 0;
  let cloid = "";
  let preflights = 0;
  let snapshots = 0;
  let release_status = () => {};
  const wait_for_revocation = new Promise<void>(resolve => { release_status = resolve; });
  const writes: string[] = [];
  const failures: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = Buffer.concat(chunks).toString("utf8");
      const query = response_body.parse(parse(request));
      const respond = (body: unknown) => res.end(stringify(body));
      if (req.url === "/exchange") {
        const action = z.object({ type: z.string() }).parse(query.action);
        writes.push(action.type);
        assert.equal(action.type, "order");
        const { orders: [order] } = z.object({ orders: z.array(z.object({ c: z.string() })).length(1) }).parse(query.action);
        assert.ok(order);
        cloid = order.c;
        created_at = Date.now();
        respond({ status: "ok", response: { type: "order", data: { statuses: [{ resting: { oid: new LosslessNumber(oid) } }] } } });
        return;
      }
      assert.equal(req.url, "/info");
      if (query.type !== "metaAndAssetCtxs" && query.type !== "l2Book") assert.equal(query.user, account_address);
      if (query.type === "metaAndAssetCtxs") respond([{ universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50000" }]]);
      else if (query.type === "userAbstraction") respond("default");
      else if (query.type === "clearinghouseState") respond({ time: Date.now(), withdrawable: "1000", assetPositions: [] });
      else if (query.type === "l2Book") respond({ time: Date.now(), coin: "BTC", levels: [[{ px: "50000", sz: "1" }], [{ px: "50001", sz: "1" }]] });
      else if (query.type === "openOrders") respond(created_at && !terminal_at ? [{ coin: "BTC" }] : []);
      else if (query.type === "extraAgents") {
        snapshots++;
        respond([{ address: signer_address, validUntil: Date.now() + 60_000 }]);
      } else if (query.type === "orderStatus") {
        const preflight = query.oid instanceof LosslessNumber;
        if (preflight) {
          assert.equal(query.oid?.toString(), oid);
          preflights++;
          terminal_at ||= Date.now();
          if (scenario === "network") { req.socket.destroy(); return; }
          if (scenario === "missing" || (scenario === "already-recorded" && preflights === 1)) {
            respond({ status: "unknownOid" });
            return;
          }
          if (scenario === "revoked") await wait_for_revocation;
        } else assert.equal(query.oid, cloid);
        const is_terminal = terminal_at > 0 && (preflight || terminal);
        respond({ status: "order", order: { status: is_terminal ? native_terminal : "open",
          statusTimestamp: is_terminal ? terminal_at : created_at, order: { coin: "BTC", side: "B", limitPx: "50000",
            sz: is_terminal && filled ? "0" : "0.0007", origSz: "0.001",
            oid: new LosslessNumber(preflight && scenario === "wrong-order" ? "9007199254741002" : oid), timestamp: created_at,
            cloid: preflight && scenario === "conflict" ? `0x${"b".repeat(32)}` : cloid, isTrigger: false, triggerPx: "0",
            reduceOnly: false, isPositionTpsl: false, children: [] } } });
      } else {
        assert.equal(query.type, "userFillsByTime");
        const fill = { coin: "BTC", side: "B", px: "50000", sz: "0.0003", oid: new LosslessNumber(oid), time: created_at,
          tid: 7, hash: `0x${"7".repeat(64)}`, fee: "0.01", feeToken: "USDC" };
        respond(filled && terminal_at ? [fill, { ...fill, time: terminal_at, sz: "0.0007", tid: 8 }] : [fill]);
      }
    } catch (error) {
      failures.push(error);
      res.statusCode = 500;
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { release_status(); server.closeAllConnections(); server.close(); assert.deepEqual(failures, []); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const credential = create_testnet_credential_for_tests(app.db, synthetic_key);
  const env = { ...credential, HRAFN_HL_TESTNET_EXECUTE: "true", HRAFN_HL_TESTNET_GRANT: JSON.stringify(grant),
    HL_TESTNET_FIXTURE_URL: `http://127.0.0.1:${address.port}`,
    HRAFN_HL_READ_REF: account_ref, HYPERLIQUID_NETWORK: "TESTNET", HYPERLIQUID_ACCOUNT_ADDRESS: account_address };
  const core = await app.start(env, entry);
  const post = async (path: string, body: object) => response_body.parse(await (await app.api(path,
    { method: "POST", body, id: randomUUID() })).json());
  const authorization = `/v1/accounts/${account_ref}/read-authorization`;
  assert.equal((await post(authorization, { action: "grant", expected_revision: 0, confirmed: true })).revision, 1);
  const session_ref = z.uuid().parse((await post("/v1/sessions", { name: "Synthetic cancellation" })).session_ref);
  const path = `/v1/sessions/${session_ref}`;
  const system = approval_display.parse(await post(path, { kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }));
  const system_version_ref = z.uuid().parse((await post(path, system.approve)).version_ref);
  const binding = approval_display.parse(await post(path, { kind: "account_bind", account_ref }));
  const binding_ref = z.uuid().parse((await post(path, binding.approve)).binding_ref);
  const place = publication.parse(await post(path, { kind: "order", items: [{ action: "place", account_ref, binding_ref,
    system_version_ref, market: "BTC", side: "buy", position_effect: "increase", account_impact: "synthetic", protections: [],
    quantity: { kind: "absolute", quantity: "0.001", unit: "base" }, method: { kind: "limit", price: "50000", time_in_force: "GTC" } }] }));
  assert.equal((await post(path, place.approve)).state, "approved");
  using db = new DatabaseSync(app.db, { readOnly: true });
  const order = () => db.prepare("SELECT id,status,filled_quantity,last_observation_id FROM orders").get();
  const fills = () => db.prepare("SELECT id,quantity,observation_id FROM fills ORDER BY executed_at,exchange_fill_id").all();
  await wait_for_for_tests(() => order()?.status === "partially_filled" && fills().length === 1);
  const original_fill = fills()[0];
  const nonce = () => db.prepare("SELECT last_nonce FROM signer_nonces").get()?.last_nonce;
  const original_nonce = nonce();
  const cancel = publication.parse(await post(path, { kind: "order", items: [{ action: "cancel", account_ref, binding_ref,
    order_ref: order()?.id, reason: "synthetic preflight" }] }));
  const item_ref = z.uuid().parse(cancel.approve.args.item_refs[0]);
  const item = () => db.prepare("SELECT status,execution_json FROM proposal_items WHERE id=?").get(item_ref);
  const job = () => db.prepare("SELECT status,available_at,created_at FROM jobs WHERE kind='submit_order' AND item_id=?").get(item_ref);
  assert.equal(job(), undefined);
  assert.equal(preflights, 0);
  assert.equal((await post(path, cancel.approve)).state, "approved");
  await wait_for_for_tests(() => preflights > 0);
  if (scenario === "revoked") {
    assert.equal((await post(authorization, { action: "revoke", expected_revision: 1, confirmed: true })).revision, 2);
    release_status();
  }
  if (terminal) {
    await wait_for_for_tests(() => item()?.status === "failed", 4500).catch(error => {
      throw new Error(`cancel stayed ${item()?.status}; submit job ${job()?.status}; order ${order()?.status}`, { cause: error });
    });
    assert.equal(job()?.status, "cancelled");
    const execution = z.object({ state: z.literal("failed"), reason: z.literal("target_already_terminal"),
      observation_ref: z.uuid() }).parse(JSON.parse(z.string().parse(item()?.execution_json)));
    assert.equal(order()?.status, filled ? "filled" : "cancelled");
    const evidence = db.prepare("SELECT source,content_json FROM context_records WHERE id=?").get(execution.observation_ref);
    assert.equal(evidence?.source, "hyperliquid:testnet:rest_order_status");
    const observation = z.object({ lookup: z.object({ kind: z.literal("oid"), value: z.literal(oid) }),
      fact: z.object({ native_status: z.literal(native_terminal) }) }).safeParse(JSON.parse(z.string().parse(evidence?.content_json)));
    assert.ok(observation.success, observation.error?.message);
    if (filled) await wait_for_for_tests(() => fills().length === 2);
    assert.equal(fills().length, filled ? 2 : 1);
    const read_anomalies = async () => {
      const history = await app.api(path);
      assert.equal(history.status, 200);
      const notices = z.object({ execution_notifications: z.array(z.object({ kind: z.string(), delivery: z.string() })).default([]) })
        .parse(await history.json()).execution_notifications;
      return notices.filter(notice => notice.kind === "account_anomaly");
    };
    const expected = filled ? [] : [{ kind: "account_anomaly", delivery: "available" }];
    assert.deepEqual(await read_anomalies(), expected);
    const saved_item = item();
    const saved_fills = fills();
    const saved_preflights = preflights;
    const saved_snapshots = snapshots;
    core.child.kill("SIGTERM");
    assert.equal((await core.finished).status, 0);
    const restarted = await app.start(env, entry);
    await setTimeout(2200);
    assert.deepEqual(item(), saved_item);
    assert.deepEqual(fills(), saved_fills);
    assert.equal(preflights, saved_preflights);
    assert.equal(snapshots, saved_snapshots);
    assert.deepEqual(await read_anomalies(), expected);
    restarted.child.kill("SIGTERM");
    assert.equal((await restarted.finished).status, 0);
    assert.equal(preflights, scenario === "already-recorded" ? 2 : 1);
  } else {
    await wait_for_for_tests(() => Number(job()?.available_at) > Number(job()?.created_at));
    assert.equal(item()?.status, "approved");
    assert.equal(item()?.execution_json, null);
    assert.equal(job()?.status, "queued");
    assert.equal(order()?.status, "partially_filled");
  }
  assert.deepEqual(fills()[0], original_fill);
  assert.deepEqual(writes, ["order"]);
  assert.equal(nonce(), original_nonce);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 1);
});
