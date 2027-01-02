import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { execution_notification, session_history_page } from "../../src/contracts/session-history.js";
import { create_core_fixture_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_simulator_for_tests, type Access } from "./simulator/fixture.js";

type App = Awaited<ReturnType<typeof create_core_fixture_for_tests>>;
const object = z.looseObject({});
const session_identity = z.object({ session_ref: z.uuid() });
const display = z.object({ state: z.literal("presented"), approve: object });
const notices = z.array(execution_notification);

function start_reconciler_for_tests(t: TestContext, app: App, access: Access<"read">) {
  const proc = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=reconciler"], {
    HRAFN_DB_PATH: app.db, HOME: dirname(app.db), HRAFN_SIM_READ_PORT: String(access.port), HRAFN_SIM_READ_TOKEN: access.token,
  });
  t.after(async () => {
    proc.child.kill("SIGTERM");
    await proc.finished;
  });
  return proc;
}

async function post_session(app: App, path: string, body: object, id = randomUUID()) {
  const response = await app.api(path, { method: "POST", id, body });
  assert.equal(response.status, 200);
  return object.parse(await response.json());
}

async function create_execution_session(app: App) {
  const session = session_identity.parse(await post_session(app, "/v1/sessions", { name: "Synthetic execution notices" }));
  const path = `/v1/sessions/${session.session_ref}`;
  const system = display.parse(await post_session(app, path, { kind: "system_version", content: {
    trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
  } }));
  const { version_ref } = z.object({ version_ref: z.uuid() }).parse(await post_session(app, path, system.approve));
  const bind = display.parse(await post_session(app, path, { kind: "account_bind", account_ref: "demo-empty" }));
  const { binding_ref } = z.object({ binding_ref: z.uuid() }).parse(await post_session(app, path, bind.approve));
  return { ...session, path, version_ref, binding_ref };
}

function order_item(session: Awaited<ReturnType<typeof create_execution_session>>, market = "BTC", quantity = "0.01") {
  return { action: "place", account_ref: "demo-empty", binding_ref: session.binding_ref, system_version_ref: session.version_ref,
    market, side: "buy", position_effect: "increase", quantity: { kind: "absolute", quantity, unit: "base" },
    method: { kind: "market" }, protections: [], account_impact: "synthetic notice" };
}

async function read_history(app: App, path: string) {
  const response = await app.api(path);
  assert.equal(response.status, 200);
  return object.parse(await response.json());
}

function page_path(path: string, limit: number, cursor: string) {
  return `${path}?${new URLSearchParams({ limit: String(limit), cursor })}`;
}

