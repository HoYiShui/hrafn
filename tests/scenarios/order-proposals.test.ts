import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests } from "./core-fixture.js";

const system = { kind: "system_version", content: { trading_logic: "synthetic", entry_exit_conditions: "synthetic",
  position_management: "synthetic" } };
const display = z.object({ state: z.literal("presented"), text: z.string(), approve: z.object({ kind: z.string(), args: z.looseObject({
  view_ref: z.uuid() }) }) });

async function post(app: Awaited<ReturnType<typeof create_core_fixture_for_tests>>, session: string, body: object, id = randomUUID()) {
  const response = await app.api(`/v1/sessions${session && `/${session}`}`, { method: "POST", id, body });
  return { status: response.status, body: z.looseObject({}).parse(await response.json()) };
}

const quantity = { kind: "absolute", quantity: "0.1234567890123456789", unit: "base" };
const order = (account_ref: string, binding_ref: string, system_version_ref: string, market: string) => ({
  action: "place", account_ref, binding_ref, system_version_ref, market, side: "buy", position_effect: "reduce",
  quantity, method: { kind: "market" }, protections: [], account_impact: "未知",
});

test("HTTP seals specific orders and refuses a retained item from the preceding display", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  const created = await post(app, "", { name: "order proposal" });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const session = z.uuid().parse(created.body.session_ref);
  const version = z.uuid().parse((await post(app, session, display.parse((await post(app, session, system)).body).approve)).body.version_ref);
  const binding = z.uuid().parse((await post(app, session, display.parse((await post(app, session, {
    kind: "account_bind", account_ref: "demo-open",
  })).body).approve)).body.binding_ref);
  const draft = await post(app, session, { kind: "order", items: [order("demo-open", binding, version, "BTC"),
    order("demo-open", binding, version, "ETH")] });
  assert.equal(draft.status, 200, "the current Session should publish the requested order display");
  const first = display.parse(draft.body);
  assert.match(first.text, /BTC.*买入.*减仓/u);
  assert.match(first.text, /0\.1234567890123456789/u);
  const [btc, eth] = z.tuple([z.uuid(), z.uuid()]).parse(first.approve.args.item_refs);
  const proposal_ref = z.uuid().parse(draft.body.proposal_ref);
  const confirm = (view_ref: string, item_refs: string[], decision = "approve") => ({
    kind: "record_order_confirmation", args: { view_ref, item_refs, decision },
  });
  const change = (replacements: object[], retained_item_refs: string[]) => ({ kind: "replace_proposal_items", args: {
    proposal_ref, expected_view_ref: first.approve.args.view_ref, replacements, retained_item_refs,
  } });
  const removal = await post(app, session, change([{ kind: "remove", old_item_refs: [btc, eth] }], []));
  assert.equal(removal.body.state, "refused");
  const scope = `session:${session}`;
  const rejected_id = randomUUID();
  const pending = await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id: randomUUID(), body: { text: "修改 ETH" } });
  assert.equal(pending.status, 201);
  const pending_ref = z.object({ event_ref: z.uuid() }).parse(await pending.json()).event_ref;
  const blocked = await post(app, session, confirm(first.approve.args.view_ref, [btc]), rejected_id);
  assert.equal(blocked.body.pending_input_ref, pending_ref);
  assert.equal((await post(app, session, { kind: "withdraw_text", input_ref: pending_ref })).body.state, "withdrawn");
  const second = display.parse((await post(app, session, change([{ kind: "replace", old_item_refs: [eth],
    new_items: [{ ...order("demo-open", binding, version, "ETH"), side: "sell" }] }], [btc]))).body);
  const [retained, replacement] = z.tuple([z.uuid(), z.uuid()]).parse(second.approve.args.item_refs);
  assert.equal(retained, btc);
  assert.notEqual(replacement, eth);
  assert.deepEqual(await post(app, session, confirm(first.approve.args.view_ref, [btc]), rejected_id), blocked);
  assert.equal((await post(app, session, confirm(first.approve.args.view_ref, [eth]), rejected_id)).status, 409);
  assert.equal((await post(app, session, confirm(first.approve.args.view_ref, [btc]))).body.reason, "stale_view");
  const read = await app.api(`/v1/sessions/${session}/views/${first.approve.args.view_ref}`);
  assert.equal(read.status, 200);
  assert.equal(display.parse(await read.json()).text, first.text);
  const accepted = await post(app, session, confirm(second.approve.args.view_ref, [btc]));
  assert.equal(accepted.body.state, "approved");
  using db = new DatabaseSync(app.db, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT item_id,status,payload_json FROM jobs WHERE kind='submit_order'").all().map(row => ({ ...row })),
    [{ item_id: btc, status: "queued", payload_json: "{}" }]);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});
