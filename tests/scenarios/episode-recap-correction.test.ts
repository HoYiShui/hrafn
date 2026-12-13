import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { get_current_recap_evidence } from "../../src/context/recap-evidence.js";
import { get_readable_record, is_recap_context_current } from "../../src/context/conversation.js";
import { get_episode_history_grants, get_recap_content } from "../../src/context/episode-history.js";
import { build_recap_result, recap_operations } from "../../src/context/recap.js";
import { fact_attribution_args, parse_session_reply, session_request } from "../../src/contracts/conversation.js";
import type { ModelCallRef } from "../../src/contracts/protocols.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import type { TelegramClient } from "../../src/adapters/telegram/client.js";
import { run_outbox } from "../../src/delivery/outbox-worker.js";
import { open_database } from "../../src/store/db.js";
import { create_episode_fixture_for_tests } from "./closed-episode.js";
import { wait_for_for_tests } from "./core-fixture.js";

type Attribution = z.input<typeof fact_attribution_args>;
const fact = z.object({ id: z.uuid(), revision: z.int(), episode_id: z.uuid().nullable(), attribution_record_id: z.uuid().nullable() });

const telegram_origin = { channel: "telegram", source: "telegram:7", user_id: "8", raw: "synthetic",
  target: { channel: "telegram", chat_id: "-9", topic: { kind: "topic", topic_id: "10" } } } satisfies SessionRequest["origin"];

