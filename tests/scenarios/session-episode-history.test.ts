import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { build_session_context, get_readable_record, is_model_session_context_current,
  is_session_context_result_current } from "../../src/context/conversation.js";
import { history_collections, max_api_response_bytes, session_history_cursor } from "../../src/contracts/session-history.js";
import { create_core_fixture_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_simulator_for_tests } from "./simulator/fixture.js";

const history = z.looseObject({
  episodes: z.array(z.record(z.string(), z.unknown())),
  orders: z.array(z.record(z.string(), z.unknown())),
  fills: z.array(z.record(z.string(), z.unknown())),
  context: z.object({ records: z.array(z.record(z.string(), z.unknown())), links: z.array(z.unknown()) }),
  next_cursor: z.string().nullable().optional(),
});
const private_value = "synthetic-private-snapshot-and-request";

async function setup_for_tests(t: TestContext, core_env?: NodeJS.ProcessEnv) {
  const app = await create_core_fixture_for_tests(t);
  await app.start(core_env);
  async function post(path: string, body: object) {
    const response = await app.api(path, { method: "POST", id: randomUUID(), body });
    const value = z.looseObject({}).parse(await response.json());
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  }
  async function create(name: string) {
    const session = z.uuid().parse((await post("/v1/sessions", { name })).session_ref);
    return { session, path: `/v1/sessions/${session}` };
  }
  const own = await create("Episode history");
  const other = await create("Other Session");
  const system = await post(own.path, { kind: "system_version", content: {
    trading_logic: "Synthetic rules", entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic limits",
  } });
  const version = z.uuid().parse((await post(own.path, z.looseObject({}).parse(system.approve))).version_ref);
  async function bind(path: string, account_ref = "demo-empty") {
    const draft = await post(path, { kind: "account_bind", account_ref });
    const confirmed = await post(path, z.looseObject({}).parse(draft.approve));
    assert.equal(confirmed.state, "active");
    return z.uuid().parse(confirmed.binding_ref);
  }
  const binding = await bind(own.path);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON");
  const now = Date.now();

  function record(kind: string, session: string, content: object, account: string | null = null,
    scope = {}, source = "synthetic", created_at = now) {
    const id = randomUUID();
    db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
      schema_version,observed_at,created_at) VALUES (?,?,?,?,?,?,1,?,1,?,?)`)
      .run(id, kind, session, account, JSON.stringify(scope), source, JSON.stringify(content), now, created_at);
    return id;
  }

  function episode(attribution_record_ref = record("attribution", own.session, { snapshot: private_value })) {
    const episode_ref = randomUUID();
    const closure_record_ref = record("receipt", own.session, { request: private_value });
    db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
      closure_record_id,started_at,finished_at) SELECT ?,id,system_id,?,'ended',?,?,?,? FROM trading_sessions WHERE id=?`)
      .run(episode_ref, version, attribution_record_ref, closure_record_ref, now - 1, now, own.session);
    return { episode_ref, pinned_version_ref: version, status: "ended", started_at_ms: now - 1, finished_at_ms: now,
      attribution_record_ref, closure_record_ref };
  }

  function recap(round: ReturnType<typeof episode>, text: string, session = own.session, extra_source?: string) {
    return record("recap", session, { kind: "recap", episode_refs: [round.episode_ref],
      sources: [{ record_ref: round.closure_record_ref, revision: 1 },
        ...(extra_source ? [{ record_ref: extra_source, revision: 1 }] : [])],
      target: { kind: "create" }, content: text, private: private_value });
  }

  function facts({ origin, observed_session = origin ?? own.session, account = "demo-empty", order_episode = null, observation_scope = {} }:
    { origin: string | null; observed_session?: string; account?: string; order_episode?: string | null; observation_scope?: object }) {
    const source = record("observation", observed_session, { request: private_value, snapshot: private_value }, account, observation_scope);
    const order_ref = randomUUID();
    const fill_ref = randomUUID();
    db.prepare(`INSERT INTO orders (id,revision,account_id,exchange_namespace,exchange_order_id,origin_session_id,episode_id,
      attribution_source,attribution_record_id,status,quantity,filled_quantity,last_observation_id,schema_version,recorded_at)
      VALUES (?,3,?,'test',?,?,?,'user',?,'filled','0.125','0.125',?,1,?)`)
      .run(order_ref, account, private_value + order_ref, origin, order_episode, order_episode ? source : null, source, now);
    db.prepare(`INSERT INTO fills (id,revision,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,
      episode_id,attribution_source,attribution_record_id,price,quantity,observation_id,executed_at,recorded_at)
      VALUES (?,2,?,'test',?,?,?,?,'user',?,'123.456','0.125',?,?,?)`)
      .run(fill_ref, account, private_value + fill_ref, order_ref, origin, order_episode, order_episode ? source : null, source, now, now);
    return { order_ref, fill_ref, source };
  }

  async function read(path = own.path, query = "") {
    const response = await app.api(path + query);
    assert.equal(response.status, 200);
    const value = JSON.parse(await response.text());
    assert.ok(!JSON.stringify(value).includes(private_value));
    return history.parse(value);
  }
  return { app, own, other, db, now, record, episode, recap, facts, read, post, bind, binding, version };
}

