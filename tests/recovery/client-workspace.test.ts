import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import type { WorkspaceValue } from "../../src/contracts/client-sync.js";
import { public_market_identity } from "../../src/contracts/market.js";
import { create_core_fixture_for_tests } from "../scenarios/core-fixture.js";

const value = {
  instrument: "ETH", interval: "1h", as_of_ms: 1_800_003_600_000,
  annotation: { kind: "horizontal_line", start_ms: 1_800_000_000_000, price: "3470.5" },
} satisfies WorkspaceValue;
const schema_version = 1;

async function expect_json_for_tests(response: Response, status: number, body: object) {
  const json: unknown = await response.json();
  assert.equal(response.status, status, JSON.stringify(json));
  assert.deepEqual(json, { schema_version, ...body });
}

const create_session_result = z.object({ session_ref: z.uuid() });

async function create_session_for_tests(app: Awaited<ReturnType<typeof create_core_fixture_for_tests>>, name: string) {
  const response = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
  assert.equal(response.status, 200);
  return create_session_result.parse(await response.json()).session_ref;
}

function put_for_tests(annotation_ref: string, expected_revision: number, replacement: WorkspaceValue = value) {
  return { kind: "put" as const, op_id: randomUUID(), annotation_ref, expected_revision, value: replacement };
}

test("workspace HTTP revisions, receipts and cursor survive restart and recheck Session permission", async t => {
  const app = await create_core_fixture_for_tests(t);
  const core = await app.start();
  const session = await create_session_for_tests(app, "Workspace");
  const other = await create_session_for_tests(app, "Other workspace");
  const base = `/v1/sessions/${session}/workspace`;
  const other_base = `/v1/sessions/${other}/workspace`;
  const snapshot = () => app.api(base);
  const write = (body: object | string, base_path = base) => app.api(`${base_path}/operations`, { method: "POST", body });
  const read = (op_id: string, base_path = base) => app.api(`${base_path}/operations/${op_id}`);
  const changes = (after: number) => app.api(`${base}/changes?after=${after}`);
  const not_found = { error: { code: "NOT_FOUND" } };
  await expect_json_for_tests(await snapshot(), 200, { cursor: 0, items: [] });
  await expect_json_for_tests(await app.api(base, { authorized: false }), 401, { error: { code: "UNAUTHORIZED" } });

  const first = put_for_tests(randomUUID(), 0);
  const { annotation_ref, op_id } = first;
  const rev1 = { op_id, annotation_ref, revision: 1, cursor: 1, deleted: false, value };
  await expect_json_for_tests(await write(first), 200, { item: rev1 });
  const reordered = { value, kind: "put", expected_revision: 0, annotation_ref, op_id };
  await expect_json_for_tests(await write(reordered), 200, { item: rev1 });
  await expect_json_for_tests(await read(op_id, other_base), 404, not_found);
  await expect_json_for_tests(await app.api(other_base), 200, { cursor: 0, items: [] });
  await expect_json_for_tests(await write({ ...first, value: { ...value, annotation: { ...value.annotation, price: "3470.50" } } }),
    409, { error: { code: "OP_ID_CONFLICT" } });
  await expect_json_for_tests(await write(put_for_tests(randomUUID(), 0, { ...value, instrument: "BTC",
    annotation: { ...value.annotation, price: "34.55" } })), 400, { error: { code: "INVALID_WORKSPACE_OPERATION" } });

  const next_value = { ...value, annotation: { ...value.annotation, price: "3450.5" } };
  const next = put_for_tests(annotation_ref, 1, next_value);
  const rev2 = { ...rev1, op_id: next.op_id, cursor: 2, revision: 2, value: next_value };
  // Simulate losing the original response, then look up the operation by its own UUID.
  const lost_response = await write(next);
  assert.equal(lost_response.status, 200);
  await lost_response.body?.cancel();
  await expect_json_for_tests(await read(next.op_id), 200, { item: rev2 });
  const stale = put_for_tests(annotation_ref, 1);
  await expect_json_for_tests(await write(stale), 409, { error: { code: "REVISION_CONFLICT" }, current: rev2 });
  await expect_json_for_tests(await read(stale.op_id), 404, not_found);
  await expect_json_for_tests(await read(op_id), 200, { item: rev1 });
  await expect_json_for_tests(await write(next), 200, { item: rev2 });
  await expect_json_for_tests(await changes(0), 200, { cursor: 2, changes: [rev1, rev2], has_more: false });

  const remove = { kind: "delete", op_id: randomUUID(), annotation_ref, expected_revision: 2 };
  const tombstone = { op_id: remove.op_id, annotation_ref, cursor: 3, revision: 3, deleted: true };
  await expect_json_for_tests(await write(remove), 200, { item: tombstone });
  await expect_json_for_tests(await snapshot(), 200, { cursor: 3, items: [tombstone] });
  await expect_json_for_tests(await write(put_for_tests(annotation_ref, 2)), 409,
    { error: { code: "REVISION_CONFLICT" }, current: tombstone });
  const restore = put_for_tests(annotation_ref, 3);
  const rev4 = { ...rev1, op_id: restore.op_id, cursor: 4, revision: 4 };
  await expect_json_for_tests(await write(restore), 200, { item: rev4 });
  await expect_json_for_tests(await changes(2), 200, { cursor: 4, changes: [tombstone, rev4], has_more: false });
  await expect_json_for_tests(await changes(5), 409, { error: { code: "CURSOR_GAP" } });

  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await app.start();
  await expect_json_for_tests(await snapshot(), 200, { cursor: 4, items: [rev4] });
  await expect_json_for_tests(await write(next), 200, { item: rev2 });
  await expect_json_for_tests(await read(remove.op_id), 200, { item: tombstone });

  using db = new DatabaseSync(app.db, { timeout: 1000 });
  assert.equal(db.prepare("SELECT count(*) as n FROM workspace_operations").get()?.n, 4);
  db.prepare("UPDATE trading_sessions SET route_json='{}' WHERE id=?").run(session);
  await expect_json_for_tests(await snapshot(), 404, not_found);
  await expect_json_for_tests(await changes(4), 404, not_found);
  await expect_json_for_tests(await read(next.op_id), 404, not_found);
  await expect_json_for_tests(await write(next), 404, not_found);
  await expect_json_for_tests(await app.api(other_base), 200, { cursor: 0, items: [] });
});