function setup_for_tests(t: TestContext, options: { path?: string; telegram?: boolean; manual?: boolean } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const db = new DatabaseSync(options.path ?? ":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  function tick(ms = 1) {
    t.mock.timers.tick(ms);
    return Date.now();
  }
  const { session_ref, scope_ref, version_ref, binding_ref, binding, run, post, fill_order_for_tests, close } =
    create_episode_fixture_for_tests(db, tick, options.telegram ? telegram_origin : { channel: "http" });
  const get_fact = (kind: "order" | "fill", attempt_ref = closing_attempt): z.output<typeof fact> => fact.parse(kind === "order"
    ? db.prepare("SELECT * FROM orders WHERE attempt_id=?").get(attempt_ref)
    : db.prepare("SELECT f.* FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.attempt_id=?").get(attempt_ref));
  function attribute(kind: "order" | "fill", target: Attribution["target"], attempt_ref = closing_attempt,
    expected_outcome: "accepted" | "rejected" = "accepted"): z.output<typeof fact> {
    const before = get_fact(kind, attempt_ref);
    const args = fact_attribution_args.parse({ fact: kind === "fill" ? { kind, fill_ref: before.id } : { kind, order_ref: before.id },
      target, expected_revision: before.revision, basis: "Review the synthetic closing trade" });
    const ops = database_operations;
    const event = run(ops.record_inbound_event, { received_at: tick(), authorization: { scope_ref, source: "http", principal: api_principal },
      event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify({ text: `/attribute ${JSON.stringify(args)}` }) } });
    assert.equal(event.kind, "accepted");
    const claim = run(ops.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
    assert.ok(claim);
    const core = { core_instance: randomUUID(), api_enabled: true, telegram: null };
    const work = { scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation };
    const model = "synthetic-attribution";
    // A correction can invalidate the recap in the first model input. Reply from a fresh input after committing it.
    const tools = [
      { type: "tool_use", id: "attribute", name: "record_fact_attribution", input: args },
      { type: "tool_use", id: "finish", name: "record_input_processing", input: { kind: "done", basis: "归属已记录",
        outcome: { kind: "reply", reply: { content: "归属已记录。" } } } },
    ];
    const published = db.prepare("SELECT 1 FROM context_records WHERE session_id=? AND kind='recap'").get(session_ref);
    for (const content of published ? tools.map(tool => [tool]) : [tools]) {
      const access = run(session_operations.get_session_access, { ...core, work });
      const step: ReturnType<typeof ops.prepare_run_step.run> = run(ops.prepare_run_step,
        { claim, model: { provider: "anthropic", model, access } });
      assert.equal(step.kind, "model");
      const response_json = JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model, stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 10 }, content });
      const model_call_ref: ModelCallRef = step.model_call_ref;
      const batch: ReturnType<typeof ops.record_model_reply.run> = run(ops.record_model_reply,
        { claim, model_call_ref, reply: { response_json, tools: parse_session_reply(response_json).tools } });
      assert.equal(batch?.tools.length, content.length);
      for (const call of batch.tools) {
        const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
          host: { ...work, core_instance: core.core_instance, input_ref: event.event_ref, tool_call_ref: call.tool_call_ref, model_call_ref } });
        run(session_operations.register_session_tool, { ...core, request });
        const response = run(session_operations.commit_session_tool, { ...core, request });
        if (call.tool_name === "record_fact_attribution" && expected_outcome === "rejected") {
          assert.deepEqual(response.outcome, { kind: "rejected", reason: "invalid_reference" });
        } else {
          assert.equal(response.outcome.kind, "accepted", JSON.stringify({ tool: call.tool_name, response }));
        }
      }
      assert.equal(run(ops.record_step_completion, { claim, model_call_ref }), "completed");
    }
    assert.equal(run(ops.finalize_run_if_idle, claim), "succeeded");
    const after = get_fact(kind, attempt_ref);
    if (expected_outcome === "rejected") {
      assert.deepEqual(after, before);
      return after;
    }
    assert.equal(after.revision, before.revision + 1);
    if (target.kind === "new_episode") assert.ok(after.episode_id);
    else assert.equal(after.episode_id, target.kind === "episode" ? target.episode_ref : null);
    assert.ok(after.attribution_record_id);
    assert.notEqual(after.attribution_record_id, before.attribution_record_id);
    assert.equal(db.prepare("SELECT supersedes_id FROM context_records WHERE id=?").get(after.attribution_record_id)?.supersedes_id, null);
    return after;
  }
  const opening_attempt = fill_order_for_tests("increase", !options.manual);
  if (options.manual) {
    const opening = get_fact("fill", opening_attempt);
    const started_at_ms = z.number().parse(db.prepare("SELECT executed_at FROM fills WHERE id=?").get(opening.id)?.executed_at);
    attribute("fill", { kind: "new_episode", system_version_ref: version_ref,
      start: { fact: { kind: "fill", fill_ref: opening.id }, started_at_ms }, previous: { kind: "first_episode" } }, opening_attempt);
  }
  const { closing_attempt, ended } = close();
  const key = `recap:${ended.id}`;
  const job = () => db.prepare("SELECT * FROM jobs WHERE dedupe_key=?").get(key);
  assert.equal(job()?.status, "queued");

  function other_episode_for_tests() {
    const id = randomUUID();
    const evidence = randomUUID();
    db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
      VALUES (?,'observation',?,?,'synthetic',1,'{}',1,?)`)
      .run(evidence, session_ref, JSON.stringify({ binding_ref, generation: binding.generation }), Date.now());
    db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
      VALUES (?,?,?,?,'ongoing',?,?)`).run(id, session_ref, ended.system_id, version_ref, evidence, ended.started_at);
    return id;
  }
  const owner = randomUUID();
  const claim = (lease_owner = owner) => run(recap_operations.claim_recap_work, lease_owner);
  const submit = (claimed: NonNullable<ReturnType<typeof claim>>) =>
    run(recap_operations.submit_background_result, { owner: claimed.owner, request: build_recap_result(claimed) });
  const products = () => db.prepare("SELECT * FROM context_records WHERE kind='recap'").all();
  const outbox = () => db.prepare("SELECT * FROM outbox_messages WHERE dedupe_key=?").all(key);
  const background_calls = () => db.prepare("SELECT * FROM tool_calls WHERE tool_name='submit_background_result'").all();
  const evidence = () => {
    const sources = z.object({ authorized: z.object({ sources: z.array(z.object({ record_ref: z.uuid(), revision: z.int() })) }) })
      .parse(JSON.parse(z.string().parse(job()?.payload_json))).authorized.sources;
    return run_transaction(db, "read", 1, undefined, () => get_current_recap_evidence(db, { session_ref, episode_ref: ended.id, sources }));
  };
  const read = (request_id = randomUUID(), origin?: SessionRequest["origin"]) => post({ kind: "command", session_ref,
    command: { kind: "read_recap", episode_ref: ended.id } }, origin, request_id);
  const history = () => run(session_operations.get_session_history, session_ref);
  const model_record = (record_ref: string) => get_readable_record(db, session_ref, { record_ref, revision: 1 });
  const model_is_current = (snapshot: unknown) => is_recap_context_current(db, session_ref, snapshot);
  const read_product = (record_ref: string, product: unknown) => get_recap_content(db, session_ref,
    get_episode_history_grants(db, session_ref), record_ref, JSON.stringify(product));
  return { db, ended, version_ref, fill_order_for_tests, job, get_fact, attribute, other_episode_for_tests, claim, submit,
    products, outbox, background_calls, evidence, tick, read, history, model_record, model_is_current, read_product };
}

