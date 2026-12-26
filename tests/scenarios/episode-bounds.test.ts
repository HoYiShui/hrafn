import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { build_session_context, get_readable_record } from "../../src/context/conversation.js";
import { create_core_fixture_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_simulator_for_tests } from "./simulator/fixture.js";

const source = z.object({ record_ref: z.uuid(), revision: z.int().positive() });
const product = z.looseObject({ kind: z.literal("recap"), episode_refs: z.array(z.uuid()), sources: z.array(source),
  content: z.string(), partial: z.boolean().optional() });
const context_record = z.object({ record_ref: z.uuid(), kind: z.string(), content: product.nullable() });

async function close_episode_for_tests(t: TestContext) {
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  const app = await create_core_fixture_for_tests(t);
  await app.start({ HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token });
  const reconciler = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=reconciler"], {
    HRAFN_DB_PATH: app.db, HRAFN_SIM_READ_PORT: String(read_access.port), HRAFN_SIM_READ_TOKEN: read_access.token,
  });
  t.after(async () => {
    reconciler.child.kill("SIGTERM");
    const result = await reconciler.finished;
    assert.equal(result.status, 0, result.stderr);
  });
  await wait_for_for_tests(() => reconciler.stdout.includes('"kind":"reconciler_ready"'), 7000);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  async function post(path: string, body: object) {
    const response = await app.api(path, { method: "POST", id: randomUUID(), body });
    assert.equal(response.status, 200, await response.clone().text());
    return z.looseObject({}).parse(await response.json());
  }
  const session = z.uuid().parse((await post("/v1/sessions", { name: "Synthetic split fills" })).session_ref);
  const path = `/v1/sessions/${session}`;
  const command = (body: object) => post(path, body);
  async function confirm(body: object) {
    const draft = await command(body);
    return command(z.looseObject({}).parse(draft.approve));
  }
  const version = z.uuid().parse((await confirm({ kind: "system_version", content: { trading_logic: "Synthetic",
    entry_exit_conditions: "Synthetic", position_management: "Synthetic" } })).version_ref);
  const binding = z.uuid().parse((await confirm({ kind: "account_bind", account_ref: "demo-empty" })).binding_ref);
  async function refresh() {
    const response = await app.api(`${path}/facts?refresh=1`);
    assert.equal(response.status, 200, await response.text());
  }
  await refresh();
  const attempt = db.prepare("SELECT client_order_id FROM order_attempts WHERE item_id=? AND status='succeeded'");
  const stored_fill = db.prepare("SELECT episode_id,attribution_record_id FROM fills WHERE exchange_fill_id=?");
  const fills: string[] = [];
  for (const position_effect of ["increase", "reduce"] as const) {
    const approved = await confirm({ kind: "order", items: [{ action: "place", market: "BTC",
      side: position_effect === "increase" ? "sell" : "buy", position_effect,
      account_ref: "demo-empty", binding_ref: binding, system_version_ref: version,
      quantity: { kind: "absolute", unit: "base", quantity: "0.03" }, method: { kind: "market" }, protections: [],
      account_impact: "Synthetic split fills" }] });
    const [item] = z.tuple([z.uuid()]).parse(approved.item_refs);
    await wait_for_for_tests(() => !!attempt.get(item));
    const client_order_id = z.string().parse(attempt.get(item)?.client_order_id);
    const matching = (await simulator.inspect()).receipts.find(entry => entry.request.client_order_id === client_order_id);
    assert.ok(matching);
    for (const sequence of [1, 2, 3]) {
      const { fill_id } = await simulator.fill_next({ account_id: matching.request.account_id, client_order_id },
        { sequence, quantity: "0.01" });
      await wait_for_for_tests(() => !!stored_fill.get(fill_id));
      await refresh();
      await wait_for_for_tests(() => stored_fill.get(fill_id)?.episode_id != null);
      fills.push(fill_id);
    }
  }
  const scope = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session)?.id);
  const episode = z.uuid().parse(stored_fill.get(fills[0]!)?.episode_id);
  const job = db.prepare("SELECT status,payload_json FROM jobs WHERE scope_id=? AND dedupe_key=?");
  await wait_for_for_tests(() => job.get(scope, `recap:${episode}`)?.status === "succeeded");
  const { authorized } = z.object({ authorized: product.omit({ content: true }) })
    .parse(JSON.parse(z.string().parse(job.get(scope, `recap:${episode}`)?.payload_json)));
  const record_ref = z.uuid().parse(db.prepare(`SELECT id FROM context_records WHERE session_id=? AND kind='recap'
    AND scope_json->>'episode_ref'=?`).get(session, episode)?.id);
  const closure_ref = z.uuid().parse(db.prepare("SELECT closure_record_id FROM trading_episodes WHERE id=? AND status='ended'")
    .get(episode)?.closure_record_id);
  const attribution_refs = fills.map(fill_id => z.uuid().parse(stored_fill.get(fill_id)?.attribution_record_id));
  const revision = db.prepare("SELECT revision FROM context_records WHERE id=?");
  const sources = [closure_ref, ...attribution_refs].map(ref => source.parse({ record_ref: ref, revision: revision.get(ref)?.revision }));
  return { app, db, session, path, scope, episode, record_ref, sources, authorized, command };
}

async function read_recaps(f: Awaited<ReturnType<typeof close_episode_for_tests>>, query = "") {
  const response = await f.app.api(f.path + query);
  assert.equal(response.status, 200, await response.clone().text());
  const { context, next_cursor } = z.object({ context: z.object({ records: z.array(z.looseObject({ kind: z.string() })) }),
    next_cursor: z.string().nullable().optional() }).parse(await response.json());
  return { records: context.records.filter(row => row.kind === "recap").map(row => context_record.parse(row)), next_cursor };
}