test("concurrent workspace HTTP writes accept one revision and coalesce retries of the same operation", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  const session = await create_session_for_tests(app, "Concurrent edits");
  const base = `/v1/sessions/${session}/workspace`;
  const write = (body: object) => app.api(`${base}/operations`, { method: "POST", body });
  const annotation_ref = randomUUID();
  const first = put_for_tests(annotation_ref, 0);
  const original = { op_id: first.op_id, annotation_ref, revision: 1, cursor: 1, deleted: false, value };
  for (const response of await Promise.all([write(first), write(first)])) {
    await expect_json_for_tests(response, 200, { item: original });
  }
  const edits = ["3460.5", "3450.5"].map(price => put_for_tests(annotation_ref, 1,
    { ...value, annotation: { ...value.annotation, price } }));
  const responses = await Promise.all(edits.map(write));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const winner = edits[responses.findIndex(response => response.status === 200)]!;
  const accepted = { ...original, op_id: winner.op_id, revision: 2, cursor: 2, value: winner.value };
  for (const [index, response] of responses.entries()) {
    if (edits[index] === winner) await expect_json_for_tests(response, 200, { item: accepted });
    else {
      await expect_json_for_tests(response, 409, { error: { code: "REVISION_CONFLICT" }, current: accepted });
      await expect_json_for_tests(await app.api(`${base}/operations/${edits[index]!.op_id}`), 404, { error: { code: "NOT_FOUND" } });
    }
  }
  await expect_json_for_tests(await app.api(`${base}/changes?after=0`), 200,
    { cursor: 2, changes: [original, accepted], has_more: false });
});

