import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { restore_user_message } from "../../src/adapters/http/protocol.js";
import { get_active_envelope, personal_turns } from "../../src/contracts/personal.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const id = z.uuid();
const receipt = z.looseObject({ event_ref: id, scope_ref: id, seq: z.int().positive() });
const result = z.looseObject({ state: z.string(), text: z.string().optional(), chart_drawings: z.array(z.unknown()).optional() });
const message = receipt.omit({ scope_ref: true }).extend({ text: z.string(), result });
const page = z.object({ session_ref: id, binding_epoch: id.optional(), next_before: z.int().nullable(), messages: z.array(message) });
const session = z.object({ session_ref: id });
const navigation = z.object({ personal: session, sessions: z.array(session) });
const envelope = z.looseObject({ input_ref: id, text: z.string(), reply_to: z.unknown().optional() });
const snapshot = z.object({ inputs: z.array(envelope.extend({ active: z.boolean() })), context: z.looseObject({}) });
const progress = result.extend({ event_ref: id, progress: z.looseObject({ stage: z.string(), tools: z.array(z.unknown()) }) });
const as_of_ms = 1_770_003_600_000;
const mark = { kind: "horizontal_line", start_ms: as_of_ms - 1_800_000, price: "3450.5" };
const viewport = { instrument: "ETH", interval: "1h", as_of_ms, visible_from_ms: as_of_ms - 3_600_000, visible_to_ms: as_of_ms };
const discussion = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual",
  instrument: viewport.instrument, interval: viewport.interval, as_of_ms, annotations: [mark] };
const drawing = { label: "private-drawing", annotation: { ...mark, price: "3470.5" } };

