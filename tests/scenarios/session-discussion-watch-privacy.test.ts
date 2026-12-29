import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { outbox_operations } from "../../src/delivery/outbox-store.js";
import { watch_operations } from "../../src/watch/events.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const source = "telegram:781";
const watch_writes = ["register_watch", "cancel_watch", "pause_watch", "resume_watch"];
const as_of_ms = 1_770_003_600_000;
const annotation = { kind: "horizontal_line", start_ms: as_of_ms - 1_800_000, price: "3450.5" };
const chart_context = { instrument: "ETH", interval: "1h", as_of_ms, visible_from_ms: as_of_ms - 3_600_000, visible_to_ms: as_of_ms };
const discussion = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument: "ETH",
  interval: "1h", as_of_ms, annotations: [annotation] };
const private_fields = { purpose: "private-note-922", condition: "3450.5" };
const authorized_fields = { purpose: "authorized-watch", condition: "authorized-condition" };
const unknown_time = { kind: "unknown", reason: "synthetic input" };
const evidence_content = { claim: "synthetic claim", sources: [{ kind: "current_input" }], event_time: unknown_time,
  published_time: unknown_time, acquired_time: unknown_time, market: { kind: "not_applicable", reason: "synthetic input" },
  verification: { kind: "unverified", limitations: "offline" }, assessments: [], dependents: [] };
const model_request = z.object({ context: z.object({ system: z.object({ version_ref: z.uuid().nullable() }),
  watches: z.array(z.looseObject({ watch_ref: z.uuid(), purpose: z.string(), condition: z.string() })) }) });
const evidence_tool_schema = z.object({ properties: z.object({ content: z.object({ properties: z.object({
  assessments: z.object({ maxItems: z.int() }),
}) }) }) });

