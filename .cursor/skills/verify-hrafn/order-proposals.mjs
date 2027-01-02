import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const invalid_arguments = { exit: 2, code: "INVALID_ARGUMENTS" };
const not_found = { exit: 9, code: "NOT_FOUND" };
const conflict = { exit: 10, code: "IDEMPOTENCY_CONFLICT" };
const uuid = z.uuid();
const three_refs = z.tuple([uuid, uuid, uuid]);

export async function verify_order_proposals({ cli, db_path, start_core, stop_core }) {
  const post = (ref, body, id = randomUUID(), options) => cli(["session", ref, "--request-id", id], {
    input: JSON.stringify(body), ...options,
  });
  const create = { name: "Synthetic order selection" };
  const session = await post("new", create);
  assert.equal(session.state, "created");
  const ref = uuid.parse(session.session_ref);
  const write = (body, id, options) => post(ref, body, id, options);
  const view_args = (view_ref) => ["session", ref, "--view", view_ref];
  const read = (view_ref) => cli(view_args(view_ref));

  const system = await write({ kind: "system_version", content: {
    trading_logic: "Review synthetic orders", entry_exit_conditions: "Review the displayed items",
    position_management: "Review each order separately",
  } });
  assert.equal(system.state, "presented");
  const version = await write(system.approve);
  assert.equal(version.state, "confirmed");
  const system_version_ref = uuid.parse(version.version_ref);
  const account_ref = "demo-open";
  const binding = await write({ kind: "account_bind", account_ref });
  assert.equal(binding.state, "presented");
  const active = await write(binding.approve);
  assert.equal(active.state, "active");
  const binding_ref = uuid.parse(active.binding_ref);

  const order = (market) => ({
    action: "place", account_ref, binding_ref, system_version_ref, market, side: "buy", position_effect: "reduce",
    quantity: { kind: "absolute", quantity: "0.1234567890123456789", unit: "base" },
    method: { kind: "market" }, protections: [], account_impact: "未知",
  });
  const original_items = [order("BTC"), order("ETH"), order("SOL")];
  const draft = await write({ kind: "order", items: original_items });
  assert.equal(draft.state, "presented");
  const proposal_ref = uuid.parse(draft.proposal_ref);
  const original_ref = uuid.parse(draft.approve.args.view_ref);
  const original = await read(original_ref);
  assert.partialDeepStrictEqual(original, { proposal_ref, view_ref: original_ref, revision: 1, current: true,
    text: draft.text, approve: draft.approve });
  assert.match(original.text, /BTC.*买入减仓/u);
  assert.match(original.text, /0\.1234567890123456789/u);
  const [btc, eth, sol] = three_refs.parse(original.approve.args.item_refs);
  assert.deepEqual(original.items, original_items.map((intent, index) => ({
    item_ref: [btc, eth, sol][index], kind: "order", intent, status: "proposed",
  })));

  const replacement = { ...original_items[1], side: "sell" };
  const revised = await write({ kind: "replace_proposal_items", args: {
    proposal_ref, expected_view_ref: original_ref, retained_item_refs: [btc, sol],
    replacements: [{ kind: "replace", old_item_refs: [eth], new_items: [replacement] }],
  } });
  assert.equal(revised.state, "presented");
  const current_ref = uuid.parse(revised.approve.args.view_ref);
  assert.notEqual(current_ref, original_ref);
  const previous = await read(original_ref);
  const current = await read(current_ref);
  const { approve: _original_approve, ...original_readback } = original;
  assert.deepEqual(previous, { ...original_readback, current: false, actionable_item_refs: [],
    items: [original.items[0], { ...original.items[1], status: "superseded" }, original.items[2]] });
  assert.partialDeepStrictEqual(current, { proposal_ref, view_ref: current_ref, revision: 2, current: true,
    text: revised.text, approve: revised.approve });
  assert.match(current.text, /ETH.*卖出减仓/u);
  const [retained_btc, new_eth, retained_sol] = three_refs.parse(current.approve.args.item_refs);
  assert.deepEqual([retained_btc, retained_sol], [btc, sol]);
  assert.ok(![btc, eth, sol].includes(new_eth));
  assert.deepEqual(current.items, [original.items[0], {
    item_ref: new_eth, kind: "order", intent: replacement, status: "proposed",
  }, original.items[2]]);

  const select = (view, item_refs) => ({ ...view.approve, args: { ...view.approve.args, item_refs } });
  const chosen = select(current, [btc, sol]);
  assert.deepEqual(chosen, { kind: "record_order_confirmation", args: {
    view_ref: current_ref, item_refs: [btc, sol], decision: "approve",
  } });
  const malformed_exit = await cli(view_args("invalid"), invalid_arguments);
  const missing_exit = await cli(view_args(randomUUID()), not_found);
  const other = await post("new", { name: "Other synthetic Session" });
  assert.equal(other.state, "created");
  const scoped_exit = await cli(["session", uuid.parse(other.session_ref), "--view", current_ref], not_found);
  const invalid_selection_exit = await write(select(current, [btc, eth]), randomUUID(), invalid_arguments);
  const stale_selection = select(original, [btc]);
  const stale_id = randomUUID();
  const stale = await write(stale_selection, stale_id);
  assert.partialDeepStrictEqual(stale, { state: "refused", reason: "stale_view" });

  const accepted = await cli(["send", "--scope", `session:${ref}`, "--request-id", randomUUID()], {
    input: "Pause approval while I review the synthetic orders.",
  });
  assert.equal(accepted.kind, "accepted");
  const pending_input_ref = uuid.parse(accepted.event_ref);
  const blocked_id = randomUUID();
  const blocked = await write(chosen, blocked_id);
  assert.partialDeepStrictEqual(blocked, { state: "refused", reason: "pending_text", pending_input_ref });
  const read_jobs = () => {
    using db = new DatabaseSync(db_path, { readOnly: true });
    assert.deepEqual({ ...db.prepare(`SELECT (SELECT count(*) FROM orders) AS orders,
      (SELECT count(*) FROM order_attempts) AS order_attempts`).get() }, { orders: 0, order_attempts: 0 });
    return db.prepare("SELECT id,item_id,status,scope_id FROM jobs WHERE kind='submit_order' ORDER BY item_id")
      .all().map((row) => ({ ...row }));
  };
  assert.deepEqual(read_jobs(), []);
  const { approve: _current_approve, ...current_readback } = current;
  assert.deepEqual(await read(current_ref), { ...current_readback, actionable_item_refs: [] });
  assert.partialDeepStrictEqual(await write({ kind: "withdraw_text", input_ref: pending_input_ref }), { state: "withdrawn" });
  assert.deepEqual(await write(chosen, blocked_id), blocked);

  const approve_id = randomUUID();
  const approved = await write(chosen, approve_id);
  assert.partialDeepStrictEqual(approved, { state: "approved", proposal_ref, view_ref: current_ref, item_refs: [btc, sol] });
  uuid.parse(approved.decision_ref);
  const jobs = read_jobs();
  assert.deepEqual(jobs.map(({ item_id, status, scope_id }) => ({ item_id, status, scope_id })),
    [btc, sol].sort().map((item_id) => ({ item_id, status: "queued", scope_id: accepted.scope_ref })));
  assert.equal(new Set(jobs.map(({ id }) => uuid.parse(id))).size, 2);
  const approved_view = { ...current, actionable_item_refs: [new_eth], approve: select(current, [new_eth]), items: [
    { ...current.items[0], status: "approved" }, current.items[1], { ...current.items[2], status: "approved" },
  ] };
  assert.deepEqual(await read(current_ref), approved_view);

  await stop_core();
  const stopped_exit = await cli(view_args(current_ref), { exit: 11, code: "API_UNAVAILABLE" });
  await start_core();
  assert.deepEqual(await read(current_ref), approved_view);
  assert.deepEqual(await write(chosen, approve_id), approved);
  assert.deepEqual(await write(chosen, blocked_id), blocked);
  assert.deepEqual(await write(stale_selection, stale_id), stale);
  const changed_exit = await write(select(current, [new_eth]), approve_id, conflict);
  const duplicate = await write(chosen);
  assert.partialDeepStrictEqual(duplicate, { state: "refused", reason: "already_decided" });
  assert.deepEqual(await read(current_ref), approved_view);
  const persisted_jobs = read_jobs();
  assert.deepEqual(persisted_jobs, jobs);
  console.log(`order-proposals views=2 current_revision=${current.revision} stale=${stale.reason} barrier=${blocked.reason} selected=${approved.item_refs.length} unselected=proposed jobs=${persisted_jobs.length} job_ids_after_restart=same approval_replay=same refusal_replay=same duplicate=${duplicate.reason} orders=0 order_attempts=0`);
  console.log(`order-proposals malformed_view_exit=${malformed_exit} invalid_selection_exit=${invalid_selection_exit} missing_view_exit=${missing_exit} cross_session_exit=${scoped_exit} changed_body_exit=${changed_exit} stopped_exit=${stopped_exit}`);
}
