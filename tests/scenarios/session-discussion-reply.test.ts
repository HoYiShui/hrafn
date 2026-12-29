import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { restore_user_message } from "../../src/adapters/http/protocol.js";
import { chart_drawing } from "../../src/contracts/chart.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const as_of_ms = 1_770_003_600_000;
const viewport = { instrument: "ETH", interval: "1h", as_of_ms, visible_from_ms: as_of_ms - 3_600_000, visible_to_ms: as_of_ms };
const annotation = { kind: "horizontal_line", start_ms: as_of_ms - 1_800_000, price: "3450.5" };
const discussion = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual",
  instrument: viewport.instrument, interval: viewport.interval, as_of_ms, annotations: [annotation] };
const original_drawing = { label: "private-original-drawing", annotation: { ...annotation, price: "3470.5" } };
const text = "private-combined-question";
const answer = "private-combined-answer about paired-forum-original";
const id = z.uuid();
const receipt = z.object({ event_ref: id, seq: z.int().positive(), scope_ref: id });
const result = z.looseObject({ state: z.string(), text: z.string().optional(), chart_drawings: z.array(chart_drawing).optional() });
const history = z.object({ messages: z.array(z.looseObject({ event_ref: id, result })) });
const active_input = z.looseObject({ input_ref: id, text: z.string(), active: z.boolean() });
const snapshot = z.object({ inputs: z.array(active_input), context: z.looseObject({}) });

