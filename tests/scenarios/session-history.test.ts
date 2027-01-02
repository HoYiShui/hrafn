import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const root = "/v1/sessions";
const identity = z.object({ session_ref: z.uuid() });
const response_limit = 1024 * 1024;

test("small Session history and idempotent writes agree through HTTP and CLI", async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const created = await f.api(root, { method: "POST", id: randomUUID(), body: { name: "Synthetic history" } });
  assert.equal(created.status, 200);
  const { session_ref } = identity.parse(await created.json());
  const path = `${root}/${session_ref}`;
  const id = randomUUID();
  const body = { kind: "discuss", text: "等待收盘", branches: ["保留原依据"] };
  const saved = await f.cli(["session", session_ref, "--request-id", id], JSON.stringify(body));
  assert.equal(saved.status, 0, saved.stderr);
  const replayed = await f.api(path, { method: "POST", id, body });
  assert.equal(replayed.status, 200);
  assert.deepEqual(await replayed.json(), JSON.parse(saved.stdout));
  await wait_for_memory(f.db, [z.uuid().parse(JSON.parse(saved.stdout).work_ref)]);

  const cli = await f.cli(["session", session_ref]);
  const http = await f.api(path);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(http.status, 200);
  assert.ok(Buffer.byteLength(cli.stdout) < response_limit);
  assert.deepEqual(JSON.parse(cli.stdout), await http.json());
  const trace = z.object({ events: z.array(z.unknown()), context: z.object({ records: z.array(z.unknown()) }) })
    .parse(JSON.parse(cli.stdout));
  assert.equal(trace.events.length, 2);
  assert.ok(trace.context.records.some(row => JSON.stringify(row).includes(body.text)));
});

async function wait_for_memory(path: string, work: string[]) {
  using db = new DatabaseSync(path, { readOnly: true });
  const status = db.prepare("SELECT status FROM jobs WHERE id=?");
  await wait_for_for_tests(() => work.every(ref => status.get(ref)?.status === "succeeded"), 15000);
}

type Fixture = Awaited<ReturnType<typeof create_core_fixture_for_tests>>;
const object = z.looseObject({});
const rows = z.array(object);
const history = z.object({
  schema_version: z.literal(1), session_ref: z.uuid(), system_ref: z.uuid(), version_ref: z.uuid().nullable(), name: z.string(),
  versions: rows, bindings: rows, events: rows, watches: rows, context: z.object({ records: rows, links: rows }), follow_up: rows,
  episodes: rows, orders: rows, fills: rows,
});
const page = history.extend({ kind: z.literal("session_history_page"), next_cursor: z.string().nullable() });

async function create_session(f: Fixture, name: string) {
  const created = await f.api(root, { method: "POST", id: randomUUID(), body: { name } });
  assert.equal(created.status, 200);
  const { session_ref } = identity.parse(await created.json());
  const path = `${root}/${session_ref}`;
  async function post(body: object, id = randomUUID()) {
    const response = await f.api(path, { method: "POST", id, body });
    const reply = object.parse(await response.json());
    assert.equal(response.status, 200, JSON.stringify(reply));
    return reply;
  }
  return { session_ref, path, post };
}

function assert_cli_error(result: Awaited<ReturnType<Fixture["cli"]>>, status: number, code: string) {
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stdout, "");
  const error = z.object({ schema_version: z.literal(1), error: z.object({ code: z.literal(code), hint: z.string().optional() }) });
  return error.parse(JSON.parse(result.stderr)).error.hint;
}

async function read_page(f: Fixture, session_ref: string, limit: number, cursor?: string) {
  const result = await f.cli(["session", session_ref, "--limit", String(limit), ...(cursor ? ["--cursor", cursor] : [])]);
  assert.equal(result.status, 0, result.stderr);
  const bytes = Buffer.byteLength(result.stdout);
  assert.ok(bytes <= response_limit, `CLI wrote ${bytes} bytes`);
  const data = page.parse(JSON.parse(result.stdout));
  assert.equal(data.session_ref, session_ref);
  const count = data.versions.length + data.bindings.length + data.events.length + data.watches.length
    + data.context.records.length + data.context.links.length + data.follow_up.length
    + data.episodes.length + data.orders.length + data.fills.length;
  assert.ok(count <= limit);
  if (data.next_cursor) assert.ok(count > 0);
  return { data, bytes };
}

function append_page(into: z.infer<typeof history>, from: z.infer<typeof page>) {
  for (const key of ["session_ref", "system_ref", "version_ref", "name"] as const) assert.equal(from[key], into[key]);
  for (const key of ["versions", "bindings", "events", "watches", "follow_up", "episodes", "orders", "fills"] as const) {
    into[key].push(...from[key]);
  }
  into.context.records.push(...from.context.records);
  into.context.links.push(...from.context.links);
}

