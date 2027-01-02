import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { get_private_path } from "../../ops/sqlite-recovery.js";
import { verify_replay_channels, verify_takeover_receipts, type TakeoverEvidence } from "../../ops/takeover.js";
import { session_facts } from "../../src/contracts/facts.js";
import { reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { create_reader_for_tests, create_simulator_for_tests } from "../scenarios/simulator/fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_callback_for_tests, topic_id, user_id } from "../scenarios/telegram-fixture.js";
import { record_topic_intent_for_tests } from "../scenarios/telegram-intent-fixture.js";

const bootstrap = "src/bootstrap/main.ts";
const startup_deadline_ms = 15_000;
const subprocess_env = { TMPDIR: process.env.TMPDIR, TSX_DISABLE_CACHE: "1" };
type LaunchCore = (env: NodeJS.ProcessEnv) => ReturnType<typeof run_entry_for_tests>;

async function create_takeover_core_for_tests(dir: string, launch_core: LaunchCore) {
  mkdirSync(dir, { mode: 0o700 });
  const db = join(dir, "isolated.sqlite");
  const port = await reserve_port_for_tests();
  const token = randomUUID();
  return {
    db, port, token,
    launch: (env: NodeJS.ProcessEnv) => launch_core({ ...env, HRAFN_DB_PATH: db, API_PORT: String(port), API_AUTH_TOKEN: token }),
    api(path: string, { method = "GET", body, id, authorized = true }: {
      method?: string; body?: object; id?: string; authorized?: boolean;
    } = {}) {
      return fetch(`http://127.0.0.1:${port}${path}`, {
        method, redirect: "error", signal: AbortSignal.timeout(6000),
        headers: { authorization: `Bearer ${authorized ? token : "invalid"}`,
          ...(id && { "idempotency-key": id }), ...(body && { "content-type": "application/json" }) },
        ...(body && { body: JSON.stringify(body) }),
      }).catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "TimeoutError") {
          throw new Error(`Timed out on ${method} ${path}`, { cause: error });
        }
        throw error;
      });
    },
  };
}
const receipt = z.object({ event_ref: z.uuid(), scope_ref: z.uuid(), seq: z.int().positive() });
const response_body = z.looseObject({});
const display = z.object({ approve: z.looseObject({ kind: z.string() }) });
const order_display = z.object({ proposal_ref: z.uuid(), approve: z.object({ kind: z.literal("record_order_confirmation"),
  args: z.object({ view_ref: z.uuid(), item_refs: z.array(z.uuid()).nonempty(), decision: z.literal("approve") }) }) });
const approval = z.object({ state: z.literal("approved"), decision_ref: z.uuid() });
const attempt_row = z.object({ id: z.uuid(), item_id: z.uuid(), binding_id: z.uuid(), client_order_id: z.string(),
  operation_key: z.string(), status: z.string() });
const watch_row = z.object({ id: z.uuid(), session_id: z.uuid(), pinned_version_id: z.uuid(), status: z.string(),
  revision: z.int(), trigger_generation: z.int(), next_due_at: z.int().nullable() });
const keyboard = z.object({ inline_keyboard: z.array(z.array(z.object({ callback_data: z.string() }))) });

async function stop_role_for_tests(role: ReturnType<typeof run_entry_for_tests>) {
  if (role.child.exitCode === null && role.child.signalCode === null) role.child.kill("SIGTERM");
  const timer = setTimeout(() => role.child.kill("SIGKILL"), 4000);
  try {
    const result = await role.finished;
    assert.equal(result.status, 0, result.stderr);
  } finally {
    clearTimeout(timer);
  }
}

async function require_status(response: Response, status: number) {
  const path = new URL(response.url).pathname;
  const body: unknown = await response.json().catch((error: unknown) => {
    throw new Error(`Could not read HTTP ${response.status} response from ${path}`, { cause: error });
  });
  if (response.status !== status) {
    const code = z.object({ error: z.object({ code: z.string().regex(/^[A-Z_]{1,64}$/) }) }).safeParse(body).data?.error.code;
    assert.equal(response.status, status, `${path}: HTTP ${response.status}${code ? ` (${code})` : ""}`);
  }
  return body;
}

async function observe_denial<Status extends number>(request: Promise<Response>, expected: Status): Promise<Status> {
  const response = await request;
  const status = response.status;
  assert.equal(status, expected, response.url);
  await response.text();
  return status;
}