function page_query(cursor: string, limit = 1) {
  return `?${new URLSearchParams({ limit: String(limit), cursor })}`;
}

function sign_cursor_for_tests(token: string, payload: object) {
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", token).update("hrafn:session-history:").update(data).digest("base64url");
  return `${data}.${signature}`;
}

test("automatic episode evidence is traceable by revision while the binding and grant remain current", { timeout: 40_000 }, async t => {
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  const f = await setup_for_tests(t, { HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token });
  const reconciler = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=reconciler"], {
    HRAFN_DB_PATH: f.app.db, HRAFN_SIM_READ_PORT: String(read_access.port), HRAFN_SIM_READ_TOKEN: read_access.token,
  });
  t.after(async () => {
    reconciler.child.kill("SIGTERM");
    const result = await reconciler.finished;
    assert.equal(result.status, 0, result.stderr);
  });
  await wait_for_for_tests(() => reconciler.stdout.includes('"kind":"reconciler_ready"'), 7000);
  const refresh = async () => assert.equal((await f.app.api(`${f.own.path}/facts?refresh=1`)).status, 200);
  await refresh();

  async function trade(position_effect: "increase" | "reduce") {
    const draft = await f.post(f.own.path, { kind: "order", items: [{ action: "place", market: "BTC",
      side: position_effect === "increase" ? "sell" : "buy", position_effect, account_ref: "demo-empty",
      binding_ref: f.binding, system_version_ref: f.version, quantity: { kind: "absolute", unit: "base", quantity: "0.02" },
      method: { kind: "market" }, protections: [], account_impact: "Synthetic order" }] });
    const approval = await f.post(f.own.path, z.looseObject({}).parse(draft.approve));
    assert.equal(approval.state, "approved");
    const [item] = z.tuple([z.uuid()]).parse(approval.item_refs);
    const attempt = () => f.db.prepare("SELECT client_order_id FROM order_attempts WHERE item_id=? AND status='succeeded'").get(item);
    await wait_for_for_tests(() => !!attempt());
    const client_order_id = z.string().parse(attempt()?.client_order_id);
    const { fill_id } = await simulator.fill_next({ account_id: "sim-demo-empty", client_order_id }, { sequence: 1, quantity: "0.02" });
    const stored = () => f.db.prepare(`SELECT f.id fill_ref,f.revision fill_revision,o.id order_ref,o.revision order_revision,
      f.executed_at executed_at_ms,f.episode_id episode_ref,f.attribution_record_id record_ref
      FROM fills f JOIN orders o ON o.id=f.order_id WHERE f.exchange_fill_id=? AND f.episode_id IS NOT NULL`).get(fill_id);
    await refresh();
    await wait_for_for_tests(() => !!stored());
    return z.object({ fill_ref: z.uuid(), fill_revision: z.int(), order_ref: z.uuid(), order_revision: z.int(),
      executed_at_ms: z.int(), episode_ref: z.uuid(), record_ref: z.uuid() }).parse(stored());
  }
  const opened = await trade("increase");
  const closed = await trade("reduce");
  assert.equal(opened.episode_ref, closed.episode_ref);
  const ended = () => f.db.prepare("SELECT closure_record_id FROM trading_episodes WHERE id=? AND status='ended'").get(opened.episode_ref);
  await wait_for_for_tests(() => !!ended());
  const closure_ref = z.uuid().parse(ended()?.closure_record_id);
  const revisions = z.array(z.object({ record_ref: z.uuid(), revision: z.int() }));
  const raw = (ref: string) => JSON.parse(z.string().parse(f.db.prepare("SELECT content_json FROM context_records WHERE id=?").get(ref)?.content_json));
  const ref = (record_ref: string) => ({ record_ref, revision: 1 });
  const expected = new Map<string, { kind: string }>();
  for (const { record_ref, ...fact } of [opened, closed]) {
    const { basis, sources } = z.object({ basis: revisions.element, sources: revisions }).parse(raw(record_ref));
    const content = { kind: "participation", ...fact, pinned_version_ref: f.version, basis, sources };
    expected.set(record_ref, content);
  }
  const closure = { kind: "closure", episode_ref: opened.episode_ref, pinned_version_ref: f.version,
    finished_at_ms: closed.executed_at_ms, sources: z.object({ sources: revisions }).parse(raw(closure_ref)).sources,
    participation: [ref(opened.record_ref), ref(closed.record_ref)] };
  expected.set(closure_ref, closure);
  const query = (record_ref: string) => get_readable_record(f.db, f.own.session, ref(record_ref));
  const check = (result: z.infer<typeof history>, visible: boolean) => {
    for (const [record_ref, content] of expected) {
      const record = result.context.records.find(row => row.record_ref === record_ref);
      assert.equal(record?.revision, 1);
      assert.equal(record?.source, `episode:${content.kind}`);
      if (visible && content.kind === "participation") {
        const { approved_order, ...fact } = z.looseObject({ approved_order: z.object({ view_ref: z.uuid(),
          proposed_input_ref: z.uuid(), approval_input_ref: z.uuid(), calculation: revisions.element,
          account_check: revisions.element }) }).parse(record?.content);
        assert.deepEqual(fact, content);
        assert.deepEqual(approved_order.account_check, raw(record_ref).basis);
      } else assert.deepEqual(record?.content, visible ? content : null);
    }
  };
  const path = f.own.path;
  const response = await f.app.api(path, { authorized: false });
  assert.equal(response.status, 401);
  check(await f.read(), true);
  for (const record_ref of expected.keys()) {
    assert.deepEqual(JSON.parse(z.string().parse(query(record_ref)?.content_json)), expected.get(record_ref));
    assert.equal(get_readable_record(f.db, f.other.session, ref(record_ref)), undefined);
    assert.equal(get_readable_record(f.db, f.own.session, { record_ref, revision: 2 }), undefined);
  }
  const active = z.uuid().parse(f.db.prepare(`SELECT e.id FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
    WHERE c.session_id=? AND e.seq=1`).get(f.own.session)?.id);
  const saved = { context_json: JSON.stringify(query(closure_ref)) };
  const model_request = JSON.stringify({ messages: [{ content: JSON.stringify({ context: {} }) },
    { content: [{ type: "tool_result", content: JSON.stringify(saved) }] }] });
  assert.ok(is_session_context_result_current(f.db, f.own.session, active, saved));
  assert.ok(is_model_session_context_current(f.db, f.own.session, active, model_request));
  const first = await f.read(path, "?limit=1");
  assert.ok(first.next_cursor);
  const continuation = page_query(first.next_cursor, 100);
  const page = await f.app.api(path + continuation);
  assert.equal(page.status, 200);
  const text = await page.text();
  assert.ok(Buffer.byteLength(text) <= max_api_response_bytes);
  check(history.parse(JSON.parse(text)), true);
  const cli = await f.app.cli(["session", f.own.session, "--limit", "100"]);
  assert.equal(cli.status, 0, cli.stderr);
  check(history.parse(JSON.parse(cli.stdout)), true);

  const grant = f.db.prepare("UPDATE accounts SET read_authorization_json=? WHERE id='demo-empty'");
  grant.run('{"account_facts":false,"revision":1}');
  const revoked = await f.read(path, continuation);
  check(revoked, false);
  assert.deepEqual(revoked.orders, []);
  assert.deepEqual(revoked.fills, []);
  for (const record_ref of expected.keys()) assert.equal(query(record_ref)?.content_json, "null");
  assert.equal(is_session_context_result_current(f.db, f.own.session, active, saved), false);
  assert.equal(is_model_session_context_current(f.db, f.own.session, active, model_request), false);
  grant.run("{}");
  f.db.exec("BEGIN IMMEDIATE");
  try {
    const replacement = f.record("attribution", f.own.session, { basis: private_value }, "demo-empty", {}, "user");
    assert.equal(f.db.prepare("UPDATE fills SET attribution_record_id=?,revision=revision+1 WHERE id=?")
      .run(replacement, closed.fill_ref).changes, 1);
    assert.equal(query(closed.record_ref)?.content_json, "null");
    assert.equal(query(closure_ref)?.content_json, "null");
  } finally {
    f.db.exec("ROLLBACK");
  }

  f.db.prepare(`INSERT INTO context_records (id,kind,session_id,supersedes_id,scope_json,source,revision,content_json,
    schema_version,created_at) VALUES (?,'attribution',?,?,'{}','user',2,?,1,?)`)
    .run(randomUUID(), f.own.session, opened.record_ref, JSON.stringify({ account: private_value }), Date.now());
  const corrected = await f.read();
  for (const record_ref of [opened.record_ref, closure_ref]) {
    assert.equal(corrected.context.records.find(row => row.record_ref === record_ref)?.content, null);
    assert.equal(query(record_ref)?.content_json, "null");
  }
  assert.partialDeepStrictEqual(corrected.context.records.find(row => row.record_ref === closed.record_ref)?.content,
    { ...expected.get(closed.record_ref), approved_order: { account_check: raw(closed.record_ref).basis } });
  const unbind = await f.post(path, { kind: "account_unbind", binding_ref: f.binding });
  assert.equal((await f.post(path, z.looseObject({}).parse(unbind.approve))).state, "closing");
  await wait_for_for_tests(() => f.db.prepare("SELECT status FROM account_bindings WHERE id=?").get(f.binding)?.status === "closed");
  assert.notEqual(await f.bind(path), f.binding);
  check(await f.read(), false);
  assert.equal(query(closed.record_ref)?.content_json, "null");
});