test("HTTP and the CLI process can read the original Session's durable execution notices", { timeout: 30_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  const core = await app.start({ HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token,
    HRAFN_SIM_FAULT: "fail_protection", HRAFN_SIM_FILL_QUANTITIES: "0.002,0.003" }, "src/bootstrap/role-process.ts");
  const session = await create_execution_session(app);
  const legacy = session_history_page.parse(await read_history(app, `${session.path}?limit=1`));
  const legacy_cursor = z.string().parse(legacy.next_cursor);
  const legacy_payload = JSON.parse(Buffer.from(legacy_cursor.split(".")[0] ?? "", "base64url").toString());
  assert.ok(!Object.hasOwn(legacy_payload.through, "execution_notifications"));
  const today = "/v1/personal/today";
  const today_shape = z.object({ revision: z.int(), items: z.array(z.looseObject({ kind: z.string(), message_ref: z.uuid().optional() })),
    notices: z.array(z.object({ id: z.int(), kind: z.literal("update"), important: z.literal(true),
      summary: z.string(), source_index: z.int().optional(), feedback_available: z.boolean() })) });
  const settings = { enabled: false, proactive: true, updates: false, system: false, quiet_important: true,
    morning: "08:30", evening: "20:30", weekly_day: 7, quiet_start: "00:00", quiet_end: "23:59", utc_offset: 0 };
  const check_today = async () => {
    const { revision } = today_shape.parse(await read_history(app, today));
    return today_shape.parse(await post_session(app, today, { action: "configure", revision, settings }));
  };
  assert.deepEqual((await check_today()).notices, []);
  const draft = display.parse(await post_session(app, session.path, { kind: "order", items: [order_item(session)] }));
  const approval = await check_today();
  assert.equal(approval.notices.length, 1);
  assert.equal(approval.items[approval.notices[0]!.source_index ?? -1]?.kind, "approval");
  await post_session(app, today, { action: "feedback", id: approval.notices[0]!.id, feedback: "irrelevant" });
  const id = randomUUID();
  const approved = await post_session(app, session.path, draft.approve, id);
  assert.equal(approved.state, "approved");
  const [item_ref] = z.tuple([z.uuid()]).parse(approved.item_refs);
  const reconciler = start_reconciler_for_tests(t, app, read_access);
  using db = new DatabaseSync(app.db, { timeout: 1000 });
  const delivery = db.prepare(`SELECT id FROM outbox_messages WHERE scope_id=? AND dedupe_key LIKE 'reconcile_order:%:protection_failed'
    AND json_extract(delivery_result_json,'$.kind')='api_available'`);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session.session_ref)?.id);
  await wait_for_for_tests(() => !!delivery.get(scope_ref), 15_000);
  const message_ref = z.uuid().parse(delivery.get(scope_ref)?.id);
  const attempt_ref = z.uuid().parse(db.prepare("SELECT id FROM order_attempts WHERE item_id=?").get(item_ref)?.id);
  const attributed = db.prepare(`SELECT count(*) n FROM fills f JOIN orders o ON o.id=f.order_id
    JOIN trading_episodes e ON e.id=f.episode_id AND e.id=o.episode_id
    WHERE o.attempt_id=? AND e.session_id=? AND e.status='ongoing'`);
  await wait_for_for_tests(() => attributed.get(attempt_ref, session.session_ref)?.n === 2);

  const history = await read_history(app, session.path);
  const rows = notices.parse(history.execution_notifications);
  const protection = rows.find(row => row.message_ref === message_ref);
  assert.ok(protection);
  assert.equal(protection.kind, "protection_failed");
  assert.equal(protection.item_ref, item_ref);
  assert.equal(protection.attempt_ref, attempt_ref);
  assert.equal(protection.acceptance, "accepted");
  assert.equal(protection.filled_quantity, "0.005");
  assert.equal(protection.remaining_quantity, "0.005");
  assert.equal(protection.protection, "failed");
  const execution = await check_today();
  const execution_notice = execution.notices.find(notice => execution.items[notice.source_index ?? -1]?.message_ref === message_ref);
  assert.ok(execution_notice?.feedback_available);
  assert.match(execution_notice.summary, /执行回执 · .*保护不足/);
  assert.deepEqual((await check_today()).notices, execution.notices);
  const cli = await app.cli(["session", session.session_ref]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), history);
  const legacy_tail = session_history_page.parse(await read_history(app, page_path(session.path, 100, legacy_cursor)));
  assert.equal(legacy_tail.next_cursor, null);
  assert.equal(legacy_tail.execution_notifications, undefined);
  const first = session_history_page.parse(await read_history(app, `${session.path}?limit=1`));
  const first_cursor = z.string().parse(first.next_cursor);

  const blocked_draft = display.parse(await post_session(app, session.path, { kind: "order", items: [order_item(session, "BTC", "0.0001")] }));
  const blocked_approval = await post_session(app, session.path, blocked_draft.approve);
  const [blocked_ref] = z.tuple([z.uuid()]).parse(blocked_approval.item_refs);
  const outbox = db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?");
  await wait_for_for_tests(() => !!outbox.get(`submit_order:${blocked_ref}:blocked`));
  const blocked = notices.parse((await read_history(app, session.path)).execution_notifications).find(row => row.item_ref === blocked_ref);
  assert.equal(blocked?.kind, "blocked");
  assert.equal(blocked.attempt_ref, null);
  assert.equal(blocked.acceptance, "not_submitted");
  assert.equal(blocked.filled_quantity, null);
  assert.equal(blocked.remaining_quantity, null);
  assert.equal(blocked.protection, null);

  const other = session_identity.parse(await post_session(app, "/v1/sessions", { name: "Other synthetic Session" }));
  const other_path = `/v1/sessions/${other.session_ref}`;
  const other_scope = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(other.session_ref)?.id);
  const insert = db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
    status,next_attempt_at,created_at,finished_at,delivery_result_json) VALUES (?,?,?,?,?,1,'sent',?,?,?,'{"kind":"api_available"}')`);
  const now = Date.now();
  insert.run(randomUUID(), other_scope, `submit_order:${item_ref}:waiting`, '{"channel":"http"}',
    '{"text":"foreign scope sentinel"}', now, now, now);
  insert.run(randomUUID(), scope_ref, `submit_order:${item_ref}:blocked`, '{"channel":"telegram"}',
    '{"text":"Telegram target sentinel"}', now, now, now);
  assert.equal((await read_history(app, other_path)).execution_notifications, undefined);
  assert.equal(notices.parse((await read_history(app, session.path)).execution_notifications).length, rows.length + 1);
  const cross = await app.api(page_path(other_path, 1, first_cursor));
  assert.equal(cross.status, 400);
  assert.deepEqual(await cross.json(), { schema_version: 1, error: { code: "INVALID_CURSOR" } });
  const denied = await app.api(page_path(session.path, 1, first_cursor), { authorized: false });
  assert.equal(denied.status, 401);
  await denied.body?.cancel();

  const joined: typeof rows = [];
  let cursor: string | null = first_cursor;
  let notification_cursor: string | undefined;
  for (let count = 0; cursor !== null; count++) {
    assert.ok(count < 20, "pagination must advance");
    const path = page_path(session.path, 1, cursor);
    const history_page = session_history_page.parse(await read_history(app, path));
    const notifications = history_page.execution_notifications ?? [];
    assert.ok(notifications.length <= 1);
    if (notifications.length && !notification_cursor) {
      notification_cursor = cursor;
      const result = await app.cli(["session", session.session_ref, "--limit", "1", "--cursor", cursor]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), history_page);
      assert.deepEqual(await read_history(app, path), history_page);
    }
    joined.push(...notifications);
    cursor = history_page.next_cursor;
  }
  assert.deepEqual(joined, rows);
  assert.ok(notification_cursor);
  assert.deepEqual(await post_session(app, session.path, draft.approve, id), approved);
  assert.equal((await simulator.inspect()).receipts.length, 1);

  db.prepare(`UPDATE accounts SET read_authorization_json='{"account_facts":false,"revision":1}' WHERE id='demo-empty'`).run();
  assert.equal((await read_history(app, session.path)).execution_notifications, undefined);
  const revoked_today = today_shape.parse(await read_history(app, today));
  assert.ok(!revoked_today.items.some(item => item.kind === "execution"));
  assert.doesNotMatch(JSON.stringify(revoked_today), /保护不足/);
  assert.equal(revoked_today.notices.find(n => n.id === execution_notice.id)?.feedback_available, false);
  const rejected = await app.api(today, { method: "POST", body: { action: "feedback", id: execution_notice.id, feedback: "useful" } });
  assert.equal(rejected.status, 409);
  await rejected.body?.cancel();
  t.diagnostic("Today with ordinary updates off: 1 approval, 1 matching protection-failure receipt, repeat deduped, receipt withdrawn, stale feedback 409");
  const expected = z.object({ episodes: z.array(object), context: z.object({ records: z.array(object) }) }).parse(history);
  const remaining = [];
  for (let next: string | null = notification_cursor; next !== null;) {
    assert.ok(remaining.length < expected.episodes.length + expected.context.records.length);
    const revoked = session_history_page.parse(await read_history(app, page_path(session.path, 1, next)));
    assert.equal(revoked.execution_notifications, undefined);
    assert.deepEqual(revoked.orders, []);
    assert.deepEqual(revoked.fills, []);
    assert.equal((revoked.episodes?.length ?? 0) + revoked.context.records.length, 1);
    remaining.push(...(revoked.episodes ?? []), ...revoked.context.records);
    next = revoked.next_cursor;
  }
  const participation = expected.context.records.filter(record => record.source === "episode:participation");
  assert.equal(participation.length, 2);
  for (const record of participation) assert.equal(object.parse(record.content).kind, "participation");
  const visible = expected.context.records.map(record => record.source === "episode:participation"
    ? { ...record, content: null } : record);
  assert.deepEqual(remaining, [...expected.episodes, ...visible]);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE payload_json LIKE ?").get(`%${message_ref}%`)?.n, 0);
  assert.ok(!core.stdout.includes(message_ref));
  assert.ok(!reconciler.stdout.includes(message_ref));
  t.diagnostic(`Standalone CLI matched HTTP for ${rows.length} notices and replayed a one-row signed page`);
});

test("HTTP and CLI history show an explicit exchange rejection", { timeout: 30_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  await using exchange = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/submit") {
      req.resume();
      res.writeHead(422).end("{}");
    } else if (req.method === "GET" && url.pathname === "/account") {
      res.end(JSON.stringify({ account_id: url.searchParams.get("account_id"), observed_at_ms: Date.now(), positions: [],
        margin: { kind: "known", value: { asset: "USDC", available: "50000" } },
        execution: { frozen: false, combination: "independent", reducible: [], accounted_attempt_refs: [] } }));
    } else {
      res.writeHead(404).end();
    }
  }).listen(0, "127.0.0.1");
  await once(exchange, "listening");
  const address = exchange.address();
  assert.ok(address && typeof address !== "string");
  await app.start({ HRAFN_SIM_SEND_PORT: String(address.port), HRAFN_SIM_SEND_TOKEN: randomUUID() },
    "src/bootstrap/role-process.ts");
  const session = await create_execution_session(app);
  const draft = display.parse(await post_session(app, session.path, { kind: "order", items: [order_item(session)] }));
  const approved = await post_session(app, session.path, draft.approve);
  assert.equal(approved.state, "approved");
  const [item_ref] = z.tuple([z.uuid()]).parse(approved.item_refs);
  using db = new DatabaseSync(app.db, { timeout: 1000 });
  const outbox = db.prepare(`SELECT m.id message_ref,a.id attempt_ref,m.created_at created_at_ms FROM order_attempts a
    JOIN outbox_messages m ON m.dedupe_key='reconcile_order:'||a.id||':rejected'
    WHERE a.item_id=? AND json_extract(m.delivery_result_json,'$.kind')='api_available'`);
  await wait_for_for_tests(() => !!outbox.get(item_ref));

  const history = await read_history(app, session.path);
  const rows = notices.parse(history.execution_notifications ?? []);
  assert.equal(rows.length, 1, "HTTP history is missing the committed rejection");
  assert.deepEqual(rows[0], { ...outbox.get(item_ref), item_ref, kind: "rejected", acceptance: "not_accepted",
    order_status: null, filled_quantity: null, remaining_quantity: null, protection: null,
    text: "交易所拒绝，订单未受理。账户可用保证金或可减数量不足。" });
  const cli = await app.cli(["session", session.session_ref, "--limit", "100"]);
  assert.equal(cli.status, 0, cli.stderr);
  const page = session_history_page.parse(JSON.parse(cli.stdout));
  assert.equal(page.next_cursor, null);
  assert.deepEqual(page.execution_notifications, rows);

  db.prepare(`UPDATE accounts SET read_authorization_json='{"account_facts":false,"revision":1}' WHERE id='demo-empty'`).run();
  assert.equal((await read_history(app, session.path)).execution_notifications, undefined);
});

test("manual review and combination waits remain readable before settlement", { timeout: 30_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  await app.start({ HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token,
    HRAFN_SIM_FAULT: "hide_filled_history" }, "src/bootstrap/role-process.ts");
  const session = await create_execution_session(app);
  const draft = display.parse(await post_session(app, session.path, { kind: "order", items: [order_item(session), order_item(session, "ETH")] }));
  const approval = await post_session(app, session.path, draft.approve);
  const [first, second] = z.tuple([z.uuid(), z.uuid()]).parse(approval.item_refs);
  assert.equal(approval.state, "approved");
  start_reconciler_for_tests(t, app, read_access);
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const attempt = db.prepare("SELECT id,manual_review_requested_at FROM order_attempts WHERE item_id=?");
  const outbox = db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?");
  await wait_for_for_tests(() => !!attempt.get(first)?.manual_review_requested_at && !!outbox.get(`submit_order:${second}:waiting`), 15_000);
  const cli = await app.cli(["session", session.session_ref, "--limit", "100"]);
  assert.equal(cli.status, 0, cli.stderr);
  const page = session_history_page.parse(JSON.parse(cli.stdout));
  assert.equal(page.next_cursor, null);
  const rows = notices.parse(page.execution_notifications);
  const review = rows.find(row => row.kind === "manual_review");
  assert.equal(review?.item_ref, first);
  assert.equal(review.attempt_ref, attempt.get(first)?.id);
  assert.equal(review.acceptance, "unknown");
  assert.equal(review.filled_quantity, null);
  assert.equal(review.remaining_quantity, null);
  assert.equal(review.protection, null);
  const waiting = rows.filter(row => row.kind === "waiting");
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]?.item_ref, second);
  assert.equal(waiting[0]?.attempt_ref, null);
  assert.equal(waiting[0]?.acceptance, "not_submitted");
  assert.equal((await simulator.inspect()).receipts.length, 1);
});