async function wait_for_role_ready_for_tests(role: ReturnType<typeof run_entry_for_tests>, kind: string) {
  await Promise.race([
    wait_for_for_tests(() => role.stdout.includes(`"kind":"${kind}"`), startup_deadline_ms),
    role.finished.then(result => assert.fail(`${kind} exited during startup (${result.status ?? result.signal}): ${result.stderr}`)),
  ]);
}

async function get_first_receipt_for_tests(t: TestContext, get: () => Promise<Response>, started: number) {
  const deadline = started + startup_deadline_ms;
  let transport_failures = 0;
  for (;;) {
    const response = await get().catch((error: unknown) => {
      if (error instanceof TypeError && error.message === "fetch failed") return undefined;
      throw error;
    });
    if (response) {
      const first_http_ms = Math.round(performance.now() - started);
      t.diagnostic(JSON.stringify({ first_http_ms, first_http_status: response.status, transport_failures }));
      return { value: receipt.parse(await require_status(response, 200)), ms: Math.round(performance.now() - started) };
    }
    transport_failures++;
    assert.ok(performance.now() < deadline, `restored API did not become queryable after ${transport_failures} transport failures`);
    await delay(20);
  }
}

async function run_recovery_for_tests(args: string[]) {
  const result = await run_entry_for_tests("ops/sqlite-recovery.ts", args, subprocess_env).finished;
  assert.equal(result.status, 0, result.stderr);
  return z.object({ ok: z.literal(true), pages: z.int().positive(), confirmed_ids_checked: z.int().optional() })
    .parse(JSON.parse(result.stdout));
}