test("HTTP and CLI read the episode and attribution facts without raw evidence", { timeout: 30_000 }, async t => {
  const f = await setup_for_tests(t);
  const episode = f.episode();
  const own = f.facts({ origin: f.own.session, order_episode: episode.episode_ref });
  const external = f.facts({ origin: null });
  const foreign = f.facts({ origin: f.other.session });
  const unbound = f.facts({ origin: f.own.session, account: "demo-open" });
  const recap = f.recap(episode, "Synthetic recap", f.own.session, foreign.source);
  f.recap(episode, "Wrong Session", f.other.session);
  f.db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
    VALUES (?,?,'derived_from',?,?)`).run(randomUUID(), recap, foreign.source, f.now);
  const first = await f.read();
  assert.deepEqual(first.episodes, [episode]);
  assert.deepEqual(first.orders.map(row => [row.order_ref, row.revision]), [[own.order_ref, 3], [external.order_ref, 3]]);
  assert.deepEqual(first.fills.map(row => [row.fill_ref, row.order_ref, row.revision, row.executed_at_ms, row.source]),
    [[own.fill_ref, own.order_ref, 2, f.now, { record_ref: own.source, revision: 1 }],
      [external.fill_ref, external.order_ref, 2, f.now, { record_ref: external.source, revision: 1 }]]);
  assert.ok(!JSON.stringify(first).includes(unbound.order_ref));
  assert.ok(!JSON.stringify(first).includes(foreign.source));
  assert.deepEqual(first.context.records.find(row => row.record_ref === recap)?.content, {
    kind: "recap", episode_refs: [episode.episode_ref], sources: [{ record_ref: episode.closure_record_ref, revision: 1 }],
    target: { kind: "create" }, content: "交易轮次已结束。当前只能查看回顾摘要和可读的依据。余单和观察安排独立跟进。",
  });
  assert.equal(first.context.records.find(row => row.record_ref === episode.closure_record_ref)?.revision, 1);
  assert.equal((await f.read(f.other.path)).fills.length, 0);
  assert.equal((await f.read(f.other.path)).context.records.find(row => row.kind === "recap"), undefined);

  for (const options of [[], ["--limit", "100"]]) {
    const cli = await f.app.cli(["session", f.own.session, ...options]);
    assert.equal(cli.status, 0, cli.stderr);
    const reply = history.parse(JSON.parse(cli.stdout));
    assert.deepEqual(reply.episodes, first.episodes);
    assert.deepEqual(reply.orders, first.orders);
    assert.deepEqual(reply.fills, first.fills);
    assert.deepEqual(reply.context, first.context);
  }

  const draft = await f.post(f.own.path, { kind: "account_unbind", binding_ref: f.binding });
  assert.equal((await f.post(f.own.path, z.looseObject({}).parse(draft.approve))).state, "closing");
  await wait_for_for_tests(() => f.db.prepare("SELECT status FROM account_bindings WHERE id=?").get(f.binding)?.status === "closed");
  await f.bind(f.other.path);
  assert.deepEqual((await f.read()).orders.map(row => row.order_ref), [own.order_ref]);
  assert.deepEqual((await f.read(f.other.path)).orders.map(row => row.order_ref), [foreign.order_ref]);
});

test("signed Session pages freeze added collections and recheck account grants", { timeout: 30_000 }, async t => {
  const f = await setup_for_tests(t);
  const original = f.episode();
  const original_recap = f.recap(original, "First recap");
  const original_facts = f.facts({ origin: f.own.session });
  const observed = await f.read(f.own.path, "?limit=1");
  assert.ok(observed.next_cursor);
  const later = f.episode();
  const later_recap = f.recap(later, "Later recap");
  const later_facts = f.facts({ origin: f.own.session });
  const before = await f.read();
  const collected = { episodes: [...observed.episodes], orders: [...observed.orders], fills: [...observed.fills],
    records: [...observed.context.records] };
  let cursor: string | null | undefined = observed.next_cursor;
  let facts_cursor: string | undefined;
  for (let i = 0; cursor && i < 40; i++) {
    const signed = cursor.split(".")[0] ?? "";
    const payload = JSON.parse(Buffer.from(signed, "base64url").toString("utf8"));
    const page = await f.read(f.own.path, page_query(cursor));
    if (payload.collection === "orders") facts_cursor = cursor;
    collected.episodes.push(...page.episodes);
    collected.orders.push(...page.orders);
    collected.fills.push(...page.fills);
    collected.records.push(...page.context.records);
    cursor = page.next_cursor;
  }
  assert.equal(cursor, null);
  assert.deepEqual(collected.episodes, [original]);
  assert.deepEqual(collected.orders.map(row => row.order_ref), [original_facts.order_ref]);
  assert.deepEqual(collected.fills.map(row => row.fill_ref), [original_facts.fill_ref]);
  assert.deepEqual(collected.records.filter(row => row.kind === "recap").map(row => row.record_ref), [original_recap]);
  assert.ok(!JSON.stringify(collected).includes(later_recap));
  assert.ok(!JSON.stringify(collected).includes(later_facts.fill_ref));
  assert.equal(before.episodes.length, 2);
  assert.equal((await f.app.api(f.other.path + page_query(observed.next_cursor))).status, 400);

  const older = sign_cursor_for_tests(f.app.token, { version: 1, session_ref: f.own.session, collection: "versions", after: 1,
    through: { versions: 1, bindings: 99, events: 99, watches: 0, records: 10000, links: 0, follow_up: 0 } });
  assert.ok(older.length <= 512);
  const legacy = await f.read(f.own.path, page_query(older, 100));
  const legacy_cli = await f.app.cli(["session", f.own.session, "--limit", "100", "--cursor", older]);
  assert.equal(legacy_cli.status, 0, legacy_cli.stderr);
  assert.deepEqual(history.parse(JSON.parse(legacy_cli.stdout)), legacy);
  assert.ok(Array.isArray(legacy.events) && legacy.events.length > 0);
  assert.deepEqual(legacy.episodes, []);
  assert.deepEqual(legacy.orders, []);
  assert.deepEqual(legacy.fills, []);
  assert.equal(legacy.context.records.some(row => row.kind === "recap"), false);
  assert.equal(legacy.next_cursor, null);

  const long_token = sign_cursor_for_tests(f.app.token, { version: 1, session_ref: f.own.session, collection: "versions", after: 1,
    through: Object.fromEntries(history_collections.map(key => [key, Number.MAX_SAFE_INTEGER])) });
  assert.ok(long_token.length > 512 && long_token.length <= 768);
  const long_page = await f.read(f.own.path, page_query(long_token));
  assert.ok(long_page.next_cursor && long_page.next_cursor.length > 512 && long_page.next_cursor.length <= 768);
  const long_cli = await f.app.cli(["session", f.own.session, "--limit", "1", "--cursor", long_token]);
  assert.equal(long_cli.status, 0, long_cli.stderr);
  assert.deepEqual(history.parse(JSON.parse(long_cli.stdout)), long_page);
  const over_limit = sign_cursor_for_tests(f.app.token, { padding: "x".repeat(768) });
  assert.equal(session_history_cursor.safeParse(over_limit).success, false);
  assert.equal((await f.app.api(f.own.path + page_query(over_limit))).status, 400);
  const bad_cli = await f.app.cli(["session", f.own.session, "--limit", "1", "--cursor", over_limit]);
  assert.notEqual(bad_cli.status, 0);
  assert.equal(JSON.parse(bad_cli.stderr).error.code, "INVALID_CURSOR");

  assert.ok(facts_cursor);
  f.db.prepare(`UPDATE accounts SET read_authorization_json='{"account_facts":false,"revision":1}' WHERE id='demo-empty'`).run();
  const revoked = await f.read(f.own.path, page_query(facts_cursor, 100));
  assert.deepEqual(revoked.orders, []);
  assert.deepEqual(revoked.fills, []);
  assert.equal(revoked.next_cursor, null);
  const current = await f.read();
  assert.deepEqual(current.orders, []);
  assert.deepEqual(current.fills, []);
  assert.deepEqual(current.episodes, before.episodes);
});

test("manual attribution history keeps Session episodes and rechecks evidence visibility on every page", { timeout: 30_000 }, async t => {
  const f = await setup_for_tests(t);
  const scope_ref = z.uuid().parse(f.db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(f.own.session)?.id);
  const scope = { scope_ref, binding_ref: f.binding, generation: 1 };
  const payload = { basis: private_value, observation: { request: private_value } };
  const evidence = f.record("attribution", f.own.session, payload, "demo-empty", scope, "user");
  const hidden = [
    f.record("attribution", f.own.session, payload, "demo-empty", { ...scope, generation: 2 }, "user"),
    f.record("attribution", f.own.session, payload, "demo-open", scope, "user"),
    f.record("attribution", f.other.session, payload, "demo-empty", scope, "user"),
    f.record("attribution", f.own.session, payload, "demo-empty", scope, "agent"),
    f.record("attribution", f.own.session, payload, "demo-empty", { ...scope, read_grant_revision: 1 }, "user"),
    f.record("observation", f.own.session, payload, "demo-empty", scope, "user"),
    f.record("attribution", f.own.session, payload, "demo-empty", { ...scope, scope_ref: randomUUID() }, "user"),
  ];
  const manual = f.episode(evidence);
  const hidden_episodes = hidden.map(ref => ({ ...f.episode(ref), attribution_record_ref: null }));
  const recap = f.recap(manual, "Manual episode recap", f.own.session, evidence);
  const facts = f.facts({ origin: f.own.session, order_episode: manual.episode_ref });
  f.db.prepare("UPDATE orders SET attribution_record_id=?,revision=revision+1 WHERE id=?").run(evidence, facts.order_ref);
  f.db.prepare("UPDATE fills SET attribution_record_id=?,revision=revision+1 WHERE id=?").run(hidden[1] ?? null, facts.fill_ref);
  const first = await f.read();
  assert.deepEqual(first.episodes, [manual, ...hidden_episodes]);
  assert.deepEqual(first.orders[0]?.attribution, { record_ref: evidence, revision: 1 });
  assert.equal(first.fills[0]?.attribution, undefined);
  assert.deepEqual(first.context.records.find(row => row.record_ref === evidence), {
    record_ref: evidence, kind: "attribution", source: "user", revision: 1, created_at_ms: f.now,
    supersedes_id: null, successor_ref: null, content: null,
  });
  assert.deepEqual(first.context.records.find(row => row.record_ref === recap)?.content, {
    kind: "recap", episode_refs: [manual.episode_ref], sources: [
      { record_ref: manual.closure_record_ref, revision: 1 }, { record_ref: evidence, revision: 1 },
    ], target: { kind: "create" }, content: "Manual episode recap",
  });
  for (const ref of hidden) assert.ok(!JSON.stringify(first).includes(ref));
  assert.equal(get_readable_record(f.db, f.own.session, { record_ref: hidden[5] ?? "", revision: 1 }), undefined);

  const page = await f.read(f.own.path, "?limit=1");
  assert.ok(page.next_cursor);
  const later = f.record("attribution", f.own.session, payload, "demo-empty", scope, "user");
  const next = await f.read(f.own.path, page_query(page.next_cursor, 100));
  assert.ok(next.context.records.some(row => row.record_ref === evidence));
  assert.ok(!JSON.stringify(next).includes(later));
  assert.equal(next.next_cursor, null);

  const unbind = await f.post(f.own.path, { kind: "account_unbind", binding_ref: f.binding });
  assert.equal((await f.post(f.own.path, z.looseObject({}).parse(unbind.approve))).state, "closing");
  await wait_for_for_tests(() => f.db.prepare("SELECT status FROM account_bindings WHERE id=?").get(f.binding)?.status === "closed");
  await f.bind(f.other.path);
  assert.equal((await f.read()).episodes[0]?.attribution_record_ref, evidence);
  assert.ok(!JSON.stringify(await f.read(f.other.path)).includes(evidence));

  f.db.prepare(`UPDATE accounts SET read_authorization_json='{"account_facts":false,"revision":1}' WHERE id='demo-empty'`).run();
  const revoked = await f.read(f.own.path, page_query(page.next_cursor, 100));
  assert.deepEqual(revoked.episodes, [{ ...manual, attribution_record_ref: null }, ...hidden_episodes]);
  assert.deepEqual(revoked.orders, []);
  assert.deepEqual(revoked.fills, []);
  assert.ok(!JSON.stringify(revoked).includes(evidence));
  const model = build_session_context(f.db, f.own.session, scope_ref, randomUUID());
  assert.ok(!JSON.stringify(model).includes(evidence));
  assert.ok(!JSON.stringify(model).includes(private_value));
});

test("manual evidence from a revoked grant stays hidden after a new grant", { timeout: 30_000 }, async t => {
  const f = await setup_for_tests(t);
  const account = randomUUID();
  f.db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,
    capabilities_json,read_authorization_json,schema_version,created_at)
    VALUES (?,'hyperliquid','replay','synthetic-account','core:hyperliquid:read','{"read_only":true}',?,1,?)`)
    .run(account, '{"account_facts":true,"revision":1}', f.now);
  const binding_ref = await f.bind(f.other.path, account);
  const scope_ref = z.uuid().parse(f.db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(f.other.session)?.id);
  const add_evidence = (revision: number) => f.record("attribution", f.other.session, { basis: private_value }, account,
    { scope_ref, binding_ref, generation: 1, read_grant_revision: revision }, "user", Date.now());
  const applied = f.db.prepare(`UPDATE accounts SET read_authorization_json=? WHERE id=?`);
  const old = add_evidence(1);
  assert.ok((await f.read(f.other.path)).context.records.some(record => record.record_ref === old));
  applied.run('{"account_facts":false,"revision":2}', account);
  assert.ok(!(await f.read(f.other.path)).context.records.some(record => record.record_ref === old));
  applied.run('{"account_facts":true,"revision":3}', account);
  const current = add_evidence(3);
  assert.deepEqual((await f.read(f.other.path, "?limit=100")).context.records
    .filter(record => record.kind === "attribution").map(record => record.record_ref), [current]);
});