const unknown_time = { kind: "unknown", reason: "合成输入" };
const claim = { claim: "原证据", sources: [{ kind: "current_input" }], event_time: unknown_time,
  published_time: unknown_time, acquired_time: unknown_time, market: { kind: "not_applicable", reason: "合成输入" },
  verification: { kind: "unverified", limitations: "离线" }, assessments: [], dependents: [] };

function page_path(path: string, limit: number, cursor: string) {
  return `${path}?${new URLSearchParams({ limit: String(limit), cursor })}`;
}

test("paged CLI reconstructs a long Session through retry, append, correction, and core restart", { timeout: 45_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start();
  const session = await create_session(f, "合成会话");
  const { path, session_ref, post } = session;
  const other = await create_session(f, "隔离会话");
  const resolve_version = await post({ kind: "system_version", content: { trading_logic: "观察",
    entry_exit_conditions: "复核", position_management: "合成验证" } });
  const version = await post(object.parse(resolve_version.approve));
  const binding = await post({ kind: "account_bind", account_ref: "demo-empty" });
  assert.equal((await post(object.parse(binding.approve))).state, "active");
  assert.equal((await post({ kind: "register_watch", args: { kind: "create", draft: {
    kind: "observation", system_version_ref: version.version_ref, scope: { kind: "session", session_ref },
    purpose: "合成复核", condition: "复核原依据", trigger: { kind: "review", due_at_ms: Date.now() + 1500 },
  } } })).state, "registered");
  const evidence = await post({ kind: "record_evidence", args: { kind: "evidence", content: claim } });
  const work: string[] = [];
  const discussions: { record_ref: string; text: string; branches: string[] }[] = [];
  for (let index = 0; index < 56; index++) {
    const text = `${index} ${"讨论".repeat(146)}`;
    const branches = Array.from({ length: 8 }, (_, branch) => `${branch} ${"分支😀".repeat(73)}`);
    const command = { kind: "discuss", text, branches };
    const key = randomUUID();
    const reply = await post(command, key);
    assert.equal(reply.state, "discussed");
    work.push(z.uuid().parse(reply.work_ref));
    discussions.push({ record_ref: z.uuid().parse(reply.record_ref), text, branches });
    if (index === 0) assert.deepEqual(await post(command, key), reply);
  }
  const foreign = await other.post({ kind: "discuss", text: "独立会话内容" });
  await wait_for_memory(f.db, [...work, z.uuid().parse(foreign.work_ref)]);
  using db = new DatabaseSync(f.db, { readOnly: true });
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM outbox_messages WHERE dedupe_key LIKE 'follow:%'").get());

  const full = await f.api(path);
  assert.equal(full.status, 200);
  const raw = await full.text();
  const full_bytes = Buffer.byteLength(raw);
  assert.ok(full_bytes > response_limit);
  const baseline = history.parse(JSON.parse(raw));
  assert.equal(baseline.versions.length, 1);
  assert.equal(baseline.bindings.length, 1);
  assert.equal(baseline.watches.length, 1);
  assert.equal(baseline.follow_up.length, 1);
  const discussion_rows = baseline.context.records.filter(row => row.source === "discussion");
  assert.equal(discussion_rows.length, 112);
  assert.equal(baseline.context.links.length, 56);
  for (const { record_ref, text, branches } of discussions) {
    const receipt = discussion_rows.find(row => row.record_ref === record_ref);
    assert.deepEqual(z.object({ text: z.string(), branches: z.array(z.string()) }).parse(receipt?.content), { text, branches });
    const link = baseline.context.links.find(row => row.target_record_id === record_ref);
    const memory = discussion_rows.find(row => row.record_ref === link?.source_record_id);
    assert.equal(object.parse(memory?.content).content, [text, ...branches].join("\n"));
  }
  const overflow = await f.cli(["session", session_ref]);
  assert.match(assert_cli_error(overflow, 12, "RESPONSE_TOO_LARGE") ?? "", /--limit 50.*next_cursor/);

  const start = performance.now();
  const first = await read_page(f, session_ref, 1);
  const initial_read_ms = performance.now() - start;
  const first_cursor = z.string().parse(first.data.next_cursor);
  const cross = await f.api(page_path(other.path, 100, first_cursor));
  assert.equal(cross.status, 400);
  assert.deepEqual(await cross.json(), { schema_version: 1, error: { code: "INVALID_CURSOR" } });
  const denied = await f.api(page_path(path, 100, first_cursor), { authorized: false });
  assert.equal(denied.status, 401);
  await denied.body?.cancel();
  const new_discussion = await post({ kind: "discuss", text: "翻页后追加" });
  await wait_for_memory(f.db, [z.uuid().parse(new_discussion.work_ref)]);
  const correction = await post({ kind: "record_evidence", args: { kind: "correction", content: { ...claim, claim: "更正" },
    reason: "补充", correction: { kind: "replace", record_ref: evidence.record_ref, expected_revision: 1 } } });
  const old_evidence = baseline.context.records.find(row => row.record_ref === evidence.record_ref);
  assert.ok(old_evidence);
  assert.equal(old_evidence.successor_ref, null);
  old_evidence.successor_ref = z.uuid().parse(correction.record_ref);
  core.child.kill("SIGKILL");
  assert.equal((await core.finished).signal, "SIGKILL");
  await f.start();

  const joined = history.parse(first.data);
  const page_bytes = [first.bytes];
  let read_ms = initial_read_ms;
  let cursor: string | null = first_cursor;
  while (cursor !== null) {
    assert.ok(page_bytes.length < 10, "pagination must make progress");
    const begin = performance.now();
    const next = await read_page(f, session_ref, 100, cursor);
    read_ms += performance.now() - begin;
    if (cursor === first_cursor) {
      const retry = await f.api(page_path(path, 100, cursor));
      assert.equal(retry.status, 200);
      const retry_raw = await retry.text();
      assert.ok(Buffer.byteLength(retry_raw) <= response_limit);
      assert.deepEqual(JSON.parse(retry_raw), next.data);
    }
    page_bytes.push(next.bytes);
    append_page(joined, next.data);
    cursor = next.data.next_cursor;
  }
  assert.ok(page_bytes.length >= 2);
  assert.deepEqual(joined, baseline);
  const fresh = history.parse(await (await f.api(path)).json());
  assert.ok(fresh.context.records.some(row => row.record_ref === correction.record_ref));
  assert.ok(fresh.context.records.some(row => row.record_ref === new_discussion.record_ref));
  const other_page = await read_page(f, other.session_ref, 100);
  assert.equal(other_page.data.next_cursor, null);
  assert.ok(other_page.data.context.records.some(row => row.record_ref === foreign.record_ref));
  assert.ok(!other_page.data.context.records.some(row => row.record_ref === evidence.record_ref));
  t.diagnostic(JSON.stringify({ inputs: 56, discussion_records: 112, full_bytes, page_bytes, read_ms: Math.round(read_ms), unexpected_errors: 0 }));
});