test("one restored backup preserves and controls the original attempt, Watch and pending proposal", { timeout: 90_000 }, async t => {
  const evidence_dir = process.env.HRAFN_TAKEOVER_EVIDENCE_DIR;
  const summary_path = evidence_dir === undefined ? undefined : get_private_path(join(evidence_dir, "summary.json"));
  const work = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-takeover-"));
  const roles: ReturnType<typeof run_entry_for_tests>[] = [];
  t.after(async () => {
    try {
      await Promise.all(roles.map(stop_role_for_tests));
    } finally {
      rmSync(work, { force: true, recursive: true });
    }
  });
  function launch_role(role: "core" | "reconciler", env: NodeJS.ProcessEnv) {
    const launched = run_entry_for_tests(bootstrap, [`--roles=${role}`], {
      ...env, TMPDIR: work, HOME: work, TSX_DISABLE_CACHE: "1",
    });
    roles.push(launched);
    return launched;
  }
  const tg = await create_telegram_fixture_for_tests(t);
  const source = await create_takeover_core_for_tests(join(work, "source"), env => launch_role("core", env));
  const target = await create_takeover_core_for_tests(join(work, "target"), env => launch_role("core", env));
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { read_access, send_access } = await simulator.start();
  const send_env = { HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token };
  const source_core = source.launch({ ...subprocess_env, ...tg.env_for_database(source.db), ...send_env, HRAFN_SIM_FAULT: "drop_reply" });
  await wait_for_role_ready_for_tests(source_core, "core_ready");
  using original_db = new DatabaseSync(source.db, { readOnly: true, timeout: 1000 });
  const name = "synthetic takeover";
  record_topic_intent_for_tests(source.db, 1, name, { kind: "create", args: { name } });
  const session_ref = z.uuid().parse(original_db.prepare("SELECT id FROM trading_sessions").get()?.id);
  const path = `/v1/sessions/${session_ref}`;
  const scope = `session:${session_ref}`;
  const original_receipts = new Map<string, z.infer<typeof receipt>>();
  const telegram_receipt_path = (update: number, user = user_id) =>
    `/v1/receipts/${chat_id}:${update}?scope=${scope}&telegram_user_id=${user}`;
  async function record_receipt(url: string) {
    const confirmed = receipt.parse(await require_status(await source.api(url), 200));
    original_receipts.set(url, confirmed);
    return confirmed;
  }
  await record_receipt(telegram_receipt_path(1));
  async function command(body: object, id = randomUUID()) {
    const result = response_body.parse(await require_status(await source.api(path, { method: "POST", id, body }), 200));
    await record_receipt(`/v1/receipts/${id}?scope=${scope}`);
    return result;
  }
  async function decide(body: object) {
    return command(display.parse(await command(body)).approve);
  }
  const version_ref = z.uuid().parse((await decide({ kind: "system_version", content: {
    trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
  } })).version_ref);
  const { binding_ref, generation } = z.object({ binding_ref: z.uuid(), generation: z.int().positive() })
    .parse(await decide({ kind: "account_bind", account_ref: "demo-empty" }));
  const { account } = session_facts.extend({ schema_version: z.literal(1) })
    .parse(await require_status(await source.api(`${path}/facts?refresh=1`), 200));
  assert.equal(account.status, "current");
  assert.ok("binding_ref" in account);
  assert.equal(account.binding_ref, binding_ref);
  assert.equal(account.generation, generation);

  const intent = (market: string) => ({ action: "place", account_ref: "demo-empty", binding_ref, system_version_ref: version_ref,
    market, side: "buy", position_effect: "increase", quantity: { kind: "absolute", quantity: "0.01", unit: "base" },
    method: { kind: "market" }, protections: [], account_impact: "synthetic" });
  const approved_view = order_display.parse(await command({ kind: "order", items: [intent("BTC")] }));
  const approved_view_ref = approved_view.approve.args.view_ref;
  const [item_ref] = z.tuple([z.uuid()]).parse(approved_view.approve.args.item_refs);
  const remote = original_db.prepare("SELECT result_remote_message_id AS id FROM outbox_messages WHERE view_id=? AND status='sent'");
  await wait_for_for_tests(() => typeof remote.get(approved_view_ref)?.id === "string", 8000);
  const message_id = Number(remote.get(approved_view_ref)?.id);
  const message = tg.messages.get(message_id);
  assert.equal(message?.message_thread_id, topic_id);
  const callback_data = z.string().parse(keyboard.parse(message?.reply_markup).inline_keyboard.flat()
    .find(entry => entry.callback_data === `session:approve:${approved_view_ref}:1`)?.callback_data);
  const approval_id = randomUUID();
  const original_approval = await command(approved_view.approve, approval_id);
  const { decision_ref } = approval.parse(original_approval);
  const approval_receipt_path = `/v1/receipts/${approval_id}?scope=${scope}`;
  const attempt_query = "SELECT id,item_id,binding_id,client_order_id,operation_key,status FROM order_attempts";
  const source_attempt = original_db.prepare(attempt_query);
  await wait_for_for_tests(() => source_attempt.get()?.status === "response_lost", 8000);
  const attempt = attempt_row.parse(source_attempt.get());
  assert.equal(attempt.item_id, item_ref);
  assert.equal(attempt.binding_id, binding_ref);

  const watch_due = Date.now() + 120_000;
  const watch_draft = {
    kind: "observation", scope: { kind: "session", session_ref }, system_version_ref: version_ref,
    purpose: "synthetic future review", condition: "check the plan", trigger: { kind: "review", due_at_ms: watch_due },
  };
  const watch_ref = z.uuid().parse((await command({ kind: "register_watch", args: { kind: "create", draft: watch_draft } })).watch_ref);
  const watch_query = "SELECT id,session_id,pinned_version_id,status,revision,trigger_generation,next_due_at FROM watches WHERE id=?";
  const source_watch = original_db.prepare(watch_query);
  await wait_for_for_tests(() => source_watch.get(watch_ref)?.status === "active");
  const watch = watch_row.parse(source_watch.get(watch_ref));
  const interrupted_watch_ref = z.uuid().parse((await command({ kind: "register_watch", args: { kind: "create", draft: {
    ...watch_draft, purpose: "synthetic unavailable observation", trigger: { kind: "unsupported", source: "synthetic volume" },
  } } })).watch_ref);
  await wait_for_for_tests(() => source_watch.get(interrupted_watch_ref)?.status === "interrupted");
  const interrupted_watch = watch_row.parse(source_watch.get(interrupted_watch_ref));
  assert.equal(interrupted_watch.trigger_generation, 0);
  const pending = order_display.parse(await command({ kind: "order", items: [intent("ETH"), intent("SOL")] }));
  const { view_ref: pending_view_ref, item_refs } = pending.approve.args;
  const [deferred_item, pending_item] = z.tuple([z.uuid(), z.uuid()]).parse(item_refs);
  assert.equal((await command({ kind: pending.approve.kind, args: {
    view_ref: pending_view_ref, item_refs: [deferred_item], decision: "defer",
  } })).state, "deferred");
  const view_path = `${path}/views/${pending_view_ref}`;
  const original_view = response_body.parse(await require_status(await source.api(view_path), 200));
  assert.equal(original_view.current, true);
  assert.deepEqual(original_view.actionable_item_refs, [deferred_item, pending_item]);
  assert.deepEqual(original_view.approve, pending.approve);
  const sealed_view_query = `SELECT display_json,calculation_basis_json,replacement_map_json,sealed_at FROM proposal_views WHERE id=?`;
  const sealed_view = original_db.prepare(sealed_view_query).get(pending_view_ref);
  assert.ok(sealed_view);
  const { approve: _approve, ...restored_display } = original_view;
  const disabled_view = { ...restored_display, actionable_item_refs: [] };
  const items_query = "SELECT id,status FROM proposal_items WHERE proposal_id=? ORDER BY id";
  const original_items = original_db.prepare(items_query).all(pending.proposal_ref);
  assert.deepEqual(Object.fromEntries(original_items.map(row => [row.id, row.status])), {
    [deferred_item]: "deferred", [pending_item]: "proposed",
  });

  const general_id = randomUUID();
  const general_receipt_path = `/v1/receipts/${general_id}`;
  await require_status(await source.api("/v1/messages", { method: "POST", id: general_id,
    body: { text: "synthetic input that requires the offline agent" } }), 201);
  const general = await record_receipt(general_receipt_path);
  const general_job_query = "SELECT id, status FROM jobs WHERE scope_id=? AND kind='session_driver'";
  const general_job = z.object({ id: z.uuid(), status: z.literal("queued") })
    .parse(original_db.prepare(general_job_query).get(general.scope_ref));

  const timer_due = Date.now() + 6000;
  const timer_result = await decide({ kind: "discussion_timer", proposal_ref: pending.proposal_ref,
    purpose: "synthetic due review", due_at_ms: timer_due, time_zone: "UTC" });
  assert.equal(timer_result.state, "scheduled");
  const timer_ref = z.uuid().parse(timer_result.watch_ref);
  const observer_dir = join(dirname(target.db), "observer");
  mkdirSync(observer_dir, { mode: 0o700 });
  const manifest = join(observer_dir, "confirmed.json");
  // The observer records API acknowledgements before the snapshot exists.
  const confirmed_ids = [...original_receipts.values()].map(value => value.event_ref);
  assert.equal(new Set(confirmed_ids).size, original_receipts.size);
  writeFileSync(manifest, JSON.stringify(confirmed_ids), { mode: 0o600, flag: "wx" });
  await stop_role_for_tests(source_core);
  await assert.rejects(source.api("/v1/health"), /fetch failed/);
  assert.ok(Date.now() < timer_due, "source core must stop before the discussion timer is due");

  const backup = summary_path ? join(dirname(summary_path), "before.sqlite") : join(dirname(source.db), "snapshot.sqlite");
  const saved = await run_recovery_for_tests(["backup", "--db", source.db, "--output", backup]);
  const restored = await run_recovery_for_tests(["restore", "--backup", backup, "--confirmed-ids", manifest, "--output", target.db]);
  assert.equal(restored.confirmed_ids_checked, original_receipts.size);
  const snapshot_bytes = statSync(backup).size;
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  assert.equal(statSync(target.db).mode & 0o777, 0o600);
  using db = new DatabaseSync(target.db, { readOnly: true, timeout: 1000 });
  verify_takeover_receipts(original_db, db, confirmed_ids);
  verify_takeover_receipts(original_db, db, [...confirmed_ids].reverse());
  const duplicate = [...confirmed_ids.slice(1), general.event_ref];
  assert.throws(() => verify_takeover_receipts(original_db, db, duplicate), assert.AssertionError);
  assert.throws(() => verify_takeover_receipts(original_db, db, [...confirmed_ids, randomUUID()]), assert.AssertionError);
  assert.throws(() => verify_takeover_receipts(original_db, db, confirmed_ids.slice(1)), assert.AssertionError);
  assert.throws(() => verify_takeover_receipts(original_db, db, [general.event_ref]), assert.AssertionError);
  const read_attempts = () => db.prepare(attempt_query).all().map(row => attempt_row.parse(row));
  const read_watch = (ref: string) => watch_row.parse(db.prepare(watch_query).get(ref));
  const items = db.prepare(items_query);
  assert.deepEqual(items.all(pending.proposal_ref), original_items);
  assert.deepEqual(read_attempts(), [attempt]);
  assert.deepEqual(read_watch(watch_ref), watch);
  assert.deepEqual(read_watch(interrupted_watch_ref), interrupted_watch);
  const original_timer = watch_row.parse(original_db.prepare(watch_query).get(timer_ref));
  assert.equal(original_timer.status, "active");
  assert.equal(original_timer.next_due_at, timer_due);
  assert.equal(original_timer.trigger_generation, 0);
  assert.deepEqual(read_watch(timer_ref), original_timer);
  assert.equal(db.prepare("SELECT count(*) AS n FROM orders").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM fills").get()?.n, 0);
  const inbox = db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?");
  assert.equal(inbox.get(general.event_ref)?.semantic_status, "pending");
  assert.deepEqual({ ...db.prepare(general_job_query).get(general.scope_ref) }, general_job);

  const ledger = await simulator.inspect();
  assert.equal(ledger.receipts.length, 1);
  const sent = ledger.receipts[0];
  assert.ok(sent);
  assert.equal(sent.request.client_order_id, attempt.client_order_id);
  const order_ref = { account_id: "sim-demo-empty", client_order_id: attempt.client_order_id };
  const expected_fill = await simulator.fill_next(order_ref, { sequence: 1, quantity: "0.004" });
  const expected_order = await simulator.cancel_remaining(order_ref);
  const reader = create_reader_for_tests(read_access);
  assert.equal((await reader.get_history(order_ref)).kind, "found");
  const read_token_submit = await observe_denial(fetch(`http://127.0.0.1:${read_access.port}/submit`, { method: "POST",
    headers: { Authorization: `Bearer ${read_access.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(sent.request), redirect: "error", signal: AbortSignal.timeout(6000) }).catch((error: unknown) => {
    throw new Error("Could not check simulator read-only authorization", { cause: error });
  }), 403);

  const reconcile_job = db.prepare("SELECT id,status FROM jobs WHERE kind='reconcile_order' AND attempt_id=?");
  const reconcile_id = z.uuid().parse(reconcile_job.get(attempt.id)?.id);
  assert.equal(reconcile_job.get(attempt.id)?.status, "queued");
  await assert.rejects(target.api("/v1/health"), /fetch failed/);
  const reconcile_started = performance.now();
  const reconciler = launch_role("reconciler", { HRAFN_DB_PATH: target.db,
    HRAFN_SIM_READ_PORT: String(read_access.port), HRAFN_SIM_READ_TOKEN: read_access.token });
  await wait_for_for_tests(() => reconcile_job.get(attempt.id)?.status === "succeeded", startup_deadline_ms);
  const reconcile_ms = Math.round(performance.now() - reconcile_started);
  assert.match(reconciler.stdout, /"kind":"reconciler_ready"/);
  await assert.rejects(target.api("/v1/health"), /fetch failed/);
  await stop_role_for_tests(reconciler);
  const terminal_attempt = { ...attempt, status: "succeeded" };
  assert.deepEqual(read_attempts(), [terminal_attempt]);
  assert.deepEqual({ ...reconcile_job.get(attempt.id) }, { id: reconcile_id, status: "succeeded" });
  const read_orders = () => db.prepare("SELECT id,attempt_id,origin_session_id,status,exchange_order_id FROM orders").all();
  const orders = read_orders();
  const order_id = z.uuid().parse(orders[0]?.id);
  assert.deepEqual(orders.map(row => ({ ...row })), [{ id: order_id, attempt_id: attempt.id, origin_session_id: session_ref,
    status: "cancelled", exchange_order_id: String(expected_order.order_id) }]);
  const read_fills = () => db.prepare("SELECT id,order_id,origin_session_id,quantity,exchange_fill_id FROM fills").all();
  const fills = read_fills();
  assert.deepEqual(fills.map(row => ({ ...row })), [{ id: z.uuid().parse(fills[0]?.id), order_id, origin_session_id: session_ref,
    quantity: "0.004", exchange_fill_id: expected_fill.fill_id }]);
  const reconciled_ledger = await simulator.inspect();
  assert.deepEqual(reconciled_ledger.receipts, ledger.receipts);

  // Make the timer overdue while both application roles are offline.
  await delay(Math.max(0, timer_due - Date.now() + 10));
  assert.equal(read_watch(timer_ref).status, "active");
  assert.equal(read_watch(timer_ref).trigger_generation, 0);
  const timer_follow = db.prepare(`SELECT e.id,e.semantic_status,m.status,m.result_remote_message_id FROM inbox_events e
    JOIN outbox_messages m ON m.dedupe_key='follow:'||e.id WHERE e.source='core:follow'
    AND json_extract(e.payload_json,'$.watch_ref')=?`);
  assert.deepEqual(timer_follow.all(timer_ref), []);
  const core_started = performance.now();
  const restored_core = target.launch({ ...subprocess_env, ...tg.env_for_database(target.db) });
  const first_query = get_first_receipt_for_tests(t, () => target.api(approval_receipt_path), core_started);
  const scanned = wait_for_for_tests(() => read_watch(timer_ref).status === "completed"
    && timer_follow.get(timer_ref)?.status === "sent", startup_deadline_ms)
    .then(() => Math.round(performance.now() - core_started));
  const [first, scan_ms] = await Promise.all([first_query, scanned]);
  assert.deepEqual(first.value, original_receipts.get(approval_receipt_path));
  const timer = read_watch(timer_ref);
  assert.equal(timer.next_due_at, null);
  assert.equal(timer.trigger_generation, 1);
  const follow = timer_follow.all(timer_ref);
  assert.equal(follow.length, 1);
  assert.equal(follow[0]?.semantic_status, "pending");
  const delivered = tg.messages.get(Number(follow[0]?.result_remote_message_id));
  assert.equal(delivered?.message_thread_id, topic_id);
  assert.match(String(delivered?.text), /synthetic due review[\s\S]*仍暂缓，交易须另行确认/u);
  const retained_watch = read_watch(watch_ref);
  assert.deepEqual(retained_watch, watch);
  const retained_items = items.all(pending.proposal_ref);
  assert.deepEqual(retained_items, original_items);
  assert.deepEqual({ ...db.prepare(general_job_query).get(general.scope_ref) }, general_job);
  const pending_model_inputs = db.prepare(`SELECT count(*) AS n FROM inbox_events WHERE semantic_status='pending'
    AND id IN (?,?)`).get(general.event_ref, z.uuid().parse(follow[0]?.id))?.n;
  assert.equal(pending_model_inputs, 2);
  async function verify_receipts() {
    let matched = 0;
    for (const [url, expected] of original_receipts) {
      assert.deepEqual(receipt.parse(await require_status(await target.api(url), 200)), expected);
      matched++;
    }
    return matched;
  }
  const restored_receipts = await verify_receipts();
  const history = z.object({ session_ref: z.uuid(), orders: z.array(z.object({ status: z.string() })),
    fills: z.array(z.object({ quantity: z.string() })) }).parse(await require_status(await target.api(path), 200));
  assert.deepEqual(history, { session_ref, orders: [{ status: "cancelled" }], fills: [{ quantity: "0.004" }] });
  assert.deepEqual(await require_status(await target.api(view_path), 200), disabled_view);
  assert.deepEqual(db.prepare(sealed_view_query).get(pending_view_ref), sealed_view);
  const old_api = (url: string) => fetch(`http://127.0.0.1:${target.port}${url}`, {
    headers: { Authorization: `Bearer ${source.token}` }, redirect: "error", signal: AbortSignal.timeout(6000),
  });
  const authorization_statuses = {
    read_token_submit,
    old_api_token: await observe_denial(old_api(approval_receipt_path), 401),
    unauthenticated_session: await observe_denial(target.api(path, { authorized: false }), 401),
    unauthenticated_view: await observe_denial(target.api(view_path, { authorized: false }), 401),
    unauthenticated_approval: await observe_denial(target.api(path, {
      method: "POST", id: randomUUID(), body: pending.approve, authorized: false,
    }), 401),
    unauthenticated_message: await observe_denial(target.api("/v1/messages", {
      method: "POST", id: randomUUID(), body: { text: "denied" }, authorized: false,
    }), 401),
    wrong_scope: await observe_denial(target.api(`/v1/receipts/${approval_id}?scope=general`), 404),
    wrong_telegram_user: await observe_denial(target.api(telegram_receipt_path(1, 43)), 404),
  };
  assert.deepEqual((await simulator.inspect()).receipts, ledger.receipts);

  // The ordinary regression also checks replay with a simulator sender available.
  const submit_jobs = db.prepare("SELECT id,item_id,status FROM jobs WHERE kind='submit_order'");
  const original_jobs = submit_jobs.all();
  assert.equal(original_jobs.length, 1);
  assert.equal(original_jobs[0]?.item_id, item_ref);
  assert.equal(original_jobs[0]?.status, "succeeded");
  await stop_role_for_tests(restored_core);
  const replay_core = target.launch({ ...tg.env_for_database(target.db), ...(!summary_path && send_env) });
  await wait_for_role_ready_for_tests(replay_core, "core_ready");
  const restarted_receipts = await verify_receipts();
  function callback(update: number, user = user_id, thread = topic_id) {
    const input = telegram_callback_for_tests(update, user);
    input.callback_query.message.message_id = message_id;
    input.callback_query.message.message_thread_id = thread;
    input.callback_query.data = callback_data;
    return input;
  }
  const new_request_id = randomUUID();
  const replay_http = (id: string) => target.api(path, { method: "POST", id, body: approved_view.approve });
  const exact_replay = replay_http(approval_id);
  const fresh_replay = replay_http(new_request_id);
  tg.updates.push(callback(2, 999), callback(3, user_id, topic_id + 1), callback(4));
  const telegram_replay = db.prepare(`SELECT id,
    json_extract(processing_json,'$.result.reason') reason FROM inbox_events WHERE source LIKE 'telegram:%' AND source_event_id=?`);
  const replay_telegram = wait_for_for_tests(() => typeof telegram_replay.get("4")?.reason === "string", 8000);
  const [exact, fresh] = await Promise.all([exact_replay, fresh_replay, replay_telegram]);
  assert.deepEqual(await require_status(exact, 200), original_approval);
  const fresh_result = response_body.parse(await require_status(fresh, 200));
  const replay_reason = summary_path ? "binding_or_basis_changed" : "already_decided";
  assert.equal(fresh_result.reason, replay_reason);
  assert.equal(telegram_replay.get("4")?.reason, replay_reason);
  const fresh_receipt = receipt.parse(await require_status(await target.api(`/v1/receipts/${new_request_id}?scope=${scope}`), 200));
  assert.equal(telegram_replay.get("2"), undefined);
  assert.equal(telegram_replay.get("3"), undefined);
  const replay_receipt = receipt.parse(await require_status(await target.api(telegram_receipt_path(4)), 200));
  assert.equal(replay_receipt.event_ref, telegram_replay.get("4")?.id);
  assert.equal(replay_receipt.scope_ref, first.value.scope_ref);
  assert.notEqual(replay_receipt.event_ref, first.value.event_ref);
  const unauthorized_telegram_replay_receipt = await observe_denial(target.api(telegram_receipt_path(4, 999)), 404);
  const decisions = db.prepare(`SELECT d.id,d.input_id,d.outcome FROM proposal_decisions d
    JOIN proposal_decision_items i ON i.decision_id=d.id WHERE i.item_id=? ORDER BY d.rowid`).all(item_ref);
  assert.deepEqual(new Map(decisions.map(row => [row.input_id, row.outcome])), new Map([
    [first.value.event_ref, "accepted"], [fresh_receipt.event_ref, "rejected"], [replay_receipt.event_ref, "rejected"],
  ]));
  assert.equal(decisions.length, 3);
  assert.equal(decisions[0]?.id, decision_ref);
  verify_replay_channels(db, session_ref, fresh_receipt.event_ref, replay_receipt.event_ref);
  assert.throws(() => verify_replay_channels(db, session_ref, replay_receipt.event_ref, fresh_receipt.event_ref), assert.AssertionError);
  assert.throws(() => verify_replay_channels(db, randomUUID(), fresh_receipt.event_ref, replay_receipt.event_ref), assert.AssertionError);

  async function take_control(body: object) {
    return response_body.parse(await require_status(await target.api(path, { method: "POST", id: randomUUID(), body }), 200));
  }
  const cancel = { kind: "observation", watch_ref, expected_revision: watch.revision, reason: "synthetic operator cancellation" };
  assert.equal((await take_control({ kind: "cancel_watch", args: { ...cancel, expected_revision: watch.revision - 1 } })).state, "refused");
  assert.deepEqual(read_watch(watch_ref), watch);
  const cancelled = await take_control({ kind: "cancel_watch", args: cancel });
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual(read_watch(watch_ref), { ...watch, status: "cancelled", next_due_at: null, revision: watch.revision + 1 });
  assert.deepEqual(await require_status(await target.api(view_path), 200), summary_path ? disabled_view : original_view);
  assert.deepEqual(db.prepare(sealed_view_query).get(pending_view_ref), sealed_view);
  const rejected = await take_control({ kind: pending.approve.kind,
    args: { view_ref: pending_view_ref, item_refs: [pending_item], decision: "reject" } });
  assert.deepEqual(approval.extend({ state: z.literal("rejected"), proposal_ref: z.uuid(), view_ref: z.uuid(),
    item_refs: z.array(z.uuid()) }).parse(rejected), {
    state: "rejected", decision_ref: rejected.decision_ref, proposal_ref: pending.proposal_ref, view_ref: pending_view_ref,
    item_refs: [pending_item],
  });
  assert.deepEqual(Object.fromEntries(items.all(pending.proposal_ref).map(row => [row.id, row.status])), {
    [deferred_item]: "deferred", [pending_item]: "rejected",
  });
  assert.equal(db.prepare("SELECT count(*) AS n FROM trading_sessions").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM watches").get()?.n, 3);
  assert.deepEqual(read_watch(interrupted_watch_ref), interrupted_watch);
  assert.deepEqual(timer_follow.all(timer_ref), follow);
  assert.equal([...tg.messages.values()].filter(entry => String(entry.text).includes("synthetic due review")).length, 1);
  assert.deepEqual(submit_jobs.all(), original_jobs);
  assert.deepEqual(read_attempts(), [terminal_attempt]);
  assert.deepEqual(read_orders(), orders);
  assert.deepEqual(read_fills(), fills);
  const final_ledger = await simulator.inspect();
  assert.deepEqual(final_ledger.receipts, ledger.receipts);
  await stop_role_for_tests(replay_core);

  if (summary_path) {
    const after = join(dirname(summary_path), "after.sqlite");
    await run_recovery_for_tests(["backup", "--db", target.db, "--output", after]);
    const before_bytes = readFileSync(backup);
    const after_bytes = readFileSync(after);
    for (const token of [source.token, target.token, tg.token, read_access.token, send_access.token]) {
      assert.ok(!before_bytes.includes(token) && !after_bytes.includes(token), "A snapshot contains a fixture credential");
    }
    const evidence: TakeoverEvidence = {
      format_version: 1,
      before_sha256: createHash("sha256").update(before_bytes).digest("hex"),
      after_sha256: createHash("sha256").update(after_bytes).digest("hex"),
      confirmed_ids, restored_receipts, restarted_receipts, session_ref, attempt_ref: attempt.id, reconcile_job_ref: reconcile_id,
      future_watch_ref: watch_ref, interrupted_watch_ref, timer_ref, proposal_ref: pending.proposal_ref,
      proposed_item_ref: pending_item, deferred_item_ref: deferred_item, approval_input_ref: first.value.event_ref,
      replay_http_input_ref: fresh_receipt.event_ref, replay_telegram_input_ref: replay_receipt.event_ref,
      simulator_submissions: [ledger.receipts.length, reconciled_ledger.receipts.length, final_ledger.receipts.length],
      authorization_statuses: { ...authorization_statuses, unauthorized_telegram_replay_receipt },
    };
    writeFileSync(summary_path, JSON.stringify(evidence, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  }

  t.diagnostic(JSON.stringify({ snapshot_bytes, snapshot_pages: saved.pages, confirmed_ids: confirmed_ids.length,
    first_query_ms: first.ms, reconcile_terminal_ms: reconcile_ms, overdue_scan_terminal_ms: scan_ms,
    reconcile_status: reconcile_job.get(attempt.id)?.status, overdue_watch_status: timer.status,
    overdue_notices_sent: follow.filter(row => row.status === "sent").length,
    retained_future_watch_status: retained_watch.status, retained_proposed_items: retained_items.filter(row => row.status === "proposed").length,
    retained_deferred_items: retained_items.filter(row => row.status === "deferred").length, pending_model_inputs,
    simulator_submissions: final_ledger.receipts.length }));
});