test("Session history projects verified Hyperliquid fees under the existing account read grant", { timeout: 30_000 }, async t => {
  const f = await setup_for_tests(t);
  const { session, path } = f.other;
  const account = randomUUID();
  const grant = f.db.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?");
  f.db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,
    capabilities_json,read_authorization_json,schema_version,created_at)
    VALUES (?,'hyperliquid','MAINNET','synthetic-fees','core:hyperliquid:read','{"read_only":true}','{"account_facts":true,"revision":1}',1,?)`)
    .run(account, f.now);
  const binding_ref = await f.bind(path, account);
  const scope = z.uuid().parse(f.db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session)?.id);
  const observation_scope = { binding_ref, binding_generation: 1, read_grant_revision: 1 };
  const legacy = f.facts({ origin: session, account, observation_scope });
  function fill_for_tests(source: string, fee: string | null, fee_asset: string | null) {
    const record_ref = f.record("observation", session, { snapshot: private_value }, account, observation_scope, source);
    const fill_ref = randomUUID();
    f.db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,
      attribution_source,price,quantity,fee,fee_asset,observation_id,executed_at,recorded_at)
      VALUES (?,?,'perp',?,?,?,'submission','123.456','0.125',?,?,?,?,?)`)
      .run(fill_ref, account, fill_ref, legacy.order_ref, session, fee, fee_asset, record_ref, f.now, f.now);
    return { fill_ref, record_ref };
  }
  const rebate_fee = "-0.00000012345678901234567890123456789012";
  const rebate = fill_for_tests("hyperliquid:mainnet:rest_fills", rebate_fee, "USDC");
  const zero = fill_for_tests("hyperliquid:mainnet:ws_fills", "0", "USDC");
  const missing = fill_for_tests("hyperliquid:mainnet:rest_fills", null, "USDC");
  const candidate = fill_for_tests("hyperliquid:mainnet:ws_fill_candidate", "0.25", "USDC");
  const active = randomUUID();
  const context = () => build_session_context(f.db, session, scope, active);
  const saved = context();
  const saved_result = { context_json: JSON.stringify(saved) };
  assert.equal(is_session_context_result_current(f.db, session, active, saved_result), true);
  assert.ok(!saved_result.context_json.includes(private_value));
  for (const fills of [saved.fills, (await f.read(path)).fills]) {
    const view = (ref: string) => fills.find(fill => fill.fill_ref === ref);
    for (const [fill_ref, fee] of [[rebate.fill_ref, rebate_fee], [zero.fill_ref, "0"]] as const) {
      const row = view(fill_ref);
      assert.ok(row);
      assert.deepEqual({ price: row.price, quantity: row.quantity, fee: row.fee, fee_asset: row.fee_asset },
        { price: "123.456", quantity: "0.125", fee, fee_asset: "USDC" });
    }
    for (const { fill_ref } of [legacy, missing, candidate]) {
      const row = view(fill_ref);
      assert.ok(row);
      assert.ok(!Object.hasOwn(row, "fee") && !Object.hasOwn(row, "fee_asset"));
    }
  }
  for (const record_ref of [rebate.record_ref, zero.record_ref, legacy.source]) {
    assert.equal(get_readable_record(f.db, session, { record_ref, revision: 1 }), undefined);
  }
  assert.deepEqual((await f.read(f.own.path)).fills, []);
  const first = await f.read(path, "?limit=1");
  assert.ok(first.next_cursor);

  grant.run('{"account_facts":false,"revision":2}', account);
  assert.deepEqual(context().fills, []);
  assert.deepEqual((await f.read(path, page_query(first.next_cursor, 100))).fills, []);
  assert.equal(is_session_context_result_current(f.db, session, active, saved_result), false);
  grant.run('{"account_facts":true,"revision":3}', account);
  assert.deepEqual(context().fills, []);
});