async function read_json_for_tests(response: Response, status: number) {
  const body: unknown = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

function assert_history_for_tests(rows: z.infer<typeof message>[], refs: string[]) {
  assert.deepEqual(rows.map(row => row.event_ref), refs, "history must retain each admitted event once in order");
  assert.deepEqual(rows.map(row => row.seq), [...new Set(rows.map(row => row.seq))].sort((a, b) => a - b));
}

function assert_no_private_forum_text_for_tests(value: unknown) {
  assert.doesNotMatch(JSON.stringify(value), /private-follow-up|private-dependent-answer|private-chart-question|private-chart-answer|private-drawing|3450\.5|3470\.5|shared-private-answer|wrong-speaker|other-topic|fake-parent-body/);
}

function assert_revoked_for_tests(value: unknown) {
  assert.doesNotMatch(JSON.stringify(value), /forum-original|private-dependent-answer|private-chart-answer|private-drawing|3470\.5|"reply_to"/);
}

function assert_reply_target_for_tests(actual: unknown, expected: { event_ref: string; part: string }) {
  assert.deepEqual(actual, expected, "a reply must resolve to the original event and part");
}

function assert_progress_for_tests(value: z.infer<typeof progress>, ref: string, stage: string, state: string) {
  assert.partialDeepStrictEqual(value, { event_ref: ref, state, progress: { stage } });
}

function assert_chart_for_tests(value: z.infer<typeof message>) {
  assert.partialDeepStrictEqual(value, { text: "private-chart-question", discussion, chart_context: viewport });
}

for (const general of [true, false]) {
  test(`continuity pairs ${general ? "General with Personal" : "a Topic with its TradingSession"} across history, progress and restart`,
    { timeout: 45_000 }, async t => {
      const app = await create_core_fixture_for_tests(t);
      const tg = await create_telegram_fixture_for_tests(t);
      const model = await start_model_for_tests(t);
      const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
      const local = { ...tools, ...tg.env_for_database(app.db) };
      const paired = { ...local, HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}` };
      let core = await app.start(paired);
      const start_agent = async () => {
        const process = app.launch({ ...tools, ...model.env }, undefined, "agent");
        await wait_for_for_tests(() => process.stdout.includes("agent_ready"), 8000);
        return process;
      };
      const stop = async (process: typeof core) => {
        assert.equal(process.child.kill("SIGTERM"), true);
        assert.equal((await process.finished).status, 0);
      };
      let agent = await start_agent();
      using db = new DatabaseSync(app.db, { readOnly: true, timeout: 2000 });
      const inbound = db.prepare(`SELECT e.id event_ref,e.scope_id scope_ref,e.seq,c.session_id,
        o.status,o.result_remote_message_id remote FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
        LEFT JOIN outbox_messages o ON o.id=e.processing_json->>'message_ref' AND o.scope_id=e.scope_id
        WHERE e.source=? AND e.source_event_id=?`);
      const input = (source: string, key: string) => receipt.extend({ session_id: id.nullable(), remote: z.string().nullable() })
        .parse(inbound.get(source, key));
      const sent = (source: string, key: string) => wait_for_for_tests(() => inbound.get(source, key)?.status === "sent", 8000);
      const model_calls = db.prepare(`SELECT m.request_json FROM model_calls m JOIN checkpoints c ON c.id=m.input_checkpoint_id
        WHERE c.state_json->>'$.active_input_ref'=? ORDER BY c.sequence`);
      let index = 0;
      async function request_for_event(ref: string, step = 0) {
        const call = await model.next(index++).catch(error => {
          const run = db.prepare(`SELECT r.status,r.error_json FROM agent_runs r JOIN inbox_events e ON r.id=e.run_id WHERE e.id=?`).get(ref);
          const tools = db.prepare(`SELECT tool_name,status,error_json FROM tool_calls WHERE input_id=? ORDER BY rowid`).all(ref);
          t.diagnostic(JSON.stringify({ event_ref: ref, step, run, tools }));
          throw error;
        });
        const raw = JSON.stringify(call.body);
        const stored = JSON.parse(z.string().parse(model_calls.all(ref)[step]?.request_json));
        assert.deepEqual(call.body.messages.map(m => m.content), stored.messages.map((m: { content: unknown }) => m.content));
        const session = general ? undefined : snapshot.parse(JSON.parse(z.string().parse(call.body.messages[0]?.content)));
        const active = envelope.parse(session ? session.inputs.find(input => input.active) : get_active_envelope(JSON.stringify(stored)));
        assert.equal(active.input_ref, ref);
        const context = general ? active.personal_history : session?.context.paired_history;
        return { ...call, active, paired: context === undefined ? undefined : personal_turns.parse(context), raw };
      }
      const route = general ? {} : { thread: topic_id };
      const source = "telegram:781";
      async function telegram_turn(update: ReturnType<typeof telegram_message_for_tests>, answer: string) {
        const key = String(update.update_id);
        tg.updates.push(update);
        await wait_for_for_tests(() => !!inbound.get(source, key));
        const record = input(source, key);
        const call = await request_for_event(record.event_ref);
        call.send([{ type: "text", text: answer }], "end_turn");
        await sent(source, key);
        return { ...call, record: input(source, key) };
      }
      const original = telegram_message_for_tests(601, "forum-original", route);
      const first = await telegram_turn(original, "forum-original-answer");
      assert.equal(first.active.text, "forum-original");
      const foreign = await telegram_turn(telegram_message_for_tests(602, "wrong-speaker", { ...route, user: 43 }), "wrong-speaker-answer");
      const sibling = general ? undefined : await telegram_turn(telegram_message_for_tests(603, "other-topic", { thread: topic_id + 1 }), "other-topic-answer");
      const session_ref = first.record.session_id ?? first.record.scope_ref;
      const read_navigation = async () => navigation.parse(await read_json_for_tests(await app.api("/v1/sessions?navigation=1"), 200));
      const initial_navigation = await read_navigation();
      if (general) {
        assert.equal(initial_navigation.personal.session_ref, session_ref);
        assert.deepEqual(initial_navigation.sessions, []);
      } else {
        assert.notEqual(sibling?.record.session_id, session_ref);
        assert.deepEqual(new Set(initial_navigation.sessions.map(item => item.session_ref)), new Set([session_ref, sibling?.record.session_id]));
      }
      const scope = general ? `personal:${session_ref}` : `session:${session_ref}`;
      const path = general ? `/v1/personal/messages?conversation=${session_ref}&` : `/v1/sessions/${session_ref}/messages?`;
      const history = async (limit = 20, before?: number) => page.parse(await read_json_for_tests(await app.api(
        `${path}limit=${limit}${before === undefined ? "" : `&before=${before}`}`), 200));
      const post = (key: string, body: object, target = scope) => app.api(`/v1/messages?scope=${target}`, { method: "POST", id: key, body });
      const result_path = `/v1/results/follow?scope=${scope}`;
      const read_progress = async () => progress.parse(await read_json_for_tests(await app.api(`${result_path}&progress=1`), 200));
      const parent = { event_ref: first.record.event_ref, part: "reply" };
      const follow = { text: "private-follow-up", reply_to: parent, ...(!general && { chart_context: viewport }) };
      for (const ref of [foreign.record.event_ref, ...(sibling ? [sibling.record.event_ref] : [])]) {
        assert.deepEqual(await read_json_for_tests(await post("wrong-parent", { ...follow, reply_to: { ...parent, event_ref: ref } }), 404),
          { schema_version: 1, error: { code: "NOT_FOUND" } });
      }
      if (sibling) {
        assert.equal((await post("wrong-scope", follow, `session:${sibling.record.session_id}`)).status, 404);
      }
      await stop(agent);
      const accepted = receipt.parse(await read_json_for_tests(await post("follow", follow), 201));
      const received = await read_progress();
      assert_progress_for_tests(received, accepted.event_ref, "received", "pending");
      assert.deepEqual(received.progress.tools, []);
      assert.equal((await app.api(`${result_path}&progress=1`, { authorized: false })).status, 401);
      assert.equal((await app.api(`/v1/results/tg-${first.record.event_ref}?scope=${scope}&progress=1`)).status, 404);
      agent = await start_agent();
      let private_call = await request_for_event(accepted.event_ref);
      const expected_original = { event_ref: first.record.event_ref, seq: first.record.seq, question: "forum-original",
        reply: "forum-original-answer", origin: "telegram", audience: "forum" };
      assert.deepEqual(private_call.paired, [expected_original]);
      assert_reply_target_for_tests(private_call.active.reply_to, parent);
      assert.equal(private_call.active.text, follow.text);
      assert.doesNotMatch(private_call.raw, /wrong-speaker|other-topic/);
      const processing = await read_progress();
      assert_progress_for_tests(processing, accepted.event_ref, "processing", "pending");
      assert.deepEqual(processing.progress.tools, []);
      assert.deepEqual(await read_progress(), processing);
      if (!general) {
        private_call.send([tool("read-chart", "get_chart_context", {})]);
        private_call = await request_for_event(accepted.event_ref, 1);
        const call = db.prepare("SELECT id,result_json FROM tool_calls WHERE input_id=? AND tool_name='get_chart_context' AND status='succeeded'").get(accepted.event_ref);
        assert.deepEqual(JSON.parse(z.string().parse(call?.result_json)).chart_context, viewport);
        private_call.send([tool("draw-private", "draw_chart", { context_ref: id.parse(call?.id), drawings: [drawing] })]);
        private_call = await request_for_event(accepted.event_ref, 2);
      }
      const dependent_answer = "private-dependent-answer: forum-original";
      private_call.send([{ type: "text", text: dependent_answer }], "end_turn");
      await sent("http", "follow");
      const completed = await read_progress();
      assert_progress_for_tests(completed, accepted.event_ref, "completed", "reply");
      assert.equal(completed.text, dependent_answer);
      if (!general) {
        assert.equal(completed.chart_drawings?.length, 1);
        assert.partialDeepStrictEqual(completed.chart_drawings, [{ ...drawing, instrument: viewport.instrument, interval: viewport.interval, as_of_ms, revision: 1 }]);
        const calls = db.prepare("SELECT id tool_call_ref,tool_name,status FROM tool_calls WHERE input_id=? AND tool_name IN ('get_chart_context','draw_chart') ORDER BY rowid")
          .all(accepted.event_ref);
        assert.deepEqual(calls.map(call => [call.tool_name, call.status]), [["get_chart_context", "succeeded"], ["draw_chart", "succeeded"]]);
        assert.partialDeepStrictEqual(completed.progress.tools, calls);
      }
      const expected_refs = [first.record.event_ref, accepted.event_ref];
      if (!general) {
        const chart = { text: "private-chart-question", discussion, chart_context: viewport };
        const attached = receipt.parse(await read_json_for_tests(await post("chart", chart), 201));
        const call = await request_for_event(attached.event_ref);
        assert.deepEqual(restore_user_message(call.active.text), { text: chart.text, discussion });
        call.send([{ type: "text", text: "private-chart-answer" }], "end_turn");
        await sent("http", "chart");
        expected_refs.push(attached.event_ref);
      }
      const shared_body = { text: "shared-question", audience: "telegram" };
      const shared = receipt.parse(await read_json_for_tests(await post("shared", shared_body), 201));
      (await request_for_event(shared.event_ref)).send([{ type: "text", text: "shared-private-answer" }], "end_turn");
      await sent("http", "shared");
      const back = telegram_message_for_tests(604, "forum-continue", route);
      back.message.message_id = 6604;
      const quoted = { ...back, message: { ...back.message, reply_to_message: { ...original.message,
        from: { id: 781, is_bot: true }, message_id: Number(first.record.remote), text: "fake-parent-body" } } };
      const last = await telegram_turn(quoted, "forum-continues: shared-question");
      assert_reply_target_for_tests(last.active.reply_to, parent);
      assert.deepEqual(last.paired, [{ event_ref: shared.event_ref, seq: shared.seq, question: shared_body.text,
        reply: null, origin: "desktop", audience: "forum" }]);
      assert.match(last.raw, /forum-original-answer/);
      assert_no_private_forum_text_for_tests(last.raw);
      const delivery = tg.messages.get(Number(last.record.remote));
      const final_send = () => tg.calls.filter(call => call.method === "sendMessage" && call.args.text === delivery?.text);
      const deliveries = db.prepare(`SELECT id,status,attempts,result_remote_message_id FROM outbox_messages WHERE dedupe_key=?`);
      const reply_key = `telegram:reply:${last.record.event_ref}`;
      const sent_rows = deliveries.all(reply_key);
      t.diagnostic(JSON.stringify({ source, update_id: quoted.update_id, message_id: quoted.message.message_id,
        ancestor_message_id: quoted.message.reply_to_message.message_id, final_send: final_send(), sent_rows }));
      assert.deepEqual(delivery, { chat_id: String(chat_id), text: "forum-continues: shared-question",
        ...(!general && { message_thread_id: topic_id }),
        reply_parameters: { message_id: quoted.message.message_id, allow_sending_without_reply: true } });
      assert.notEqual(quoted.message.message_id, quoted.message.reply_to_message.message_id);
      assert.deepEqual(final_send(), [{ method: "sendMessage", args: delivery }]);
      assert.equal(sent_rows.length, 1);
      assert.partialDeepStrictEqual(sent_rows[0], { status: "sent", attempts: 1, result_remote_message_id: last.record.remote });
      expected_refs.push(shared.event_ref, last.record.event_ref);
      const before_restart = await history();
      assert_history_for_tests(before_restart.messages, expected_refs);
      assert.partialDeepStrictEqual(before_restart.messages[1], { text: follow.text, reply_to: parent, result: { text: dependent_answer } });
      assert.partialDeepStrictEqual(before_restart.messages.at(-2), { event_ref: shared.event_ref, audience: "forum" });
      const forum_turn = before_restart.messages.at(-1)!;
      assert.partialDeepStrictEqual(forum_turn, { text: back.message.text, origin: "telegram" });
      assert_reply_target_for_tests(forum_turn.reply_to, parent);
      if (!general) {
        assert.deepEqual(before_restart.messages[1]?.result.chart_drawings, completed.chart_drawings);
        assert_chart_for_tests(before_restart.messages[2]!);
      }
      t.diagnostic(JSON.stringify({ scope, navigation: initial_navigation, received, processing, completed, original: expected_original,
        active: private_call.active, forum: { active: last.active, shared: last.paired, delivery }, before_restart }));
      await stop(agent);
      await stop(core);
      await assert.rejects(app.api(path + "limit=20"));
      const prior_polls = tg.calls.length;
      tg.updates.push(original, quoted);
      core = await app.start(paired);
      agent = await start_agent();
      await wait_for_for_tests(() => tg.calls.slice(prior_polls).some(call => call.method === "getUpdates" && call.args.offset === 605));
      const tail = await history(2);
      const head = await history(20, z.int().parse(tail.next_before));
      assert.equal(head.next_before, null);
      assert.ok(head.binding_epoch && head.binding_epoch === tail.binding_epoch && head.binding_epoch !== before_restart.binding_epoch);
      const reconnected = [...head.messages, ...tail.messages];
      assert_history_for_tests(reconnected, expected_refs);
      assert.deepEqual(reconnected, before_restart.messages);
      assert.deepEqual(await read_progress(), completed);
      assert.equal(receipt.parse(await read_json_for_tests(await post("follow", follow), 201)).event_ref, accepted.event_ref);
      assert.equal(model.requests.length, index);
      assert.equal(tg.messages.size, sibling ? 4 : 3);
      assert.deepEqual(final_send(), [{ method: "sendMessage", args: delivery }]);
      assert.deepEqual(deliveries.all(reply_key), sent_rows);
      t.diagnostic(JSON.stringify({ source, update_id: quoted.update_id, restart_send_count: final_send().length,
        restart_outbox_rows: deliveries.all(reply_key) }));
      await stop(core);
      const prior_revocation_polls = tg.calls.length;
      const revoked_update = telegram_message_for_tests(605, "revoked-sender-old-reference", route);
      const revoked_quote = { ...revoked_update, message: { ...revoked_update.message, reply_to_message: quoted.message.reply_to_message } };
      tg.updates.push(revoked_quote);
      await app.start({ ...paired, TELEGRAM_ALLOWED_USER_IDS: "43" });
      await wait_for_for_tests(() => tg.calls.slice(prior_revocation_polls).some(call => call.method === "getUpdates" && call.args.offset === 606));
      assert.equal(inbound.get(source, "605"), undefined);
      assert.deepEqual(tg.calls.slice(prior_revocation_polls).filter(call => call.method === "sendMessage"), []);
      t.diagnostic(JSON.stringify({ source, update_id: revoked_quote.update_id, allowed_user: 43, admitted: false, sends: 0 }));
      assert.equal(model.requests.length, index);
      assert.equal((await post("after-revoke-parent", follow)).status, 404);
      assert.equal((await post("after-revoke-share", shared_body)).status, 403);
      const revoked = await history();
      assert.deepEqual(await read_navigation(), { personal: initial_navigation.personal, sessions: general ? [] : [{ session_ref }] });
      assert.equal(revoked.binding_epoch, undefined);
      assert_history_for_tests(revoked.messages, expected_refs.slice(1, -1));
      const revoked_result = await read_progress();
      assert.equal(revoked_result.event_ref, accepted.event_ref);
      assert_revoked_for_tests([revoked, revoked_result, await read_json_for_tests(await app.api(result_path), 200)]);
      if (!general) assert_chart_for_tests(revoked.messages[1]!);
      assert.equal((await app.api(`/v1/receipts/after-revoke-parent?scope=${scope}`)).status, 404);
      const fresh = receipt.parse(await read_json_for_tests(await post("fresh", { text: "private-after-revoke" }), 201));
      const current = await request_for_event(fresh.event_ref);
      assert_revoked_for_tests(current.raw);
      current.send([{ type: "text", text: "private-after-revoke-answer" }], "end_turn");
      await sent("http", "fresh");
      assert_history_for_tests((await history()).messages, [...expected_refs.slice(1, -1), fresh.event_ref]);
      assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
      assert.equal(tg.messages.size, sibling ? 4 : 3);
      t.diagnostic(JSON.stringify({ reconnected, revoked, revoked_result, fresh: current.active }));
      await t.test("the continuity assertions reject corrupt copies of the observed outputs", () => {
        assert.throws(() => assert_history_for_tests([...reconnected, forum_turn], expected_refs), assert.AssertionError);
        assert.throws(() => assert_history_for_tests(reconnected.slice(1), expected_refs), assert.AssertionError);
        assert.throws(() => assert_reply_target_for_tests({ ...parent, event_ref: foreign.record.event_ref }, parent), assert.AssertionError);
        assert.throws(() => assert_reply_target_for_tests({ ...parent, part: "question" }, parent), assert.AssertionError);
        assert.throws(() => assert_progress_for_tests({ ...completed, progress: { ...completed.progress, stage: "processing" } },
          accepted.event_ref, "completed", "reply"), assert.AssertionError);
        assert.throws(() => assert_no_private_forum_text_for_tests({ ...delivery, text: dependent_answer }), assert.AssertionError);
        assert.throws(() => assert_revoked_for_tests({ ...revoked_result, text: dependent_answer }), assert.AssertionError);
        if (!general) {
          const attached = reconnected[2]!;
          assert.throws(() => assert_chart_for_tests({ ...attached, discussion: { ...discussion, annotations: [] } }), assert.AssertionError);
        }
      });
      await stop(agent);
    });
}