for (const scenario of ["unresolved before claim", "moved after claim", "order unresolved after claim"] as const) {
  test(`a real /attribute decision rejects a recap with ${scenario}`, t => {
    const app = setup_for_tests(t);
    const claimed = scenario === "unresolved before claim" ? null : app.claim();
    if (scenario !== "unresolved before claim") assert.ok(claimed);
    const target = scenario === "moved after claim" ? { kind: "episode" as const, episode_ref: app.other_episode_for_tests() }
      : { kind: "unresolved" as const };
    app.attribute(scenario === "order unresolved after claim" ? "order" : "fill", target);
    assert.equal(claimed ? app.submit(claimed) : app.claim(), null);
    assert.equal(app.evidence(), null);
    assert.equal(app.job()?.status, "cancelled");
    assert.deepEqual(JSON.parse(z.string().parse(app.job()?.error_json)), { kind: "source_changed" });
    assert.deepEqual(app.background_calls().map(call => call.status), claimed ? ["failed"] : []);
    if (claimed) assert.equal(app.submit(claimed), null);
    assert.deepEqual(app.products(), []);
    assert.deepEqual(app.outbox(), []);
  });
}

test("a correction after lease expiry prevents reclaiming the original recap call", t => {
  const app = setup_for_tests(t);
  const old = app.claim();
  assert.ok(old);
  app.tick(15_000);
  app.attribute("fill", { kind: "unresolved" });
  assert.equal(app.claim(randomUUID()), null);
  assert.equal(app.submit(old), null);
  assert.deepEqual(JSON.parse(z.string().parse(app.job()?.error_json)), { kind: "source_changed" });
  assert.deepEqual(app.background_calls().map(call => [call.id, call.status]), [[old.tool_call_ref, "failed"]]);
  assert.deepEqual(app.products(), []);
  assert.deepEqual(app.outbox(), []);
});