test("saved order and fill context checks the individual source, binding and read grant revisions", { timeout: 30_000 }, async t => {
  const f = await setup_for_tests(t);
  const account = randomUUID();
  f.db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,
    capabilities_json,read_authorization_json,schema_version,created_at)
    VALUES (?,'hyperliquid','replay','synthetic-facts','core:hyperliquid:read','{"read_only":true}','{"account_facts":true,"revision":1}',1,?)`)
    .run(account, f.now);
  const binding = await f.bind(f.other.path, account);
  const scope = z.uuid().parse(f.db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(f.other.session)?.id);
  const add_fact = () => f.facts({ origin: f.other.session, account, observation_scope: { binding_ref: binding, generation: 1 } });
  const fact = add_fact();
  const grant = f.db.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?");
  const active = z.uuid().parse(f.db.prepare("SELECT id FROM inbox_events WHERE scope_id=? AND seq=1").get(scope)?.id);
  const make_context = () => build_session_context(f.db, f.other.session, scope, active);
  const { orders, fills, fact_snapshot_digests } = make_context();
  assert.deepEqual(orders.map(row => row.order_ref), [fact.order_ref]);
  assert.deepEqual(fills.map(row => row.fill_ref), [fact.fill_ref]);

  const snapshot = (context: { orders?: typeof orders; fills?: typeof fills }) => ({ records: [], ...context,
    fact_snapshot_digests: { orders: context.orders ? fact_snapshot_digests.orders : [],
      fills: context.fills ? fact_snapshot_digests.fills : [] } });
  const request = (context: unknown) => JSON.stringify({ messages: [{ content: JSON.stringify({ context }) }] });
  const orders_current = () => is_model_session_context_current(f.db, f.other.session, active, request(snapshot({ orders })));
  const fills_current = () => is_session_context_result_current(f.db, f.other.session, active, { context_json: JSON.stringify(snapshot({ fills })) });
  const saved_tool_request = JSON.stringify({ messages: [{ content: JSON.stringify({ context: {} }) },
    { content: [{ type: "tool_result", content: JSON.stringify({ context_json: JSON.stringify(snapshot({ fills })) }) }] }] });
  assert.equal(orders_current(), true);
  assert.equal(fills_current(), true);
  assert.equal(is_model_session_context_current(f.db, f.other.session, active, saved_tool_request), true);
  assert.equal(is_model_session_context_current(f.db, f.other.session, active, request({ records: [], orders, fills })), false);

  // More than a full page of new facts leaves the saved references outside the recent projection.
  for (let i = 0; i < 9; i++) add_fact();
  assert.ok(!make_context().fills.some(row => row.fill_ref === fact.fill_ref));
  assert.equal(orders_current(), true);
  assert.equal(fills_current(), true);

  f.db.exec("SAVEPOINT source_change");
  try {
    f.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,supersedes_id,scope_json,source,revision,
      content_json,schema_version,observed_at,created_at)
      SELECT ?,kind,session_id,account_id,id,scope_json,source,revision+1,content_json,schema_version,observed_at,created_at
      FROM context_records WHERE id=?`).run(randomUUID(), fact.source);
    assert.equal(orders_current(), false);
    assert.equal(fills_current(), false);
    assert.equal(is_model_session_context_current(f.db, f.other.session, active, saved_tool_request), false);
  } finally {
    f.db.exec("ROLLBACK TO source_change; RELEASE source_change");
  }
  f.db.exec("SAVEPOINT fact_change");
  try {
    f.db.prepare("UPDATE orders SET revision=revision+1 WHERE id=?").run(fact.order_ref);
    assert.equal(orders_current(), false);
    assert.equal(fills_current(), true);
    f.db.prepare("UPDATE fills SET revision=revision+1 WHERE id=?").run(fact.fill_ref);
    assert.equal(fills_current(), false);
  } finally {
    f.db.exec("ROLLBACK TO fact_change; RELEASE fact_change");
  }

  grant.run('{"account_facts":false,"revision":2}', account);
  assert.equal(orders_current(), false);
  assert.equal(fills_current(), false);
  grant.run('{"account_facts":true,"revision":3}', account);
  assert.ok(make_context().fills.length > 0);
  assert.equal(orders_current(), false);
  assert.equal(fills_current(), false);
  const current = request(make_context());
  assert.equal(is_model_session_context_current(f.db, f.other.session, active, current), true);
  const unbind = await f.post(f.other.path, { kind: "account_unbind", binding_ref: binding });
  assert.equal((await f.post(f.other.path, z.looseObject({}).parse(unbind.approve))).state, "closing");
  await wait_for_for_tests(() => f.db.prepare("SELECT status FROM account_bindings WHERE id=?").get(binding)?.status === "closed");
  assert.ok((await f.read(f.other.path)).fills.length > 0);
  assert.equal(is_model_session_context_current(f.db, f.other.session, active, current), false);
});