test("workspace HTTP binds the exact submitted attachment before accepting later moves", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  const session = await create_session_for_tests(app, "Workspace attachment");
  const other = await create_session_for_tests(app, "Other workspace attachment");
  const base = `/v1/sessions/${session}/workspace`;
  const submit = await app.api(`/v1/messages?scope=session:${session}`, {
    method: "POST", id: randomUUID(), body: {
      text: "ETH support", discussion: { ...public_market_identity, instrument: value.instrument, interval: value.interval,
        as_of_ms: value.as_of_ms, annotations: [value.annotation] },
    },
  });
  const submission: unknown = await submit.json();
  assert.equal(submit.status, 201, JSON.stringify(submission));
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(submission);
  const submitted = { event_ref, annotation_index: 0 };
  const annotation_ref = randomUUID();
  const original = { ...value, submitted };
  const moved = { ...original, annotation: { ...value.annotation, price: "3450.5" } };
  const operations = (workspace = base) => `${workspace}/operations`;
  const write = (body: object, workspace?: string) => app.api(operations(workspace), { method: "POST", body });
  const unavailable = { error: { code: "WORKSPACE_SOURCE_UNAVAILABLE" } };
  await expect_json_for_tests(await write(put_for_tests(annotation_ref, 0, moved)), 404, unavailable);
  await expect_json_for_tests(await write(put_for_tests(annotation_ref, 0, original), `/v1/sessions/${other}/workspace`),
    404, unavailable);
  await expect_json_for_tests(await write(put_for_tests(annotation_ref, 0, { ...value, source: { drawing_ref: randomUUID(), revision: 1 } })),
    404, unavailable);
  const bind = put_for_tests(annotation_ref, 0, original);
  await expect_json_for_tests(await write(bind), 200, { item: {
    op_id: bind.op_id, annotation_ref, revision: 1, cursor: 1, deleted: false, value: original,
  } });
  const move = put_for_tests(annotation_ref, 1, moved);
  await expect_json_for_tests(await write(move), 200, { item: {
    op_id: move.op_id, annotation_ref, revision: 2, cursor: 2, deleted: false, value: moved,
  } });
  await expect_json_for_tests(await app.api(`${base}/watches?event_ref=${event_ref}&annotation_index=0`), 200, { watches: [] });
  await expect_json_for_tests(await app.api(`${base}/watches?event_ref=${event_ref}&annotation_index=1`), 404, unavailable);
});

test("workspace HTTP recovers via snapshot when stored operations have lost source access", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  const session = await create_session_for_tests(app, "Workspace source isolation");
  const base = `/v1/sessions/${session}/workspace`;
  const protected_value = { ...value, source: { drawing_ref: randomUUID(), revision: 1 } };
  const inaccessible = put_for_tests(randomUUID(), 0, protected_value);
  const removed = { kind: "delete", op_id: randomUUID(), annotation_ref: inaccessible.annotation_ref, expected_revision: 1 };
  // Seed previously committed operations whose source is unavailable at read time.
  using db = new DatabaseSync(app.db, { timeout: 1000 });
  const insert = db.prepare(`INSERT INTO workspace_operations (session_id, principal_id, cursor, op_id, annotation_ref,
    revision, deleted, value_json, request_digest) VALUES (?,?,?,?,?,?,?,?,?)`);
  insert.run(session, api_principal.id, 1, inaccessible.op_id, inaccessible.annotation_ref, 1, 0, JSON.stringify(protected_value), "a".repeat(64));
  insert.run(session, api_principal.id, 2, removed.op_id, removed.annotation_ref, 2, 1, JSON.stringify(protected_value), "b".repeat(64));

  const write = (body: object) => app.api(`${base}/operations`, { method: "POST", body });
  const visible = put_for_tests(randomUUID(), 0);
  const item = { op_id: visible.op_id, annotation_ref: visible.annotation_ref, revision: 1, cursor: 3, deleted: false, value };
  await expect_json_for_tests(await write(visible), 200, { item });
  const unavailable = { error: { code: "WORKSPACE_SOURCE_UNAVAILABLE" } };
  await expect_json_for_tests(await app.api(`${base}/changes?after=0`), 404, unavailable);
  await expect_json_for_tests(await app.api(`${base}/changes?after=1`), 404, unavailable);
  await expect_json_for_tests(await app.api(`${base}/operations/${inaccessible.op_id}`), 404, unavailable);
  await expect_json_for_tests(await app.api(`${base}/operations/${removed.op_id}`), 404, unavailable);
  await expect_json_for_tests(await write(inaccessible), 404, unavailable);
  await expect_json_for_tests(await write(removed), 404, unavailable);
  await expect_json_for_tests(await write(put_for_tests(removed.annotation_ref, 0)), 404, unavailable);
  await expect_json_for_tests(await app.api(base), 200, { cursor: 3, items: [item] });
  await expect_json_for_tests(await app.api(`${base}/operations/${visible.op_id}`), 200, { item });

  const next = put_for_tests(visible.annotation_ref, 1);
  const updated = { ...item, op_id: next.op_id, revision: 2, cursor: 4 };
  await expect_json_for_tests(await write(next), 200, { item: updated });
  await expect_json_for_tests(await app.api(`${base}/changes?after=3`), 200, { cursor: 4, changes: [updated], has_more: false });
});