function list_model_recaps(f: Awaited<ReturnType<typeof close_episode_for_tests>>) {
  return build_session_context(f.db, f.session, f.scope, randomUUID()).records.filter(row => row.kind === "recap")
    .map(row => context_record.parse({ ...row, content: JSON.parse(z.string().parse(row.content_json)) }));
}

function insert_wrong_recaps_for_tests(f: Awaited<ReturnType<typeof close_episode_for_tests>>) {
  const [first, ...rest] = f.sources;
  assert.ok(first);
  const add = f.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    SELECT ?,'recap',session_id,scope_json,'recap',1,?,1,created_at+1 FROM context_records WHERE id=?`);
  const add_link = f.db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,target_episode_id,created_at)
    VALUES (?,?,'derived_from',?,?,?)`);
  const extra = source.parse(f.db.prepare(`SELECT id record_ref,revision FROM context_records
    WHERE session_id=? AND kind='observation' AND account_id IS NOT NULL LIMIT 1`).get(f.session));
  const invalid = [
    { reason: "missing", sources: f.sources.slice(0, -1) },
    { reason: "duplicate", sources: [first, ...rest.slice(1), first] },
    { reason: "extra", sources: [...f.sources, extra] },
  ];
  return invalid.map(({ reason, sources }) => {
    const record_ref = randomUUID();
    const marker = `Synthetic recap with ${reason} source`;
    assert.equal(add.run(record_ref, JSON.stringify({ ...f.authorized, sources, content: marker }), f.record_ref).changes, 1);
    for (const ref of new Set(sources.map(s => s.record_ref))) add_link.run(randomUUID(), record_ref, ref, null, Date.now());
    add_link.run(randomUUID(), record_ref, null, f.episode, Date.now());
    return { record_ref, marker };
  });
}

test("recap authorization keeps every split fill in history and bounds only the model projection", { timeout: 60_000 }, async t => {
  const f = await close_episode_for_tests(t);
  assert.equal(f.sources.length, 7);
  assert.equal(new Set(f.sources.map(s => s.record_ref)).size, 7);
  assert.deepEqual(f.authorized.sources, f.sources);
  const legitimate = (await read_recaps(f)).records.find(row => row.record_ref === f.record_ref)?.content;
  assert.ok(legitimate);
  assert.deepEqual(legitimate.sources, f.sources);
  assert.match(legitimate.content, /BTC 卖出增仓 3 笔/);
  assert.match(legitimate.content, /BTC 买入减仓 3 笔/);
  const model = list_model_recaps(f).find(row => row.record_ref === f.record_ref)?.content;
  assert.ok(model);
  assert.deepEqual(model.sources, f.sources.slice(0, 4));
  assert.equal(model.partial, true);
  assert.ok(model.content.length <= 384);
  assert.match(model.content, /执行事实\n[\s\S]*BTC 卖出增仓 3 笔。\nBTC 买入减仓 3 笔。/);
  assert.doesNotMatch(model.content, /封存展示/);
  assert.match(legitimate.content, /事前依据[^\n]+封存展示/);

  const wrong = insert_wrong_recaps_for_tests(f);
  await t.test("explicit recap lookup skips all three wrong source sets and returns the legitimate result", async () => {
    assert.partialDeepStrictEqual(await f.command({ kind: "read_recap", episode_ref: f.episode }), {
      state: "recap_available", record_ref: f.record_ref, text: legitimate.content,
    });
  });
  function assert_history_recaps(records: z.output<typeof context_record>[]) {
    assert.deepEqual(records.filter(row => row.record_ref === f.record_ref).map(row => row.content), [legitimate]);
    const exposed = wrong.filter(({ record_ref, marker }) => records.find(row => row.record_ref === record_ref)?.content?.content === marker);
    assert.deepEqual(exposed.map(row => row.marker), []);
  }
  await t.test("history rejects wrong source sets and retains all authorized sources", async () => {
    assert_history_recaps((await read_recaps(f)).records);
  });
  await t.test("paged history rejects wrong source sets and retains all authorized sources", async () => {
    const records: z.output<typeof context_record>[] = [];
    const visited = new Set<string>();
    let query = "?limit=8";
    while (true) {
      assert.ok(!visited.has(query), "Session history cursor repeated");
      visited.add(query);
      const page = await read_recaps(f, query);
      records.push(...page.records);
      if (!page.next_cursor) break;
      query = `?${new URLSearchParams({ limit: "8", cursor: page.next_cursor })}`;
    }
    assert.ok(visited.size > 1);
    assert_history_recaps(records);
  });
  await t.test("model lookup by revision rejects wrong source sets", () => {
    const row = get_readable_record(f.db, f.session, { record_ref: f.record_ref, revision: 1 });
    assert.ok(row);
    assert.deepEqual(JSON.parse(z.string().parse(row.content_json)), model);
    const exposed = wrong.filter(({ record_ref, marker }) => {
      const loaded = get_readable_record(f.db, f.session, { record_ref, revision: 1 });
      return JSON.stringify(loaded ?? null).includes(marker);
    });
    assert.deepEqual(exposed.map(entry => entry.marker), []);
  });
  await t.test("three malformed rows do not push a legitimate recap out of the recent model window", () => {
    const records = list_model_recaps(f);
    assert.ok(records.length <= 3);
    const eligible = records.find(row => row.record_ref === f.record_ref);
    assert.ok(eligible, "The legitimate recap fell out of the recent model window");
    assert.deepEqual(eligible.content, model);
    for (const { marker } of wrong) assert.ok(!JSON.stringify(records).includes(marker));
  });
});