for (const change of ["unattested fill revision", "superseded venue observation"] as const) {
  test(`native recap evidence rejects ${change} even while the fill still belongs to its episode`, t => {
    const app = setup_for_tests(t);
    const fill = app.get_fact("fill");
    assert.ok(app.evidence());
    if (change === "superseded venue observation") {
      app.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
        schema_version,created_at,supersedes_id)
        SELECT ?,'correction',session_id,account_id,scope_json,source,revision+1,'{}',1,?,id FROM context_records
        WHERE id=(SELECT observation_id FROM fills WHERE id=?)`).run(randomUUID(), Date.now(), fill.id);
    } else {
      app.db.prepare("UPDATE fills SET revision=revision+1 WHERE id=?").run(fill.id);
    }
    assert.equal(app.get_fact("fill").episode_id, app.ended.id);
    assert.equal(app.evidence(), null);
    assert.equal(app.claim(), null);
    assert.deepEqual(JSON.parse(z.string().parse(app.job()?.error_json)), { kind: "source_changed" });
  });
}

test("three lost recap leases fence old submissions and close the original call", t => {
  const app = setup_for_tests(t);
  let original: string | undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const claim = app.claim(randomUUID());
    assert.ok(claim);
    original ??= claim.tool_call_ref;
    assert.equal(claim.tool_call_ref, original);
    assert.equal(claim.claim_generation, attempt);
    app.tick(15_000);
    assert.equal(app.submit(claim), null);
  }
  assert.equal(app.claim(), null);
  assert.equal(app.job()?.status, "dead_letter");
  assert.deepEqual(app.background_calls().map(call => [call.id, call.status]), [[original, "failed"]]);
  assert.deepEqual(app.products(), []);
  assert.deepEqual(app.outbox(), []);
});

const hidden_body = "交易轮次已结束。当前只能查看回顾摘要和可读的依据。余单和观察安排独立跟进。";

for (const change of ["unresolved", "reaffirmed"] as const) {
  test(`manual new_episode rechecks the previous closing fill after ${change} attribution`, t => {
    const app = setup_for_tests(t);
    const claim = app.claim();
    assert.ok(claim);
    assert.ok(app.submit(claim));
    const text = build_recap_result(claim).payload.content;
    assert.equal(app.read().text, text);

    const unresolved = change === "unresolved";
    app.attribute("fill", unresolved ? { kind: "unresolved" } : { kind: "episode", episode_ref: app.ended.id });
    assert.equal(app.read().text, unresolved ? hidden_body : text);

    const attempt = app.fill_order_for_tests("increase", false);
    const opening = app.get_fact("fill", attempt);
    const started_at_ms = z.int().parse(app.db.prepare("SELECT executed_at FROM fills WHERE id=?").get(opening.id)?.executed_at);
    const result = app.attribute("fill", { kind: "new_episode", system_version_ref: app.version_ref,
      start: { fact: { kind: "fill", fill_ref: opening.id }, started_at_ms },
      previous: { kind: "ended_episode", episode_ref: app.ended.id, closure: claim.closure },
    }, attempt, unresolved ? "rejected" : "accepted");
    const episodes = app.db.prepare("SELECT id,status FROM trading_episodes ORDER BY started_at").all().map(row => ({ ...row }));
    assert.deepEqual(episodes, unresolved ? [{ id: app.ended.id, status: "ended" }]
      : [{ id: app.ended.id, status: "ended" }, { id: result.episode_id, status: "ongoing" }]);
  });
}

for (const manual of [false, true]) {
  for (const delivery of ["automatic", "requested"] as const) {
    for (const change of ["unchanged", "reaffirmed", "unresolved", "moved", "revoked"] as const) {
      test(`${manual ? "manual" : "automatic"} episode ${delivery} recap retry rechecks ${change} facts and grants`, async t => {
        const directory = mkdtempSync(fileURLToPath(new URL("./.recap-read-proof-", import.meta.url)));
        const path = join(directory, "test.sqlite");
        const app = setup_for_tests(t, { path, telegram: true, manual });
        t.after(() => rmSync(directory, { recursive: true, force: true }));
        const claim = app.claim();
        assert.ok(claim);
        const receipt = app.submit(claim);
        assert.ok(receipt);
        const text = build_recap_result(claim).payload.content;
        assert.match(text, /99\.01/);
        let message_ref = receipt.message_ref;
        if (delivery === "requested") {
          const read = app.read(randomUUID(), telegram_origin);
          assert.equal(read.text, text);
          message_ref = z.uuid().parse(app.db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key='telegram:reply:'||?")
            .get(z.uuid().parse(read.input_ref))?.id);
        }
        // Only the selected real recap delivery is due; setup proposals are outside this retry scenario.
        app.db.prepare("UPDATE outbox_messages SET status='cancelled',finished_at=? WHERE status='queued' AND id<>?")
          .run(Date.now(), message_ref);
        const db = await open_database(path);
        const sent: unknown[] = [];
        const client: TelegramClient = {
          async request(method, params) {
            assert.equal(method, "sendMessage");
            sent.push(params);
            if (sent.length === 1) {
              if (change === "reaffirmed") {
                app.attribute("fill", { kind: "episode", episode_ref: app.ended.id });
                app.attribute("order", { kind: "episode", episode_ref: app.ended.id });
              } else if (change === "unresolved") app.attribute("fill", { kind: "unresolved" });
              else if (change === "moved") app.attribute("order", { kind: "episode", episode_ref: app.other_episode_for_tests() });
              else if (change === "revoked") app.db.prepare(`UPDATE accounts
                SET read_authorization_json='{"account_facts":false,"revision":1}' WHERE id='demo-empty'`).run();
              return { kind: "rejected", retry_after_ms: 0 };
            }
            return { kind: "ok", value: { message_id: 42, chat: { id: -9 }, message_thread_id: 10 } };
          },
          async get_updates() { assert.fail("Outbox must not poll Telegram"); },
        };
        const stop = new AbortController();
        const work = run_outbox(db, client, { source: telegram_origin.source,
          users: new Set([telegram_origin.user_id]), chats: new Set([telegram_origin.target.chat_id]) }, stop.signal);
        const status = () => app.db.prepare("SELECT status,attempts FROM outbox_messages WHERE id=?").get(message_ref);
        try {
          await wait_for_for_tests(() => ["sent", "cancelled"].includes(z.string().parse(status()?.status)), 3000);
          const readable = change === "unchanged" || change === "reaffirmed";
          assert.deepEqual({ ...status() }, { status: readable ? "sent" : "cancelled", attempts: 2 });
          assert.equal(sent.length, readable ? 2 : 1);
          for (const params of sent) assert.deepEqual(params, { chat_id: "-9", message_thread_id: 10, text });
          assert.equal(app.read().text, readable ? text : hidden_body);
          assert.deepEqual(app.submit(claim), receipt);
          assert.equal(app.products().length, 1);
          assert.equal(app.outbox().length, 1);
        } finally {
          stop.abort();
          await work;
          await db.close();
        }
      });
    }
  }
}

for (const change of ["missing participation", "missing closure", "duplicate source", "wrong revision", "unknown source"] as const) {
  test(`native recap read rejects frozen sources with ${change} even when current anchors are available`, t => {
    const app = setup_for_tests(t, { manual: true });
    const claim = app.claim();
    assert.ok(claim);
    const receipt = app.submit(claim);
    assert.ok(receipt);
    const product = build_recap_result(claim).payload;
    assert.equal(app.read_product(receipt.record_ref, product)?.content, product.content);
    const first = product.sources[0]!;
    const sources = change === "missing participation" ? product.sources.filter(s => s.record_ref !== claim.participation.record_ref)
      : change === "missing closure" ? product.sources.filter(s => s.record_ref !== claim.closure.record_ref)
      : change === "duplicate source" ? [...product.sources, first]
      : product.sources.map(s => s === first
        ? { record_ref: change === "unknown source" ? randomUUID() : s.record_ref, revision: s.revision + 1 } : s);
    const invalid = app.read_product(receipt.record_ref, { ...product, sources });
    assert.ok(invalid === null || invalid.content === hidden_body);
    assert.equal(app.read().text, product.content);
    assert.deepEqual(app.submit(claim), receipt);
  });
}

for (const kind of ["order", "fill"] as const) {
  for (const change of ["same episode", "unresolved", "other episode"] as const) {
    test(`published recap reads and HTTP request replay revalidate a real ${kind} correction to ${change}`, t => {
      const app = setup_for_tests(t);
      const claim = app.claim();
      assert.ok(claim);
      const receipt = app.submit(claim);
      assert.ok(receipt);
      const text = build_recap_result(claim).payload.content;
      const request_id = randomUUID();
      const first = app.read(request_id);
      assert.equal(first.text, text);
      const snapshot = app.model_record(receipt.record_ref);
      assert.ok(snapshot && typeof snapshot.content_json === "string");
      assert.match(JSON.parse(snapshot.content_json).content, /99\.01/);
      assert.equal(app.model_is_current(snapshot), true);
      const persisted = [app.job(), app.background_calls(), app.products(), app.outbox()];
      const target: Attribution["target"] = change === "unresolved" ? { kind: "unresolved" }
        : { kind: "episode", episode_ref: change === "same episode" ? app.ended.id : app.other_episode_for_tests() };
      app.attribute(kind, target);
      const expected = change === "same episode" ? text : hidden_body;
      assert.equal(app.model_is_current(snapshot), change === "same episode");
      const current = app.model_record(receipt.record_ref);
      assert.ok(current && typeof current.content_json === "string");
      assert.equal(JSON.parse(current.content_json).content, expected.slice(0, 384).toWellFormed());
      const history = app.history();
      assert.ok(history);
      const recap = history.context.records.find(row => z.object({ record_ref: z.uuid() }).parse(row).record_ref === receipt.record_ref);
      assert.ok(recap);
      assert.equal(z.object({ content: z.object({ content: z.string() }) }).parse(recap).content.content, expected);
      for (let replay = 0; replay < 2; replay++) {
        assert.deepEqual(app.read(request_id), { ...first, text: expected });
        assert.deepEqual(app.submit(claim), receipt);
      }
      const fresh = app.read();
      assert.equal(fresh.record_ref, receipt.record_ref);
      assert.equal(fresh.text, expected);
      assert.notEqual(fresh.input_ref, first.input_ref);
      assert.equal(app.db.prepare("SELECT count(*) n FROM inbox_events WHERE source='http' AND source_event_id=?").get(request_id)?.n, 1);
      assert.deepEqual([app.job(), app.background_calls(), app.products(), app.outbox()], persisted);
    });
  }
}

for (const change of ["unattested revision", "superseded observation", "revoked read grant"] as const) {
  test(`published recap hides details after ${change} without replacing its receipt`, t => {
    const app = setup_for_tests(t);
    const claim = app.claim();
    assert.ok(claim);
    const receipt = app.submit(claim);
    assert.ok(receipt);
    const request_id = randomUUID();
    const first = app.read(request_id);
    assert.equal(first.text, build_recap_result(claim).payload.content);
    const snapshot = app.model_record(receipt.record_ref);
    assert.ok(snapshot);
    const fill = app.get_fact("fill");
    if (change === "unattested revision") {
      app.db.prepare("UPDATE fills SET revision=revision+1 WHERE id=?").run(fill.id);
    } else if (change === "superseded observation") {
      app.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
        schema_version,created_at,supersedes_id)
        SELECT ?,'correction',session_id,account_id,scope_json,source,revision+1,'{}',1,?,id FROM context_records
        WHERE id=(SELECT observation_id FROM fills WHERE id=?)`).run(randomUUID(), Date.now(), fill.id);
    } else {
      app.db.prepare(`UPDATE accounts SET read_authorization_json='{"account_facts":false,"revision":1}' WHERE id='demo-empty'`).run();
      // Commit-time fact validity is independent of present read authorization.
      assert.ok(app.evidence());
    }
    assert.equal(app.model_is_current(snapshot), false);
    assert.deepEqual(app.read(request_id), { ...first, text: hidden_body });
    assert.equal(app.read().text, hidden_body);
    assert.deepEqual(app.submit(claim), receipt);
    assert.equal(app.products().length, 1);
    assert.equal(app.outbox().length, 1);
  });
}

test("same-episode reaffirmation survives claim and submission, and later correction preserves the original receipt", t => {
  const app = setup_for_tests(t);
  const target = { kind: "episode" as const, episode_ref: app.ended.id };
  const original_evidence = app.evidence();
  assert.ok(original_evidence);
  app.attribute("fill", target);
  assert.deepEqual(app.evidence(), original_evidence);
  const claim = app.claim();
  assert.ok(claim);
  app.attribute("fill", target);
  app.attribute("order", target);
  const receipt = app.submit(claim);
  assert.ok(receipt);
  assert.match(build_recap_result(claim).payload.content, /BTC 买入减仓 0\.02，成交价 99\.01/);
  app.attribute("fill", { kind: "unresolved" });
  assert.equal(app.evidence(), null);
  const persisted = [app.job(), app.background_calls(), app.products(), app.outbox()];
  for (let replay = 0; replay < 2; replay++) {
    assert.deepEqual(app.submit(claim), receipt);
    assert.deepEqual([app.job(), app.background_calls(), app.products(), app.outbox()], persisted);
  }
});
