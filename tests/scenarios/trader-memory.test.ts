import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { personal_memory } from "../../src/contracts/personal-memory.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";

const memory_path = "/v1/personal/memory";
const identity = z.object({ record_ref: z.uuid(), revision: z.int().positive() });
const sent_request = z.object({ system: z.string(), messages: z.array(z.object({ content: z.union([z.string(), z.array(z.unknown())]) })) });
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
  const correction = "请更正 AZUREBTC 记忆。那次等收盘才考虑追单，只针对当次判断。";
  let original: z.infer<typeof identity>;
  let compacted: z.infer<typeof identity>;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = sent_request.parse(JSON.parse(Buffer.concat(chunks).toString()));
    requests.push(request);
    const envelope = read_envelope_for_tests(request);
    const session = session_envelope.safeParse(envelope);
    const text = session.success ? session.data.inputs.find(input => input.active)?.text : general_envelope.parse(envelope).text;
    if (text === "AZUREBTC held read") await release_response;
    const content = [];
    if (text === correction) {
      content.push({ type: "tool_use", name: "record_general_input_processing", id: randomUUID(), input: {
        basis: "Explicit correction from the owner", outcome: { kind: "personal_memory_edit", quote: correction,
          edit: { action: "replace", record_ref: original.record_ref, expected_revision: 1, kind: "judgment", text: revised_note },
          reply: { content: "已更正为当次判断。" } },
      } });
    } else if (text?.endsWith("read") && request.messages.length === 1) {
      content.push({ type: "tool_use", name: "build_session_context", id: randomUUID(), input: {} });
    } else if (text === "AZUREBTC before read" && request.messages.length === 3) {
      // Force a copied inference through the real Session Memory writer to exercise its stored provenance.
      content.push({ type: "tool_use", name: "record_memory", id: randomUUID(), input: { target: { kind: "create" },
        sources: [{ kind: "current_input" }], quote: text, content: stale_memory_copy } });
    } else if (text?.endsWith("compact source") && request.messages.length === 1) {
      content.push({ type: "tool_use", name: "build_session_context", id: randomUUID(), input: { source: compacted } });
    } else {
      content.push({ type: "text", text: text === "AZUREBTC before read" ? stale_answer : "fixture answer" });
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
      stop_reason: content[0]?.type === "tool_use" ? "tool_use" : "end_turn", usage: { input_tokens: 30, output_tokens: 10 }, content }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    TEST_MODEL: model, TEST_MODEL_KEY: randomUUID(), TEST_MODEL_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => { release(); agent.child.kill("SIGTERM"); server.close(); server.closeAllConnections(); await agent.finished; });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  using db = new DatabaseSync(app.db, { timeout: 2000 });

  async function create_session_for_tests(name: string) {
    const response = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(response.status, 200);
    return z.object({ session_ref: z.uuid() }).parse(await response.json()).session_ref;
  }
  async function send_for_tests(scope: string, text: string) {
    const response = await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
  }
  async function finish_for_tests(event_ref: string) {
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed", 8000);
  }
  function requests_for_tests(event_ref: string) {
    return requests.filter(request => {
      const envelope = session_envelope.safeParse(read_envelope_for_tests(request));
      return envelope.success && envelope.data.inputs.some(input => input.active && input.input_ref === event_ref);
    });
  }
  function views_for_tests(event_ref: string) {
    const [initial, followup] = requests_for_tests(event_ref);
    assert.ok(initial && followup);
    const result = z.array(captured_result).parse(followup.messages.at(-1)?.content)[0];
    assert.ok(result && !result.is_error);
    const value = z.object({ context_json: z.string() }).parse(JSON.parse(result.content));
    return { initial, followup, tool_body: z.object({ personal_memory: personal_memory.optional() }).parse(JSON.parse(value.context_json)),
      initial_body: session_envelope.parse(read_envelope_for_tests(initial)).context };
  }
  async function edit_for_tests(body: object, status = 200) {
    const response = await app.api(memory_path, { method: "POST", body });
    assert.equal(response.status, status);
    if (status === 200) return identity.parse(await response.json());
  }
  const sources = [];
  for (const text of ["AZUREBTC I considered a breakout once", "AZUREBTC I skipped the failed breakout", "AZUREBTC I waited for the close another time"]) {
    const session_ref = await create_session_for_tests(text);
    const event_ref = await send_for_tests(`session:${session_ref}`, text);
    await finish_for_tests(event_ref);
    sources.push({ session_ref, event_ref, text });
  }
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE source='personal_http'").get()?.n, 0);
  const [support, ...contrary] = sources;
  const [withdrawn, retained] = contrary;
  assert.ok(support && withdrawn && retained);
  original = (await edit_for_tests({ action: "create", kind: "inference", text: original_note, source_refs: [support.event_ref],
    counterexample_refs: contrary.map(source => source.event_ref) }))!;
  const target_session = await create_session_for_tests("cross-session read");
  const target = `session:${target_session}`;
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
    const memory = view.personal_memory?.memories[0];
    assert.partialDeepStrictEqual(memory, expected_initial);
    assert.deepEqual(memory!.sources.map(source => source.event_ref), [support.event_ref]);
    assert.deepEqual(memory!.counterexamples.map(source => source.event_ref), contrary.map(source => source.event_ref));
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
  const changed = await send_for_tests("general", correction);
  await finish_for_tests(changed);
  const revised = identity.parse(JSON.parse(String(db.prepare("SELECT processing_json->'memory' receipt FROM inbox_events WHERE id=?").get(changed)?.receipt)));
  assert.equal(revised.revision, 2);
  await edit_for_tests({ action: "replace", record_ref: original.record_ref, expected_revision: 1, kind: "preference", text: "stale concurrent edit" }, 409);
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
    const memory = view.personal_memory?.memories[0];
    assert.partialDeepStrictEqual(memory, { ...revised, kind: "judgment", text: revised_note,
      correction: { event_ref: changed, text: correction, partial: false } });
    assert.deepEqual([...memory!.sources, ...memory!.counterexamples].map(source => source.event_ref), expected_sources);
  }
  const stale_texts = new RegExp([original_note, stale_answer, stale_memory_copy, stale_compaction].join("|"));
  assert.doesNotMatch(JSON.stringify(requests_for_tests(after)), stale_texts);
  for (const event_ref of [...expected_sources, changed]) {
    assert.equal((await app.api(`${memory_path}/source?event_ref=${event_ref}`)).status, 200);
  }

  core.child.kill("SIGTERM");
  await core.finished;
  db.prepare("UPDATE trading_sessions SET status='archived',archived_at=created_at WHERE id=?").run(withdrawn.session_ref);
  core = await app.start(tools);
  assert.equal((await app.api(`${memory_path}/source?event_ref=${withdrawn.event_ref}`)).status, 404);
  assert.equal((await app.api(`${memory_path}/source?event_ref=${retained.event_ref}`)).status, 200);
  const revoked = await send_for_tests(target, "AZUREBTC revoked read");
  await finish_for_tests(revoked);
  const after_revoke = views_for_tests(revoked);
  assert.equal(after_revoke.initial_body.personal_memory, undefined);
  assert.equal(after_revoke.tool_body.personal_memory, undefined);
  const revoked_requests = JSON.stringify(requests_for_tests(revoked));
  assert.doesNotMatch(revoked_requests, stale_texts);
  for (const unavailable of [revised_note, withdrawn.text, withdrawn.event_ref]) {
    assert.ok(!revoked_requests.includes(unavailable), unavailable);
  }
  const stale_read = await send_for_tests(target, "AZUREBTC revoked compact source");
  await finish_for_tests(stale_read);
  const stale_result = db.prepare(`SELECT status,result_json FROM tool_calls WHERE input_id=? AND tool_name='build_session_context'`).get(stale_read);
  assert.deepEqual({ ...stale_result }, { status: "failed", result_json: null });
  assert.doesNotMatch(JSON.stringify(requests_for_tests(stale_read)), stale_texts);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id=?").get(work_ref)?.status, "succeeded");

  const removable = (await edit_for_tests({ action: "create", kind: "judgment", text: "COBALTBTC optional-one-off",
    source_refs: [retained.event_ref] }))!;
  const before_delete = await send_for_tests(target, "COBALTBTC before deletion read");
  await finish_for_tests(before_delete);
  assert.match(JSON.stringify(requests_for_tests(before_delete)), /optional-one-off/);
  const deletion = await edit_for_tests({ action: "delete", record_ref: removable.record_ref, expected_revision: removable.revision });
  assert.equal(deletion?.revision, 2);
  const after_delete = await send_for_tests(target, "COBALTBTC after deletion read");
  await finish_for_tests(after_delete);
  assert.equal(views_for_tests(after_delete).initial_body.personal_memory, undefined);
  assert.equal(views_for_tests(after_delete).tool_body.personal_memory, undefined);
  assert.doesNotMatch(JSON.stringify(requests_for_tests(after_delete)), /optional-one-off/);
  assert.equal((await app.api(`${memory_path}/source?event_ref=${retained.event_ref}`)).status, 200);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
});
