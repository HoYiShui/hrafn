import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { computeAddress } from "ethers";
import { z } from "zod";
import type { TestnetGrant } from "../../src/contracts/hl-testnet.js";
import { order_publication, type OrderSelection } from "../../src/contracts/order-proposals.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const entry = "tests/scenarios/hyperliquid-testnet-process.ts";
const response_body = z.looseObject({});
const publication = z.object({ ...order_publication.shape, actionable_item_refs: z.array(z.uuid()) });
const approval_display = z.object({ approve: response_body });
const account_address = `0x${"a".repeat(40)}`;
const fixture_key = `0x${createHash("sha256").update("synthetic proposal revisions").digest("hex")}`;
const signer_address = computeAddress(fixture_key).toLowerCase();

async function setup_proposals_for_tests(t: TestContext) {
  const app = await create_core_fixture_for_tests(t);
  const account_ref = randomUUID();
  const grant: TestnetGrant = { grant_ref: randomUUID(), account_ref, account_address, signer_address,
    read_revision: 1, starts_at_ms: Date.now() - 1000, expires_at_ms: Date.now() + 60_000, market: "BTC",
    max_order_usdc: "100", max_total_usdc: "150", max_actions: 4, allow_cancel: true };
  const sends: { cloid: string; price: string }[] = [];
  const failures: unknown[] = [];
  let can_submit = false;
  let visible = false;
  let created_at = 0;
  let status_reads = 0;
  const mock = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = response_body.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const respond = (value: unknown) => res.end(JSON.stringify(value));
      if (req.url === "/exchange") {
        const { orders: [order] } = z.object({ type: z.literal("order"),
          orders: z.tuple([z.object({ c: z.string(), p: z.string() })]) }).parse(body.action);
        sends.push({ cloid: order.c, price: order.p });
        created_at = Date.now();
        // Lose the reply on restart. Only the independent order lookup can settle it.
        return;
      }
      assert.equal(req.url, "/info");
      switch (body.type) {
        case "metaAndAssetCtxs": return respond([{ universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50000" }]]);
        case "clearinghouseState": return respond({ time: Date.now(), withdrawable: "1000", assetPositions: [] });
        case "l2Book": return respond({ coin: "BTC", time: Date.now(), levels: [[{ px: "50000", sz: "1" }], [{ px: "50001", sz: "1" }]] });
        case "openOrders": return respond(can_submit ? [] : [{ coin: "BTC" }]);
        case "extraAgents": return respond([{ address: signer_address, validUntil: Date.now() + 60_000 }]);
        case "orderStatus": {
          status_reads++;
          const sent = sends.find(order => order.cloid === body.oid);
          if (!visible || !sent) return respond({ status: "unknownOid" });
          return respond({ status: "order", order: { status: "open", statusTimestamp: created_at,
            order: { coin: "BTC", side: "B", limitPx: sent.price, sz: "0.001", origSz: "0.001", oid: 81,
              timestamp: created_at, cloid: sent.cloid, isTrigger: false, triggerPx: "0", reduceOnly: false,
              isPositionTpsl: false, children: [] } } });
        }
        case "userFillsByTime": return respond([]);
        default: throw new Error(`Unexpected fixture request: ${body.type}`);
      }
    } catch (error) {
      failures.push(error);
      res.statusCode = 500;
      res.end();
    }
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => { mock.closeAllConnections(); mock.close(); assert.deepEqual(failures, []); });
  const address = mock.address();
  assert.ok(address && typeof address !== "string");
  const start = (current_grant = grant) => app.start({ HRAFN_HL_TESTNET_EXECUTE: "true",
    HRAFN_HL_TESTNET_GRANT: JSON.stringify(current_grant), HRAFN_HL_TESTNET_SIGNING_KEY: fixture_key,
    HL_TESTNET_FIXTURE_URL: `http://127.0.0.1:${address.port}`, HRAFN_HL_READ_REF: account_ref,
    HYPERLIQUID_NETWORK: "TESTNET", HYPERLIQUID_ACCOUNT_ADDRESS: account_address }, entry);
  let core = await start();
  async function restart(current_grant = grant) {
    core.child.kill("SIGTERM");
    const stopped = await core.finished;
    assert.equal(stopped.status, 0, stopped.stderr);
    core = await start(current_grant);
  }
  async function post(path: string, body: object, id: string = randomUUID()) {
    const response = await app.api(path, { method: "POST", body, id });
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response_body.parse(await response.json());
  }
  const authorization = `/v1/accounts/${account_ref}/read-authorization`;
  assert.equal((await post(authorization, { action: "grant", expected_revision: 0, confirmed: true })).revision, 1);
  const session = z.uuid().parse((await post("/v1/sessions", { name: "Synthetic Testnet proposal revisions" })).session_ref);
  const path = `/v1/sessions/${session}`;
  const send = (body: object, id?: string) => post(path, body, id);
  const system = approval_display.parse(await send({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }));
  const system_version_ref = z.uuid().parse((await send(system.approve)).version_ref);
  const binding = approval_display.parse(await send({ kind: "account_bind", account_ref }));
  const binding_ref = z.uuid().parse((await send(binding.approve)).binding_ref);
  const intent = (price: string) => ({ action: "place", account_ref, binding_ref, system_version_ref, market: "BTC", side: "buy",
    position_effect: "increase", account_impact: "synthetic", protections: [],
    quantity: { kind: "absolute", quantity: "0.001", unit: "base" }, method: { kind: "limit", price, time_in_force: "GTC" } });
  const draft = async (...prices: string[]) => publication.parse(await send({ kind: "order", items: prices.map(intent) }));
  const revise = (view: z.infer<typeof publication>, retained_item_refs: string[], replacements: object[]) =>
    send({ kind: "replace_proposal_items", args: { proposal_ref: view.proposal_ref, expected_view_ref: view.approve.args.view_ref,
      retained_item_refs, replacements } });
  const confirm = (view: z.infer<typeof publication>, item: string, decision: OrderSelection["decision"] = "approve", id?: string) =>
    send({ ...view.approve, args: { ...view.approve.args, item_refs: [item], decision } }, id);
  const db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  t.after(() => db.close());
  const item = (id: string) => db.prepare("SELECT status,approval_decision_id,approved_view_id,superseded_by_view_id FROM proposal_items WHERE id=?").get(id);
  const job = (id: string) => db.prepare("SELECT id,status,available_at,created_at FROM jobs WHERE kind='submit_order' AND item_id=?").get(id);
  const attempts = () => db.prepare("SELECT item_id,status,client_order_id FROM order_attempts ORDER BY rowid").all();
  const preflight_blocked = (id: string) => Number(job(id)?.available_at) > Number(job(id)?.created_at);
  return { draft, revise, confirm, intent, item, job, attempts, sends, restart, grant, preflight_blocked, send,
    send_text: (text: string) => post(`/v1/messages?scope=session:${session}`, { text }),
    allow_submission() { can_submit = true; }, reveal_order() { visible = true; }, status_reads: () => status_reads };
}

function remove(item_ref: string) { return { kind: "remove", old_item_refs: [item_ref] }; }

test("a retained Testnet item submits once under its original approval after removing a sibling", { timeout: 25_000 }, async t => {
  const f = await setup_proposals_for_tests(t);
  const first = await f.draft("49000", "48000", "47000");
  const [a, b, c] = z.tuple([z.uuid(), z.uuid(), z.uuid()]).parse(first.approve.args.item_refs);
  const approval_id = randomUUID();
  const approved = await f.confirm(first, a, "approve", approval_id);
  assert.equal(approved.state, "approved");
  await wait_for_for_tests(() => f.preflight_blocked(a));
  const original_job = f.job(a)?.id;
  const original_item = f.item(a);
  assert.deepEqual(f.attempts(), []);

  const second = publication.parse(await f.revise(first, [a, c], [remove(b)]));
  assert.deepEqual(second.approve.args.item_refs, [a, c]);
  assert.deepEqual(second.actionable_item_refs, [c]);
  assert.match(second.text, /已批准/u);
  assert.equal(f.item(b)?.status, "superseded");
  assert.deepEqual(f.item(a), original_item);
  assert.equal(f.job(a)?.id, original_job);
  assert.equal((await f.confirm(first, a)).reason, "stale_view");
  assert.equal((await f.confirm(first, a, "reject")).reason, "stale_view");
  assert.equal((await f.confirm(second, a)).reason, "already_decided");
  const pending = z.uuid().parse((await f.send_text("请暂待核实")).event_ref);
  assert.equal((await f.confirm(second, c)).reason, "pending_text");
  assert.equal((await f.send({ kind: "withdraw_text", input_ref: pending })).state, "withdrawn");
  assert.equal(f.job(c), undefined);
  assert.equal(f.sends.length, 0);

  f.allow_submission();
  await f.restart();
  await wait_for_for_tests(() => f.sends.length > 0, 4500);
  assert.deepEqual(f.sends.map(order => order.price), ["49000"]);
  assert.equal(f.item(a)?.status, "executing");
  assert.equal((await f.revise(second, [c], [remove(a)])).reason, "item_not_applicable");
  assert.equal((await f.confirm(second, a, "reject")).reason, "already_decided");
  const third = publication.parse(await f.revise(second, [a], [{ kind: "replace", old_item_refs: [c], new_items: [f.intent("46000")] }]));
  const [retained, replacement] = z.tuple([z.uuid(), z.uuid()]).parse(third.approve.args.item_refs);
  assert.equal(retained, a);
  assert.notEqual(replacement, c);
  assert.deepEqual(third.actionable_item_refs, [replacement]);
  assert.equal(f.item(replacement)?.approval_decision_id, null);
  assert.equal(f.job(replacement), undefined);
  assert.deepEqual(await f.confirm(first, a, "approve", approval_id), approved);
  assert.equal((await f.confirm(third, a)).reason, "already_decided");

  f.reveal_order();
  await f.restart();
  await wait_for_for_tests(() => f.item(a)?.status === "completed");
  assert.ok(f.status_reads() > 0);
  assert.equal(f.item(a)?.approval_decision_id, approved.decision_ref);
  assert.equal(f.item(a)?.approved_view_id, first.approve.args.view_ref);
  assert.deepEqual(f.attempts().map(attempt => attempt.item_id), [a]);
  assert.equal(f.job(a)?.status, "succeeded");
  assert.deepEqual(f.sends.map(order => order.price), ["49000"]);
});

test("a changed Testnet basis retires an unsent approval and a replacement needs its own approval", { timeout: 18_000 }, async t => {
  const f = await setup_proposals_for_tests(t);
  const first = await f.draft("49000", "48000", "47000");
  const [a, b, c] = z.tuple([z.uuid(), z.uuid(), z.uuid()]).parse(first.approve.args.item_refs);
  const approved = await f.confirm(first, a);
  assert.equal(approved.state, "approved");
  await wait_for_for_tests(() => f.preflight_blocked(a));
  const renewed_grant = { ...f.grant, max_total_usdc: "140" };
  await f.restart(renewed_grant);
  const second = publication.parse(await f.revise(first, [a, c], [remove(b)]));
  assert.match(second.text, /原批准已失效/u);
  assert.deepEqual(second.actionable_item_refs, []);
  assert.equal(f.item(a)?.status, "superseded");
  assert.equal(f.item(a)?.approval_decision_id, approved.decision_ref);
  assert.equal(f.item(a)?.approved_view_id, first.approve.args.view_ref);
  assert.equal(f.item(a)?.superseded_by_view_id, second.approve.args.view_ref);
  assert.equal(f.job(a)?.status, "cancelled");
  assert.equal((await f.confirm(first, a)).reason, "stale_view");
  assert.equal((await f.confirm(second, a)).reason, "needs_new_item");
  const third = publication.parse(await f.revise(second, [c], [{ kind: "replace", old_item_refs: [a], new_items: [f.intent("48500")] }]));
  const [replacement, retained] = z.tuple([z.uuid(), z.uuid()]).parse(third.approve.args.item_refs);
  assert.notEqual(replacement, a);
  assert.equal(retained, c);
  assert.deepEqual(third.actionable_item_refs, [replacement]);
  assert.equal(f.item(a)?.superseded_by_view_id, second.approve.args.view_ref);
  assert.equal(f.item(replacement)?.approval_decision_id, null);
  assert.equal(f.job(replacement), undefined);
  const new_approval = await f.confirm(third, replacement);
  assert.equal(new_approval.state, "approved");
  assert.notEqual(new_approval.decision_ref, approved.decision_ref);
  assert.equal(f.item(replacement)?.approved_view_id, third.approve.args.view_ref);
  const fourth = publication.parse(await f.revise(third, [replacement], [remove(c)]));
  assert.match(fourth.text, /撤回可回复 \/choose reject 1/u);
  assert.equal((await f.confirm(third, replacement, "reject")).reason, "stale_view");
  assert.equal((await f.confirm(fourth, replacement, "reject")).state, "rejected");
  assert.equal(f.job(replacement)?.status, "cancelled");
  f.allow_submission();
  await f.restart(renewed_grant);
  assert.equal((await f.confirm(fourth, replacement)).reason, "already_decided");
  assert.deepEqual(f.attempts(), []);
  assert.equal(f.sends.length, 0);
});
