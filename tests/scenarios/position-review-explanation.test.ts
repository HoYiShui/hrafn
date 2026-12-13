import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { read_grant_view } from "../../src/contracts/account-read.js";
import type { Evidence } from "../../src/contracts/evidence.js";
import { session_facts, source_version } from "../../src/contracts/facts.js";
import { session_confirmation } from "../../src/contracts/session.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const record_version = z.object(source_version.shape);
const history_record = record_version.extend({ source: z.string(), kind: z.string(), content: z.unknown(),
  supersedes_id: z.uuid().nullable(), successor_ref: z.uuid().nullable() });
const history = z.object({ context: z.object({ records: z.array(history_record), links: z.array(z.object({
  source_record_id: z.uuid(), relation: z.string(), target_record_id: z.uuid().nullable(),
})) }), orders: z.array(z.unknown()), fills: z.array(z.unknown()), episodes: z.array(z.unknown()) });
const saved = record_version.extend({ state: z.literal("recorded"), input_ref: z.uuid() });
const refusal = z.object({ state: z.literal("refused"), reason: z.string() });
const unknown_time = { kind: "unknown", reason: "用户未提供准确时点" } as const;

function explanation(claim: string, review: z.infer<typeof record_version>) {
  return { kind: "evidence", content: { claim, sources: [{ kind: "current_input" }, { kind: "record", source: review }],
    event_time: unknown_time, published_time: unknown_time, acquired_time: unknown_time,
    market: { kind: "not_applicable", reason: "账户仓位核对" },
    verification: { kind: "unverified", limitations: "原因由用户提供，仍待核对" }, assessments: [], dependents: [],
  } } satisfies Evidence;
}