function insert_summary(db: DatabaseSync, session_ref: string, text: string) {
  const id = randomUUID();
  db.prepare(`INSERT INTO context_records
    (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'summary',?,'{}','synthetic',1,?,1,?)`)
    .run(id, session_ref, JSON.stringify({ text }), Date.now());
  return id;
}

test("CLI returns a fitting terminal page even when its first record cannot carry a cursor", { timeout: 20_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const { path, session_ref } = await create_session(f, "A");
  using db = new DatabaseSync(f.db, { timeout: 1000 });
  const large = insert_summary(db, session_ref, "界".repeat(349_273));
  const small = insert_summary(db, session_ref, "x");
  const full = await f.api(path);
  assert.equal(full.status, 200);
  const expected = history.parse(await full.json());
  assert.equal(expected.events.length, 1);
  assert.deepEqual(expected.context.records.map(row => row.record_ref), [large, small]);
  const creation = await read_page(f, session_ref, 1);
  assert.deepEqual(creation.data.events, expected.events);
  assert.deepEqual(creation.data.context.records, []);
  const cursor = z.string().parse(creation.data.next_cursor);

  await t.test("limit 1 reports how to retry when the cursor cannot fit", async () => {
    const result = await f.cli(["session", session_ref, "--limit", "1", "--cursor", cursor]);
    const hint = assert_cli_error(result, 12, "SESSION_HISTORY_ITEM_TOO_LARGE") ?? "";
    assert.match(hint, /larger --limit.*same cursor/);
    assert.match(hint, /authenticated GET \/v1\/sessions\/<session_ref> without query parameters/);
  });

  for (const limit of [2, 100]) {
    await t.test(`limit ${limit} returns both terminal records`, async () => {
      const tail = await read_page(f, session_ref, limit, cursor);
      assert.equal(tail.bytes, 1_048_526 + Buffer.byteLength(',"episodes":[],"orders":[],"fills":[]'));
      assert.equal(tail.data.next_cursor, null);
      const joined = history.parse(creation.data);
      append_page(joined, tail.data);
      assert.deepEqual(joined, expected);
    });
  }
});

