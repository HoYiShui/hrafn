import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { personal_memory, personal_recall } from "../../src/contracts/personal-memory.js";
import { get_active_envelope } from "../../src/contracts/personal.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";

const memory_path = "/v1/personal/memory";
const identity = z.object({ record_ref: z.uuid(), revision: z.int().positive() });
const sent_request = z.looseObject({ system: z.string(), messages: z.array(z.object({ role: z.enum(["user", "assistant"]),
  content: z.union([z.string(), z.array(z.unknown())]) })) });
const session_envelope = z.object({ inputs: z.array(z.object({ active: z.boolean(), input_ref: z.uuid(), text: z.string().optional() })),
  context: z.object({ personal_memory: personal_memory.optional() }) });
const general_envelope = z.object({ input_ref: z.uuid(), text: z.string() });
const captured_result = z.object({ type: z.literal("tool_result"), content: z.string(), is_error: z.boolean().optional() });
const original_note = "stale-trader-inference";
const revised_note = "current-trader-judgment";
const stale_answer = "derived-from-revision-one";
const stale_memory_copy = "session-copy-of-old-inference";
const stale_compaction = "discussion-derived-from-revision-one";

function read_envelope_for_tests(request: z.infer<typeof sent_request>) {
  return JSON.parse(z.string().parse(request.messages[0]?.content));
}