test("model Session context bounds recent episode material and reads a recap by revision", { timeout: 30_000 }, async t => {
  const f = await setup_for_tests(t);
  const old = f.episode();
  const long = '回🙂\\"'.repeat(1800);
  const old_recap = f.recap(old, long);
  const other_record = f.record("receipt", f.other.session, { request: private_value });
  for (let i = 0; i < 20; i++) {
    const round = f.episode();
    f.recap(round, long);
    f.facts({ origin: f.own.session, order_episode: round.episode_ref });
  }
  const scope = z.uuid().parse(f.db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(f.own.session)?.id);
  const current = () => z.looseObject({ episodes: z.array(z.unknown()), orders: z.array(z.unknown()), fills: z.array(z.unknown()),
    records: z.array(z.object({ kind: z.string(), content_json: z.string() })) })
    .parse(build_session_context(f.db, f.own.session, scope, randomUUID()));
  const view = current();
  const recaps = view.records.filter(row => row.kind === "recap");
  assert.ok(view.episodes.length > 0 && view.episodes.length <= 6);
  for (const episode of view.episodes) {
    const entry = z.object({ closure_record_ref: z.uuid(), closure: z.object({ record_ref: z.uuid(), revision: z.literal(1) }) }).parse(episode);
    assert.equal(entry.closure.record_ref, entry.closure_record_ref);
  }
  assert.ok(view.orders.length > 0 && view.orders.length <= 8);
  assert.ok(view.fills.length > 0 && view.fills.length <= 8);
  assert.ok(recaps.length > 0 && recaps.length <= 3);
  assert.ok(Buffer.byteLength(JSON.stringify({ episodes: view.episodes, orders: view.orders, fills: view.fills, recaps })) <= 14_000);
  assert.ok(!JSON.stringify(view).includes(private_value));
  const loaded = get_readable_record(f.db, f.own.session, { record_ref: old_recap, revision: 1 });
  assert.equal(loaded?.record_ref, old_recap);
  assert.ok(Buffer.byteLength(z.string().parse(loaded?.content_json)) <= 4096);
  assert.equal(get_readable_record(f.db, f.own.session, { record_ref: old_recap, revision: 2 }), undefined);
  assert.equal(get_readable_record(f.db, f.other.session, { record_ref: old_recap, revision: 1 }), undefined);
  assert.equal(get_readable_record(f.db, f.own.session, { record_ref: other_record, revision: 1 }), undefined);
  assert.equal(get_readable_record(f.db, f.own.session, { record_ref: old.closure_record_ref, revision: 1 })?.revision, 1);
  f.db.prepare(`UPDATE accounts SET read_authorization_json='{"account_facts":false,"revision":1}' WHERE id='demo-empty'`).run();
  assert.deepEqual(current().orders, []);
  assert.deepEqual(current().fills, []);
});