test("Session CLI records a durable, source-linked user explanation for an observation-only review", { timeout: 60_000 }, async t => {
  let quantity = "-1";
  let time = 0;
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/info");
    let body = "";
    for await (const chunk of req) body += chunk;
    const { type, user } = z.object({ type: z.string(), user: z.string().optional() }).parse(JSON.parse(body));
    if (type === "l2Book") { res.end('{"coin":"BTC","time":1,"levels":[[],[]]}'); return; }
    assert.equal(user, "synthetic-0");
    if (type === "openOrders") { res.end("[]"); return; }
    assert.equal(type, "clearinghouseState");
    res.end(JSON.stringify({ time, assetPositions: [{ position: { coin: "BTC", szi: quantity } }] }));
  });
  const wss = new WebSocketServer({ server });
  t.after(() => { for (const peer of wss.clients) peer.terminate(); wss.close(); server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const app = await create_core_fixture_for_tests(t);
  const account_ref = randomUUID();
  const env = { REPLAY_PORT: String(address.port), FIRST_REF: account_ref, SECOND_REF: randomUUID() };
  const entry = "tests/contracts/facts-core.ts";
  const core = await app.start(env, entry);
  using audit = new DatabaseSync(app.db, { readOnly: true });
  const root = "/v1/sessions";
  const post = async (path: string, body: object) => {
    const reply = await app.api(path, { method: "POST", id: randomUUID(), body });
    assert.equal(reply.status, 200);
    return reply.json();
  };
  const identity = z.object({ session_ref: z.uuid() });
  const { session_ref } = identity.parse(await post(root, { name: "Synthetic observation review" }));
  const other = identity.parse(await post(root, { name: "Other Session" })).session_ref;
  const path = `${root}/${session_ref}`;
  const confirm = async (draft: object) => {
    const view = z.object({ approve: session_confirmation }).parse(await post(path, draft));
    return post(path, view.approve);
  };
  const grant = async (action: "grant" | "revoke", expected_revision: number) => {
    const view = read_grant_view.extend({ schema_version: z.literal(1) }).parse(await post(`/v1/accounts/${account_ref}/read-authorization`,
      { action, expected_revision, confirmed: true }));
    assert.equal(view.revision, expected_revision + 1);
    assert.equal(view.account_facts, action === "grant");
  };
  const bind = async (generation: number) => z.object({ binding_ref: z.uuid(), generation: z.literal(generation) })
    .parse(await confirm({ kind: "account_bind", account_ref }));
  const cli_json = async (args: string[], input?: object) => {
    const result = await app.cli(args, input === undefined ? undefined : JSON.stringify(input));
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const read = async (session = session_ref) => history.parse(await cli_json(["session", session]));
  const write = (args: Evidence, id = randomUUID(), session = session_ref) =>
    cli_json(["session", session, "--request-id", id], { kind: "record_evidence", args });
  const sample = async (next: string) => {
    quantity = next;
    time = Date.now();
    const reply = await app.api(`${path}/facts?refresh=1`);
    assert.equal(reply.status, 200);
    const account = session_facts.extend({ schema_version: z.literal(1) }).parse(await reply.json()).account;
    assert.equal(account.status, "current");
    assert.ok("positions" in account && account.positions.kind === "known");
    assert.deepEqual(account.positions.value.map(({ market, side, quantity }) => ({ market, side, quantity })),
      [{ market: "BTC", side: "short", quantity: next.slice(1) }]);
    return record_version.parse(account.source);
  };
  const list_reviews = (view: z.infer<typeof history>) => view.context.records.filter(record => record.source === "position_review");
  const trading_rows = () => ({
    attempts: audit.prepare("SELECT * FROM order_attempts").all(),
    decisions: audit.prepare("SELECT * FROM proposal_decisions").all(),
    items: audit.prepare("SELECT * FROM proposal_items").all(),
    orders: audit.prepare("SELECT * FROM orders").all(),
    fills: audit.prepare("SELECT * FROM fills").all(),
    episodes: audit.prepare("SELECT * FROM trading_episodes").all(),
    attributions: audit.prepare("SELECT id FROM context_records WHERE kind='attribution'").all(),
  });

  await grant("grant", 0);
  const binding = await bind(1);
  await sample("-1");
  assert.deepEqual(list_reviews(await read()), []);
  const observation = await sample("-0.5");
  const before = await read();
  const reviews = list_reviews(before);
  assert.equal(reviews.length, 1);
  const review = record_version.parse(reviews[0]);
  assert.notEqual(review.record_ref, observation.record_ref);
  assert.deepEqual([before.orders, before.fills, before.episodes], [[], [], []]);
  const trading_before = trading_rows();
  assert.deepEqual([trading_before.attempts, trading_before.orders, trading_before.fills, trading_before.episodes,
    trading_before.attributions], [[], [], [], [], []]);

  const claim = "我看到 BTC 空仓减少，可能与手动调整有关，具体来源待核对。";
  const args = explanation(claim, review);
  const request_id = randomUUID();
  const first = saved.parse(await write(args, request_id));
  const after = await read();
  const statement = after.context.records.find(record => record.record_ref === first.record_ref);
  assert.equal(statement?.source, "user");
  assert.deepEqual(z.object({ input_ref: z.uuid(), source: z.literal("user"), verification_by: z.literal("user") })
    .parse(statement.content), { input_ref: first.input_ref, source: "user", verification_by: "user" });
  assert.equal(z.object({ original: z.string().optional() }).parse(statement.content).original, claim,
    "the CLI user's exact statement must be readable from the persisted evidence");
  assert.deepEqual(after.context.links.filter(link => link.source_record_id === first.record_ref),
    [{ source_record_id: first.record_ref, relation: "derived_from", target_record_id: review.record_ref }]);
  assert.deepEqual(list_reviews(after), reviews);

  for (const bad of [observation, { ...review, revision: review.revision + 1 }, { ...review, record_ref: randomUUID() }]) {
    assert.equal(refusal.parse(await write(explanation(claim, record_version.parse(bad)))).reason, "invalid_evidence");
  }
  assert.equal(refusal.parse(await write(args, randomUUID(), other)).reason, "invalid_evidence");
  assert.deepEqual((await read(other)).context, { records: [], links: [] });
  assert.equal(refusal.parse(await write({ ...args, content: { ...args.content,
    sources: [{ kind: "record", source: review }],
  } })).reason, "invalid_evidence");

  const changed_claim = "更正：我只看到 BTC 空仓减少，无法确认是否手动调整。";
  const correction = { kind: "correction", content: explanation(changed_claim, review).content,
    reason: "更正原因的确定程度", correction: { kind: "replace", record_ref: first.record_ref, expected_revision: first.revision },
  } satisfies Evidence;
  assert.equal(refusal.parse(await write({ ...correction, content: { ...correction.content,
    sources: [{ kind: "current_input" }],
  } })).reason, "invalid_evidence");
  const correction_id = randomUUID();
  const revised = saved.parse(await write(correction, correction_id));
  assert.equal(revised.revision, first.revision + 1);
  assert.equal(refusal.parse(await write(correction)).reason, "revision_conflict");
  assert.deepEqual(trading_rows(), trading_before);

  await grant("revoke", 1);
  await t.test("revocation prevents a new explanation from citing the review", async () => {
    assert.equal(refusal.parse(await write(args)).reason, "invalid_evidence");
  });
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await app.start(env, entry);
  assert.deepEqual(saved.parse(await write(args, request_id)), first);
  assert.deepEqual(saved.parse(await write(correction, correction_id)), revised);
  const conflict = await app.cli(["session", session_ref, "--request-id", request_id],
    JSON.stringify({ kind: "record_evidence", args: explanation(changed_claim, review) }));
  assert.equal(conflict.status, 10);
  assert.match(conflict.stderr, /IDEMPOTENCY_CONFLICT/);
  const rewritten = await read();
  const statements = rewritten.context.records.filter(row => row.source === "user");
  assert.deepEqual(statements.map(row => [row.record_ref, row.supersedes_id, row.successor_ref]),
    [[first.record_ref, null, revised.record_ref], [revised.record_ref, first.record_ref, null]]);
  assert.deepEqual(statements.map(row => z.object({ original: z.string() }).parse(row.content).original), [claim, changed_claim]);
  assert.deepEqual(rewritten.context.links.filter(link => link.target_record_id === review.record_ref),
    [first, revised].map(row => ({ source_record_id: row.record_ref, relation: "derived_from", target_record_id: review.record_ref })));
  assert.deepEqual(list_reviews(rewritten), reviews);
  assert.deepEqual(trading_rows(), trading_before);
  await grant("grant", 2);
  assert.equal(refusal.parse(await write(args)).reason, "invalid_evidence");

  await sample("-0.5");
  await sample("-0.25");
  const current_reviews = list_reviews(await read());
  assert.equal(current_reviews.length, 2);
  const current_review = current_reviews.find(row => row.record_ref !== review.record_ref);
  const current_args = explanation(claim, record_version.parse(current_review));
  assert.equal(z.object({ state: z.literal("closing") }).parse(await confirm({ kind: "account_unbind", binding_ref: binding.binding_ref })).state,
    "closing");
  await wait_for_for_tests(() => audit.prepare("SELECT status FROM account_bindings WHERE id=?").get(binding.binding_ref)?.status === "closed");
  await bind(2);
  assert.equal(refusal.parse(await write(current_args)).reason, "invalid_evidence");
  const final = await read();
  assert.deepEqual(list_reviews(final), current_reviews);
  assert.deepEqual(final.context.records.filter(row => row.source === "user"), statements);
  assert.deepEqual([final.orders, final.fills, final.episodes], [[], [], []]);
});