test("Trader-aware Session requests and tool receipts follow Personal Memory revisions and source access", { timeout: 45000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  let core = await app.start(tools);
  const model = "synthetic-trader-memory";
  const requests: z.infer<typeof sent_request>[] = [];
  const { promise: release_response, resolve: release } = Promise.withResolvers<void>();
  const correction = "请更正 AZUREBTC 记忆。那次等收盘才考虑追单，只针对当次判断，不是长期偏好。";
  const entry_question = "我常提前入场吗？";
  const compound_question = "过去 48 小时，我有几次没等收盘就开仓？也请给我仍可读的反例原话。";
  const preference_text = "AZUREBTC 我长期偏好在回顾里用 UTC 显示时间。";
  const support_text = "AZUREBTC 蓝枫样本中，我在收盘前十分钟抢跑，之后被扫掉。这是当日复盘事实，只讨论。";
  const general_before_id = randomUUID();
  const general_before_question = `${original_note} 依据哪句原话？`;
  const general_before_answer = `原话是「${support_text}」。`;
  let original: z.infer<typeof identity>;
  let compacted: z.infer<typeof identity>;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = sent_request.parse(JSON.parse(Buffer.concat(chunks).toString()));
    requests.push(request);
    const envelope = get_active_envelope(JSON.stringify(request));
    const session = session_envelope.safeParse(envelope);
    const text = session.success ? session.data.inputs.find(input => input.active)?.text : general_envelope.parse(envelope).text;
    if (text === "AZUREBTC held read") await release_response;
    const content = [];
    if (text === correction) {
      content.push({ type: "tool_use", name: "record_general_input_processing", id: randomUUID(), input: {
        basis: "Explicit correction from the owner", outcome: { kind: "personal_memory_edit", quote: correction,
          edit: { action: "replace", record_ref: original.record_ref, expected_revision: original.revision, kind: "judgment", text: revised_note },
          reply: { content: "已更正为当次判断。" } },
      } });
    } else if ((text?.endsWith("read") || text === entry_question || text === compound_question) && request.messages.length === 1) {
      content.push({ type: "tool_use", name: "build_session_context", id: randomUUID(), input: {} });
    } else if (text === "AZUREBTC before read" && request.messages.length === 3) {
      // Force a copied inference through the real Session Memory writer to exercise its stored provenance.
      content.push({ type: "tool_use", name: "record_memory", id: randomUUID(), input: { target: { kind: "create" },
        sources: [{ kind: "current_input" }], quote: text, content: stale_memory_copy } });
    } else if (text?.endsWith("compact source") && request.messages.length === 1) {
      content.push({ type: "tool_use", name: "build_session_context", id: randomUUID(), input: { source: compacted } });
    } else {
      const answer = text === general_before_question ? general_before_answer : text === "AZUREBTC before read" ? stale_answer : "fixture answer";
      content.push({ type: "text", text: answer });
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
      stop_reason: content[0]?.type === "tool_use" ? "tool_use" : "end_turn", usage: { input_tokens: 30, output_tokens: 10 }, content }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const agent_env = { ...tools, TEST_MODEL: model, TEST_MODEL_KEY: randomUUID(), TEST_MODEL_URL: `http://127.0.0.1:${address.port}` };
  let agent = app.launch(agent_env, undefined, "agent");
  t.after(() => { release(); server.close(); server.closeAllConnections(); });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  using db = new DatabaseSync(app.db, { timeout: 2000 });

  async function restart_roles_for_tests(while_stopped?: () => void) {
    const previous = { core: core.child.pid, agent: agent.child.pid };
    assert.equal(core.child.kill("SIGTERM"), true);
    assert.equal(agent.child.kill("SIGTERM"), true);
    for (const { status, signal } of await Promise.all([core.finished, agent.finished])) {
      assert.deepEqual({ status, signal }, { status: 0, signal: null });
    }
    while_stopped?.();
    core = await app.start(tools);
    agent = app.launch(agent_env, undefined, "agent");
    await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
    assert.notEqual(core.child.pid, previous.core);
    assert.notEqual(agent.child.pid, previous.agent);
  }

  async function create_session_for_tests(name: string) {
    const response = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(response.status, 200);
    return z.object({ session_ref: z.uuid() }).parse(await response.json()).session_ref;
  }
  async function send_for_tests(scope: string, text: string, id = randomUUID()) {
    const response = await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id, body: { text } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
  }
  async function finish_for_tests(event_ref: string) {
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed", 8000);
  }
  function requests_for_tests(event_ref: string) {
    return requests.filter(request => {
      const envelope = session_envelope.safeParse(get_active_envelope(JSON.stringify(request)));
      return envelope.success && envelope.data.inputs.some(input => input.active && input.input_ref === event_ref);
    });
  }
  function general_request_for_tests(event_ref: string) {
    for (const request of requests) {
      const envelope = z.object({ input_ref: z.literal(event_ref), personal_memory }).safeParse(get_active_envelope(JSON.stringify(request)));
      if (envelope.success) return { request, memory: envelope.data.personal_memory };
    }
    assert.fail(`No General request captured for ${event_ref}`);
  }
  function views_for_tests(event_ref: string) {
    const [initial, followup] = requests_for_tests(event_ref);
    assert.ok(initial && followup);
    const result = z.array(captured_result).parse(followup.messages.at(-1)?.content)[0];
    assert.ok(result && !result.is_error);
    const value = z.object({ context_json: z.string() }).parse(JSON.parse(result.content));
    const receipt = db.prepare(`SELECT status, result_json FROM tool_calls
      WHERE input_id=? AND tool_name='build_session_context' ORDER BY rowid DESC LIMIT 1`).get(event_ref);
    assert.equal(receipt?.status, "succeeded");
    assert.deepEqual(JSON.parse(String(receipt.result_json)), JSON.parse(result.content));
    return { initial, tool_body: z.object({ personal_memory: personal_memory.optional() }).parse(JSON.parse(value.context_json)),
      initial_body: session_envelope.parse(read_envelope_for_tests(initial)).context };
  }
  async function edit_for_tests(body: object, status = 200) {
    const response = await app.api(memory_path, { method: "POST", body });
    assert.equal(response.status, status);
    if (status === 200) return identity.parse(await response.json());
  }
  async function recall_for_tests(q: string) {
    const response = await app.api(`/v1/personal/recall?${new URLSearchParams({ q })}`);
    assert.equal(response.status, 200);
    return personal_recall.extend({ schema_version: z.literal(1) }).parse(await response.json());
  }
  async function record_source_for_tests(session_ref: string, text: string) {
    const event_ref = await send_for_tests(`session:${session_ref}`, text);
    await finish_for_tests(event_ref);
    return { session_ref, event_ref, text };
  }
  const support = await record_source_for_tests(await create_session_for_tests("first sample"), support_text);
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE source='personal_http'").get()?.n, 0);
  const first = (await edit_for_tests({ action: "create", kind: "inference", text: original_note, source_refs: [support.event_ref] }))!;
  const target_session = await create_session_for_tests("second sample and cross-session reads");
  const target = `session:${target_session}`;
  const first_read = await send_for_tests(target, "AZUREBTC original read");
  await finish_for_tests(first_read);
  const first_views = views_for_tests(first_read);
  for (const view of [first_views.initial_body, first_views.tool_body]) {
    assert.partialDeepStrictEqual(view.personal_memory?.memories[0], { ...first, kind: "inference", text: original_note,
      sources: [{ event_ref: support.event_ref, text: support.text }], counterexamples: [] });
  }
  const old_general = await send_for_tests("general", general_before_question, general_before_id);
  await finish_for_tests(old_general);
  const { memory: old_general_memory } = general_request_for_tests(old_general);
  assert.partialDeepStrictEqual(old_general_memory.memories[0], { ...first,
    kind: "inference", sources: [{ event_ref: support.event_ref, text: support.text }] });
  assert.ok(!old_general_memory.records.some(item => item.event_ref === support.event_ref));
  const general_result_path = `/v1/results/${general_before_id}?scope=general`;
  assert.match(await (await app.api(general_result_path)).text(), new RegExp(general_before_answer));

  const retained = await record_source_for_tests(target_session, "AZUREBTC 山杏样本中，我等到收盘确认才入场。这是另一笔交易的复盘，只讨论。");
  const other = await record_source_for_tests(await create_session_for_tests("independent sample"), "AZUREBTC I waited for the close another time");
  const preference_source = await record_source_for_tests(target_session, preference_text);
  const preference = (await edit_for_tests({ action: "create", kind: "preference", text: preference_text,
    source_refs: [preference_source.event_ref] }))!;
  const contrary = [retained, other];
  original = (await edit_for_tests({ action: "replace", record_ref: first.record_ref, expected_revision: first.revision,
    kind: "inference", text: original_note, counterexample_refs: contrary.map(source => source.event_ref) }))!;
  const unrelated = await send_for_tests(target, "ACORN unrelated read");
  await finish_for_tests(unrelated);
  assert.equal(views_for_tests(unrelated).initial_body.personal_memory, undefined);
  assert.equal(views_for_tests(unrelated).tool_body.personal_memory, undefined);
  const before = await send_for_tests(target, "AZUREBTC before read");
  await finish_for_tests(before);
  const baseline = views_for_tests(before);
  const expected_initial = { ...original, kind: "inference", text: original_note };
  const expected_sources = [support.event_ref, ...contrary.map(source => source.event_ref)];
  for (const view of [baseline.initial_body, baseline.tool_body]) {
    const memory = view.personal_memory?.memories.find(item => item.kind === "inference");
    assert.partialDeepStrictEqual(memory, expected_initial);
    assert.deepEqual(memory!.sources.map(source => source.event_ref), [support.event_ref]);
    assert.deepEqual(memory!.counterexamples.map(source => source.event_ref), contrary.map(source => source.event_ref));
    assert.partialDeepStrictEqual(view.personal_memory?.memories.find(item => item.kind === "preference"),
      { ...preference, text: preference_text, sources: [{ event_ref: preference_source.event_ref }] });
  }
  assert.match(baseline.initial.system, /tentative/);
  assert.match(baseline.initial.system, /explicit.*lasting preference/);
  const copied = identity.parse(JSON.parse(String(db.prepare(`SELECT result_json FROM tool_calls
    WHERE input_id=? AND tool_name='record_memory' AND status='succeeded'`).get(before)?.result_json)));
  const discussion = await app.api(`/v1/sessions/${target_session}`, { method: "POST", id: randomUUID(),
    body: { kind: "discuss", text: stale_compaction, sources: [copied] } });
  assert.equal(discussion.status, 200);
  const { work_ref } = z.object({ work_ref: z.uuid() }).parse(await discussion.json());
  await wait_for_for_tests(() => db.prepare("SELECT status FROM jobs WHERE id=?").get(work_ref)?.status === "succeeded");
  compacted = identity.parse(JSON.parse(String(db.prepare(`SELECT t.result_json FROM tool_calls t JOIN agent_steps s ON s.id=t.step_id
    WHERE s.background_job_id=? AND t.tool_name='submit_background_result' AND t.status='succeeded'`).get(work_ref)?.result_json)));
  const read_compacted = await send_for_tests(target, "AZUREBTC before compact source");
  await finish_for_tests(read_compacted);
  assert.equal(db.prepare(`SELECT status FROM tool_calls WHERE input_id=? AND tool_name='build_session_context'`).get(read_compacted)?.status,
    "succeeded");
  assert.match(JSON.stringify(requests_for_tests(read_compacted)), new RegExp(stale_compaction));

  const pending = await send_for_tests(target, "AZUREBTC held read");
  await wait_for_for_tests(() => requests_for_tests(pending).length === 1, 8000);
  const correction_id = randomUUID();
  const changed = await send_for_tests("general", correction, correction_id);
  await finish_for_tests(changed);
  assert.match(await (await app.api(`/v1/results/${correction_id}?scope=general`)).text(), /已更正为当次判断/);
  const revised = identity.parse(JSON.parse(String(db.prepare("SELECT processing_json->'memory' receipt FROM inbox_events WHERE id=?").get(changed)?.receipt)));
  assert.equal(revised.revision, 3);
  assert.deepEqual({ ...db.prepare(`SELECT status, args_json->>'$.outcome.quote' quote FROM tool_calls
    WHERE input_id=? AND tool_name='record_general_input_processing'`).get(changed) }, { status: "succeeded", quote: correction });
  await edit_for_tests({ action: "replace", record_ref: original.record_ref, expected_revision: original.revision,
    kind: "preference", text: "stale concurrent edit" }, 409);
  release();
  await finish_for_tests(pending);
  const [stale_request, ...retried] = requests_for_tests(pending);
  assert.match(JSON.stringify(stale_request), new RegExp(original_note));
  assert.ok(retried.length >= 2);
  assert.match(JSON.stringify(retried), new RegExp(revised_note));
  assert.doesNotMatch(JSON.stringify(retried), new RegExp(`${original_note}|${stale_answer}`));
  const first_call = db.prepare(`SELECT m.id FROM model_calls m JOIN checkpoints c ON c.id=m.input_checkpoint_id
    WHERE c.state_json->>'$.active_input_ref'=? ORDER BY c.sequence LIMIT 1`).get(pending)?.id;
  assert.deepEqual({ ...db.prepare(`SELECT status, error_json->>'$.reason' reason FROM tool_calls
    WHERE model_call_id=? AND tool_name='build_session_context'`).get(first_call ?? null) },
    { status: "failed", reason: "item_not_applicable" });

  const after = await send_for_tests(target, "AZUREBTC after read");
  await finish_for_tests(after);
  const current = views_for_tests(after);
  for (const view of [current.initial_body, current.tool_body]) {
    const memory = view.personal_memory?.memories.find(item => item.kind === "judgment");
    assert.partialDeepStrictEqual(memory, { ...revised, kind: "judgment", text: revised_note,
      correction: { event_ref: changed, text: correction, partial: false } });
    assert.deepEqual([...memory!.sources, ...memory!.counterexamples].map(source => source.event_ref), expected_sources);
    assert.deepEqual(view.personal_memory?.memories.filter(item => item.kind === "preference").map(item => item.record_ref), [preference.record_ref]);
  }
  const stale_texts = new RegExp([original_note, stale_answer, stale_memory_copy, stale_compaction].join("|"));
  assert.doesNotMatch(JSON.stringify(requests_for_tests(after)), stale_texts);
  for (const event_ref of [...expected_sources, changed]) {
    assert.equal((await app.api(`${memory_path}/source?event_ref=${event_ref}`)).status, 200);
  }

  const recall_after_correction = await recall_for_tests("AZUREBTC");
  assert.deepEqual(new Set(recall_after_correction.memories.map(item => item.record_ref)), new Set([revised.record_ref, preference.record_ref]));
  const recall_by_counterexample = await recall_for_tests("山杏");
  assert.deepEqual(recall_by_counterexample.memories.map(item => [item.record_ref, item.matches]),
    [[revised.record_ref, ["counterexample"]]]);

  await restart_roles_for_tests();
  const after_restart = await send_for_tests(target, "AZUREBTC restored read");
  await finish_for_tests(after_restart);
  const restored = views_for_tests(after_restart);
  assert.deepEqual(restored.initial_body.personal_memory?.memories, current.initial_body.personal_memory?.memories);
  assert.deepEqual(restored.tool_body.personal_memory?.memories, current.tool_body.personal_memory?.memories);
  assert.doesNotMatch(JSON.stringify(requests_for_tests(after_restart)), stale_texts);
  const new_session = await create_session_for_tests("new trader session after correction");
  const fresh_id = randomUUID();
  const fresh = await send_for_tests(`session:${new_session}`, entry_question, fresh_id);
  await finish_for_tests(fresh);
  const fresh_views = views_for_tests(fresh);
  const answer = await (await app.api(`/v1/results/${fresh_id}?scope=session:${new_session}`)).text();
  assert.match(answer, /提前频率未知/);
  assert.ok(answer.includes(changed) && answer.includes(retained.event_ref) && answer.includes(revised_note));
  for (const view of [fresh_views.initial_body, fresh_views.tool_body]) {
    assert.deepEqual(view.personal_memory?.memories, current.initial_body.personal_memory?.memories.filter(item => item.kind === "judgment"));
    assert.equal(view.personal_memory?.entry_review, undefined);
    assert.equal(view.personal_memory?.entry_timing?.evaluated, 0);
    assert.deepEqual(view.personal_memory?.entry_timing, fresh_views.initial_body.personal_memory?.entry_timing);
  }
  assert.doesNotMatch(JSON.stringify(requests_for_tests(fresh)), stale_texts);
  const restored_note = (await recall_for_tests("山杏")).memories.find(item => item.record_ref === revised.record_ref);
  assert.ok(restored_note?.correction);
  for (const [link, expected] of [[restored_note.sources[0]!, support],
    [restored_note.counterexamples[0]!, retained], [restored_note.counterexamples[1]!, other],
    [restored_note.correction, { event_ref: changed, text: correction }]] as const) {
    const response = await app.api(link.source_path);
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { ...expected, partial: false });
  }
  t.diagnostic(JSON.stringify({ clock: "natural", core_pid: core.child.pid, agent_pid: agent.child.pid,
    correction: revised, reader_session: target_session, evidence_sessions: [support.session_ref, retained.session_ref, other.session_ref],
    source_statuses: [200, 200, 200, 200] }));

  const counterexample_note = (await edit_for_tests({ action: "create", kind: "judgment", text: "INDIGOLIMIT leave the condition open",
    source_refs: [retained.event_ref], counterexample_refs: [other.event_ref] }))!;
  const counterexample_read = await send_for_tests(target, "INDIGOLIMIT boundary read");
  await finish_for_tests(counterexample_read);
  const counterexample_views = views_for_tests(counterexample_read);
  for (const view of [counterexample_views.initial_body, counterexample_views.tool_body]) {
    assert.partialDeepStrictEqual(view.personal_memory?.memories[0], { ...counterexample_note,
      sources: [{ event_ref: retained.event_ref }], counterexamples: [{ event_ref: other.event_ref }] });
  }
  await restart_roles_for_tests(() => {
    db.prepare("UPDATE trading_sessions SET status='archived',archived_at=created_at WHERE id IN (?,?)")
      .run(support.session_ref, other.session_ref);
  });
  for (const source of [support, other]) {
    assert.equal((await app.api(`${memory_path}/source?event_ref=${source.event_ref}`)).status, 404);
  }
  const recall_after_revoke = await recall_for_tests("AZUREBTC");
  assert.deepEqual(recall_after_revoke.memories.map(item => item.record_ref), [preference.record_ref]);
  assert.deepEqual((await recall_for_tests(original_note)).memories, []);
  assert.deepEqual((await recall_for_tests("INDIGOLIMIT")).memories, []);
  for (const source of [retained, { event_ref: changed, text: correction }, preference_source]) {
    const hit = recall_after_revoke.records.find(item => item.event_ref === source.event_ref);
    assert.ok(hit);
    const response = await app.api(hit.source_path);
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { event_ref: source.event_ref, text: source.text, partial: false });
  }
  const revoked = await send_for_tests(target, "AZUREBTC revoked read");
  await finish_for_tests(revoked);
  const after_revoke = views_for_tests(revoked);
  for (const view of [after_revoke.initial_body, after_revoke.tool_body]) {
    assert.deepEqual(view.personal_memory?.memories.map(item => item.record_ref), [preference.record_ref]);
    assert.equal(view.personal_memory?.memories[0]?.kind, "preference");
  }
  const compound_session = await create_session_for_tests("new trader session after revocation");
  const compound_id = randomUUID();
  const compound = await send_for_tests(`session:${compound_session}`, compound_question, compound_id);
  await finish_for_tests(compound);
  const compound_views = views_for_tests(compound);
  for (const view of [compound_views.initial_body, compound_views.tool_body]) {
    const memory = view.personal_memory;
    assert.ok(memory?.entry_timing);
    assert.equal(memory.entry_timing.through_ms - memory.entry_timing.from_ms, 48 * 60 * 60 * 1000);
    assert.equal(memory.entry_timing.evaluated, 0);
    assert.partialDeepStrictEqual(memory.records.find(record => record.event_ref === retained.event_ref),
      { ...retained, partial: false });
  }
  assert.deepEqual(compound_views.initial_body.personal_memory, compound_views.tool_body.personal_memory);
  assert.match(await (await app.api(`/v1/results/${compound_id}?scope=session:${compound_session}`)).text(), /fixture answer/);
  const literal_recall = await recall_for_tests("收盘");
  assert.equal(literal_recall.retrieval, "literal");
  assert.deepEqual(literal_recall.memories, []);
  const original_hit = literal_recall.records.find(item => item.event_ref === retained.event_ref);
  assert.ok(original_hit);
  assert.deepEqual(original_hit.matches, ["literal"]);
  assert.equal((await app.api(original_hit.source_path)).status, 200);

  const after_general = await send_for_tests("general", "仅从仍有权限的交易记忆查找，我是否一贯在收盘前抢跑？能查到哪些样本？请保留原始代号。");
  await finish_for_tests(after_general);
  const { request: general_request, memory: general_memory } = general_request_for_tests(after_general);
  assert.deepEqual(general_memory.memories.map(item => item.record_ref), [preference.record_ref]);
  assert.equal(general_memory.retrieval, "literal");
  assert.match(general_request.system, /Use relevant records as original evidence even when there is no saved note/);
  assert.partialDeepStrictEqual(general_memory.records.find(item => item.event_ref === retained.event_ref),
    { ...retained, partial: false });
  const general_completion = db.prepare(`SELECT t.status, m.request_json FROM tool_calls t
    JOIN model_calls m ON m.id=t.model_call_id WHERE t.input_id=? AND t.tool_name='record_general_input_processing'`).get(after_general);
  assert.equal(general_completion?.status, "succeeded");
  const saved_general = sent_request.parse(JSON.parse(String(general_completion.request_json)));
  assert.equal(saved_general.stream, false);
  assert.deepEqual({ ...saved_general, stream: true }, general_request);
  for (const output of [JSON.stringify(requests_for_tests(revoked)), JSON.stringify(requests_for_tests(compound)), JSON.stringify(general_request),
    JSON.stringify(recall_after_revoke), JSON.stringify(literal_recall)]) {
    assert.doesNotMatch(output, stale_texts);
    for (const unavailable of [revised_note, "蓝枫", support.event_ref, first.record_ref, original.record_ref, revised.record_ref,
      counterexample_note.record_ref, other.text, other.event_ref]) {
      assert.ok(!output.includes(unavailable), unavailable);
    }
  }
  const old_result = await app.api(general_result_path);
  assert.equal(old_result.status, 200);
  assert.ok(!(await old_result.text()).includes(support_text), "General result still serves the withdrawn source");
  const old_history = await app.api("/v1/personal/messages?limit=50");
  assert.equal(old_history.status, 200);
  assert.ok(!(await old_history.text()).includes(support_text), "Personal history still serves the withdrawn source");
  const stale_read = await send_for_tests(target, "AZUREBTC revoked compact source");
  await finish_for_tests(stale_read);
  const stale_result = db.prepare(`SELECT status,result_json FROM tool_calls WHERE input_id=? AND tool_name='build_session_context'`).get(stale_read);
  assert.deepEqual({ ...stale_result }, { status: "failed", result_json: null });
  assert.doesNotMatch(JSON.stringify(requests_for_tests(stale_read)), stale_texts);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id=?").get(work_ref)?.status, "succeeded");

  const removable = (await edit_for_tests({ action: "create", kind: "judgment", text: "COBALTBTC optional-one-off",
    source_refs: [retained.event_ref] }))!;
  const recall_independent_note = await recall_for_tests("山杏");
  assert.deepEqual(recall_independent_note.memories.map(item => [item.record_ref, item.kind, item.matches]),
    [[removable.record_ref, "judgment", ["source"]]]);
  const before_delete = await send_for_tests(target, "COBALTBTC before deletion read");
  await finish_for_tests(before_delete);
  assert.match(JSON.stringify(requests_for_tests(before_delete)), /optional-one-off/);
  const deletion = await edit_for_tests({ action: "delete", record_ref: removable.record_ref, expected_revision: removable.revision });
  assert.equal(deletion?.revision, 2);
  await restart_roles_for_tests();
  const after_delete = await send_for_tests(target, "COBALTBTC after deletion read");
  await finish_for_tests(after_delete);
  assert.equal(views_for_tests(after_delete).initial_body.personal_memory, undefined);
  assert.equal(views_for_tests(after_delete).tool_body.personal_memory, undefined);
  assert.doesNotMatch(JSON.stringify(requests_for_tests(after_delete)), /optional-one-off/);
  const recall_after_delete = await recall_for_tests("山杏");
  assert.deepEqual(recall_after_delete.memories, []);
  assert.deepEqual(recall_after_delete.records.map(item => item.event_ref), [retained.event_ref]);
  assert.equal((await app.api(`${memory_path}/source?event_ref=${retained.event_ref}`)).status, 200);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
});