async function read_json_for_tests(response: Response, status: number) {
  const body: unknown = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

test("private TradingSession discussion quotes a delivered Topic turn and verifies its drawing source independently",
  { timeout: 60_000 }, async t => {
    const app = await create_core_fixture_for_tests(t);
    const tg = await create_telegram_fixture_for_tests(t);
    const model = await start_model_for_tests(t);
    const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
    const paired = { ...tools, ...tg.env_for_database(app.db), HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}` };
    const start_agent = async () => {
      const process = app.launch({ ...tools, ...model.env }, undefined, "agent");
      await wait_for_for_tests(() => process.stdout.includes("agent_ready"), 8000);
      return process;
    };
    const stop = async (process: Awaited<ReturnType<typeof app.start>>) => {
      assert.equal(process.child.kill("SIGTERM"), true);
      assert.equal((await process.finished).status, 0);
    };
    let core = await app.start(paired);
    let agent = await start_agent();
    using db = new DatabaseSync(app.db, { readOnly: true, timeout: 2000 });
    const inbound = db.prepare(`SELECT e.id event_ref,e.seq,c.session_id,e.payload_json,o.status FROM inbox_events e
      JOIN conversation_scopes c ON c.id=e.scope_id LEFT JOIN outbox_messages o ON o.id=e.processing_json->>'message_ref'
      WHERE e.source=? AND e.source_event_id=?`);
    const sent = (source: string, key: string) => wait_for_for_tests(() => inbound.get(source, key)?.status === "sent", 8000);
    const http_count = db.prepare("SELECT count(*) n FROM inbox_events WHERE source='http'");
    const count_http = () => z.int().parse(http_count.get()?.n);
    let model_index = 0;
    async function next_model(ref: string) {
      const call = await model.next(model_index++);
      const value = snapshot.parse(JSON.parse(z.string().parse(call.body.messages[0]?.content)));
      const active = value.inputs.find(input => input.active);
      assert.ok(active);
      assert.equal(active.input_ref, ref);
      return { ...call, context: value.context, active };
    }
    async function start_forum_turn(update: ReturnType<typeof telegram_message_for_tests>) {
      const key = String(update.update_id);
      tg.updates.push(update);
      await wait_for_for_tests(() => !!inbound.get("telegram:781", key), 8000);
      const row = z.object({ event_ref: id, session_id: id, seq: z.int() }).parse(inbound.get("telegram:781", key));
      return { ...row, call: await next_model(row.event_ref), delivered: () => sent("telegram:781", key) };
    }
    const opening = await start_forum_turn(telegram_message_for_tests(601, "paired-forum-original", { thread: topic_id }));
    const session_ref = opening.session_id;
    const scope = `session:${session_ref}`;
    const post = (key: string, body: object, target = scope) => app.api(`/v1/messages?scope=${target}`, { method: "POST", id: key, body });
    const read_history = async () => history.parse(await read_json_for_tests(await app.api(`/v1/sessions/${session_ref}/messages?limit=20`), 200));
    const read_result = async (key: string) => result.parse(await read_json_for_tests(await app.api(`/v1/results/${key}?scope=${scope}`), 200));
    const parent = { event_ref: opening.event_ref, part: "reply" };
    const combined = { text, discussion, chart_context: viewport, reply_to: parent };
    const not_found = { schema_version: 1, error: { code: "NOT_FOUND" } };
    const undelivered = [];
    for (const part of ["question", "reply"]) {
      const response = await post(`pending-${part}`, { ...combined, reply_to: { ...parent, part } });
      undelivered.push({ status: response.status, body: await response.json() as unknown });
    }
    opening.call.send([{ type: "text", text: "paired-forum-original-answer" }], "end_turn");
    await opening.delivered();
    const foreign = await start_forum_turn(telegram_message_for_tests(602, "other-speaker", { thread: topic_id, user: 43 }));
    foreign.call.send([{ type: "text", text: "other-speaker-answer" }], "end_turn");
    await foreign.delivered();
    const sibling = await start_forum_turn(telegram_message_for_tests(603, "other-topic", { thread: topic_id + 1 }));
    sibling.call.send([{ type: "text", text: "other-topic-answer" }], "end_turn");
    await sibling.delivered();

    const source = receipt.parse(await read_json_for_tests(await post("drawing-source", { text: "private-drawing-source", chart_context: viewport }), 201));
    (await next_model(source.event_ref)).send([tool("source-chart", "get_chart_context", {})]);
    const chart_call = await next_model(source.event_ref);
    const chart_ref = id.parse(db.prepare("SELECT id FROM tool_calls WHERE input_id=? AND tool_name='get_chart_context' AND status='succeeded'").get(source.event_ref)?.id);
    chart_call.send([tool("source-drawing", "draw_chart", { context_ref: chart_ref, drawings: [original_drawing] })]);
    (await next_model(source.event_ref)).send([{ type: "text", text: "private-drawing-source-answer" }], "end_turn");
    await sent("http", "drawing-source");
    const drawing = (await read_result("drawing-source")).chart_drawings?.[0];
    assert.ok(drawing);
    assert.partialDeepStrictEqual(drawing, { ...original_drawing, revision: 1 });
    const adjustment = { annotation_index: 0, drawing_ref: drawing.drawing_ref, revision: drawing.revision };
    const adjusted = { ...discussion, adjustments: [adjustment] };
    const watch_layer = { message_ref: randomUUID(), drawing_refs: [drawing.drawing_ref] };
    const matrix = [
      { key: "question", body: { ...combined, reply_to: { ...parent, part: "question" } } },
      { key: "reply", body: combined },
      { key: "adjust-question", body: { ...combined, discussion: adjusted, reply_to: { ...parent, part: "question" } } },
      { key: "adjust-reply", body: { ...combined, discussion: adjusted, watch_layer } },
    ];
    await stop(agent);
    const count_before = count_http();
    const submissions = [];
    for (const { key, body } of matrix) {
      const response = await post(key, body);
      submissions.push({ key, status: response.status, body: await response.json() as unknown });
    }
    assert.deepEqual(submissions.map(({ status }) => status), [201, 201, 201, 201], JSON.stringify(submissions));
    assert.deepEqual(undelivered, ["question", "reply"].map(() => ({ status: 404, body: not_found })));
    assert.equal(count_before, 1);
    const accepted = submissions.map(submission => receipt.parse(submission.body));
    assert.equal(new Set(accepted.map(item => item.event_ref)).size, matrix.length);
    assert.deepEqual(accepted.map(item => item.seq), matrix.map((_, index) => source.seq + index + 1));
    assert.equal(count_http(), count_before + matrix.length);
    for (const [index, { key, body }] of matrix.entries()) {
      const stored = JSON.parse(z.string().parse(inbound.get("http", key)?.payload_json));
      assert.deepEqual(stored, { text: stored.text, dialogue_parent: body.reply_to, chart_context: viewport,
        ...(key === "adjust-reply" && { watch_layer }) });
      assert.deepEqual(restore_user_message(stored.text), { text, discussion: body.discussion });
      assert.deepEqual(receipt.parse(await read_json_for_tests(await post(key, body), 201)), accepted[index]);
    }
    await read_json_for_tests(await post("adjust-reply", { ...matrix[3]!.body, reply_to: { ...parent, part: "question" } }), 409);
    await read_json_for_tests(await post("adjust-reply", { ...matrix[3]!.body, discussion }), 409);
    for (const ref of [source.event_ref, sibling.event_ref, foreign.event_ref]) {
      assert.deepEqual(await read_json_for_tests(await post("invalid-parent", { ...combined, discussion: adjusted,
        reply_to: { ...parent, event_ref: ref } }), 404), not_found);
    }
    for (const body of [{ ...combined, audience: "telegram" }, { ...combined, discussion_only: true },
      { ...combined, attachment: { name: "notes.txt", body: "sample" } }, { text, discussion, reply_to: parent, watch_layer },
      { ...combined, chart_context: { ...viewport, instrument: "BTC" } },
      { ...combined, discussion: { ...discussion, adjustments: [{ ...adjustment, annotation_index: 1 }] } }]) {
      assert.deepEqual(await read_json_for_tests(await post("invalid-combination", body), 400),
        { schema_version: 1, error: { code: "INVALID_MESSAGE" } });
    }
    assert.deepEqual(await read_json_for_tests(await post("general", combined, "general"), 400),
      { schema_version: 1, error: { code: "INVALID_SCOPE" } });
    assert.equal(count_http(), count_before + matrix.length);

    await stop(core);
    core = await app.start(paired);
    agent = await start_agent();
    for (const [index, { key, body }] of matrix.entries()) {
      const call = await next_model(accepted[index]!.event_ref);
      assert.deepEqual(call.active.reply_to, body.reply_to);
      assert.deepEqual(restore_user_message(call.active.text), { text, discussion: body.discussion });
      assert.deepEqual(call.active.chart_context, viewport);
      assert.deepEqual(call.context.paired_history, [{ event_ref: opening.event_ref, seq: opening.seq, origin: "telegram", audience: "forum",
        question: "paired-forum-original", reply: "paired-forum-original-answer" }]);
      assert.equal(call.context.reported_watch_layer, undefined);
      assert.deepEqual(call.context.verified_adjustments, index < 2 ? undefined : [{ annotation_index: 0, original_author: "agent",
        original: drawing, adjusted_author: "user", adjusted: annotation, price_delta: { price: "-20" } }]);
      assert.ok(call.body.tools.some(tool => tool.name === "get_chart_context"));
      assert.ok(!call.body.tools.some(tool => ["create_proposal", "replace_proposal_items", "decide_proposal", "submit_approved_item"].includes(tool.name)));
      call.send([{ type: "text", text: answer }], "end_turn");
      await sent("http", key);
      assert.equal((await read_result(key)).text, answer);
    }
    for (const [key, unverified] of [["parent-as-drawing", { ...adjustment, drawing_ref: opening.event_ref }],
      ["wrong-revision", { ...adjustment, revision: drawing.revision + 1 }]] as const) {
      const claim = { ...discussion, adjustments: [unverified] };
      const body = { text: key, discussion: claim, reply_to: parent };
      const { event_ref } = receipt.parse(await read_json_for_tests(await post(key, body), 201));
      const call = await next_model(event_ref);
      assert.deepEqual(call.active.reply_to, parent);
      assert.deepEqual(restore_user_message(call.active.text), { text: key, discussion: claim });
      assert.deepEqual(call.context.verified_adjustments, []);
      call.send([{ type: "text", text: answer }], "end_turn");
      await sent("http", key);
    }
    assert.equal(tg.messages.size, 3);
    const forum = await start_forum_turn(telegram_message_for_tests(604, "forum-continues", { thread: topic_id }));
    const private_content = /private-combined|private-drawing|private-original|3450\.5|3470\.5|parent-as-drawing|wrong-revision/;
    assert.doesNotMatch(JSON.stringify(forum.call.body), private_content);
    forum.call.send([{ type: "text", text: "forum-continues-answer" }], "end_turn");
    await forum.delivered();
    assert.equal(tg.messages.size, 4);
    assert.doesNotMatch(JSON.stringify([...tg.messages.values()]), private_content);
    const saved = await read_history();
    for (const [index, { body }] of matrix.entries()) {
      assert.partialDeepStrictEqual(saved.messages.filter(row => row.event_ref === accepted[index]!.event_ref), [{
        text, reply_to: body.reply_to, discussion: body.discussion, chart_context: viewport, result: { state: "reply", text: answer },
      }]);
    }
    await stop(core);
    core = await app.start(paired);
    assert.deepEqual(await read_history(), saved);
    assert.deepEqual(receipt.parse(await read_json_for_tests(await post("adjust-reply", matrix[3]!.body), 201)), accepted[3]);
    assert.equal(count_http(), count_before + matrix.length + 2);
    await stop(core);
    await app.start({ ...paired, TELEGRAM_ALLOWED_USER_IDS: "43" });
    assert.deepEqual(await read_json_for_tests(await post("revoked", matrix[3]!.body), 404), not_found);
    assert.deepEqual(await read_json_for_tests(await post("adjust-reply", matrix[3]!.body), 404), not_found);
    const revoked = await read_history();
    assert.equal(revoked.messages.some(row => row.event_ref === opening.event_ref), false);
    for (const [index, { key, body }] of matrix.entries()) {
      const row = revoked.messages.find(item => item.event_ref === accepted[index]!.event_ref);
      assert.partialDeepStrictEqual(row, { text, discussion: body.discussion, chart_context: viewport });
      assert.equal(row?.reply_to, undefined);
      assert.doesNotMatch(JSON.stringify([row?.result, await read_result(key)]), /paired-forum-original|private-combined-answer/);
    }
    assert.equal(count_http(), count_before + matrix.length + 2);
    assert.equal(model.requests.length, model_index);
    const fresh = receipt.parse(await read_json_for_tests(await post("fresh", { text: "private-after-revoke" }), 201));
    const current = await next_model(fresh.event_ref);
    assert.equal(current.context.paired_history, undefined);
    assert.doesNotMatch(JSON.stringify(current.body), /paired-forum-original|private-combined-answer|private-original-drawing|3470\.5/);
    current.send([{ type: "text", text: "private-after-revoke-answer" }], "end_turn");
    await sent("http", "fresh");
    assert.equal(tg.messages.size, 4);
    assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  });

test("a received private discussion fails intact when its Topic quote is revoked before processing",
  { timeout: 60_000 }, async t => {
    const app = await create_core_fixture_for_tests(t);
    const tg = await create_telegram_fixture_for_tests(t);
    const model = await start_model_for_tests(t);
    const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
    const unpaired = { ...tools, ...tg.env_for_database(app.db) };
    const paired = { ...unpaired, HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}` };
    const start_agent = async () => {
      const process = app.launch({ ...tools, ...model.env }, undefined, "agent");
      await wait_for_for_tests(() => process.stdout.includes("agent_ready"), 8000);
      return process;
    };
    const stop = async (process: Awaited<ReturnType<typeof app.start>>) => {
      assert.equal(process.child.kill("SIGTERM"), true);
      assert.equal((await process.finished).status, 0);
    };
    let core = await app.start(paired);
    let agent = await start_agent();
    using db = new DatabaseSync(app.db, { readOnly: true, timeout: 2000 });
    const inbound = db.prepare(`SELECT e.id event_ref,c.session_id,e.payload_json,o.status FROM inbox_events e
      JOIN conversation_scopes c ON c.id=e.scope_id LEFT JOIN outbox_messages o ON o.id=e.processing_json->>'message_ref'
      WHERE e.source=? AND e.source_event_id=?`);
    const sent = (source: string, key: string) => wait_for_for_tests(() => inbound.get(source, key)?.status === "sent", 8000);
    const parse_snapshot = (call: Awaited<ReturnType<typeof model.next>>) =>
      snapshot.parse(JSON.parse(z.string().parse(call.body.messages[0]?.content)));

    tg.updates.push(telegram_message_for_tests(611, "revocation-parent-question", { thread: topic_id }));
    (await model.next(0)).send([{ type: "text", text: "revocation-parent-answer" }], "end_turn");
    await sent("telegram:781", "611");
    const opening = z.object({ event_ref: id, session_id: id }).parse(inbound.get("telegram:781", "611"));
    const scope = `session:${opening.session_id}`;
    const key = "revoked-after-receipt";
    const parent = { event_ref: opening.event_ref, part: "reply" };
    const combined = { text, discussion, chart_context: viewport, reply_to: parent };
    const post = (key: string, body: object) => app.api(`/v1/messages?scope=${scope}`, { method: "POST", id: key, body });
    const read_turn = async (ref: string) => {
      const response = await app.api(`/v1/sessions/${opening.session_id}/messages?limit=20`);
      const page = history.parse(await read_json_for_tests(response, 200));
      return page.messages.find(row => row.event_ref === ref);
    };
    const read_progress = async () =>
      read_json_for_tests(await app.api(`/v1/results/${key}?scope=${scope}&progress=1`), 200);
    const read_receipt = async () =>
      receipt.parse(await read_json_for_tests(await app.api(`/v1/receipts/${key}?scope=${scope}`), 200));
    await stop(agent);
    const accepted = receipt.parse(await read_json_for_tests(await post(key, combined), 201));
    const payload = inbound.get("http", key)?.payload_json;
    assert.partialDeepStrictEqual(await read_progress(), { event_ref: accepted.event_ref, state: "pending", progress: { stage: "received" } });
    assert.partialDeepStrictEqual(await read_turn(accepted.event_ref), { text, discussion, reply_to: parent });

    await stop(core);
    core = await app.start(unpaired);
    assert.deepEqual(await read_receipt(), accepted);
    await read_json_for_tests(await post(key, combined), 404);
    const follower = receipt.parse(await read_json_for_tests(await post("unrelated-after-revoke", { text: "unrelated-question" }), 201));
    agent = await start_agent();
    let next = await model.next(1);
    const revoked_model_inputs = [];
    // Let the old behavior finish so the failure records both the partial delivery and its HTTP result.
    if (parse_snapshot(next).inputs.find(input => input.active)?.input_ref === accepted.event_ref) {
      revoked_model_inputs.push(parse_snapshot(next));
      next.send([{ type: "text", text: "reply-without-reading-the-quote" }], "end_turn");
      next = await model.next(2);
    }
    const follower_snapshot = parse_snapshot(next);
    assert.equal(follower_snapshot.inputs.find(input => input.active)?.input_ref, follower.event_ref);
    next.send([{ type: "text", text: "unrelated-answer" }], "end_turn");
    await sent("http", "unrelated-after-revoke");
    const revoked = await read_progress();
    const failure = { event_ref: accepted.event_ref, state: "failed", notice: "无法核验引用的原话，本条讨论未完成。" };
    assert.partialDeepStrictEqual(revoked, { ...failure, progress: { stage: "failed", tools: [] } },
      JSON.stringify({ revoked, revoked_model_inputs }));
    assert.partialDeepStrictEqual(await read_json_for_tests(await app.api(`/v1/results/${key}?scope=${scope}`), 200), failure);
    assert.deepEqual(revoked_model_inputs, []);
    assert.doesNotMatch(JSON.stringify(follower_snapshot), /private-combined-question|revocation-parent-answer|3450\.5/);
    assert.deepEqual(await read_receipt(), accepted);
    assert.equal(inbound.get("http", key)?.payload_json, payload);
    const revoked_turn = await read_turn(accepted.event_ref);
    assert.partialDeepStrictEqual(revoked_turn, { text, discussion, chart_context: viewport, result: { state: "failed" } });
    assert.equal(revoked_turn?.reply_to, undefined);

    await stop(agent);
    await stop(core);
    core = await app.start(paired);
    assert.deepEqual(receipt.parse(await read_json_for_tests(await post(key, combined), 201)), accepted);
    assert.deepEqual(await read_receipt(), accepted);
    assert.deepEqual(await read_progress(), revoked);
    assert.partialDeepStrictEqual(await read_turn(accepted.event_ref), { text, discussion, chart_context: viewport,
      reply_to: parent, result: { state: "failed" } });
    const fresh = receipt.parse(await read_json_for_tests(await post("new-after-restore", combined), 201));
    await start_agent();
    const restored = await model.next(2);
    const restored_snapshot = parse_snapshot(restored);
    const active = restored_snapshot.inputs.find(input => input.active);
    assert.ok(active);
    assert.partialDeepStrictEqual(active, { input_ref: fresh.event_ref, reply_to: parent, chart_context: viewport });
    assert.deepEqual(restore_user_message(active.text), { text, discussion });
    assert.partialDeepStrictEqual(restored_snapshot.context, { paired_history: [{ event_ref: opening.event_ref,
      question: "revocation-parent-question", reply: "revocation-parent-answer" }] });
    restored.send([{ type: "text", text: "new-after-restore-answer" }], "end_turn");
    await sent("http", "new-after-restore");
    assert.deepEqual(await read_progress(), revoked);
    assert.equal(inbound.get("http", key)?.payload_json, payload);
    assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source='http'").get()?.n, 3);
    assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${accepted.event_ref}`)?.n, 0);
    assert.equal(model.requests.length, 3);
    assert.equal(tg.messages.size, 1);
  });