test("private chart reply cannot write shared Watches, while an ordinary discussion can", { timeout: 45_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const core = await app.start({ ...tools, ...tg.env_for_database(app.db), HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}` });
  const agent = app.launch({ ...tools, ...model.env }, undefined, "agent");
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  using db = new DatabaseSync(app.db, { timeout: 2000 });
  let model_index = 0;
  const next_model = () => model.next(model_index++);
  const inbound = db.prepare(`SELECT e.id event_ref,c.session_id,e.processing_json,o.status FROM inbox_events e
    JOIN conversation_scopes c ON c.id=e.scope_id LEFT JOIN outbox_messages o ON o.id=e.processing_json->>'message_ref'
    WHERE e.source=? AND e.source_event_id=?`);
  const wait_sent = (source: string, key: string) => wait_for_for_tests(() => inbound.get(source, key)?.status === "sent", 8000);
  const post = async (path: string, key: string, body: object, expected_status: number) => {
    const response = await app.api(path, { method: "POST", id: key, body });
    const result: unknown = await response.json();
    assert.equal(response.status, expected_status, JSON.stringify(result));
    return result;
  };
  const read_call = db.prepare(`SELECT id,status,result_json,error_json FROM tool_calls WHERE input_id=? AND tool_name=? AND canonical_call_id IS NULL`);
  const finish = (call: Awaited<ReturnType<typeof next_model>>) => call.send([{ type: "text", text: "synthetic reply" }], "end_turn");

  tg.updates.push(telegram_message_for_tests(651, "paired forum original", { thread: topic_id }));
  finish(await next_model());
  await wait_sent(source, "651");
  const parent = z.object({ event_ref: z.uuid(), session_id: z.uuid() }).parse(inbound.get(source, "651"));
  const path = `/v1/sessions/${parent.session_id}`;
  const messages = `/v1/messages?scope=session:${parent.session_id}`;
  const proposal = z.object({ approve: z.looseObject({}) }).parse(await post(path, "propose-system", { kind: "system_version",
    content: { trading_logic: "synthetic rules", entry_exit_conditions: "synthetic entry and exit", position_management: "synthetic sizing" } }, 200));
  const confirmed = z.object({ state: z.literal("confirmed"), version_ref: z.uuid() })
    .parse(await post(path, "confirm-system", proposal.approve, 200));
  const submit = async (key: string, body: object) => z.object({ event_ref: z.uuid() })
    .parse(await post(messages, key, body, 201)).event_ref;
  const read_context = (call: Awaited<ReturnType<typeof next_model>>) =>
    model_request.parse(JSON.parse(z.string().parse(call.body.messages[0]?.content))).context;
  const due_at_ms = Date.now() + 600_000;
  const basis = z.object({ record_ref: z.uuid(), revision: z.int() }).parse(await post(path, "watch-basis", {
    kind: "record_evidence", args: { kind: "evidence", content: evidence_content },
  }, 200));
  const draft = (fields: typeof private_fields, sources?: (typeof basis)[]) => ({ kind: "create", draft: { kind: "observation", ...fields,
    trigger: { kind: "review", due_at_ms }, ...(sources && { basis: sources }) } });
  const assessment_limit = (call: Awaited<ReturnType<typeof next_model>>) => evidence_tool_schema.parse(
    call.body.tools.find(tool => tool.name === "record_evidence")?.input_schema).properties.content.properties.assessments.maxItems;

  const authorized_ref = await submit("authorized-watch", { text: "set a reminder", discussion });
  const authorized = await next_model();
  assert.equal(read_context(authorized).system.version_ref, confirmed.version_ref);
  assert.deepEqual(authorized.body.tools.filter(({ name }) => watch_writes.includes(name)).map(({ name }) => name), watch_writes);
  assert.ok(assessment_limit(authorized) > 0);
  authorized.send([tool("authorized", "register_watch", draft(authorized_fields, [basis]))]);
  finish(await next_model());
  assert.equal(read_call.get(authorized_ref, "register_watch")?.status, "succeeded");
  await wait_sent("http", "authorized-watch");
  const active_watch = db.prepare(`SELECT id watch_ref,revision FROM watches WHERE session_id=? AND status='active'
    AND intent_json->>'$.purpose'=?`);
  await wait_for_for_tests(() => active_watch.get(parent.session_id, authorized_fields.purpose) !== undefined);
  const authorized_watch = z.object({ watch_ref: z.uuid(), revision: z.int() }).parse(active_watch.get(parent.session_id, authorized_fields.purpose));

  const private_ref = await submit("private-watch", { text: private_fields.purpose, chart_context, discussion,
    reply_to: { event_ref: parent.event_ref, part: "reply" } });
  const private_call = await next_model();
  assert.equal(read_context(private_call).system.version_ref, confirmed.version_ref);
  const granted = private_call.body.tools.filter(({ name }) => watch_writes.includes(name)).map(({ name }) => name);
  for (const name of ["get_chart_context", "draw_chart", "update_drawing", "remove_drawing", "list_watches"]) {
    assert.ok(private_call.body.tools.some(tool => tool.name === name), name);
  }
  // Force the tool use from the model stub even when the advertised catalog omits it.
  private_call.send([tool("private", "register_watch", draft(private_fields)),
    tool("cancel", "cancel_watch", { kind: "observation", watch_ref: authorized_watch.watch_ref,
      expected_revision: authorized_watch.revision, reason: private_fields.purpose }),
    tool("assess", "record_evidence", { kind: "evidence", content: { ...evidence_content, claim: "private assessment",
      assessments: [{ relation: "supports", target: { kind: "record", source: basis }, reason: "synthetic adjustment" }] } })]);
  const chart_read = await next_model();
  const registration = read_call.get(private_ref, "register_watch");
  chart_read.send([tool("read-chart", "get_chart_context", {})]);
  const chart_write = await next_model();
  const chart = read_call.get(private_ref, "get_chart_context");
  assert.equal(chart?.status, "succeeded");
  chart_write.send([tool("draw-private-line", "draw_chart", { context_ref: chart?.id,
    drawings: [{ label: "private-watch-line", annotation }] }),
    tool("statement", "record_evidence", { kind: "evidence", content: { ...evidence_content, claim: "private statement" } })]);
  finish(await next_model());
  assert.equal(read_call.get(private_ref, "draw_chart")?.status, "succeeded");
  await wait_sent("http", "private-watch");
  const evidence_calls = db.prepare(`SELECT status FROM tool_calls WHERE input_id=? AND tool_name='record_evidence'
    AND canonical_call_id IS NULL ORDER BY rowid`).all(private_ref).map(row => row.status);
  const assessment_entries = assessment_limit(private_call);
  const cancellation = read_call.get(private_ref, "cancel_watch")?.status;
  assert.deepEqual(evidence_calls, ["failed", "succeeded"]);
  assert.equal(assessment_entries, 0);
  assert.equal(cancellation, "failed");
  assert.deepEqual({ ...active_watch.get(parent.session_id, authorized_fields.purpose) }, authorized_watch);
  assert.equal(db.prepare(`SELECT count(*) n FROM inbox_events WHERE source='core:follow'
    AND payload_json->>'$.kind'='evidence'`).get()?.n, 0);

  tg.updates.push(telegram_message_for_tests(652, "list the topic watches", { thread: topic_id, user: 43 }));
  const forum = await next_model();
  const forum_watches = read_context(forum).watches.map(({ purpose, condition }) => ({ purpose, condition }));
  finish(forum);
  await wait_sent(source, "652");
  assert.equal(core.child.kill("SIGTERM"), true);
  assert.equal((await core.finished).status, 0);

  // Advance the real due-work operation on the isolated DB after stopping the sender.
  const stored = db.prepare(`SELECT intent_json->>'$.purpose' purpose FROM watches WHERE session_id=? ORDER BY rowid`).all(parent.session_id);
  watch_operations.advance_watches.run(db, due_at_ms);
  const follow_ups = db.prepare(`SELECT id,dedupe_key,target_snapshot_json,content_json FROM outbox_messages
    WHERE dedupe_key GLOB 'follow:*' ORDER BY rowid`).all();
  const owner = randomUUID();
  const claims = new Map<string, boolean>();
  for (let claim; (claim = outbox_operations.claim_outbox_message.run(db, { owner, now: due_at_ms }));) {
    claims.set(claim.id, outbox_operations.is_outbox_claim_current.run(db, { ...claim, owner, source, users: [String(user_id), "43"] }));
  }
  const notifications = follow_ups.map(row => ({ telegram: JSON.parse(String(row.target_snapshot_json)).channel === "telegram",
    text: z.string().parse(JSON.parse(String(row.content_json)).text), current: claims.get(String(row.id)) }));
  const projection = { granted, registration: { status: registration?.status, result: registration?.result_json, error: registration?.error_json },
    cancellation, assessment_entries, evidence_calls, stored, forum_watches, notifications };
  t.diagnostic(JSON.stringify(projection));
  assert.deepEqual(granted, []);
  assert.equal(registration?.status, "failed");
  assert.deepEqual(JSON.parse(String(registration?.error_json)), { kind: "rejected", reason: "invalid_reference" });
  assert.deepEqual(stored.map(row => row.purpose), [authorized_fields.purpose]);
  assert.deepEqual(forum_watches, [authorized_fields]);
  assert.doesNotMatch(JSON.stringify(forum.body), /private-note-922|3450\.5|private-watch-line|private statement|private assessment/);
  assert.equal(notifications.length, 1);
  assert.partialDeepStrictEqual(notifications[0], { telegram: true, current: true });
  const [notification] = notifications;
  assert.ok(notification);
  assert.match(notification.text, /authorized-watch.*authorized-condition/);
  assert.doesNotMatch(notification.text, /private-note-922|3450\.5/);
});