test("CLI falls back across collections when limit or bytes prevent a terminal page", { timeout: 20_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const { path, session_ref } = await create_session(f, "合成大记录");
  using db = new DatabaseSync(f.db, { timeout: 1000 });
  // Budget from the real creation event, whose account guidance can change. Leave room
  // for one summary envelope (~200 bytes), but not another summary or a signed cursor.
  const empty = await read_page(f, session_ref, 1);
  assert.equal(empty.data.next_cursor, null);
  const text_bytes = response_limit - empty.bytes - 300;
  insert_summary(db, session_ref, "界".repeat(Math.floor(text_bytes / 3)));
  insert_summary(db, session_ref, "x");
  const full = await f.api(path);
  assert.equal(full.status, 200);
  const expected = history.parse(await full.json());
  const creation = await read_page(f, session_ref, 1);
  const first_record = { ...creation.data, context: { records: expected.context.records.slice(0, 1), links: [] } };
  const json_bytes = (value: object) => Buffer.byteLength(`${JSON.stringify(value)}\n`);
  assert.ok(json_bytes({ ...first_record, next_cursor: null }) <= response_limit);
  assert.ok(json_bytes(first_record) > response_limit);
  assert.ok(json_bytes({ ...first_record, context: expected.context, next_cursor: null }) > response_limit);
  for (const limit of [2, 100]) {
    const prefix = await read_page(f, session_ref, limit);
    assert.deepEqual(prefix.data, creation.data);
    const tail = await read_page(f, session_ref, 2, z.string().parse(prefix.data.next_cursor));
    assert.equal(tail.data.next_cursor, null);
    const joined = history.parse(prefix.data);
    append_page(joined, tail.data);
    assert.deepEqual(joined, expected);
  }
});

test("page bytes include multibyte content and report an indivisible item with a recovery path", { timeout: 20_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const { path, session_ref } = await create_session(f, "合成大记录");
  using db = new DatabaseSync(f.db, { timeout: 1000 });
  const a = insert_summary(db, session_ref, "界".repeat(190_000));
  const b = insert_summary(db, session_ref, "😀".repeat(140_000));
  const first = await read_page(f, session_ref, 100);
  assert.deepEqual(first.data.context.records.map(row => row.record_ref), [a]);
  const next = await read_page(f, session_ref, 100, z.string().parse(first.data.next_cursor));
  assert.deepEqual(next.data.context.records.map(row => row.record_ref), [b]);
  assert.equal(next.data.next_cursor, null);

  const huge = insert_summary(db, session_ref, "界".repeat(350_000));
  const prefix = await read_page(f, session_ref, 100);
  const middle = await read_page(f, session_ref, 100, z.string().parse(prefix.data.next_cursor));
  const cursor = z.string().parse(middle.data.next_cursor);
  const rejected = await f.api(page_path(path, 1, cursor));
  assert.equal(rejected.status, 413);
  assert.deepEqual(await rejected.json(), { schema_version: 1, error: { code: "SESSION_HISTORY_ITEM_TOO_LARGE" } });
  const cli = await f.cli(["session", session_ref, "--limit", "100", "--cursor", cursor]);
  assert.match(assert_cli_error(cli, 12, "SESSION_HISTORY_ITEM_TOO_LARGE") ?? "", /authenticated GET/);
  const full = await f.api(path);
  assert.equal(full.status, 200);
  assert.deepEqual(history.parse(await full.json()).context.records.map(row => row.record_ref), [a, b, huge]);
});

test("history rejects invalid limits, cursors and missing Sessions without echoing input", { timeout: 20_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const { session_ref, path, post } = await create_session(f, "Synthetic argument checks");
  await post({ kind: "list_watches" });
  const first = await read_page(f, session_ref, 1);
  const cursor = z.string().parse(first.data.next_cursor);
  const tampered = `${cursor[0] === "A" ? "B" : "A"}${cursor.slice(1)}`;
  for (const query of ["?limit=0", "?limit=101", "?limit=1.0", "?limit=01", "?limit=1&limit=1", "?limit=1&unknown=1",
    `?cursor=${cursor}`, `?limit=1&cursor=${cursor}&cursor=${cursor}`]) {
    const response = await f.api(`${path}${query}`);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { schema_version: 1, error: { code: "INVALID_QUERY" } });
  }
  for (const invalid of ["", "secret-like input", tampered]) {
    const response = await f.api(page_path(path, 1, invalid));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { schema_version: 1, error: { code: "INVALID_CURSOR" } });
  }
  assert_cli_error(await f.cli(["session", session_ref, "--limit", "101"]), 2, "INVALID_ARGUMENTS");
  assert_cli_error(await f.cli(["session", session_ref, "--cursor", cursor]), 2, "INVALID_ARGUMENTS");
  assert_cli_error(await f.cli(["session", session_ref, "--limit", "1", "--cursor", tampered]), 2, "INVALID_CURSOR");
  assert_cli_error(await f.cli(["session", randomUUID(), "--limit", "1"]), 9, "NOT_FOUND");
});
