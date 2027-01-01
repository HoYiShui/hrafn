import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { constants, DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { api_principal, post_user_message } from "../../src/adapters/http/protocol.js";
import { route_api_request } from "../../src/adapters/http/api.js";
import type { TelegramClient } from "../../src/adapters/telegram/client.js";
import { poll_telegram } from "../../src/adapters/telegram/poll.js";
import { can_read_studies, list_personal_studies, study_operations } from "../../src/research/tasks.js";
import { identify_schema } from "../../src/store/schema-catalog.js";
import { build_session_model_tools } from "../../src/agent/prompt/session-tools.js";
import type { ToolBatch } from "../../src/agent/loop.js";
import { start_session_runtime, type SessionRuntime } from "../../src/bootstrap/session-runtime.js";
import { refuse_session_command, type SessionInput } from "../../src/contracts/session.js";
import { testnet_job, type TestnetGrant } from "../../src/contracts/hl-testnet.js";
import { build_session_context, get_input_memory_failure, get_readable_record, is_model_session_context_current, is_session_context_result_current,
  read_session_history } from "../../src/context/conversation.js";
import { parse_session_reply, session_receipt, session_request, session_batch_limit } from "../../src/contracts/conversation.js";
import { web_fetch_page } from "../../src/contracts/research.js";
import { get_model_order_approval_refusal } from "../../src/tool_runtime/order-feedback.js";
import { apply_session_tool } from "../../src/tool_runtime/session-effects.js";
import { enqueue_message } from "../../src/delivery/outbox-store.js";
import { run_outbox } from "../../src/delivery/outbox-worker.js";
import { order_intent, order_publication, order_receipt, type OrderSelection } from "../../src/contracts/order-proposals.js";
import { present_order_proposal, record_order_confirmation, replace_order_proposal_items } from "../../src/trading/order-proposals.js";
import { execution_operations as execution } from "../../src/trading/execution.js";
import { episode_operations } from "../../src/trading/episodes.js";
import { enqueue_proposal_message, get_delivered_topic_proposal } from "../../src/trading/proposal-views.js";
import { has_approval_barrier, type RunClaim } from "../../src/runtime/run_lifecycle.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { open_database } from "../../src/store/db.js";
import { record_order_choices } from "../../src/tool_runtime/order-choices.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { chart_context_result, chart_drawing_result } from "../../src/contracts/chart.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { build_simulated_account_for_tests, claim_order_reconciliation_for_tests, record_order_history_for_tests,
  start_simulated_submission_for_tests } from "../scenarios/simulated-episode.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_callback_for_tests, telegram_message_for_tests,
  topic_id } from "../scenarios/telegram-fixture.js";

const source = "telegram:123";
const target = { channel: "telegram", chat_id: String(chat_id), topic: { kind: "topic", topic_id: String(topic_id) } } as const;
const first = "42";
const second = "43";
const private_text = "second sender private text";
const read = { type: "tool_use", id: "read", name: "build_session_context", input: {} };
const disposition = { type: "tool_use", id: "finish", name: "record_input_processing", input: {
  kind: "done", basis: "original answer", outcome: { kind: "reply", reply: { content: "obsolete answer" } } } };

function setup_for_tests(t: TestContext, path?: string, initialize = !path, channel: "http" | "telegram" = "telegram") {
  let db = new DatabaseSync(path ?? ":memory:", { timeout: 1000 });
  t.after(() => db.close());
  if (initialize) db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  function reopen_for_tests() {
    assert.ok(path);
    db.close();
    db = new DatabaseSync(path, { timeout: 1000 });
  }
  const operations = { ...database_operations, ...session_operations };
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  function command(operation: object, user_id?: string, request_id: string = randomUUID(), simulate = false) {
    const origin = user_id ? { channel: "telegram", source, user_id, target, raw: "synthetic" } : { channel: "http" };
    const receipt = execute(operations.record_session_command, { operation, origin, request_id, now: Date.now(), simulate });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({ state: z.string(), session_ref: z.uuid() }).parse(JSON.parse(receipt.json).result);
  }
  const { session_ref } = command({ kind: "create", args: { name: "Recovery" } }, channel === "telegram" ? first : undefined);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const post = (body: unknown, user?: string, request_id?: string) => command({ kind: "command", session_ref, command: body }, user, request_id);
  const approve = post({ kind: "account_bind", account_ref: "demo-empty" }).approve;
  function send(id: string, text: string, channel: "http" | "telegram" = "telegram", request_id: string = randomUUID(), viewport?: object) {
    const payload = channel === "telegram" ? { target, text } : { text, ...(viewport && { chart_context: viewport }) };
    const result = execute(operations.record_inbound_event, { received_at: Date.now(),
      authorization: { scope_ref, source: channel === "telegram" ? source : "http", principal: { kind: "user", id } },
      event: { kind: "user_message", source_event_id: request_id, payload_json: JSON.stringify(payload) } });
    assert.equal(result.kind, "accepted");
    return result.event_ref;
  }
  const claim_work = () => execute(operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60000 });
  function claim() {
    const work = claim_work();
    assert.ok(work);
    return work;
  }
  const channels = (users: string[], core_instance: string = randomUUID()) => ({ core_instance, api_enabled: true,
    telegram: { source, chats: [target.chat_id], users } });
  const core = channels([first, second]);
  const work = ({ scope, run_ref, claim_generation }: RunClaim) => ({ scope, run_ref, claim_generation });
  function access(claim: RunClaim, server = core) {
    return execute(operations.get_session_access, { ...server, work: work(claim) });
  }
  function interrupt_access(claim: RunClaim) {
    const { mode, run } = operations.get_session_access;
    run_transaction(db, mode, 1, undefined, () => {
      const grant = run(db, { ...channels([]), work: work(claim) });
      assert.equal(grant.allowed, false);
      assert.equal(db.prepare("SELECT status FROM tool_calls").get()?.status, "failed");
      throw new Error("synthetic interruption");
    });
  }
  function prepare(claim: RunClaim, grant = access(claim)) {
    return execute(operations.prepare_run_step, { claim, model: { provider: "anthropic", model: "synthetic", access: grant } });
  }
  function reply(claim: RunClaim, content: object[], server = core) {
    const step = prepare(claim, access(claim, server));
    assert.equal(step.kind, "model");
    const stop_reason = content.some(block => "type" in block && block.type === "tool_use") ? "tool_use" : "end_turn";
    const response_json = JSON.stringify({ model: "synthetic", role: "assistant", type: "message", id: randomUUID(),
      usage: { input_tokens: 5, output_tokens: 8 }, stop_reason, content });
    const batch = execute(operations.record_model_reply, { claim, model_call_ref: step.model_call_ref,
      reply: { response_json, tools: parse_session_reply(response_json).tools } });
    assert.ok(batch);
    return batch;
  }
  function register(claim: RunClaim, batch: ToolBatch, index: number, server = core) {
    const call = batch.tools[index];
    assert.ok(call);
    const request = { kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
      host: { ...work(claim), core_instance: server.core_instance, input_ref: batch.input.active_input_ref,
        tool_call_ref: call.tool_call_ref, model_call_ref: batch.model_call_ref } };
    execute(operations.register_session_tool, { ...server, request });
    return request;
  }
  const commit = (request: object, server: typeof core & { testnet?: TestnetGrant } = core) =>
    execute(operations.commit_session_tool, { ...server, request });
  const complete = (claim: RunClaim, batch: ToolBatch) => execute(operations.record_step_completion, { claim, model_call_ref: batch.model_call_ref });
  const result = (event_ref: string, simulate: boolean | null = false) =>
    execute(operations.get_client_result, { event_ref, scope_ref, simulate: simulate ?? undefined });
  const withdraw = (input_ref: string, user: string) => post({ kind: "withdraw_text", input_ref }, user);
  function assert_stopped() {
    assert.deepEqual(execute(operations.scan_ready_scopes, undefined), []);
    assert.equal(claim_work(), null);
    assert.equal(db.prepare("SELECT count(*) n FROM agent_runs WHERE status='running'").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE json_extract(content_json,'$.text')='obsolete answer'").get()?.n, 0);
    for (const table of ["account_bindings", "order_attempts", "orders"]) {
      assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0);
    }
  }
  function complete_single_tool(claim: RunClaim, batch: ToolBatch, server = core) {
    assert.equal(commit(register(claim, batch, 0, server), server).outcome.kind, "accepted");
    assert.equal(complete(claim, batch), "completed");
  }
  const finalize = (claim: RunClaim) => execute(operations.finalize_run_if_idle, claim);
  return { get db() { return db; }, reopen_for_tests, session_ref, scope_ref, command, claim, channels, access, interrupt_access,
    prepare, reply, register, commit, complete, send, result, withdraw, post, approve, assert_stopped, complete_single_tool, finalize };
}

test("Session fill replay isolates an unmatched selector from ordinary model context", t => {
  const app = setup_for_tests(t, undefined, true, "http");
  const future = "事后解释 FUTURE_FILL_REPLAY_MARKER";
  const speaker = api_principal.id;
  app.send(speaker, future, "http");
  const claim = app.claim();
  app.complete_single_tool(claim, app.reply(claim, [history_text("已收到事后解释")]));
  const ordinary = app.send(speaker, "普通问题", "http");
  const ordinary_reply = app.reply(claim, [history_text("普通答复")]);
  const ordinary_request = app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(ordinary_reply.model_call_ref)?.request_json;
  assert.ok(typeof ordinary_request === "string" && ordinary_request.includes(ordinary) && ordinary_request.includes(future));
  app.complete_single_tool(claim, ordinary_reply);

  app.send(speaker, `回放成交 ${randomUUID()}`, "http");
  const replay = app.prepare(claim);
  assert.equal(replay.kind, "model");
  const request = JSON.parse(replay.model.request_json);
  assert.equal(replay.model.request_json.includes(future), false, "prior post-approval message leaked to replay model");
  assert.deepEqual(request.tools, []);
  assert.equal(request.messages.length, 1);
});

for (const forged of [disposition, { ...read, name: "get_chart_context", input: {} }]) {
  test(`Session fill replay rejects model-supplied ${forged.name} for a malformed selector`, t => {
    const app = setup_for_tests(t, undefined, true, "http");
    app.send(api_principal.id, "揭晓成交 invalid-id", "http");
    const claim = app.claim();
    const batch = app.reply(claim, [forged]);
    const request = get_request_for_tests(app, batch);
    assert.deepEqual(JSON.parse(request).tools, []);
    assert.match(request, /unavailable/u);
    assert.doesNotMatch(request, /invalid-id/u);
    assert.throws(() => app.register(claim, batch, 0), /Fill replay only accepts a final text reply/);
    assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls WHERE model_call_id=?").get(batch.model_call_ref)?.n, 0);
  });
}

test("Session fill replay isolates approval evidence and reveals only the bound execution and later chart", t => {
  const t0 = Date.UTC(2025, 1, 1);
  const hour = 3_600_000;
  const t1 = t0 + hour;
  t.mock.timers.enable({ apis: ["Date"], now: t1 + hour });
  function tick() { t.mock.timers.tick(1); return Date.now(); }
  const app = setup_disk_session_for_tests(t, "http");
  const version_ref = create_history_version(app);
  const binding_ref = z.uuid().parse(app.post(app.approve).binding_ref);
  const speaker = api_principal.id;
  const binding = { account_ref: "demo-empty", session_ref: app.session_ref, binding_ref, generation: 1 };
  const write = <T>(fn: () => T) => run_transaction(app.db, "write", 1, undefined, fn);
  const account = () => build_simulated_account_for_tests("sim-demo-empty", tick(), [], []);
  assert.equal(write(() => execution.record_simulated_account.run(app.db, { binding, account: account() })), true);
  const claim_input = (text: string, discussion?: object, viewport?: object) => {
    tick();
    const input_ref = app.send(speaker, discussion ? post_user_message.parse({ text, discussion }).text : text, "http", undefined, viewport);
    const claim = app.claim();
    return { input_ref, claim };
  };
  function read_chart(claim: RunClaim, as_of_ms: number, close: string) {
    const batch = app.reply(claim, [history_tool("get_chart_context", { limit: 1 })]);
    const request = app.register(claim, batch, 0);
    const { mode, run } = session_operations.commit_session_tool;
    const market_result = { kind: "candles", status: "current", venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual",
      instrument: "BTC", basis: "perpetual_trade_ohlcv", interval: "1h", as_of_ms, observed_at_ms: tick(), requested_count: 1,
      source_time_ms: as_of_ms, forming_excluded: false, missing_count: 0,
      candles: [{ open_time_ms: as_of_ms - hour, close_time_ms: as_of_ms, open: "210", high: "220", low: "180", close, volume: "7" }] };
    const result = run_transaction(app.db, mode, 1, undefined, () => run(app.db, { ...app.channels([], request.host.core_instance), request, market_result }));
    assert.equal(result.outcome.kind, "accepted");
    assert.equal(app.complete(claim, batch), "completed");
    return chart_context_result.parse(result.outcome.value).context_ref;
  }
  const discussion = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument: "BTC", interval: "1h",
    as_of_ms: t0, annotations: [{ kind: "horizontal_line", start_ms: t0, price: "220" }] };
  const viewport = { instrument: "BTC", interval: "1h", as_of_ms: t0, visible_from_ms: t0 - hour, visible_to_ms: t0 };
  const chart_origin = claim_input("阻力线以影线高点为初稿", undefined, viewport);
  const chart_ref = read_chart(chart_origin.claim, t0, "210");
  const draw = app.reply(chart_origin.claim, [history_tool("draw_chart", { context_ref: chart_ref, drawings: [{ annotation: discussion.annotations[0], label: "原阻力" }] })]);
  const drawn = app.commit(app.register(chart_origin.claim, draw, 0)).outcome;
  assert.equal(drawn.kind, "accepted");
  const [drawing] = chart_drawing_result.parse(drawn.value).chart_drawings;
  assert.ok(drawing);
  assert.equal(app.complete(chart_origin.claim, draw), "completed");
  app.complete_single_tool(chart_origin.claim, app.reply(chart_origin.claim, [history_text("已标出影线") ]));
  assert.equal(app.finalize(chart_origin.claim), "succeeded");

  const revision = claim_input("采用实体上沿，假设冲高受阻，反证是收盘仍高于前高。", {
    ...discussion, annotations: [{ ...discussion.annotations[0], price: "210" }],
    adjustments: [{ annotation_index: 0, drawing_ref: drawing.drawing_ref, revision: 1 }],
  });
  app.complete_single_tool(revision.claim, app.reply(revision.claim, [history_text("记录理由") ]));
  assert.equal(app.finalize(revision.claim), "succeeded");
  function record_review_evidence(claim: string, relation: "supports" | "contradicts") {
    const time = { kind: "known", at_ms: tick() };
    const recorded = app.post({ kind: "record_evidence", args: { kind: "evidence", content: {
      claim, sources: [{ kind: "current_input" }], event_time: time, published_time: time, acquired_time: time,
      market: { kind: "not_applicable", reason: "原始判断的用户记录" }, verification: { kind: "unverified", limitations: "用户记录" },
      assessments: [{ relation, target: { kind: "system_version", system_version_ref: version_ref } }], dependents: [],
    } } });
    assert.equal(recorded.state, "recorded");
    return z.uuid().parse(recorded.record_ref);
  }
  const support_ref = record_review_evidence("批准前的支持记录", "supports");
  const order = claim_input(`按引用的判断开空\n> 原图引用 ${revision.input_ref}`);
  const trade = { market: "BTC", side: "sell", position_effect: "increase" } as const;
  const intent = { action: "place", ...trade, system_version_ref: version_ref, account_ref: binding.account_ref, binding_ref,
    quantity: { kind: "absolute", quantity: "0.02", unit: "base" }, method: { kind: "market" }, protections: [], account_impact: "按修订理由建立空头" };
  const draft = app.reply(order.claim, [history_tool("create_proposal", { items: [{ kind: "order", intent }] })]);
  const draft_request = app.register(order.claim, draft, 0);
  const simulation = { ...app.channels([], draft_request.host.core_instance), simulate: true };
  const draft_result = app.commit(draft_request, simulation).outcome;
  assert.equal(draft_result.kind, "accepted");
  assert.equal(app.complete(order.claim, draft), "completed");
  assert.equal(app.finalize(order.claim), "succeeded");
  const publication = order_publication.strip().parse(draft_result.value);
  const d = tick();
  const approval = app.command({ kind: "command", session_ref: app.session_ref, command: publication.approve }, undefined, randomUUID(), true);
  assert.equal(approval.state, "approved");
  const item_ref = z.tuple([z.uuid()]).parse(approval.item_refs)[0];
  const prepared = write(() => execution.prepare_submission.run(app.db, { item_ref, owner: randomUUID(), binding, account: account(), fault: "normal" }));
  assert.equal(prepared?.kind, "prepared");
  const { attempt_ref } = prepared.claim;
  const { client_order_id } = start_simulated_submission_for_tests(app.db, prepared.claim);
  const accepted_at_ms = tick();
  write(() => execution.record_submission_result.run(app.db, { attempt_ref, result: { kind: "accepted", order_id: 7, duplicate: false } }));
  const fills = [
    { fill_id: "replay-first", quantity: "0.008", price: "100", executed_at_ms: tick() },
    { fill_id: "replay-second", quantity: "0.012", price: "101", executed_at_ms: tick() },
  ];
  const generation = claim_order_reconciliation_for_tests(app.db, attempt_ref, tick());
  record_order_history_for_tests(app.db, { attempt_ref, generation, now: tick() }, { account_id: "sim-demo-empty", order_id: 7, quantity: "0.02" },
    { trade, client_order_id, accepted_at_ms, collateral: "1", cumulative_filled: "0.02", remaining_quantity: "0" }, fills);
  for (let i = 0; i < 10 && episode_operations.has_episode_work.run(app.db, tick()); i++) {
    write(() => episode_operations.advance_episodes.run(app.db, undefined));
  }
  const { id: fill_ref, episode_id } = z.object({ id: z.uuid(), episode_id: z.uuid() }).parse(app.db.prepare(
    "SELECT id,episode_id FROM fills WHERE exchange_fill_id='replay-first'").get());

  const late = claim_input("事后补充：T1 新收盘", undefined, { ...viewport, as_of_ms: t1, visible_from_ms: t0, visible_to_ms: t1 });
  const late_ref = read_chart(late.claim, t1, "191");
  const update = app.reply(late.claim, [history_tool("update_drawing", { drawing_ref: drawing.drawing_ref, expected_revision: 1,
    context_ref: late_ref, annotation: { ...discussion.annotations[0], start_ms: t1, price: "216" } })]);
  assert.equal(app.commit(app.register(late.claim, update, 0)).outcome.kind, "accepted");
  assert.equal(app.complete(late.claim, update), "completed");
  app.complete_single_tool(late.claim, app.reply(late.claim, [history_text("已更新标注") ]));
  assert.equal(app.finalize(late.claim), "succeeded");
  const late_counter = record_review_evidence("批准后的反证记录", "contradicts");
  const wrong_cutoff = claim_input("旧截面引用晚一版", { ...discussion,
    adjustments: [{ annotation_index: 0, drawing_ref: drawing.drawing_ref, revision: 2 }] });
  const wrong_reply = app.reply(wrong_cutoff.claim, [history_text("旧截面无法核对新画线")]);
  const wrong_snapshot = JSON.parse(JSON.parse(get_request_for_tests(app, wrong_reply)).messages[0].content);
  assert.deepEqual(wrong_snapshot.context.verified_adjustments, []);
  app.complete_single_tool(wrong_cutoff.claim, wrong_reply);
  assert.equal(app.finalize(wrong_cutoff.claim), "succeeded");

  function read_replay(mode: string, fill = fill_ref, fixture = app) {
    tick();
    const input_ref = fixture.send(speaker, `${mode} ${fill}`, "http");
    const claim = fixture.claim();
    const batch = fixture.reply(claim, [history_text("合成答复")]);
    const request = get_request_for_tests(fixture, batch);
    const payload = JSON.parse(request);
    assert.deepEqual(payload.tools, []);
    assert.equal(payload.messages.length, 1);
    assert.deepEqual(Object.keys(JSON.parse(payload.messages[0].content)), ["context"]);
    return { input_ref, claim, batch, request, context: JSON.parse(payload.messages[0].content).context };
  }
  const blind = read_replay("回放成交");
  for (const hidden of [fill_ref, episode_id, late_ref, late_counter, "事后补充", '"price":"216"', "replay-first"]) assert.ok(!blind.request.includes(hidden), hidden);
  assert.equal(blind.context.status, "available");
  assert.equal(blind.context.approved_at_ms, d);
  assert.equal(blind.context.original_chart.receipt_ref, chart_ref);
  assert.equal(blind.context.original_chart.bars[0].close, "210");
  assert.ok(blind.request.includes("反证是收盘仍高于前高"));
  assert.ok(blind.request.includes(support_ref));
  assert.deepEqual(blind.context.missing, ["linked_counterevidence_record"]);
  assert.deepEqual(blind.context.original_discussion.find((source: { event_ref: string }) => source.event_ref === revision.input_ref)
    .verified_adjustments[0].price_delta, { price: "-10" });
  assert.equal(blind.context.approval_evidence.find((entry: { kind: string }) => entry.kind === "proposal").account_check.margin.available, "50000");
  app.complete_single_tool(blind.claim, blind.batch);
  assert.equal(app.finalize(blind.claim), "succeeded");

  const reveal = read_replay("揭晓成交");
  assert.deepEqual(reveal.context.approval_evidence, blind.context.approval_evidence);
  assert.deepEqual(reveal.context.original_discussion, blind.context.original_discussion);
  assert.equal(reveal.context.reveal.episode.episode_ref, episode_id);
  assert.equal(reveal.context.reveal.episode.pinned_version_ref, version_ref);
  assert.equal(reveal.context.reveal.execution_scope, "visible_fills_for_approved_parent_order");
  assert.partialDeepStrictEqual(reveal.context.reveal.later_updates, [{ refs: { record_ref: late_counter }, relation: "contradicts" }]);
  assert.equal(reveal.context.reveal.later_market.receipt_ref, late_ref);
  assert.deepEqual(reveal.context.reveal.later_market.bars.map((bar: { close: string }) => bar.close), ["191"]);
  assert.deepEqual(reveal.context.reveal.fills.map((fill: { mode: string; quantity_delta: string }) => [fill.mode, fill.quantity_delta]),
    [["simulated", "-0.012"], ["simulated", "0"]]);
  assert.partialDeepStrictEqual(reveal.context.reveal.execution_summary, { visible_weighted_average_price: "100.6", fills_missing_fees: 2, market_slippage: null });
  app.complete_single_tool(reveal.claim, reveal.batch);
  assert.equal(app.finalize(reveal.claim), "succeeded");
  app.reopen_for_tests();
  assert.equal(app.result(blind.input_ref)?.text, "合成答复");
  assert.equal(app.result(reveal.input_ref)?.text, "合成答复");
  const processing = app.db.prepare("SELECT processing_json FROM inbox_events WHERE id=?");
  const mark_withdrawn = app.db.prepare("UPDATE inbox_events SET processing_json=json_set(processing_json,?,'withdrawn_text') WHERE id=?");
  const restore_processing = app.db.prepare("UPDATE inbox_events SET processing_json=? WHERE id=?");
  for (const [event_ref, saved] of [[blind.input_ref, blind], [chart_origin.input_ref, blind],
    [late.input_ref, reveal]] as const) {
    const original = z.string().parse(processing.get(event_ref)?.processing_json);
    for (const path of ["$.kind", "$.resolution.kind"]) {
      mark_withdrawn.run(path, event_ref);
      assert.equal(is_model_session_context_current(app.db, app.session_ref, saved.input_ref, saved.request), false, `${event_ref} ${path}`);
      // A top-level withdrawal is a pre-reply disposition. Nested withdrawal can coexist with an older reply.
      if (event_ref !== saved.input_ref || path === "$.resolution.kind") {
        assert.notEqual(app.result(saved.input_ref)?.text, "合成答复", `${event_ref} ${path}`);
      }
      restore_processing.run(original, event_ref);
    }
  }

  const other = setup_for_tests(t, app.path, false, "http");
  const denied = read_replay("揭晓成交", fill_ref, Object.assign(other, { path: app.path }));
  assert.equal(denied.context.status, "unavailable");
  assert.ok(!denied.request.includes(fill_ref));
  const in_flight = read_replay("揭晓成交");
  const final = app.register(in_flight.claim, in_flight.batch, 0);
  app.db.prepare("UPDATE accounts SET read_authorization_json=? WHERE id='demo-empty'").run('{"disabled":true}');
  for (const old of [blind, reveal]) assert.notEqual(app.result(old.input_ref)?.text, "合成答复");
  assert.deepEqual(app.commit(final).outcome, { kind: "rejected", reason: "item_not_applicable" });
});

const study_args = { annotation_index: 1, instruments: ["BTC", "ETH", "SOL"], lookback_days: 365, include_volume: true };
const study_call = { type: "tool_use", id: "study", name: "start_market_study", input: study_args };
const study_end = Date.UTC(2025, 1, 1);
const study_rectangle = { kind: "rectangle", start_ms: study_end - 7_200_001, end_ms: study_end + 1,
  start_price: "9007199254740993123456789", end_price: "2900.1" };
const study_attachment = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument: "ETH",
  interval: "1h", as_of_ms: study_end + 3_600_000, annotations: [
    { kind: "horizontal_line", start_ms: study_end, price: "3000" }, study_rectangle] };
function study_message_for_tests(discussion = study_attachment, read_only = false) {
  return post_user_message.parse({ text: "用矩形做过去一年历史研究，比较三个币的量价", discussion,
    ...(read_only && { discussion_only: true }) }).text;
}

test("Session market study binds the active rectangle, replays acceptance after restart and creates one request", t => {
  const directory = mkdtempSync(join(import.meta.dirname, ".study-recovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const app = setup_for_tests(t, join(directory, "core.sqlite"), true, "http");
  const input_ref = app.send(api_principal.id, study_message_for_tests(), "http");
  const claim = app.claim();
  const batch = app.reply(claim, [{ ...study_call, id: "line", input: { ...study_args, annotation_index: 0 } },
    study_call, { ...study_call, id: "again" }, { ...study_call, id: "change", input: { ...study_args, lookback_days: 7 } }]);
  const model = JSON.parse(String(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(batch.model_call_ref)?.request_json));
  assert.match(model.system, /explicitly asks for historical research[\s\S]*Acceptance supplies no findings/);
  const schema = model.tools.find((tool: { name: string }) => tool.name === study_call.name).input_schema;
  assert.deepEqual(schema.required, Object.keys(study_args));
  assert.equal(schema.additionalProperties, false);
  const line = app.commit(app.register(claim, batch, 0));
  assert.equal(line.outcome.kind, "rejected");
  const request = app.register(claim, batch, 1);
  assert.throws(() => app.commit({ ...request, host: { ...request.host, input_ref: randomUUID() } }), /Unbound Session tool/);
  const accepted = app.commit(request);
  const value = { task_ref: input_ref, status: "accepted", selection: { ...study_rectangle, annotation_index: 1,
    instrument: "ETH", interval: "1h", as_of_ms: study_attachment.as_of_ms, start_ms: study_end - 7_200_000, end_ms: study_end } };
  assert.deepEqual(accepted.outcome, { kind: "accepted", value });
  app.reopen_for_tests();
  const restarted = app.channels([]);
  assert.deepEqual(app.access(claim, restarted).receipts, [line, accepted]);
  assert.deepEqual(app.commit(app.register(claim, batch, 1, restarted), restarted), accepted);
  const duplicate = app.commit(app.register(claim, batch, 2, restarted), restarted);
  assert.deepEqual(duplicate.outcome, { kind: "duplicate", canonical_tool_call_ref: accepted.tool_call_ref, result: accepted.outcome });
  assert.equal(app.commit(app.register(claim, batch, 3, restarted), restarted).outcome.kind, "rejected");
  const rows = app.db.prepare(`SELECT t.args_json,t.result_json FROM tool_calls t JOIN inbox_events e ON e.id=t.input_id
    WHERE t.tool_name='start_market_study' AND t.status='succeeded' AND t.canonical_call_id IS NULL AND e.id=?`).all(input_ref);
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(String(rows[0]?.args_json)), study_args);
  assert.deepEqual(JSON.parse(String(rows[0]?.result_json)), value);
  assert.equal(app.complete(claim, batch), "completed");
  const next = app.prepare(claim);
  assert.equal(next.kind, "model");
  const results = JSON.parse(next.model.request_json).messages.at(-1).content;
  assert.equal(results[1].tool_use_id, "study");
  assert.deepEqual(JSON.parse(results[1].content), value);
  assert.deepEqual(JSON.parse(results[2].content), value);
  assert.equal(results[3].is_error, true);
  for (const table of ["orders", "order_attempts"]) assert.equal(app.db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0);
});

test("Study runner reopens committed candle pages and retries a cancelled revision without duplicate reads", async t => {
  const { StudyRunner } = await import("../../src/research/runner.js");
  const directory = mkdtempSync(join(import.meta.dirname, ".study-pages-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "core.sqlite");
  const app = setup_for_tests(t, file, true, "http");
  const live = process.env.STUDY_MARKET_LIVE === "1";
  const step = 3_600_000;
  const end = live ? Math.floor(Date.now() / step) * step - step : study_end;
  const attachment = { ...study_attachment, as_of_ms: end + step, annotations: [study_attachment.annotations[0]!,
    { ...study_rectangle, start_ms: end - 2 * step - 1, end_ms: end + 1 }] };
  const task_ref = app.send(api_principal.id, study_message_for_tests(attachment), "http");
  const claim = app.claim();
  const input = { ...study_args, instruments: ["BTC"], lookback_days: 21 };
  app.complete_single_tool(claim, app.reply(claim, [{ ...study_call, input }]));
  const target = { session_ref: app.session_ref, task_ref };
  const ends: number[] = [];
  const public_fetch = globalThis.fetch;
  let stop_after = 1;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { req } = JSON.parse(String(init.body));
    if (ends.length === stop_after) {
      await once(init.signal!, "abort");
      throw init.signal!.reason;
    }
    ends.push(req.endTime + 1);
    if (live) return public_fetch(url, init);
    const rows = [];
    for (let time = req.startTime; time < req.endTime; time += step) {
      rows.push({ s: req.coin, i: req.interval, t: time, T: time + step - 1, o: "100", h: "101", l: "99", c: "100", v: "0" });
    }
    return Response.json(rows);
  });
  for (stop_after of [1, 3, Infinity]) {
    const db = await open_database(file);
    const shutdown = new AbortController();
    const runner = new StudyRunner(db, true);
    const running = runner.run(shutdown.signal);
    try {
      await wait_for_for_tests(() => {
        const row = app.db.prepare("SELECT * FROM market_studies ORDER BY revision DESC LIMIT 1").get()!;
        assert.notEqual(row.status, "failed", String(row.summary));
        return row.completed_pages === stop_after || row.status === "completed";
      }, 30000);
      if (stop_after === 3) {
        await db.execute("change_market_study", { ...target, change: { action: "cancel", expected_revision: 1 } });
        await db.execute("change_market_study", { ...target, change: { action: "retry", expected_revision: 1 } });
      }
    } finally {
      shutdown.abort();
      await running;
      await db.close();
    }
  }
  assert.deepEqual(ends, Array.from({ length: 6 }, (_, i) => end + step - 100 * step * i));
  if (live) t.diagnostic(`Hyperliquid BTC hourly page cutoffs ${ends.join(", ")}`);
  const final = app.db.prepare("SELECT * FROM market_studies WHERE revision=2").get()!;
  assert.equal(final.status, "completed");
  assert.equal(final.completed_pages, 7);
  assert.equal(JSON.parse(String(final.artifact_json)).results[0].data.pages.length, 6);
});

test("Study runner recovers the original selection and fences cancellation, extension and permission loss", async t => {
  const { StudyRunner } = await import("../../src/research/runner.js");
  const directory = mkdtempSync(join(import.meta.dirname, ".study-runner-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "core.sqlite");
  const app = setup_for_tests(t, file, true, "http");
  const task_ref = app.send(api_principal.id, study_message_for_tests(), "http");
  const claim = app.claim();
  const call = { ...study_call, input: { ...study_args, instruments: ["BTC"], include_volume: false } };
  const batch = app.reply(claim, [call]);
  app.complete_single_tool(claim, batch);
  const session_ref = app.session_ref;
  const target = { session_ref, task_ref };
  const db = await open_database(file);
  t.after(() => db.close());
  const current = () => db.execute("read_market_study", { ...target, include_artifact: true });
  const advance = { task_ref, revision: 1, completed_pages: 1, total_pages: 1, status: "completed" as const,
    summary: "obsolete", artifact_json: "{}" };
  assert.equal((await current())?.study.status, "queued");
  assert.equal(await db.execute("read_market_study", { ...target, session_ref: randomUUID() }), undefined);
  const first = await db.execute("next_market_study", undefined);
  assert.equal(first?.study.task_ref, task_ref);
  const started = Promise.withResolvers<void>();
  const resumed: string[] = [];
  const runner = new StudyRunner(db, true, async (spec, signal, progress) => {
    assert.equal(spec.end_ms, study_end);
    assert.equal(spec.start_ms, study_end - 7_200_000);
    resumed.push(spec.instrument);
    progress(1, 2);
    if (!spec.include_volume) {
      started.resolve();
      await once(signal, "abort");
      signal.throwIfAborted();
    }
    progress(2, 2);
    return { summary: `${spec.instrument} result`, data: spec, report: { spec, after_24h: { count: 7, median_pct: "1.234567" }, after_7d: { median_pct: "-0.001234" } } };
  });
  const shutdown = new AbortController();
  const running = runner.run(shutdown.signal);
  try {
    await Promise.race([started.promise, running]);
    const extend = { ...target, change: { action: "extend" as const, expected_revision: 1, instruments: ["ETH" as const], include_volume: true } };
    assert.ok(await db.execute("change_market_study", extend));
    runner.wake(task_ref, 1);
    assert.equal(await db.execute("change_market_study", extend), "conflict");
    assert.equal(await db.execute("advance_market_study", advance), false);
    await wait_for_for_tests(() => app.db.prepare("SELECT status FROM market_studies WHERE revision=2").get()?.status === "completed");
    const final = await current();
    assert.equal(final?.study.summary, "BTC result\n\nETH result");
    assert.equal(final?.study.completed_pages, 4);
    const listed = await db.execute("list_market_studies", { session_ref });
    assert.deepEqual(listed.studies[0]?.highlights, ["BTC", "ETH"].map(instrument =>
      ({ instrument, samples: 7, median_24h_pct: "1.234567", median_7d_pct: "-0.001234" })));
    assert.deepEqual(final?.highlights, listed.studies[0]?.highlights);
    assert.equal((await db.execute("read_market_study", target))?.artifact_json, null);
    assert.ok(!JSON.stringify(listed).includes("artifact"));
    assert.deepEqual(resumed, ["BTC", "BTC", "ETH"]);
    assert.equal(JSON.parse(String(final?.artifact_json)).results.length, 2);
    assert.equal((await db.execute("read_market_study", { ...target, revision: 1 }))?.study.status, "cancelled");
    assert.equal(await db.execute("change_market_study", { ...target, change: { action: "cancel", expected_revision: 2 } }), "conflict");
    assert.throws(() => app.db.prepare("UPDATE market_studies SET summary='replaced'").run(), /immutable/);
    await db.execute("change_market_study", { ...extend, change: { ...extend.change, instruments: ["SOL"], expected_revision: 2 } });
    const cancel = { ...target, change: { action: "cancel" as const, expected_revision: 3 } };
    assert.deepEqual(await db.execute("change_market_study", cancel), await db.execute("change_market_study", cancel));
    assert.equal((await current())?.study.status, "cancelled");
    await db.execute("change_market_study", { ...target, change: { action: "retry", expected_revision: 3 } });
    assert.equal((await current())?.study.revision, 4);
    app.db.prepare("UPDATE trading_sessions SET status='archived',archived_at=? WHERE id=?").run(Date.now(), session_ref);
    assert.equal(await current(), undefined);
    assert.deepEqual((await db.execute("list_market_studies", { session_ref })).studies, []);
    assert.equal(await db.execute("next_market_study", undefined), undefined);
    assert.equal(app.db.prepare("SELECT status FROM market_studies WHERE revision=4").get()?.status, "cancelled");
  } finally {
    shutdown.abort();
    await running;
  }
});

test("Session market study rejects absent, read-only, unclosed, future and group sources even on forced calls", t => {
  for (const [session, channel, message] of [
    ["http", "http", "研究上一条消息的图"], ["http", "http", study_message_for_tests(study_attachment, true)],
    ["http", "http", study_message_for_tests({ ...study_attachment, as_of_ms: study_end + 3_599_999 })],
    ["http", "http", study_message_for_tests({ ...study_attachment, as_of_ms: Date.now() + 86_400_000 })],
    ["telegram", "telegram", study_message_for_tests()], ["telegram", "http", study_message_for_tests()],
  ] as const) {
    const app = setup_for_tests(t, undefined, true, session);
    app.send(channel === "http" ? api_principal.id : first, message, channel);
    const claim = app.claim();
    const batch = app.reply(claim, [study_call]);
    const model = app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(batch.model_call_ref);
    assert.doesNotMatch(String(model?.request_json), /start_market_study/);
    assert.equal(app.commit(app.register(claim, batch, 0)).outcome.kind, "rejected");
    assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls WHERE status='succeeded'").get()?.n, 0);
  }
});

test("Personal study pages retain readable sources across new tasks and revisions", t => {
  const app = setup_for_tests(t, undefined, true, "http");
  function start_for_tests() {
    const ref = app.send(api_principal.id, study_message_for_tests(), "http");
    const claim = app.claim();
    app.complete_single_tool(claim, app.reply(claim, [study_call]));
    app.complete_single_tool(claim, app.reply(claim, [disposition]));
    assert.equal(app.finalize(claim), "succeeded");
    return ref;
  }
  const refs = Array.from({ length: 3 }, start_for_tests);
  const first = list_personal_studies(app.db);
  assert.deepEqual(first.more, []);
  assert.deepEqual(first.studies.map(s => s.task_ref), [...refs].reverse());
  refs.push(start_for_tests());
  const next = list_personal_studies(app.db);
  assert.deepEqual(next.more, ["pending"]);
  assert.deepEqual(next.studies.map(s => s.task_ref), refs.slice(1).reverse());
  assert.ok(can_read_studies(app.db, first));
  const target = { session_ref: app.session_ref, task_ref: refs[0]! };
  for (const action of ["cancel", "retry"] as const) {
    study_operations.change_market_study.run(app.db, { ...target, change: { action, expected_revision: 1 } });
  }
  assert.ok(can_read_studies(app.db, first));
  const latest = list_personal_studies(app.db);
  assert.deepEqual(latest.studies.map(s => s.revision), [2, 1, 1]);
  const task = study_operations.next_market_study.run(app.db, undefined)!;
  assert.ok(study_operations.advance_market_study.run(app.db, { task_ref: task.study.task_ref, revision: task.study.revision,
    status: "completed", completed_pages: 1, total_pages: 1, summary: "12 个样本", artifact_json: "{}" }));
  const mixed = list_personal_studies(app.db);
  assert.deepEqual(mixed.more, []);
  assert.deepEqual(mixed.studies.map(s => s.status), ["queued", "queued", "queued", "completed"]);
  app.db.prepare("UPDATE trading_sessions SET status='archived',archived_at=? WHERE id=?").run(Date.now(), app.session_ref);
  assert.ok(!can_read_studies(app.db, first));
  assert.deepEqual(list_personal_studies(app.db), { studies: [], more: [] });
});

function start_study_for_tests(app: ReturnType<typeof setup_for_tests>) {
  const task_ref = app.send(api_principal.id, study_message_for_tests(), "http");
  const claim = app.claim();
  app.complete_single_tool(claim, app.reply(claim, [study_call]));
  app.complete_single_tool(claim, app.reply(claim, [disposition]));
  assert.equal(app.finalize(claim), "succeeded");
  return task_ref;
}

const study_highlights = study_args.instruments.map(instrument =>
  ({ instrument, samples: 2, median_24h_pct: "0.000000", median_7d_pct: "-1.250000" }));

test("Study highlights preserve complete reports and legacy artifacts without publishing partial results", t => {
  const app = setup_for_tests(t, undefined, true, "http");
  const { db, session_ref } = app;
  const task_ref = start_study_for_tests(app);
  assert.ok(study_operations.next_market_study.run(db, undefined));
  const reports = study_args.instruments.map(instrument => ({ instrument, spec: { instrument }, matches: [{}, {}],
    after_24h: { count: 2, median_pct: "0.000000" }, after_7d: { count: 2, median_pct: "-1.250000" } }));
  function verify(artifact: unknown, expected: typeof study_highlights = []) {
    db.exec("SAVEPOINT report");
    const artifact_json = JSON.stringify(artifact);
    assert.ok(study_operations.advance_market_study.run(db, { task_ref, revision: 1, status: "completed",
      completed_pages: 1, total_pages: 1, summary: "done", artifact_json }));
    const detail = study_operations.read_market_study.run(db, { session_ref, task_ref, include_artifact: true });
    assert.equal(detail?.artifact_json, artifact_json);
    assert.deepEqual(detail?.highlights, expected, artifact_json);
    assert.deepEqual(study_operations.list_market_studies.run(db, { session_ref }).studies[0]?.highlights, expected);
    assert.deepEqual(JSON.parse(String(db.prepare("SELECT highlights_json FROM market_studies").get()?.highlights_json)), expected);
    db.exec("ROLLBACK TO report; RELEASE report");
  }
  const btc = reports[0]!;
  const results = reports.map(report => ({ report }));
  verify({ results }, study_highlights);
  verify({ private_artifact: true });
  for (const items of [results.slice(1), [...results, results[0]], results.toReversed(), [results[0], results[0], results[2]],
    [results[0], "broken", results[2]], { ...results }]) verify({ results: items });
  for (const change of [
    ...[0, -1, 1.5, 21, "2", true, null].map(count => ({ after_24h: { ...btc.after_24h, count } })),
    ...["NaN", "Infinity", "1e999", " ", "2%", "1.2.3", "01.000000", "1", "0.00", "1.0000000", "1.250000%", 1, null, [1]].map(median_pct => ({ after_7d: { count: 2, median_pct } })),
    { after_7d: { count: 1, median_pct: "1" } }, { matches: [{}] }, { instrument: "ETH" },
  ]) verify({ results: [{ report: { ...btc, ...change } }, ...results.slice(1)] });
});

test("Study highlights isolate stale caches and page 51 tasks without reading artifacts", t => {
  const app = setup_for_tests(t, undefined, true, "http");
  const { db, session_ref } = app;
  const refs = Array.from({ length: 51 }, () => start_study_for_tests(app)).reverse();
  const task_ref = refs[0]!;
  db.prepare("UPDATE market_studies SET highlights_json=?").run(JSON.stringify(study_highlights));
  for (const status of ["queued", "running", "failed", "cancelled", "completed"]) {
    for (const cache of [study_highlights, study_highlights.toReversed(), study_highlights.slice(1),
      study_highlights.map(h => ({ ...h, instrument: "BTC" })), study_highlights.map(h => ({ ...h, median_24h_pct: "NaN" })), [{}]]) {
      db.exec("SAVEPOINT cache");
      db.prepare("UPDATE market_studies SET status=?,highlights_json=?,artifact_json=? WHERE task_ref=?")
        .run(status, JSON.stringify(cache), status === "completed" ? "{}" : null, task_ref);
      const expected = status === "completed" && cache === study_highlights ? study_highlights : [];
      assert.deepEqual(study_operations.read_market_study.run(db, { session_ref, task_ref })?.highlights, expected, status);
      assert.deepEqual(study_operations.list_market_studies.run(db, { session_ref }).studies[0]?.highlights, expected);
      db.exec("ROLLBACK TO cache; RELEASE cache");
    }
  }
  db.exec("UPDATE market_studies SET status='completed',artifact_json='{}'");
  db.exec("DROP INDEX market_studies_page");
  const upgrade = identify_schema(db);
  assert.equal(upgrade.kind, "upgradeable");
  db.exec(upgrade.sql);
  assert.equal(identify_schema(db).kind, "current");
  db.setAuthorizer((action, table, column) => action === constants.SQLITE_READ && table === "market_studies"
    && column === "artifact_json" ? constants.SQLITE_DENY : constants.SQLITE_OK);
  const first = study_operations.list_market_studies.run(db, { session_ref });
  assert.equal(first.studies.length, 50);
  assert.ok(first.next_before);
  const last = study_operations.list_market_studies.run(db, { session_ref, before: first.next_before });
  assert.equal(last.next_before, undefined);
  assert.deepEqual([...first.studies, ...last.studies].map(s => s.task_ref), refs);
  assert.deepEqual(study_operations.read_market_study.run(db, { session_ref, task_ref })?.highlights, study_highlights);
  assert.throws(() => study_operations.read_market_study.run(db, { session_ref, task_ref, include_artifact: true }), /prohibited/);
  db.setAuthorizer(null);
});

const study_read = { ...read, name: "read_market_studies" };

test("Session market study follow-up reads timestamped evidence across turns and isolates another Session", t => {
  const directory = mkdtempSync(join(import.meta.dirname, ".study-read-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "core.sqlite");
  const app = setup_for_tests(t, path, true, "http");
  const refs = Array.from({ length: 4 }, () => {
    const ref = app.send(api_principal.id, study_message_for_tests(), "http");
    const claim = app.claim();
    app.complete_single_tool(claim, app.reply(claim, [study_call]));
    app.complete_single_tool(claim, app.reply(claim, [disposition]));
    assert.equal(app.finalize(claim), "succeeded");
    return ref;
  });
  const task_ref = refs[0]!;
  const summary = "ETH 量价相似样本 12 个，7 个次日上涨，样本有限";
  assert.equal(study_operations.next_market_study.run(app.db, undefined)?.study.task_ref, task_ref);
  assert.ok(study_operations.advance_market_study.run(app.db, { task_ref, revision: 1, status: "completed",
    completed_pages: 2, total_pages: 2, summary, artifact_json: '{"private_artifact":true}' }));
  const by_ref = { ...study_read, id: "older", input: { task_ref } };
  const follow_up = app.send(api_principal.id, "昨晚那份研究结果如何？", "http");
  const claim = app.claim();
  const batch = app.reply(claim, [study_read, by_ref]);
  const model = JSON.parse(String(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(batch.model_call_ref)?.request_json));
  assert.ok(model.tools.some((tool: { name: string }) => tool.name === study_read.name));
  assert.match(model.system, /Only completed studies support findings/);
  const recent = app.commit(app.register(claim, batch, 0));
  assert.equal(recent.outcome.kind, "accepted");
  assert.ok("studies" in recent.outcome.value);
  assert.deepEqual(recent.outcome.value.studies.map(row => row.task_ref), refs.slice(1).reverse());
  const older = app.commit(app.register(claim, batch, 1));
  const times = app.db.prepare("SELECT created_at,updated_at FROM market_studies WHERE task_ref=?").get(task_ref)!;
  const value = { studies: [{ task_ref, revision: 1, status: "completed", summary, completed_pages: 2, total_pages: 2,
    created_at_ms: times.created_at, updated_at_ms: times.updated_at, instruments: study_args.instruments, lookback_days: 365,
    include_volume: true, interval: "1h", start_ms: study_end - 7_200_000, end_ms: study_end,
    original_request: "用矩形做过去一年历史研究，比较三个币的量价" }] };
  assert.deepEqual(older.outcome, { kind: "accepted", value });
  app.reopen_for_tests();
  assert.ok(study_operations.next_market_study.run(app.db, undefined));
  assert.deepEqual(app.access(claim).receipts, [recent, older]);
  assert.deepEqual(app.access(claim, { ...app.channels([]), api_enabled: false }).receipts, []);
  assert.equal(app.complete(claim, batch), "completed");
  const next = app.prepare(claim);
  assert.equal(next.kind, "model");
  const { messages } = JSON.parse(next.model.request_json);
  const results = messages.at(-1).content;
  const timestamps = JSON.parse(messages[0].content).context.study_update_times;
  assert.deepEqual(timestamps, Object.fromEntries([...recent.outcome.value.studies, ...value.studies].map(study =>
    [String(study.updated_at_ms), new Date(Number(study.updated_at_ms)).toISOString()])));
  assert.equal(results[1].tool_use_id, by_ref.id);
  assert.deepEqual(JSON.parse(results[1].content), value);
  assert.doesNotMatch(next.model.request_json, /private_artifact/);
  assert.ok(is_session_context_result_current(app.db, app.session_ref, follow_up, value));
  const revised = study_operations.change_market_study.run(app.db, { session_ref: app.session_ref, task_ref,
    change: { action: "update", expected_revision: 1, lookback_days: 90 } });
  assert.partialDeepStrictEqual(revised, { revision: 2 });
  assert.equal(is_session_context_result_current(app.db, app.session_ref, follow_up, value), false);
  assert.equal(study_operations.read_market_study.run(app.db, { session_ref: app.session_ref, task_ref, revision: 1 })?.study.summary, summary);
  const other = setup_for_tests(t, path, false, "http");
  const input = other.send(api_principal.id, "查询研究", "http");
  const work = other.claim();
  const foreign = other.reply(work, [study_read, by_ref]);
  for (const index of [0, 1]) assert.deepEqual(other.commit(other.register(work, foreign, index)).outcome,
    { kind: "accepted", value: { studies: [] } });
  assert.equal(is_session_context_result_current(other.db, other.session_ref, input, value), false);
  for (const table of ["orders", "order_attempts"]) assert.equal(app.db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0);
});

test("Session market study progress preserves earlier replies and a fresh read sees the new status", t => {
  const app = setup_for_tests(t, undefined, true, "http");
  const task_ref = app.send(api_principal.id, study_message_for_tests(), "http");
  const first = app.claim();
  app.complete_single_tool(first, app.reply(first, [study_call]));
  app.complete_single_tool(first, app.reply(first, [disposition]));
  assert.equal(app.finalize(first), "succeeded");
  const follow_up = app.send(api_principal.id, "现在什么进度？", "http");
  const second = app.claim();
  app.complete_single_tool(second, app.reply(second, [study_read]));
  app.complete_single_tool(second, app.reply(second, [disposition]));
  assert.equal(app.finalize(second), "succeeded");
  assert.equal(study_operations.next_market_study.run(app.db, undefined)?.study.task_ref, task_ref);
  for (const ref of [task_ref, follow_up]) assert.equal(app.result(ref)?.text, "obsolete answer");
  app.send(api_principal.id, "再查一下", "http");
  const third = app.claim();
  const batch = app.reply(third, [study_read]);
  const receipt = app.commit(app.register(third, batch, 0));
  assert.equal(receipt.outcome.kind, "accepted");
  assert.ok("studies" in receipt.outcome.value);
  assert.equal(receipt.outcome.value.studies[0]?.status, "running");
});

test("Session market study reads reject Telegram, mixed ownership and model-supplied scope", t => {
  const schema = session_request.options.find(option => option.shape.tool_name.value === study_read.name)!.shape.args;
  for (const args of [{ session_ref: randomUUID() }, { task_ref: "invalid" }, { limit: 4 }]) assert.ok(!schema.safeParse(args).success);
  for (const mode of ["telegram", "telegram_watch", "http_watch", "fixed_watch"] as const) {
    assert.ok(!build_session_model_tools(mode, false).some(tool => tool.name === study_read.name));
  }
  for (const channel of ["telegram", "http"] as const) {
    const app = setup_for_tests(t);
    app.send(channel === "http" ? api_principal.id : first, "昨晚的研究", channel);
    const claim = app.claim();
    const batch = app.reply(claim, [study_read]);
    const model = app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(batch.model_call_ref);
    assert.doesNotMatch(String(model?.request_json), /read_market_studies/);
    assert.equal(app.commit(app.register(claim, batch, 0)).outcome.kind, "rejected");
  }
});

test("Session attachment history checks the original source and drops cached lines on HTTP revocation", t => {
  const app = setup_for_tests(t, undefined, true, "http");
  const body = `第一行\r\n\r\n${"甲".repeat(2048)}\n${"乙".repeat(2048)}\n尾行保密\n`;
  const payload = post_user_message.parse({ text: "只讨论这份研究", attachment: { name: "interest.csv", body } });
  const source = run_transaction(app.db, "write", 1, undefined, () => database_operations.record_inbound_event.run(app.db, {
    received_at: Date.now(), authorization: { scope_ref: app.scope_ref, source: "http", principal: api_principal },
    event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify(payload) },
  }));
  assert.equal(source.kind, "accepted");
  const input_ref = source.event_ref;
  const claim = app.claim();
  const server = app.channels([]);
  const read = (start_line: number) => history_tool("read_attachment", { input_ref, start_line });
  const initial = app.reply(claim, [read(1)], server);
  const page = history_result(app.commit(app.register(claim, initial, 0, server), server));
  assert.equal(page.next_line, 4);
  assert.deepEqual(page.lines[1], { line: 2, text: "" });
  assert.equal(app.complete(claim, initial), "completed");
  app.complete_single_tool(claim, app.reply(claim, [history_text("已读前三行")], server), server);
  app.send(api_principal.id, "查找之前的文件", "http");
  const find = app.reply(claim, [history_tool("search_context", { query: "interest.csv" })], server);
  const matches = history_result(app.commit(app.register(claim, find, 0, server), server)).matches;
  assert.partialDeepStrictEqual(matches, [{ input_ref, excerpt: "interest.csv" }]);
  assert.equal(app.complete(claim, find), "completed");
  const next = app.reply(claim, [read(page.next_line)], server);
  const request = app.register(claim, next, 0, server);
  const tail = history_result(app.commit(request, server));
  assert.deepEqual(tail.lines.at(-1), { line: 5, text: "尾行保密" });
  assert.equal(tail.next_line, null);
  assert.match(JSON.stringify(app.access(claim, server).receipts), /尾行保密/u);
  const disabled = { ...server, api_enabled: false };
  assert.throws(() => app.commit(request, disabled), /Ineligible Session input/);
  const denied = app.access(claim, disabled);
  assert.equal(denied.allowed, false);
  assert.doesNotMatch(JSON.stringify(denied), /尾行保密/u);
});

test("Session market study cannot commit after HTTP access is revoked", t => {
  const app = setup_for_tests(t, undefined, true, "http");
  app.send(api_principal.id, study_message_for_tests(), "http");
  const claim = app.claim();
  const server = app.channels([]);
  const batch = app.reply(claim, [study_call], server);
  const request = app.register(claim, batch, 0, server);
  const disabled = { ...server, api_enabled: false };
  assert.throws(() => app.commit(request, disabled), /Ineligible Session input/);
  assert.equal(app.access(claim, disabled).allowed, false);
  assert.equal(app.db.prepare("SELECT status FROM tool_calls WHERE id=?").get(request.host.tool_call_ref)?.status, "failed");
  assert.equal(app.access(claim, server).allowed, false);
});

test("Session market study rejects extra coordinates, identity and invalid argument ranges", () => {
  const schema = session_request.options.find(option => option.shape.tool_name.value === study_call.name)!.shape.args;
  assert.ok(schema.safeParse({ ...study_args, instruments: ["SOL"], lookback_days: 7 }).success);
  for (const fields of [{ annotation_index: -1 }, { annotation_index: 0.1 }, { instruments: [] }, { instruments: ["BTC", "BTC"] },
    { instruments: ["XRP"] }, { include_volume: 1 }, { lookback_days: 6 }, { lookback_days: 7.5 }, { lookback_days: 366 },
    { start_price: "100" }, { as_of_ms: study_end }, { session_ref: randomUUID() }, { input_ref: randomUUID() }]) {
    assert.equal(schema.safeParse({ ...study_args, ...fields }).success, false);
  }
});

test("Session chart tools isolate authorized actors and input sources in the same Session", t => {
  const app = setup_for_tests(t);
  const claim_input = (actor: string, channel: "http" | "telegram" = "telegram") => {
    const input_ref = app.send(actor, "Chart observation", channel);
    const claim = app.claim();
    assert.equal(app.access(claim).input_ref, input_ref);
    return { input_ref, claim };
  };
  const close = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const read_chart = { type: "tool_use", id: "chart-context", name: "get_chart_context", input: { interval: "1h", as_of_ms: close, limit: 2 } };
  const market_result = { kind: "candles", status: "current", venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual",
    instrument: "BTC", basis: "perpetual_trade_ohlcv", interval: "1h", as_of_ms: close, observed_at_ms: close,
    requested_count: 2, source_time_ms: close, forming_excluded: false, missing_count: 1,
    candles: [{ open_time_ms: close - 3_600_000, close_time_ms: close, open: "91000", high: "92500", low: "90000", close: "92000", volume: "42" }] };
  function read_chart_context(claim: RunClaim, batch: ToolBatch) {
    const server = app.channels([first, second]);
    const request = app.register(claim, batch, 0, server);
    const { mode, run } = session_operations.commit_session_tool;
    const result = run_transaction(app.db, mode, 1, undefined, () => run(app.db, { ...server, request, market_result }));
    assert.equal(result.outcome.kind, "accepted");
    return chart_context_result.parse(result.outcome.value);
  }
  const { claim, input_ref } = claim_input(first);
  const read_batch = app.reply(claim, [read_chart]);
  const context = read_chart_context(claim, read_batch);
  assert.deepEqual(context.candles, market_result);
  assert.equal(app.complete(claim, read_batch), "completed");
  const create = { type: "tool_use", id: "chart-create", name: "draw_chart", input: { context_ref: context.context_ref,
    drawings: [{ annotation: { kind: "horizontal_line", start_ms: close, price: "92000" }, label: "收盘" }] } };
  const created = app.reply(claim, [create]);
  const denied = app.channels([second]);
  assert.throws(() => app.register(claim, created, 0, denied), /Ineligible Session input/);
  const request = app.register(claim, created, 0);
  const committed = app.commit(request);
  assert.equal(committed.outcome.kind, "accepted");
  const { chart_drawings } = chart_drawing_result.parse(committed.outcome.value);
  assert.deepEqual(app.commit(request), committed);
  assert.equal(app.complete(claim, created), "completed");
  app.complete_single_tool(claim, app.reply(claim, [disposition]));
  app.finalize(claim);
  const projected = app.result(input_ref);
  assert.equal(projected?.state, "reply");
  assert.deepEqual(projected.chart_drawings, chart_drawings);

  const [drawing] = chart_drawings;
  assert.ok(drawing);
  const remove = { type: "tool_use", id: "chart-remove", name: "remove_drawing", input: { drawing_ref: drawing.drawing_ref, expected_revision: 1 } };
  for (const [actor, channel] of [[second, "telegram"], ["api-operator", "http"]] as const) {
    const { claim } = claim_input(actor, channel);
    const batch = app.reply(claim, [read_chart, remove]);
    assert.deepEqual(read_chart_context(claim, batch).drawings, []);
    assert.deepEqual(app.commit(app.register(claim, batch, 1)).outcome, { kind: "rejected", reason: "invalid_reference" });
    assert.equal(app.complete(claim, batch), "completed");
    app.complete_single_tool(claim, app.reply(claim, [disposition]));
    app.finalize(claim);
  }
  const silent = claim_input(first);
  app.complete_single_tool(silent.claim, app.reply(silent.claim, [remove]));
  const no_reply = { ...disposition, input: { kind: "done", basis: "试算", outcome: {
    kind: "no_reply", reason: "no_action_required", explanation: "未发布试算标注" } } };
  app.complete_single_tool(silent.claim, app.reply(silent.claim, [no_reply]));
  app.finalize(silent.claim);
  assert.deepEqual(app.result(silent.input_ref), { state: "no_reply" });

  const abandoned = claim_input(first);
  app.complete_single_tool(abandoned.claim, app.reply(abandoned.claim, [remove]));
  const finish = app.reply(abandoned.claim, [disposition]);
  app.register(abandoned.claim, finish, 0);
  const lost_access = app.access(abandoned.claim, app.channels([second]));
  assert.equal(lost_access.allowed, false);
  assert.equal(app.prepare(abandoned.claim, lost_access).kind, "blocked");
  assert.equal(app.withdraw(abandoned.input_ref, first).state, "withdrawn");

  const rounds = 7;
  let latest = input_ref;
  for (let round = 0; round < rounds; round++) {
    const own = claim_input(first);
    latest = own.input_ref;
    const reread = app.reply(own.claim, [read_chart]);
    const context = read_chart_context(own.claim, reread);
    assert.equal(context.drawings.length, round + 1);
    assert.deepEqual(context.drawings.at(-1), drawing);
    assert.equal(app.complete(own.claim, reread), "completed");
    app.complete_single_tool(own.claim, app.reply(own.claim, [{ ...create, input: { context_ref: context.context_ref,
      drawings: [{ ...create.input.drawings[0]!, label: `Round ${round + 1}` }] } }]));
    app.complete_single_tool(own.claim, app.reply(own.claim, [disposition]));
    app.finalize(own.claim);
  }

  let reply_reads = 0;
  const prepare = app.db.prepare;
  app.db.prepare = function(sql) {
    if (sql.includes("e.processing_json->>'$.memory_failure' memory_failure")) reply_reads++;
    return prepare.call(this, sql);
  };
  try {
    const latest_result = app.result(latest);
    assert.equal(latest_result?.state, "reply");
    assert.equal(latest_result.chart_drawings?.length, 1);
    assert.equal(reply_reads, rounds + 1, "Each source reply should be revalidated once in this projection");
  } finally {
    app.db.prepare = prepare;
  }
  function revoke_reply(input_ref: string) {
    const reply = app.db.prepare(`SELECT e.run_id,t.model_call_id FROM inbox_events e
      JOIN tool_calls t ON t.id=e.processing_json->>'$.tool_call_ref' WHERE e.id=?`).get(input_ref);
    assert.ok(reply);
    app.db.prepare("UPDATE agent_runs SET error_json=? WHERE id=?")
      .run(JSON.stringify({ kind: "access_denied", model_call_ref: reply.model_call_id }), reply.run_id ?? null);
  }
  const published = claim_input(first);
  app.complete_single_tool(published.claim, app.reply(published.claim, [remove]));
  app.complete_single_tool(published.claim, app.reply(published.claim, [disposition]));
  app.finalize(published.claim);
  const published_result = app.result(published.input_ref);
  assert.equal(published_result?.state, "reply");
  assert.deepEqual(published_result.chart_drawings, [{ ...drawing, revision: 2, removed: true }]);
  revoke_reply(published.input_ref);
  const check = claim_input(first);
  const check_batch = app.reply(check.claim, [read_chart, remove]);
  const visible = read_chart_context(check.claim, check_batch).drawings;
  assert.equal(visible.length, rounds);
  assert.ok(visible.every(item => item.drawing_ref !== drawing.drawing_ref));
  assert.deepEqual(app.commit(app.register(check.claim, check_batch, 1)).outcome, { kind: "rejected", reason: "invalid_reference" });
  assert.equal(app.complete(check.claim, check_batch), "completed");
  app.complete_single_tool(check.claim, app.reply(check.claim, [disposition]));
  app.finalize(check.claim);

  const editing = claim_input(first);
  const editing_read = app.reply(editing.claim, [read_chart]);
  const editing_context = read_chart_context(editing.claim, editing_read);
  const current = editing_context.drawings[0];
  assert.ok(current);
  assert.equal(app.complete(editing.claim, editing_read), "completed");
  const editing_batch = app.reply(editing.claim, [{ type: "tool_use", id: "chart-update", name: "update_drawing", input: {
    drawing_ref: current.drawing_ref, expected_revision: current.revision, context_ref: editing_context.context_ref, label: "更新" } }]);
  const editing_request = app.register(editing.claim, editing_batch, 0);
  assert.equal(app.commit(editing_request).outcome.kind, "accepted");

  revoke_reply(input_ref);
  assert.deepEqual(app.commit(editing_request).outcome, { kind: "rejected", reason: "item_not_applicable" });
  const after_revoke = app.result(latest);
  assert.equal(after_revoke?.state, "reply");
  assert.equal(after_revoke.chart_drawings, undefined);
  assert.equal(app.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

test("Session cannot skip a registered predecessor or resume with a stale receipt list", t => {
  const app = setup_for_tests(t);
  app.send(first, "Read before finishing");
  const claim = app.claim();
  const batch = app.reply(claim, [read, disposition]);
  const request = app.register(claim, batch, 0);
  const before = app.access(claim);
  assert.throws(() => app.register(claim, batch, 1), /Unbound Session tool/);
  assert.equal(app.commit(request).outcome.kind, "accepted");
  assert.throws(() => app.prepare(claim, before), /Tool batch changed/);
  assert.equal(app.prepare(claim).kind, "tools");
  assert.equal(app.commit(app.register(claim, batch, 1)).outcome.kind, "accepted");
  assert.equal(app.complete(claim, batch), "completed");
});

test("Session defers restored earlier text until the active sender finishes across claims", t => {
  const app = setup_for_tests(t);
  const a = app.send(first, "earlier private request");
  const b = app.send(second, private_text);
  const only_b = app.channels([second]);
  const old = app.claim();
  const batch = app.reply(old, [read], only_b);
  assert.deepEqual(batch.input.visible_input_refs, [b]);
  app.complete_single_tool(old, batch, only_b);

  const expire = app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?");
  expire.run(Date.now(), old.run_ref);
  const renewed = app.claim();
  const next = app.reply(renewed, [disposition]);
  assert.equal(next.input.active_input_ref, b);
  assert.deepEqual(next.input.visible_input_refs, [b]);
  assert.equal(has_approval_barrier(app.db, renewed, next.model_call_ref), true);
  assert.equal(app.db.prepare("SELECT run_id FROM inbox_events WHERE id=?").get(a)?.run_id, null);
  for (const row of app.db.prepare("SELECT request_json FROM model_calls").all()) {
    assert.doesNotMatch(String(row.request_json), /earlier private request/);
  }

  // Revoking the deferred sender again must not revoke B's saved tool batch.
  expire.run(Date.now(), renewed.run_ref);
  const claim = app.claim();
  assert.equal(claim.run_ref, old.run_ref);
  assert.equal(claim.claim_generation, old.claim_generation + 2);
  const resumed = app.prepare(claim, app.access(claim, only_b));
  assert.deepEqual(resumed, next);
  app.complete_single_tool(claim, next, only_b);
  assert.equal(app.finalize(claim), "succeeded");
  assert.equal(app.post(app.approve).reason, "pending_text");

  const only_a = app.channels([first]);
  const restored = app.claim();
  assert.notEqual(restored.run_ref, claim.run_ref);
  const earlier = app.reply(restored, [disposition], only_a);
  assert.equal(earlier.input.active_input_ref, a);
  assert.deepEqual(earlier.input.visible_input_refs, [a]);
  assert.equal(has_approval_barrier(app.db, restored, earlier.model_call_ref), false);
  app.complete_single_tool(restored, earlier, only_a);
  assert.equal(app.prepare(restored).kind, "idle");
  assert.equal(app.finalize(restored), "succeeded");
  assert.deepEqual(app.db.prepare("SELECT input_id FROM tool_calls ORDER BY rowid").all().map(row => row.input_id), [b, b, a]);
  assert.equal(app.result(a)?.state, "reply");
  assert.equal(app.result(b)?.state, "reply");
});

test("Session admits later feedback even with a full batch of deferred predecessors", t => {
  const app = setup_for_tests(t);
  const earlier = Array.from({ length: session_batch_limit - 1 }, () => app.send(first, "unread text"));
  const b = app.send(second, "read context");
  const only_b = app.channels([second]);
  const claim = app.claim();
  app.complete_single_tool(claim, app.reply(claim, [read], only_b), only_b);
  const stale = app.access(claim, only_b);
  earlier.push(app.send(first, "another unread message"));
  const follow_up = app.send(second, "follow-up");
  assert.equal(app.prepare(claim, stale).kind, "reauthorize");
  const finish = app.reply(claim, [disposition], only_b);
  assert.deepEqual(finish.input.visible_input_refs, [b, follow_up]);
  app.complete_single_tool(claim, finish, only_b);

  const read_again = app.reply(claim, [read], only_b);
  assert.equal(read_again.input.active_input_ref, follow_up);
  app.complete_single_tool(claim, read_again, only_b);
  const late = app.send(second, "new feedback");
  const next = app.reply(claim, [disposition]);
  assert.equal(next.input.active_input_ref, follow_up);
  assert.deepEqual(next.input.visible_input_refs, [follow_up, late]);
  app.complete_single_tool(claim, next);

  for (const ref of [...earlier, late]) {
    const batch = app.reply(claim, [disposition]);
    assert.equal(batch.input.active_input_ref, ref);
    assert.ok(batch.input.visible_input_refs.length <= session_batch_limit);
    app.complete_single_tool(claim, batch);
  }
  assert.equal(app.finalize(claim), "succeeded");
});

for (const follower of [false, true]) {
  test(`Session revocation after registration leaves explicit recovery for ${follower ? "both senders" : "the sender"}`, t => {
    const app = setup_for_tests(t);
    const a = app.send(first, "first input");
    const b = follower && app.send(second, private_text);
    const old = app.claim();
    const batch = app.reply(old, [disposition]);
    const request = app.register(old, batch, 0);
    const saved = app.db.prepare("SELECT id,request_json,response_json,input_checkpoint_id,status FROM model_calls").get();
    const binding = app.db.prepare("SELECT id,run_id,incorporated_checkpoint_id FROM inbox_events WHERE run_id IS NOT NULL ORDER BY seq");
    const original = binding.all();
    const restarted = app.channels([second]);
    assert.throws(() => app.commit(request, restarted), /Expired core instance/);
    app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(Date.now(), old.run_ref);
    const claim = app.claim();
    assert.equal(claim.run_ref, old.run_ref);
    assert.throws(() => app.access(old, restarted), /Invalid or expired Run claim/);
    assert.throws(() => app.commit(request), /Invalid or expired Run claim/);
    const grant = app.access(claim, restarted);
    assert.equal(grant.allowed, false);
    assert.deepEqual(grant.receipts, []);
    app.prepare(claim, grant);
    const call = app.db.prepare("SELECT status,input_id FROM tool_calls WHERE id=?").get(request.host.tool_call_ref);
    assert.equal(call?.status, "failed");
    assert.equal(call.input_id, a);
    assert.equal(saved?.status, "succeeded");
    assert.deepEqual(app.db.prepare("SELECT id,request_json,response_json,input_checkpoint_id,status FROM model_calls").get(), saved);
    assert.deepEqual(binding.all(), original);
    const failure = app.result(a);
    assert.equal(failure?.state, "failed");
    assert.match(String(failure.notice), /放弃.*重发/u);
    assert.doesNotMatch(String(failure.notice), /\/(withdraw|finish)/u);
    app.assert_stopped();
    assert.equal(app.post(app.approve, undefined, "before").reason, "pending_text");
    assert.equal(app.withdraw(a, second).reason, "not_withdrawable");
    assert.equal(app.withdraw(a, first).state, "withdrawn");
    if (b) {
      assert.equal(app.post(app.approve).reason, "pending_text");
      const other = app.result(b);
      assert.equal(other?.state, "failed");
      assert.match(String(other.notice), /放弃.*重发/u);
      assert.doesNotMatch(String(other.notice), /\/(withdraw|finish)/u);
      assert.equal(app.withdraw(b, second).state, "withdrawn");
    }
    assert.equal(app.post(app.approve, undefined, "before").reason, "pending_text");
    app.assert_stopped();
  });
}

test("Session recovery keeps an ordinary input_not_eligible receipt distinct from a revoked registration", t => {
  const app = setup_for_tests(t);
  const a = app.send(first, "ineligible disposition");
  const claim = app.claim();
  const batch = app.reply(claim, [disposition]);
  const request = app.register(claim, batch, 0);
  const rejection = { kind: "rejected", reason: "input_not_eligible" };
  app.db.prepare("UPDATE tool_calls SET status='failed',error_json=?,finished_at=created_at WHERE id=?")
    .run(JSON.stringify(rejection), request.host.tool_call_ref);
  const grant = app.access(claim, app.channels([first]));
  assert.equal(grant.allowed, true);
  assert.deepEqual(grant.receipts.map(receipt => receipt.outcome), [rejection]);
  assert.equal(app.prepare(claim, grant).kind, "tools");
  assert.equal(app.complete(claim, batch), "completed");
  const next = app.prepare(claim);
  assert.equal(next.kind, "model");
  assert.equal(next.input.active_input_ref, a);
  assert.equal(app.result(a)?.state, "pending");
});

for (const alias of [false, true]) {
  test(`Session remembers a revoked ${alias ? "alias" : "registration"} across lost denial and renewed access`, t => {
    const app = setup_for_tests(t);
    const a = app.send(first, "preserve evidence");
    const old = app.claim();
    const unknown = { kind: "unknown", reason: "unavailable" };
    const evidence = { type: "tool_use", name: "record_evidence", id: "original", input: { kind: "evidence", content: {
      claim: "unverified report", sources: [{ kind: "current_input" }], event_time: unknown, published_time: unknown,
      acquired_time: unknown, market: { kind: "not_applicable", reason: "no quote" },
      verification: { kind: "unverified", limitations: "single report" }, assessments: [], dependents: [],
    } } };
    const batch = app.reply(old, [evidence, alias ? { ...evidence, id: "alias" } : read, disposition]);
    assert.equal(app.commit(app.register(old, batch, 0)).outcome.kind, "accepted");
    const original = app.db.prepare("SELECT * FROM tool_calls").get();
    const registered = app.register(old, batch, 1);
    const denied = app.channels([]);
    const grant = app.access(old, denied);
    assert.equal(grant.allowed, false);
    assert.deepEqual(grant.receipts, []);
    assert.deepEqual(app.access(old, denied), grant);
    assert.throws(() => app.commit(registered), /Revoked Session tool batch/);
    assert.throws(() => app.register(old, batch, 2), /Revoked Session tool batch/);
    app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(Date.now(), old.run_ref);
    const claim = app.claim();
    const restored = app.channels([first]);
    const retry = app.access(claim, restored);
    assert.equal(retry.allowed, false);
    assert.deepEqual(retry.receipts, []);
    assert.equal(app.prepare(claim, retry).kind, "blocked");
    assert.throws(() => app.commit(registered));
    assert.deepEqual(app.db.prepare("SELECT * FROM tool_calls WHERE id=?").get(original?.id ?? null), original);
    assert.equal(app.db.prepare("SELECT status FROM tool_calls WHERE id=?").get(registered.host.tool_call_ref)?.status,
      alias ? "succeeded" : "failed");
    assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='evidence'").get()?.n, 1);
    assert.equal(app.withdraw(a, first).reason, "not_withdrawable");
    const evidence_ref = app.db.prepare("SELECT id FROM context_records WHERE kind='evidence'").get()?.id;
    const now = Date.now();
    const key = `telegram:failed:${a}`;
    const text = z.string().parse(app.result(a)?.notice);
    assert.match(text, /已保存 1 条记录.*保留.*结束/u);
    assert.doesNotMatch(text, /\/(withdraw|finish)/u);
    enqueue_message(app.db, { scope_id: app.scope_ref, key, target, text, now });
    const id = z.uuid().parse(app.db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?").get(key)?.id);
    const owner = randomUUID();
    const initial = claim_session_reply_for_tests(app, id, owner, now);
    assert.deepEqual(JSON.parse(initial.content_json), { text, recovery: { kind: "finish_text", input_ref: a } });
    database_operations.record_outbox_outcome.run(app.db, { id, owner, now, claim_generation: initial.claim_generation,
      outcome: { kind: "rejected", reason: "remote_rejected", retry_at: now + 1000 } });
    const dispatch = claim_session_reply_for_tests(app, id, owner, now + 1000);
    assert.equal(dispatch.id, id);
    assert.equal(dispatch.attempts, 2);
    assert.equal(dispatch.content_json, initial.content_json);
    const identity = { id, owner, source, claim_generation: 2 };
    assert.equal(database_operations.is_outbox_claim_current.run(app.db, { ...identity, users: [first] }), true);
    assert.equal(database_operations.is_outbox_claim_current.run(app.db, { ...identity, users: [second] }), false);
    const button = { kind: "recovery", session_ref: app.session_ref, action: "finish_text", input_ref: a, message_id: 701 };
    assert.equal(app.command(button, first).reason, "invalid_display");
    database_operations.record_outbox_outcome.run(app.db, { id, owner, now: now + 1000, claim_generation: 2,
      outcome: { kind: "sent", remote_id: "701" } });
    const done = app.command(button, first);
    assert.equal(done.state, "finished");
    assert.deepEqual(done.retained_refs, [evidence_ref]);
    app.assert_stopped();
  });
}

test("Restarted core rejects a saved disposition and agent sends only fresh text to the model", async t => {
  const tg = await create_telegram_fixture_for_tests(t, 123);
  const fixture = await create_core_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const first_core = await fixture.start({ ...tools, ...tg.env_for_database(fixture.db) });
  const app = setup_for_tests(t, fixture.db);
  const a = app.send(first, "original request");
  const b = app.send(second, private_text);
  const claim = app.claim();
  const batch = app.reply(claim, [{ type: "text", text: private_text }, disposition]);
  const post = (path: string, body: object) => fetch(`http://127.0.0.1:${tools.TOOL_RUNTIME_PORT}/v1/${path}`, {
    method: "POST", headers: { authorization: `Bearer ${tools.TOOL_RUNTIME_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });
  const { scope, run_ref, claim_generation } = claim;
  const response = await post("session/access", { scope, run_ref, claim_generation });
  const { core_instance } = z.object({ allowed: z.literal(true), core_instance: z.uuid() }).parse(await response.json());
  const request = app.register(claim, batch, 0, app.channels([first, second], core_instance));
  first_core.child.kill("SIGKILL");
  assert.equal((await first_core.finished).signal, "SIGKILL");
  await fixture.start({ ...tools, ...tg.env_for_database(fixture.db), TELEGRAM_ALLOWED_USER_IDS: first });
  const denied = await post("tools", request);
  assert.equal(denied.status, 403);
  await denied.body?.cancel();
  app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(Date.now(), run_ref);
  const fresh = app.send(first, "fresh message");
  const requests: string[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(Buffer.concat(chunks).toString());
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model: "synthetic", role: "assistant", type: "message", id: randomUUID(),
      usage: { input_tokens: 5, output_tokens: 8 }, stop_reason: "end_turn", content: [{ type: "text", text: "fresh answer" }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: fixture.db,
    TEST_MODEL_KEY: randomUUID(), TEST_MODEL: "synthetic", TEST_MODEL_URL: `http://127.0.0.1:${address.port}` });
  try {
    await wait_for_for_tests(() => [...tg.messages.values()].some(message => message.text === "fresh answer"), 8000);
    assert.equal(app.result(a)?.state, "failed");
    assert.equal(app.result(b)?.state, "failed");
    assert.equal(app.result(fresh)?.state, "reply");
    assert.equal(requests.length, 1);
    assert.match(String(requests[0]), /fresh message/);
    assert.doesNotMatch(String(requests[0]), /original request|second sender private text|obsolete answer/);
    assert.ok(!tg.calls.some(call => String(call.args.text).includes("obsolete answer")));
    assert.equal(app.post(app.approve).reason, "pending_text");
  } finally {
    agent.child.kill("SIGTERM");
    await agent.finished;
    model.close();
    model.closeAllConnections();
  }
});

test("WebFetch continues the retained source across Core restart and denies revoked access", async t => {
  const tg = await create_telegram_fixture_for_tests(t, 123);
  const fixture = await create_core_fixture_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(),
    NODE_OPTIONS: "--import=./tests/scenarios/public-research-transport.mjs", ...tg.env_for_database(fixture.db) };
  const body = `${"a".repeat(8000)}${"b".repeat(8000)}original tail`;
  async function start_core(text: string, users = `${first},${second}`) {
    return fixture.start({ ...runtime, HRAFN_TEST_RESEARCH_BODY: text, TELEGRAM_ALLOWED_USER_IDS: users }, "src/bootstrap/role-process.ts");
  }
  async function restart_core(core: Awaited<ReturnType<typeof start_core>>, users?: string) {
    core.child.kill("SIGTERM");
    await core.finished;
    return start_core("replacement document must not be read", users);
  }
  const before = await start_core(body);
  const app = setup_for_tests(t, fixture.db);
  const input_ref = app.send(first, "Check the entire statement as of the decision cutoff");
  const claim = app.claim();
  const { scope, run_ref, claim_generation } = claim;
  const work = { scope, run_ref, claim_generation };
  const post = (path: string, body: object) => fetch(`http://127.0.0.1:${runtime.TOOL_RUNTIME_PORT}/v1/${path}`, {
    method: "POST", headers: { authorization: `Bearer ${runtime.TOOL_RUNTIME_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });
  async function get_access() {
    const response = await post("session/access", work);
    assert.equal(response.status, 200);
    return z.object({ core_instance: z.uuid(), allowed: z.boolean(), receipts: z.array(session_receipt) }).parse(await response.json());
  }
  function make_request(batch: ToolBatch, core_instance: string) {
    const call = batch.tools[0]!;
    return session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
      host: { ...work, core_instance, input_ref, tool_call_ref: call.tool_call_ref, model_call_ref: batch.model_call_ref } });
  }
  async function get_page(request: ReturnType<typeof make_request>) {
    const response = await post("tools", request);
    assert.equal(response.status, 200);
    const { outcome } = session_receipt.parse(await response.json());
    assert.equal(outcome.kind, "accepted");
    return web_fetch_page.parse(outcome.value);
  }
  const access = await get_access();
  assert.ok(access.allowed);
  const url = "https://www.federalreserve.gov/newsevents/pressreleases/monetary20250101a.htm";
  const cutoff = Date.UTC(2020, 0, 1);
  const fetch_batch = app.reply(claim, [{ type: "tool_use", id: "head", name: "web_fetch", input: { url, known_at_ms: cutoff } }]);
  const fetch_request = make_request(fetch_batch, access.core_instance);
  const head = await get_page(fetch_request);
  assert.equal(head.text, body.slice(0, 8000));
  const recovered = await get_access();
  assert.equal(recovered.receipts.length, 1);
  assert.deepEqual(recovered.receipts[0]?.outcome, { kind: "accepted", value: head });
  assert.equal(app.complete(claim, fetch_batch), "completed");

  const after = await restart_core(before);
  app.reopen_for_tests();
  const resumed = await get_access();
  assert.ok(resumed.allowed);
  assert.notEqual(resumed.core_instance, access.core_instance);
  const next = app.reply(claim, [{ type: "tool_use", id: "middle", name: "read_web_fetch", input: { page_ref: head.coverage.next_page_ref } }]);
  const old_instance = await post("tools", make_request(next, access.core_instance));
  assert.equal(old_instance.status, 403);
  await old_instance.body?.cancel();
  const middle = await get_page(make_request(next, resumed.core_instance));
  assert.equal(middle.text, body.slice(8000, 16000));
  assert.equal(middle.coverage.snapshot_ref, head.coverage.snapshot_ref);
  assert.equal(middle.retrieved_at_ms, head.retrieved_at_ms);
  assert.equal(middle.known_at_ms, cutoff);
  assert.equal(app.complete(claim, next), "completed");
  assert.doesNotMatch(after.stdout, /research_fixture_read/);

  const last = app.reply(claim, [{ type: "tool_use", id: "tail", name: "read_web_fetch", input: { page_ref: middle.coverage.next_page_ref } }]);
  const pending = app.register(claim, last, 0, app.channels([first, second], resumed.core_instance));
  const revoked_core = await restart_core(after, second);
  const denied = await get_access();
  assert.equal(denied.allowed, false);
  assert.deepEqual(denied.receipts, []);
  const reply = await post("tools", make_request(last, denied.core_instance));
  assert.equal(reply.status, 403);
  await reply.body?.cancel();
  const saved = app.db.prepare("SELECT status,result_json,error_json FROM tool_calls WHERE id=?").get(pending.host.tool_call_ref);
  assert.deepEqual({ ...saved }, { status: "failed", result_json: null, error_json: '{"kind":"rejected","reason":"input_not_eligible"}' });
  assert.doesNotMatch(revoked_core.stdout, /research_fixture_read/);
  const restored_core = await restart_core(revoked_core);
  const restored = await get_access();
  assert.equal(restored.allowed, false);
  assert.deepEqual(restored.receipts, []);
  assert.doesNotMatch(restored_core.stdout, /research_fixture_read/);
  t.diagnostic("Restarted Core returned original [8000,16000) with zero source reads. Revocation returned HTTP 403 and restoring access left the denied batch without receipts.");
});

test("WebFetch rereads only delivered pages for the same speaker and rejects recovery after revocation", t => {
  const app = setup_for_tests(t);
  const url = "https://www.federalreserve.gov/newsevents/pressreleases/monetary20250101a.htm";
  const known_at_ms = Date.UTC(2020, 0, 1);
  const source_input_ref = app.send(first, "Read the first page of the statement");
  const source_claim = app.claim();
  const read_tool = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
  const fetch = app.reply(source_claim, [read_tool("fetch", "web_fetch", { url, known_at_ms })]);
  const server = app.channels([first, second]);
  const request = app.register(source_claim, fetch, 0, server);
  const first_page = "a".repeat(8000);
  const retrieved_at_ms = Date.now();
  const { mode, run } = session_operations.commit_session_tool;
  const streamed = run_transaction(app.db, mode, 1, undefined, () => run(app.db, { ...server, request, research_result: {
    research_tool: "web_fetch", source: "fed", feed_url: "https://www.federalreserve.gov/feeds/press_monetary.xml",
    retrieved_at_ms, known_at_ms, observed_after_cutoff: true, untrusted: true,
    item: { url, title: "Synthetic statement", published_at_ms: null, updated_at_ms: null, publication: "unknown", latest_update: "unknown" },
    text: first_page + "Retained but unread tail",
  } }));
  assert.equal(streamed.outcome.kind, "accepted");
  const head = web_fetch_page.parse(streamed.outcome.value);
  assert.equal(app.complete(source_claim, fetch), "completed");
  app.complete_single_tool(source_claim, app.reply(source_claim, [disposition]));
  assert.equal(app.finalize(source_claim), "succeeded");
  const delivery_time = Date.now();
  const owner = randomUUID();
  const message_ref = z.uuid().parse(app.db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?")
    .get(`telegram:reply:${source_input_ref}`)?.id);
  const delivery = claim_session_reply_for_tests(app, message_ref, owner, delivery_time);
  database_operations.record_outbox_outcome.run(app.db, { id: message_ref, owner, now: delivery_time,
    claim_generation: delivery.claim_generation, outcome: { kind: "sent", remote_id: "701" } });

  const reread = (id: string, input = {}) => read_tool(id, "read_web_fetch", { source_input_ref, url, ...input });
  app.send(second, "Try to read the other speaker's page");
  const foreign_claim = app.claim();
  const foreign = app.reply(foreign_claim, [reread("foreign")]);
  const rejected = { kind: "rejected", reason: "invalid_reference" };
  assert.deepEqual(app.commit(app.register(foreign_claim, foreign, 0)).outcome, rejected);
  assert.equal(app.complete(foreign_claim, foreign), "completed");
  app.complete_single_tool(foreign_claim, app.reply(foreign_claim, [disposition]));
  assert.equal(app.finalize(foreign_claim), "succeeded");

  app.send(first, "Check the original page and whether the tail was read");
  const claim = app.claim();
  const batch = app.reply(claim, [reread("last"), reread("missing", { start: head.coverage.end }),
    read_tool("old-token", "read_web_fetch", { page_ref: head.coverage.next_page_ref }),
    reread("pending", { start: 0 })], server);
  const saved = app.commit(app.register(claim, batch, 0, server), server);
  assert.deepEqual(saved.outcome, { kind: "accepted", value: { ...head, research_tool: "read_web_fetch", source_input_ref,
    coverage: { ...head.coverage, next_page_ref: null } } });
  assert.equal(head.text, first_page);
  assert.deepEqual(app.commit(app.register(claim, batch, 1, server), server).outcome, rejected);
  assert.deepEqual(app.commit(app.register(claim, batch, 2, server), server).outcome, rejected);
  const pending = app.register(claim, batch, 3, server);
  assert.ok(app.access(claim, server).receipts.some(receipt => receipt.tool_call_ref === saved.tool_call_ref));
  const revoked = app.access(claim, app.channels([second], server.core_instance));
  assert.equal(revoked.allowed, false);
  assert.deepEqual(revoked.receipts, []);
  assert.throws(() => app.commit(pending, server), /Revoked Session tool batch/);
  assert.equal(app.access(claim, server).allowed, false);
  assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls WHERE tool_name='web_fetch'").get()?.n, 1);
});

test("Session completion after a lost denial cannot resume the rejected conversation", t => {
  const app = setup_for_tests(t);
  const a = app.send(first, "original question");
  const old = app.claim();
  const batch = app.reply(old, [read]);
  app.register(old, batch, 0);
  assert.equal(app.access(old, app.channels([])).allowed, false);
  app.complete(old, batch);
  assert.equal(app.result(a)?.state, "failed");
  app.assert_stopped();
  assert.equal(app.withdraw(a, first).state, "withdrawn");
});

test("Session revocation and the local registration roll back together on interruption", t => {
  const app = setup_for_tests(t);
  app.send(first, "rollback");
  const claim = app.claim();
  const batch = app.reply(claim, [read]);
  app.register(claim, batch, 0);
  assert.throws(() => app.interrupt_access(claim), /synthetic interruption/);
  assert.equal(app.db.prepare("SELECT status FROM tool_calls").get()?.status, "running");
  assert.equal(app.db.prepare("SELECT error_json FROM agent_runs").get()?.error_json, null);
  assert.equal(app.access(claim).allowed, true);
  const grant = app.access(claim, app.channels([]));
  assert.equal(grant.allowed, false);
  assert.equal(app.prepare(claim, grant).kind, "blocked");
  app.assert_stopped();
});

test("Session recovery never treats an unknown outcome as an aborted registration", t => {
  const app = setup_for_tests(t);
  const a = app.send(first, "unknown outcome");
  const claim = app.claim();
  const batch = app.reply(claim, [read]);
  const request = app.register(claim, batch, 0);
  app.db.prepare("UPDATE tool_calls SET status='response_lost',finished_at=created_at WHERE id=?").run(request.host.tool_call_ref);
  const before = app.db.prepare("SELECT * FROM tool_calls").get();
  assert.equal(app.prepare(claim, app.access(claim, app.channels([]))).kind, "blocked");
  assert.deepEqual(app.db.prepare("SELECT * FROM tool_calls").get(), before);
  assert.equal(app.withdraw(a, first).reason, "not_withdrawable");
  assert.equal(app.post(app.approve).reason, "pending_text");
  app.assert_stopped();
});

test("Session access rechecks the whole saved request before recovering a pending disposition", t => {
  const app = setup_for_tests(t);
  const a = app.send(first, "first input");
  const b = app.send(second, private_text);
  const claim = app.claim();
  const batch = app.reply(claim, [read, disposition]);
  assert.equal(app.commit(app.register(claim, batch, 0)).outcome.kind, "accepted");
  const grant = app.access(claim, app.channels([first]));
  assert.equal(grant.allowed, false);
  assert.deepEqual(grant.receipts, []);
  app.prepare(claim, grant);
  assert.deepEqual(app.db.prepare("SELECT status FROM tool_calls").all().map(row => row.status), ["succeeded"]);
  assert.equal(app.withdraw(a, first).state, "withdrawn");
  assert.equal(app.withdraw(b, second).state, "withdrawn");
  app.assert_stopped();
});

const history_tool = (name: string, input: object = {}, id = name) => ({ type: "tool_use", id, name, input });

test("Core refuses a spot depth call outside the bound research catalog", t => {
  const app = setup_for_tests(t, undefined, true, "http");
  const input_ref = app.send("api-operator", "/attribute {}", "http");
  const claim = app.claim();
  const batch = app.reply(claim, [history_tool("get_spot_order_book", { symbol: "BTCUSDT" })]);
  assert.throws(() => app.register(claim, batch, 0), /Research tool unavailable for this input/);
  assert.deepEqual(app.db.prepare("SELECT tool_name FROM tool_calls WHERE input_id=?").all(input_ref), []);
});
const history_text = (text: string) => ({ type: "text", text });
type HistoryFixture = ReturnType<typeof setup_for_tests>;

function history_result(receipt: ReturnType<HistoryFixture["commit"]>) {
  assert.equal(receipt.outcome.kind, "accepted");
  assert.ok("context_json" in receipt.outcome.value);
  return JSON.parse(receipt.outcome.value.context_json);
}

function history_record(app: HistoryFixture, kind: string, content: object, options: { session?: string; scope?: object;
  account?: string; predecessor?: string; source?: string; created_at_ms?: number; observed_at_ms?: number } = {}) {
  const ref = randomUUID();
  app.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,supersedes_id,scope_json,source,revision,
    content_json,schema_version,created_at,observed_at) VALUES (?,?,?,?,?,?,?,?,?,1,?,?)`)
    .run(ref, kind, options.session ?? app.session_ref, options.account ?? null, options.predecessor ?? null,
      JSON.stringify(options.scope ?? {}), options.source ?? "synthetic", options.predecessor ? 2 : 1,
      JSON.stringify(content), options.created_at_ms ?? Date.now() - 5, options.observed_at_ms ?? null);
  return { record_ref: ref, revision: options.predecessor ? 2 : 1 };
}

test("Session regeneration sees only the sender's exact later evidence receipt", t => {
  const app = setup_for_tests(t);
  const active = app.send(first, "review evidence");
  const other = app.send(second, "review independently");
  const unknown = { kind: "unknown", reason: "not supplied" };
  const saved = app.post({ kind: "record_evidence", args: { kind: "evidence", content: {
    claim: "new evidence for the first sender", sources: [{ kind: "current_input" }],
    event_time: unknown, published_time: unknown, acquired_time: unknown,
    market: { kind: "not_applicable", reason: "no quote" },
    verification: { kind: "unverified", limitations: "single report" }, assessments: [], dependents: [],
  } } }, first);
  assert.equal(saved.state, "recorded");
  const input_ref = z.uuid().parse(saved.input_ref);
  const later = app.send(first, "future message");
  for (const [kind, origin] of [["memory", input_ref], ["evidence", input_ref], ["evidence", later]] as const) {
    history_record(app, kind, { input_ref: origin, content: { claim: "unrelated" } }, { source: "user" });
  }
  const visible = (id: string) => build_session_context(app.db, app.session_ref, app.scope_ref, id).records
    .map(row => row.record_ref);
  assert.deepEqual(visible(active), [saved.record_ref]);
  assert.deepEqual(visible(other), []);
});

function confirm_history_command(app: HistoryFixture, command: object) {
  return app.post(z.looseObject({}).parse(app.post(command).approve));
}

function create_history_version(app: HistoryFixture, session = app.session_ref) {
  const post = (command: object) => app.command({ kind: "command", session_ref: session, command });
  const draft = post({ kind: "system_version", content: { trading_logic: "Synthetic rules",
    entry_exit_conditions: "Synthetic entry", position_management: "Synthetic limits" } });
  return z.uuid().parse(post(z.looseObject({}).parse(draft.approve)).version_ref);
}

const from_current_input = [{ kind: "current_input" }];
const memory_receipt = z.object({ record_ref: z.uuid(), revision: z.int().positive() });

function save_memory_for_tests(app: HistoryFixture, text: string, content: string) {
  const input_ref = app.send(first, text);
  const claim = app.claim();
  const batch = app.reply(claim, [history_tool("record_memory", { target: { kind: "create" }, sources: from_current_input,
    quote: text, content }), disposition]);
  const receipt = app.commit(app.register(claim, batch, 0)).outcome;
  assert.equal(receipt.kind, "accepted");
  assert.equal(app.commit(app.register(claim, batch, 1)).outcome.kind, "accepted");
  assert.equal(app.complete(claim, batch), "completed");
  assert.equal(app.finalize(claim), "succeeded");
  return { ...memory_receipt.parse(receipt.value), input_ref };
}

test("Session replaces and closes current memory while recovering its own original read and receipt", t => {
  const directory = mkdtempSync(join(import.meta.dirname, ".memory-recovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const app = setup_for_tests(t, join(directory, "core.sqlite"), true);
  create_history_version(app);
  const original = save_memory_for_tests(app, "均线周期用10", "均线周期用10");
  const independent = save_memory_for_tests(app, "入场用12", "入场用12");
  const quote = "把均线周期10改成12";
  const active = app.send(first, quote);
  const claim = app.claim();
  const search = app.reply(claim, [history_tool("search_context", { query: "均线周期用10" })]);
  const old_search = history_result(app.commit(app.register(claim, search, 0)));
  const old_matches = old_search.matches.filter((match: { excerpt: string }) => match.excerpt === "均线周期用10");
  assert.equal(old_matches.length, 1);
  const original_sources = [old_matches[0], ...old_matches[0].sources ?? []];
  assert.ok(original_sources.some(match => match.source?.record_ref === original.record_ref && match.source.revision === 1));
  assert.equal(app.complete(claim, search), "completed");
  const change = { target: { kind: "replace", record_ref: original.record_ref, expected_revision: 1 }, sources: from_current_input,
    quote, content: "均线周期用12" };
  const revision = app.reply(claim, [history_tool("record_memory", change), history_tool("record_memory", change, "duplicate"),
    history_tool("build_session_context"), disposition]);
  const replace = app.register(claim, revision, 0);
  const saved = app.commit(replace);
  assert.equal(saved.outcome.kind, "accepted", JSON.stringify(saved.outcome));
  const replacement = memory_receipt.parse(saved.outcome.value);
  assert.equal(replacement.revision, 2);
  app.reopen_for_tests();
  const restarted = app.channels([first, second]);
  assert.deepEqual(app.access(claim, restarted).receipts, [saved]);
  assert.deepEqual(app.commit(app.register(claim, revision, 0, restarted), restarted), saved);
  const duplicate = app.commit(app.register(claim, revision, 1, restarted), restarted);
  assert.deepEqual(duplicate.outcome, { kind: "duplicate", canonical_tool_call_ref: saved.tool_call_ref, result: saved.outcome });
  const current = history_result(app.commit(app.register(claim, revision, 2, restarted), restarted));
  assert.ok(current.records.some((row: { record_ref: string }) => row.record_ref === replacement.record_ref));
  assert.ok(current.records.some((row: { record_ref: string }) => row.record_ref === independent.record_ref));
  assert.ok(!current.records.some((row: { record_ref: string }) => row.record_ref === original.record_ref));
  assert.equal(app.commit(app.register(claim, revision, 3, restarted), restarted).outcome.kind, "accepted");
  assert.equal(app.complete(claim, revision), "completed");
  assert.equal(app.finalize(claim), "succeeded");
  assert.equal(get_input_memory_failure(app.db, active), undefined);
  assert.equal(get_readable_record(app.db, app.session_ref, original, active)?.successor_ref, replacement.record_ref);

  const close_quote = "停用这项均线偏好";
  const closing = app.send(first, close_quote);
  const close_claim = app.claim();
  const close = app.reply(close_claim, [history_tool("record_memory", { target: { kind: "close", record_ref: replacement.record_ref,
    expected_revision: 2 }, sources: from_current_input, quote: close_quote }), disposition]);
  const closed = app.commit(app.register(close_claim, close, 0)).outcome;
  assert.equal(closed.kind, "accepted");
  const tombstone = memory_receipt.parse(closed.value);
  assert.equal(tombstone.revision, 3);
  assert.equal(app.commit(app.register(close_claim, close, 1)).outcome.kind, "accepted");
  assert.equal(app.complete(close_claim, close), "completed");
  assert.equal(get_input_memory_failure(app.db, closing), undefined);
  assert.equal(get_readable_record(app.db, app.session_ref, replacement, closing)?.successor_ref, tombstone.record_ref);
  assert.equal(get_readable_record(app.db, app.session_ref, tombstone, closing)?.supersedes_id, replacement.record_ref);
  const records = build_session_context(app.db, app.session_ref, app.scope_ref, closing).records;
  assert.deepEqual(records.filter(row => row.kind === "memory").map(row => row.record_ref), [independent.record_ref]);
  assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE supersedes_id=?").get(original.record_ref)?.n, 1);
});

for (const [kind, independent] of [["replace", false], ["close", true]] as const) {
  test(`Session Memory ${kind} retries the same target revision and ${independent ? "keeps an independent proposal block" : "allows a proposal"}`, t => {
    const app = setup_for_tests(t);
    const version_ref = create_history_version(app);
    const binding = app.post(app.approve);
    assert.equal(binding.state, "active");
    const original = save_memory_for_tests(app, "记住入场判断", "原入场判断");
    const other = save_memory_for_tests(app, "记住退出判断", "原退出判断");
    const quote = "更新这项判断";
    const input_ref = app.send(first, `${quote}，再拟订一项订单`);
    const claim = app.claim();
    const args = { target: { kind, record_ref: original.record_ref, expected_revision: 2 }, sources: from_current_input, quote,
      ...(kind === "replace" && { content: "新的判断" }) };
    const attempts = [history_tool("record_memory", args, "stale")];
    if (independent) attempts.push(history_tool("record_memory", { ...args, target: { ...args.target, record_ref: other.record_ref } }, "other-target"));
    const failed = app.reply(claim, attempts);
    const rejection = { kind: "rejected", reason: "invalid_reference" };
    for (const index of attempts.keys()) assert.deepEqual(app.commit(app.register(claim, failed, index)).outcome, rejection);
    assert.deepEqual(get_input_memory_failure(app.db, input_ref), { saved: 0, failed: attempts.length, unavailable: 0 });
    assert.equal(app.complete(claim, failed), "completed");

    const corrected = { ...args, target: { ...args.target, expected_revision: original.revision } };
    const retried = app.reply(claim, [history_tool("record_memory", corrected, "corrected"), history_tool("record_memory", corrected, "replay")]);
    const request = app.register(claim, retried, 0);
    const saved = app.commit(request);
    assert.equal(saved.outcome.kind, "accepted");
    const successor = memory_receipt.parse(saved.outcome.value);
    assert.equal(successor.revision, original.revision + 1);
    assert.deepEqual(app.commit(request), saved);
    assert.deepEqual(app.commit(app.register(claim, retried, 1)).outcome,
      { kind: "duplicate", canonical_tool_call_ref: saved.tool_call_ref, result: saved.outcome });
    assert.equal(get_readable_record(app.db, app.session_ref, original, input_ref)?.successor_ref, successor.record_ref);
    assert.equal(get_readable_record(app.db, app.session_ref, other, input_ref)?.successor_ref, null);
    assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE supersedes_id=?").get(original.record_ref)?.n, 1);
    assert.deepEqual(get_input_memory_failure(app.db, input_ref), independent ? { saved: 1, failed: 1, unavailable: 0 } : undefined);
    assert.equal(app.complete(claim, retried), "completed");

    const intent = order_intent.parse({ action: "place", account_ref: "demo-empty", binding_ref: binding.binding_ref,
      system_version_ref: version_ref, market: "BTC", side: "buy", position_effect: "increase", method: { kind: "market" },
      protections: [], quantity: { kind: "absolute", quantity: "0.125", unit: "BTC" }, account_impact: "Synthetic proposal" });
    const core = app.channels([first]);
    const simulation = { ...core, simulate: true };
    const proposal = app.reply(claim, [history_tool("create_proposal", { items: [{ kind: "order", intent }] })], core);
    const outcome = app.commit(app.register(claim, proposal, 0, core), simulation).outcome;
    if (independent) assert.deepEqual(outcome, rejection);
    else assert.equal(outcome.kind, "accepted");
    assert.equal(app.db.prepare("SELECT count(*) n FROM proposal_items WHERE kind='order'").get()?.n, independent ? 0 : 1);
    assert.equal(app.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  });
}

test("Session Memory retries preserve failures from a different system version", t => {
  const app = setup_for_tests(t);
  const version_ref = create_history_version(app);
  app.db.prepare("UPDATE trading_sessions SET default_version_id=NULL WHERE id=?").run(app.session_ref);
  const quote = "记住这项判断";
  const input_ref = app.send(first, quote);
  const claim = app.claim();
  const save = history_tool("record_memory", { target: { kind: "create" }, sources: from_current_input, quote, content: "偏好" });
  const old = app.reply(claim, [save]);
  const request = app.register(claim, old, 0);
  app.db.prepare("UPDATE trading_sessions SET default_version_id=? WHERE id=?").run(version_ref, app.session_ref);
  assert.deepEqual(app.commit(request).outcome, { kind: "rejected", reason: "item_not_applicable" });
  assert.equal(app.complete(claim, old), "completed");
  app.complete_single_tool(claim, app.reply(claim, [save]));
  assert.deepEqual(get_input_memory_failure(app.db, input_ref), { saved: 1, failed: 1, unavailable: 0 });
});

for (const mode of ["wrong author", "stale revision", "competing successor", "unrelated successor", "revoked caller"] as const) {
  test(`Session memory revision preserves authorization and current versions (${mode})`, t => {
    const app = setup_for_tests(t);
    const version_ref = create_history_version(app);
    const original = save_memory_for_tests(app, "出口判断原文", "出口判断原文");
    const independent = save_memory_for_tests(app, "入场判断原文", "入场判断原文");
    const quote = "更正出口判断";
    const input_ref = app.send(mode === "wrong author" ? second : first, quote);
    const claim = app.claim();
    const args = { target: { kind: "replace", record_ref: original.record_ref, expected_revision: mode === "stale revision" ? 2 : 1 },
      sources: from_current_input, quote, content: "出口判断已更正" };
    const batch = app.reply(claim, [history_tool("record_memory", args), history_tool("record_memory", args, "retry"), disposition]);
    const first_call = app.register(claim, batch, 0);
    const competing = (old: typeof original) => history_record(app, "memory", { content: "旁路更正", input_ref: old.input_ref },
      { predecessor: old.record_ref, scope: { system_version_ref: version_ref } });
    if (mode === "competing successor") competing(original);
    const original_result = app.commit(first_call);
    if (mode === "unrelated successor" || mode === "revoked caller") {
      assert.equal(original_result.outcome.kind, "accepted");
      const alias = app.register(claim, batch, 1);
      if (mode === "unrelated successor") {
        competing(independent);
        assert.deepEqual(app.commit(first_call).outcome, { kind: "rejected", reason: "item_not_applicable" });
        assert.deepEqual(app.commit(alias).outcome, { kind: "rejected", reason: "item_not_applicable" });
      } else {
        const no_access = app.channels([second]);
        assert.throws(() => app.commit({ ...alias, host: { ...alias.host, core_instance: no_access.core_instance } }, no_access),
          /Ineligible Session input/);
        const lost = app.access(claim, no_access);
        assert.equal(lost.allowed, false);
        assert.deepEqual(lost.receipts, []);
        assert.throws(() => app.commit(first_call), /Revoked Session tool batch/);
      }
      const result = app.access(claim);
      assert.equal(result.allowed, false);
      assert.deepEqual(result.receipts, []);
      assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE supersedes_id=?").get(original.record_ref)?.n, 1);
    } else {
      assert.deepEqual(original_result.outcome, { kind: "rejected", reason: mode === "competing successor" ? "item_not_applicable" : "invalid_reference" });
      assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE content_json->>'$.input_ref'=?").get(input_ref)?.n, 0);
    }
  });
}

test("Session rolls back a revision and its excerpt when storing the tool receipt fails", t => {
  const app = setup_for_tests(t);
  create_history_version(app);
  const original = save_memory_for_tests(app, "保留最初参数", "最初参数");
  const quote = "关闭这个参数";
  const input_ref = app.send(first, quote);
  const claim = app.claim();
  const batch = app.reply(claim, [history_tool("record_memory", { target: { kind: "close", record_ref: original.record_ref,
    expected_revision: 1 }, sources: from_current_input, quote })]);
  const request = app.register(claim, batch, 0);
  app.db.exec(`CREATE TEMP TRIGGER fail_memory_receipt BEFORE UPDATE ON tool_calls
    WHEN NEW.tool_name='record_memory' AND NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'synthetic receipt fault'); END`);
  assert.throws(() => app.commit(request), /synthetic receipt fault/);
  assert.equal(app.db.prepare("SELECT status FROM tool_calls WHERE id=?").get(request.host.tool_call_ref)?.status, "running");
  assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE content_json->>'$.input_ref'=?").get(input_ref)?.n, 0);
  assert.equal(get_readable_record(app.db, app.session_ref, original, input_ref)?.successor_ref, null);
  app.db.exec("DROP TRIGGER fail_memory_receipt");
  const saved = app.commit(request);
  assert.equal(saved.outcome.kind, "accepted");
  assert.deepEqual(app.commit(request), saved);
  assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE content_json->>'$.input_ref'=?").get(input_ref)?.n, 2);
});

test("Model evidence resolves exact sources and targets before activating only dependent Watches", t => {
  const app = setup_for_tests(t);
  const version_ref = create_history_version(app);
  const target = history_record(app, "evidence", { content: { claim: "收盘支撑仍有效" } });
  const unrelated = history_record(app, "evidence", { content: { claim: "独立市场假设" } });
  const market_source = history_record(app, "observation", { content: { claim: "市场收盘样本" } });
  const register_watch = (basis: typeof target) => {
    const result = app.post({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
      system_version_ref: version_ref, scope: { kind: "session", session_ref: app.session_ref }, basis: [basis],
      purpose: "验证依赖", condition: "前低", trigger: { kind: "candle_close", instrument: "BTC", interval: "15m" } } } }, first);
    assert.equal(result.state, "registered");
    const watch_ref = z.uuid().parse(result.watch_ref);
    const row = app.db.prepare("SELECT id watch_ref,revision,intent_json,created_at FROM watches WHERE id=?").get(watch_ref);
    assert.ok(row);
    assert.equal(session_operations.record_registration.run(app.db, { ...row, now: Date.now(), market_watch: true }), true);
    return watch_ref;
  };
  const dependent = register_watch(target);
  register_watch(unrelated);
  const retired = register_watch(target);
  assert.equal(app.post({ kind: "cancel_watch", args: { kind: "observation", watch_ref: retired, expected_revision: 2,
    reason: "取消独立观察" } }, first).state, "cancelled");
  const other_input = app.send(second, "仅另一发言者所见");
  const other_claim = app.claim();
  app.complete_single_tool(other_claim, app.reply(other_claim, [history_text("收到")]));
  assert.equal(app.finalize(other_claim), "succeeded");
  const private_source = history_record(app, "evidence", { input_ref: other_input, content: { claim: "私有记录" } });
  const input_ref = app.send(first, "新市场样本改变了先前判断");
  const claim = app.claim();
  const unknown = { kind: "unknown", reason: "样本未提供" };
  const claim_text = "完整小时收盘低于旧支撑";
  const assessment = (relation: string, source = market_source, against = target) => ({ kind: "evidence", content: {
    claim: claim_text, sources: [{ kind: "record", source }], event_time: unknown, published_time: unknown, acquired_time: unknown,
    market: { kind: "market", venue: "synthetic", instrument: "BTC", basis: "mark", description: "小时收盘" },
    verification: { kind: "unverified", limitations: "单个来源" },
    assessments: [{ relation, target: { kind: "record", source: against }, reason: "重新评估此前支撑假设" }], dependents: [],
  } });
  const requests = [assessment("contradicts", private_source), assessment("contradicts", market_source, private_source),
    assessment("contradicts", market_source, { ...target, revision: 2 }),
    assessment("contradicts", target, target), assessment("supports"), assessment("contradicts"), assessment("contradicts")];
  const batch = app.reply(claim, requests.map((args, index) => history_tool("record_evidence", args, `assessment-${index}`)));
  for (const index of [0, 1, 2, 3]) {
    assert.deepEqual(app.commit(app.register(claim, batch, index)).outcome, { kind: "rejected", reason: "invalid_reference" });
  }
  const effects = () => app.db.prepare(`SELECT id,payload_json FROM inbox_events WHERE source='core:follow'
    AND payload_json->>'$.kind'='evidence' ORDER BY seq`).all();
  assert.deepEqual(effects(), []);
  const support = app.commit(app.register(claim, batch, 4)).outcome;
  assert.equal(support.kind, "accepted");
  const contradict = app.register(claim, batch, 5);
  app.db.exec(`CREATE TEMP TRIGGER fail_evidence_delivery BEFORE INSERT ON outbox_messages
    BEGIN SELECT RAISE(ABORT,'synthetic delivery fault'); END`);
  assert.throws(() => app.commit(contradict), /synthetic delivery fault/);
  assert.equal(effects().length, 1);
  assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE content_json->>'$.input_ref'=?").get(input_ref)?.n, 1);
  app.db.exec("DROP TRIGGER fail_evidence_delivery");
  const counter = app.commit(contradict);
  assert.equal(counter.outcome.kind, "accepted");
  assert.deepEqual(app.commit(contradict), counter);
  assert.deepEqual(app.commit(app.register(claim, batch, 6)).outcome,
    { kind: "duplicate", canonical_tool_call_ref: counter.tool_call_ref, result: counter.outcome });
  for (const row of effects()) {
    assert.deepEqual(JSON.parse(z.string().parse(row.payload_json)).dependents, [dependent]);
    assert.doesNotMatch(z.string().parse(app.db.prepare("SELECT content_json FROM outbox_messages WHERE dedupe_key=?")
      .get(`follow:${row.id}`)?.content_json), new RegExp(claim_text));
  }
  assert.equal(effects().length, 2);
  const actual = app.db.prepare(`SELECT relation,target_record_id FROM context_links l JOIN context_records r ON r.id=l.source_record_id
    WHERE r.content_json->>'$.input_ref'=? ORDER BY l.rowid`).all(input_ref).map(row => [row.relation, row.target_record_id]);
  assert.deepEqual(actual, [["supports", target.record_ref], ["derived_from", market_source.record_ref],
    ["contradicts", target.record_ref], ["derived_from", market_source.record_ref]]);
  assert.equal(get_readable_record(app.db, app.session_ref, target, input_ref)?.successor_ref, null);
});

test("Session preserves both original branch memories after registering two observed outcomes", t => {
  const app = setup_for_tests(t);
  create_history_version(app);
  const quotes = ["收回之后观察新区间", "跌破后再讨论趋势"];
  const active = app.send("api-operator", quotes.join("，"), "http");
  const claim = app.claim();
  const list = app.reply(claim, [history_tool("list_watches", {}, "before-branches")]);
  assert.deepEqual(history_result(app.commit(app.register(claim, list, 0))).watches, []);
  assert.equal(app.complete(claim, list), "completed");
  const saved = quotes.map((quote, index) => {
    const batch = app.reply(claim, [history_tool("record_memory", {
      target: { kind: "create" }, sources: [{ kind: "current_input" }], quote, content: quote,
    }, "memory-" + index)]);
    const result = app.commit(app.register(claim, batch, 0)).outcome;
    assert.equal(result.kind, "accepted");
    assert.equal(app.complete(claim, batch), "completed");
    return z.object({ record_ref: z.uuid(), revision: z.int() }).parse(result.value);
  });
  const batch = app.reply(claim, quotes.map((purpose, index) => history_tool("register_watch", {
    kind: "create", draft: { kind: "observation", purpose, condition: purpose,
      trigger: { kind: "candle_close", instrument: "BTC", interval: index === 0 ? "1d" : "1h" } },
  }, "watch-" + index)));
  for (const i of [0, 1]) {
    const result = app.commit(app.register(claim, batch, i)).outcome;
    assert.equal(result.kind, "accepted");
    for (const ref of saved) assert.ok(get_readable_record(app.db, app.session_ref, ref, active));
  }
  assert.equal(app.complete(claim, batch), "completed");
  const next = app.prepare(claim, app.access(claim));
  assert.equal(next.kind, "model");
  const context = JSON.parse(JSON.parse(next.model.request_json).messages[0].content).context;
  assert.equal(context.watch_registrations.length, 2);
  assert.equal(context.memory_failure, undefined);
  assert.equal(app.db.prepare("SELECT COUNT(*) n FROM context_records WHERE kind='memory'").get()?.n, 2);
});

for (const mode of ["regenerate", "cancel before regeneration", "cancel after regeneration", "revoke after regeneration"] as const) {
  test(`Session Watch registration receipts ${mode} with the active input`, t => {
    const app = setup_for_tests(t);
    const version_ref = create_history_version(app);
    const active = app.send("api-operator", "只观察 BTC 的 15m 收盘，不交易", "http");
    const claim = app.claim();
    const draft = { kind: "observation", purpose: "观察 BTC 收盘", condition: "是否收回前低",
      trigger: { kind: "candle_close", instrument: "BTC", interval: "15m" } };
    const register_watch = (id: string, basis?: object[]) => history_tool("register_watch", {
      kind: "create", draft: { ...draft, basis },
    }, id);
    const invalid = app.reply(claim, [history_tool("list_watches", {}, "old-list"),
      register_watch("invalid-basis", [{ record_ref: version_ref, revision: 1 }])]);
    assert.deepEqual(history_result(app.commit(app.register(claim, invalid, 0))).watches, []);
    assert.deepEqual(app.commit(app.register(claim, invalid, 1)).outcome, { kind: "rejected", reason: "invalid_reference" });
    assert.equal(app.complete(claim, invalid), "completed");

    const corrected = app.reply(claim, [history_text("discard stale assistant text"),
      history_tool("list_watches", {}, "sibling-list"), register_watch("valid-registration")]);
    assert.deepEqual(history_result(app.commit(app.register(claim, corrected, 0))).watches, []);
    const saved = app.commit(app.register(claim, corrected, 1)).outcome;
    assert.equal(saved.kind, "accepted");
    const receipt = z.object({ watch_ref: z.uuid(), revision: z.literal(1), registration: z.literal("pending") }).parse(saved.value);
    assert.equal(app.complete(claim, corrected), "completed");
    const observed = app.db.prepare(`SELECT id watch_ref,revision,intent_json,created_at FROM watches WHERE id=?`).get(receipt.watch_ref);
    assert.ok(observed);
    assert.equal(session_operations.record_registration.run(app.db, { ...observed, now: Date.now(), market_watch: true }), true);
    const cancel = () => assert.equal(app.post({ kind: "cancel_watch", args: { kind: "observation", watch_ref: receipt.watch_ref,
      expected_revision: 2, reason: "synthetic cancellation" } }).state, "cancelled");
    if (mode === "cancel before regeneration") cancel();

    const restarted_core = app.channels([first, second]);
    const fresh = app.prepare(claim, app.access(claim, restarted_core));
    assert.equal(fresh.kind, "model");
    const request = JSON.parse(fresh.model.request_json);
    assert.equal(request.messages.length, 1);
    assert.doesNotMatch(fresh.model.request_json, /old-list|sibling-list|invalid-basis|valid-registration|discard stale assistant text/u);
    const snapshot = JSON.parse(request.messages[0].content);
    assert.equal(snapshot.inputs.find((input: { active: boolean }) => input.active).input_ref, active);
    assert.deepEqual(snapshot.context.watch_registrations ?? [], mode === "cancel before regeneration" ? [] : [receipt]);
    if (mode === "cancel after regeneration") cancel();
    if (mode !== "regenerate" && mode !== "cancel before regeneration") {
      const denied = app.access(claim, mode === "revoke after regeneration" ? { ...restarted_core, api_enabled: false } : restarted_core);
      assert.equal(denied.allowed, false);
      assert.equal(app.prepare(claim, denied).kind, "blocked");
      assert.equal(app.result(active)?.state, "failed");
      assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls").get()?.n, 4);
      return;
    }

    const resumed = app.prepare(claim, app.access(claim, restarted_core));
    assert.equal(resumed.kind, "resume_model");
    assert.equal(resumed.model.request_json, fresh.model.request_json);
    const response_json = JSON.stringify({ model: "synthetic", role: "assistant", type: "message", id: randomUUID(),
      usage: { input_tokens: 5, output_tokens: 8 }, stop_reason: "end_turn", content: [history_text("收到")] });
    const batch = database_operations.record_model_reply.run(app.db, { claim, model_call_ref: resumed.model_call_ref,
      reply: { response_json, tools: parse_session_reply(response_json).tools } });
    assert.ok(batch);
    app.complete_single_tool(claim, batch, restarted_core);
    for (const sender of [first, second]) {
      app.send(sender, "独立的新请求");
      const reply = app.reply(claim, [history_text("已读")], restarted_core);
      const later_request = z.string().parse(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(reply.model_call_ref)?.request_json);
      assert.doesNotMatch(later_request, /"watch_registrations":\[\{/u);
      app.complete_single_tool(claim, reply, restarted_core);
    }
  });
}

for (const mode of ["boolean", "text", "no_reply", "oversized", "corrected", "duplicate", "failed_repeat", "partial"] as const) {
  test(`Session finishes from current memory results (${mode})`, t => {
    const app = setup_for_tests(t);
    create_history_version(app);
    const source = history_record(app, "evidence", { content: { claim: "Synthetic EMA20 preference" } });
    const active = app.send(first, "查询观察并保存临时偏好");
    const claim = app.claim();
    const args = { target: { kind: "create" }, sources: [source], content: "临时 EMA20 偏好" };
    const invalid = history_tool("record_memory", { ...args, sources: [{ record_ref: active, revision: 1 }] });
    const valid = history_tool("record_memory", args);
    if (mode === "corrected" || mode === "duplicate" || mode === "failed_repeat") {
      app.complete_single_tool(claim, app.reply(claim, [valid]));
      assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n, 1);
    }
    if (mode === "corrected") {
      history_record(app, "correction", { content: { claim: "Synthetic revised preference" } }, { predecessor: source.record_ref });
    } else {
      const attempt = app.reply(claim, [invalid, history_tool("list_watches")]);
      assert.deepEqual(app.commit(app.register(claim, attempt, 0)).outcome, { kind: "rejected", reason: "invalid_reference" });
      assert.deepEqual(history_result(app.commit(app.register(claim, attempt, 1))).watches, []);
      assert.equal(app.complete(claim, attempt), "completed");
    }
    if (mode === "duplicate") {
      const retry = app.reply(claim, [valid]);
      assert.equal(app.commit(app.register(claim, retry, 0)).outcome.kind, "duplicate");
      assert.equal(app.complete(claim, retry), "completed");
      assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls WHERE canonical_call_id IS NOT NULL").get()?.n, 1);
    }
    if (mode === "partial") app.complete_single_tool(claim, app.reply(claim, [history_tool("record_memory", { ...args, content: "独立偏好" })]));
    const draft = "这次的独立回答。已记住EMA20。";
    const finish = mode === "text" || mode === "corrected" || mode === "duplicate" ? history_text(draft)
      : history_tool("record_input_processing", { kind: "done", basis: "已完成", memory_failure_acknowledged: true,
        outcome: mode === "no_reply" ? { kind: "no_reply", reason: "already_addressed", explanation: draft }
          : { kind: "reply", reply: { content: mode === "oversized" ? draft.padEnd(4096, "。") : draft } } });
    app.complete_single_tool(claim, app.reply(claim, [finish]));
    const result = z.string().parse(app.result(active)?.text);
    if (mode === "duplicate") assert.equal(result, draft);
    else {
      assert.match(result, /记忆.*(未成功|无法核实)/s);
      assert.doesNotMatch(result, /已记住EMA20/);
      assert.match(result, /请先核对.*内容/);
      if (mode !== "corrected") assert.match(result, /观察查询.*0 条/);
      if (mode === "failed_repeat") {
        assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n, 1);
        assert.doesNotMatch(result, /记忆未保存|重发/);
      }
      if (mode === "partial") assert.match(result, /已保存 1 项记忆.*1 项记忆本次保存未成功/);
      assert.ok(result.length <= 4096);
    }
  });
}

test("Session preserves registration and cancellation after memory rejection", t => {
  const app = setup_for_tests(t);
  create_history_version(app);
  const active = app.send("api-operator", "查询观察，登记一次复查再取消，并记住临时 EMA20 偏好", "http");
  const claim = app.claim();
  const rejected = { kind: "rejected", reason: "invalid_reference" };
  const batch = app.reply(claim, [history_tool("list_watches", {}, "old-list"),
    history_tool("record_memory", { target: { kind: "create" }, sources: [{ record_ref: active, revision: 1 }],
      content: "临时 EMA20 偏好" }, "failed-memory"),
    history_tool("register_watch", { kind: "create", draft: { kind: "observation", purpose: "复查", condition: "前低",
      trigger: { kind: "review", due_at_ms: Date.now() + 3_600_000 } } }, "saved-registration")]);
  assert.deepEqual(history_result(app.commit(app.register(claim, batch, 0))).watches, []);
  assert.deepEqual(app.commit(app.register(claim, batch, 1)).outcome, rejected);
  const registered = app.commit(app.register(claim, batch, 2)).outcome;
  assert.equal(registered.kind, "accepted");
  const receipt = z.object({ watch_ref: z.uuid(), revision: z.int(), registration: z.literal("pending") }).parse(registered.value);
  assert.equal(app.complete(claim, batch), "completed");

  // The cancellation uses the actual receipt from the previous model turn.
  const source = history_record(app, "evidence", { content: { claim: "Synthetic original preference" } });
  const cancellation = app.reply(claim, [history_tool("list_watches", {}, "fresh-list"),
    history_tool("record_memory", { target: { kind: "create" }, sources: [source], content: "另一个临时偏好" }),
    history_tool("cancel_watch", { kind: "observation", watch_ref: receipt.watch_ref, expected_revision: receipt.revision,
      reason: "用户要求取消" }, "saved-cancellation")]);
  const get_model_request_for_tests = (model_call_ref: string) => JSON.parse(z.string().parse(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?")
    .get(model_call_ref)?.request_json));
  const regenerated = get_model_request_for_tests(cancellation.model_call_ref);
  assert.equal(regenerated.messages.length, 1);
  const context = JSON.parse(regenerated.messages[0].content).context;
  assert.equal(context.memory_save_failed, true);
  assert.deepEqual(context.watch_registrations, [registered.value]);
  assert.equal(history_result(app.commit(app.register(claim, cancellation, 0))).watches.length, 1);
  assert.equal(app.commit(app.register(claim, cancellation, 1)).outcome.kind, "accepted");
  const cancelled = app.commit(app.register(claim, cancellation, 2)).outcome;
  assert.equal(cancelled.kind, "accepted");
  assert.deepEqual(cancelled.value, { status: "cancelled", watch_ref: receipt.watch_ref, revision: receipt.revision + 1 });
  assert.equal(app.complete(claim, cancellation), "completed");
  history_record(app, "correction", { content: { claim: "Synthetic corrected preference" } }, { predecessor: source.record_ref });

  const draft = "已记住临时偏好。另有一个独立回答。";
  const unacknowledged = app.reply(claim, [history_text(draft)]);
  const fresh = get_model_request_for_tests(unacknowledged.model_call_ref);
  assert.equal(JSON.parse(fresh.messages[0].content).context.memory_save_failed, true);
  assert.deepEqual(fresh.messages[2].content, [{ type: "tool_result", tool_use_id: "saved-cancellation",
    content: JSON.stringify(cancelled.value) }]);
  assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${active}`)?.n, 0);
  app.complete_single_tool(claim, unacknowledged);
  const result = app.result(active);
  assert.equal(result?.state, "reply");
  const reply = z.string().parse(result?.text);
  assert.match(reply, /记忆.*未成功/s);
  assert.match(reply, /已取消 1 项观察/);
  assert.match(reply, /记忆暂无法核实/);
  assert.match(reply, /请先核对.*内容/);
  assert.ok(!reply.includes(draft));
  assert.ok(reply.length <= 4096);
  assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n, 1);
  assert.equal(app.db.prepare("SELECT count(*) n FROM watches WHERE status='cancelled'").get()?.n, 1);
  assert.deepEqual(app.db.prepare("SELECT tool_name,status FROM tool_calls ORDER BY rowid").all().map(row => [row.tool_name, row.status]), [
    ["list_watches", "succeeded"], ["record_memory", "failed"], ["register_watch", "succeeded"],
    ["list_watches", "succeeded"], ["record_memory", "succeeded"], ["cancel_watch", "succeeded"], ["record_input_processing", "succeeded"],
  ]);
  const next = app.send(first, "继续讨论其他内容");
  const subsequent = app.reply(claim, [history_text("新输入已读。")]);
  const next_request = get_model_request_for_tests(subsequent.model_call_ref);
  assert.equal(next_request.messages.length, 1);
  assert.equal(JSON.parse(next_request.messages[0].content).context.memory_save_failed, undefined);
  app.complete_single_tool(claim, subsequent);
  assert.equal(app.result(next)?.text, "新输入已读。");
});

test("Session cannot publish independent results after memory failure when the sender loses access", t => {
  const app = setup_for_tests(t);
  const active = app.send(first, "查询并保存临时偏好");
  const claim = app.claim();
  const batch = app.reply(claim, [read, history_tool("record_memory", { target: { kind: "create" },
    sources: [{ record_ref: active, revision: 1 }], content: "临时偏好" })]);
  assert.equal(app.commit(app.register(claim, batch, 0)).outcome.kind, "accepted");
  assert.deepEqual(app.commit(app.register(claim, batch, 1)).outcome, { kind: "rejected", reason: "invalid_reference" });
  assert.equal(app.complete(claim, batch), "completed");
  const finish = app.reply(claim, [history_tool("record_input_processing", { kind: "done", basis: "查询完成",
    memory_failure_acknowledged: true, outcome: { kind: "reply", reply: { content: "查询结果。" } } })]);
  const invocation = app.register(claim, finish, 0);
  const denied = app.access(claim, app.channels([second]));
  assert.equal(denied.allowed, false);
  assert.deepEqual(denied.receipts, []);
  assert.throws(() => app.commit(invocation), /Revoked Session tool batch/);
  assert.equal(app.access(claim).allowed, false);
  assert.equal(app.prepare(claim, denied).kind, "blocked");
  const failed = app.result(active);
  assert.equal(failed?.state, "failed");
  assert.match(z.string().parse(failed.notice), /记忆.*未成功/s);
  assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`telegram:reply:${active}`)?.n, 0);
  assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n, 0);
  const closed = app.withdraw(active, first);
  assert.equal(closed.state, "withdrawn");
  assert.match(String(closed.text), /记忆.*未成功/s);
  app.assert_stopped();
  const next = app.send(first, "重新获得访问后讨论其他内容");
  const renewed = app.claim();
  app.complete_single_tool(renewed, app.reply(renewed, [history_text("新输入已读。") ]));
  assert.equal(app.result(next)?.text, "新输入已读。");
});

function setup_disk_session_for_tests(t: TestContext, channel: "http" | "telegram" = "telegram") {
  const directory = mkdtempSync(".session-memory-test-");
  const path = join(directory, "session.sqlite");
  const app = setup_for_tests(t, path, true, channel);
  t.after(() => rmSync(directory, { recursive: true }));
  return Object.assign(app, { path });
}

function restart_session_for_tests(app: HistoryFixture, claim: RunClaim) {
  app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(Date.now(), claim.run_ref);
  app.reopen_for_tests();
  const renewed = app.claim();
  assert.equal(renewed.run_ref, claim.run_ref);
  assert.equal(renewed.claim_generation, claim.claim_generation + 1);
  return { claim: renewed, core: app.channels([first]) };
}

function register_observation_for_tests(purpose: string, basis?: { record_ref: string; revision: number }[]) {
  return history_tool("register_watch", { kind: "create", draft: { kind: "observation", purpose, condition: "前低", basis,
    trigger: { kind: "review", due_at_ms: Date.now() + 3_600_000 } } }, purpose);
}

function get_watch_receipt_for_tests(outcome: ReturnType<HistoryFixture["commit"]>["outcome"]) {
  assert.equal(outcome.kind, "accepted");
  return z.object({ watch_ref: z.uuid(), revision: z.int().positive() }).parse(outcome.value);
}

function cancel_observation_for_tests(watch: { watch_ref: string; revision: number }, id: string, reason = "用户要求取消") {
  return history_tool("cancel_watch", { kind: "observation", watch_ref: watch.watch_ref, expected_revision: watch.revision, reason }, id);
}

function failed_memory_for_tests(input_ref: string) {
  return history_tool("record_memory", { target: { kind: "create" }, sources: [{ record_ref: input_ref, revision: 1 }], content: "未保存的偏好" });
}

function get_request_for_tests(app: HistoryFixture, batch: ToolBatch) {
  return z.string().parse(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(batch.model_call_ref)?.request_json);
}

test("Session Memory reads require exact records and links for declared sources", t => {
  const app = setup_for_tests(t);
  const version_ref = create_history_version(app);
  const input_ref = app.send(first, "记录合成讨论");
  const claim = app.claim();
  app.complete_single_tool(claim, app.reply(claim, [history_text("已阅读讨论")]));

  const source = history_record(app, "evidence", { content: { claim: "Synthetic Memory basis" } });
  const other = history_record(app, "evidence", { content: { claim: "Second synthetic basis" } });
  const phrase = "synthetic-memory-source";
  const options = { source: "agent", scope: { system_version_ref: version_ref } };
  const link = app.db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
    VALUES (?,?,'derived_from',?,?)`);
  const memories = [
    { label: "valid", sources: [source, other], links: [source, other], visible: true },
    { label: "no-source-field", sources: undefined, links: [], visible: true },
    { label: "missing-record", sources: [source, { record_ref: randomUUID(), revision: 1 }], links: [source], visible: false },
    { label: "wrong-revision", sources: [{ ...source, revision: 2 }], links: [source], visible: false },
    { label: "missing-link", sources: [source, other], links: [source], visible: false },
  ].map(({ label, sources, links, visible }) => {
    const content = `${phrase} ${label}`;
    const body = { target: { kind: "create" }, input_ref, sources, content };
    const ref = history_record(app, "memory", body, options);
    for (const basis of links) link.run(randomUUID(), ref.record_ref, basis.record_ref, Date.now());
    return { ref, content, body, visible };
  });

  const active = app.send(first, "重新查阅讨论及依据");
  const reads = app.reply(claim, [history_tool("search_context", { query: phrase }), ...memories.map(({ ref }, index) =>
    history_tool("build_session_context", { source: ref }, `direct-${index}`))]);
  const initial = get_request_for_tests(app, reads);
  const search = z.object({ matches: z.array(z.object({ source: z.object({ record_ref: z.uuid() }) })) })
    .parse(history_result(app.commit(app.register(claim, reads, 0))));
  const direct = memories.map((_, index) => app.commit(app.register(claim, reads, index + 1)).outcome);
  assert.equal(app.complete(claim, reads), "completed");
  const answer = app.reply(claim, [history_text("核对完成")]);
  const follow_up = get_request_for_tests(app, answer);
  app.complete_single_tool(claim, answer);

  assert.deepEqual(memories.map(({ ref, content, body }, index) => ({
    content,
    initial: initial.includes(content),
    search: search.matches.some(match => match.source.record_ref === ref.record_ref),
    direct: direct[index]?.kind,
    follow_up: follow_up.includes(content),
    snapshot_current: is_session_context_result_current(app.db, app.session_ref, active,
      { context_json: JSON.stringify({ ...ref, content_json: JSON.stringify(body) }) }),
  })), memories.map(({ content, visible }) => ({
    content, initial: visible, search: visible, direct: visible ? "accepted" : "rejected", follow_up: visible, snapshot_current: visible,
  })));
});

test("Session Memory reads respect the depth limit in either cache order", async t => {
  const app = setup_for_tests(t);
  create_history_version(app);
  const unknown = { kind: "unknown", reason: "not supplied" };
  const evidence = app.post({ kind: "record_evidence", args: { kind: "evidence", content: {
    claim: "Synthetic preference history", sources: [{ kind: "current_input" }],
    event_time: unknown, published_time: unknown, acquired_time: unknown,
    market: { kind: "not_applicable", reason: "no quote" },
    verification: { kind: "unverified", limitations: "single report" }, assessments: [], dependents: [],
  } } }, first);
  assert.equal(evidence.state, "recorded");
  const source = { record_ref: z.uuid().parse(evidence.record_ref), revision: 1 };
  const finish = history_tool("record_input_processing", { kind: "done", basis: "已检查", outcome: { kind: "no_reply",
    reason: "no_action_required", explanation: "没有其他动作" } });
  const memories = [];
  let active = "";
  for (let round = 1; round <= 65; round++) {
    active = app.send(first, `合成记忆 ${round}`);
    const claim = app.claim();
    const batch = app.reply(claim, [history_tool("record_memory", { target: { kind: "create" }, sources: [source],
      content: `Synthetic Memory ${round}` })]);
    const request = app.register(claim, batch, 0);
    const { outcome } = app.commit(request);
    const memory_ref = z.object({ record_ref: z.uuid(), revision: z.literal(1) });
    if (round === 65) {
      assert.deepEqual(outcome, { kind: "rejected", reason: "item_not_applicable" });
      const saved = app.db.prepare("SELECT status,result_json FROM tool_calls WHERE id=?").get(request.host.tool_call_ref);
      assert.deepEqual({ ...saved }, { status: "failed", result_json: null });
      assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n, 64);

      // Reconstruct the unreadable row and successful receipt left by older releases.
      const deep = { record_ref: randomUUID(), revision: 1 } as const;
      run_transaction(app.db, "write", 1, undefined, () => {
        app.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
          SELECT ?,'memory',session_id,scope_json,'agent',1,?,1,? FROM context_records WHERE id=?`)
          .run(deep.record_ref, JSON.stringify({ ...request.args, input_ref: active }), Date.now(), source.record_ref);
        app.db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
          VALUES (?,?,'derived_from',?,?)`).run(randomUUID(), deep.record_ref, source.record_ref, Date.now());
        app.db.prepare("UPDATE tool_calls SET status='succeeded',result_json=?,error_json=NULL WHERE id=?")
          .run(JSON.stringify(deep), request.host.tool_call_ref);
      });
      memories.push(deep);
      break;
    }
    assert.equal(outcome.kind, "accepted", `Memory ${round}`);
    memories.push(memory_ref.parse(outcome.value));
    assert.equal(app.complete(claim, batch), "completed");
    app.complete_single_tool(claim, app.reply(claim, [finish]));
    assert.equal(app.finalize(claim), "succeeded");
  }
  const read = (memory: typeof source) => get_readable_record(app.db, app.session_ref, memory, active);
  const newest = memories.pop();
  assert.ok(newest);
  assert.equal(read(newest), undefined, "Memory 65 exceeds the depth limit on its own");
  const expected = memories.slice(-5).reverse().map(memory => {
    const record = read(memory);
    assert.ok(record, `Memory ${memory.record_ref} is readable on its own`);
    return record;
  });
  await t.test("a deeper failed read leaves shallower Memories readable in the batch", () => {
    const records = build_session_context(app.db, app.session_ref, app.scope_ref, active).records;
    assert.deepEqual(records.filter(record => record.kind === "memory").map(record => record.record_ref),
      expected.map(record => record.record_ref));
  });
  await t.test("an earlier successful read cannot extend the depth limit", () => {
    const row = app.db.prepare("SELECT content_json FROM context_records WHERE id=?").get(newest.record_ref);
    const snapshot = { ...newest, content_json: z.string().parse(row?.content_json) };
    const current = (records: unknown[]) => is_session_context_result_current(app.db, app.session_ref, active,
      { context_json: JSON.stringify({ records }) });
    assert.equal(current(expected), true);
    assert.equal(current([expected[0], snapshot]), false);
  });
});

for (const mode of ["continue", "restart", "correct", "revoke"] as const) {
  test(`Memory #43 A revalidates quoted replies during sibling cancellations (${mode})`, t => {
    const app = setup_disk_session_for_tests(t);
    create_history_version(app);
    const evidence = history_record(app, "evidence", { content: { claim: "Synthetic basis for memory" } });
    const previous = app.send("api-operator", "登记两项观察并记住本次偏好", "http");
    const claim = app.claim();
    const registration = app.reply(claim, [register_observation_for_tests("观察 A"), register_observation_for_tests("观察 B")]);
    const a = get_watch_receipt_for_tests(app.commit(app.register(claim, registration, 0)).outcome);
    const b = get_watch_receipt_for_tests(app.commit(app.register(claim, registration, 1)).outcome);
    assert.equal(app.complete(claim, registration), "completed");
    const memory = app.reply(claim, [history_tool("record_memory", { target: { kind: "create" }, sources: [evidence], content: "两项观察偏好" })]);
    const memory_request = JSON.parse(get_request_for_tests(app, memory));
    const memory_context = JSON.parse(memory_request.messages[0].content).context;
    assert.deepEqual(new Set(memory_context.watch_registrations.map((row: { watch_ref: string }) => row.watch_ref)),
      new Set([a.watch_ref, b.watch_ref]));
    app.complete_single_tool(claim, memory);
    const old_reply = "两项观察登记已保存，偏好已记下。";
    app.complete_single_tool(claim, app.reply(claim, [history_text(old_reply)]));
    assert.equal(app.result(previous)?.text, old_reply);
    assert.equal(app.db.prepare("SELECT status FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${previous}`)?.status, "sent");

    const active = app.send("api-operator", "取消刚才两项观察", "http");
    const batch = app.reply(claim, [cancel_observation_for_tests(a, "cancel-a"), cancel_observation_for_tests(b, "cancel-b")]);
    const request = JSON.parse(get_request_for_tests(app, batch));
    assert.equal(JSON.parse(request.messages[0].content).context.history.at(-1).reply, old_reply);
    assert.equal(app.commit(app.register(claim, batch, 0)).outcome.kind, "accepted");
    if (mode === "correct") {
      history_record(app, "correction", { content: { claim: "Synthetic correction" } }, { predecessor: evidence.record_ref });
      assert.equal(app.access(claim).allowed, false);
      assert.equal(app.db.prepare("SELECT status FROM watches WHERE id=?").get(b.watch_ref)?.status, "pending");
      return;
    }
    if (mode === "revoke") {
      assert.equal(app.access(claim, { ...app.channels([first, second]), api_enabled: false }).allowed, false);
      assert.equal(app.access(claim).allowed, false);
      assert.equal(app.db.prepare("SELECT status FROM watches WHERE id=?").get(b.watch_ref)?.status, "pending");
      return;
    }
    const resumed = mode === "restart" ? restart_session_for_tests(app, claim) : null;
    const second_claim = resumed?.claim ?? claim;
    if (resumed) assert.equal(app.prepare(second_claim, app.access(second_claim, resumed.core)).kind, "tools");
    assert.equal(app.commit(app.register(second_claim, batch, 1, resumed?.core), resumed?.core).outcome.kind, "accepted");
    assert.equal(app.complete(second_claim, batch), "completed");
    assert.equal(app.db.prepare("SELECT count(*) n FROM watches WHERE status='cancelled'").get()?.n, 2);
    assert.equal(app.result(previous)?.text, "当前无法查看这条回复。请重新查询。");
    app.complete_single_tool(second_claim, app.reply(second_claim, [history_text("两项观察已取消。")], resumed?.core), resumed?.core);
    assert.equal(app.result(active)?.text, "两项观察已取消。");
  });
}

for (const restart of [false, true]) test(`Memory #43 B replays the cancellation receipt without corrected reason or references (${restart ? "reclaim" : "continue"})`, t => {
  const app = restart ? setup_disk_session_for_tests(t) : setup_for_tests(t);
  create_history_version(app);
  const obsolete = "synthetic-private-old-material";
  const evidence = history_record(app, "evidence", { content: { claim: obsolete } });
  const active = app.send("api-operator", "登记再取消观察，另存合成偏好", "http");
  const claim = app.claim();
  const registration = app.reply(claim, [register_observation_for_tests("待取消观察")]);
  const watch = get_watch_receipt_for_tests(app.commit(app.register(claim, registration, 0)).outcome);
  assert.equal(app.complete(claim, registration), "completed");
  const batch = app.reply(claim, [history_tool("record_memory", { target: { kind: "create" }, sources: [evidence], content: "合成偏好" }),
    register_observation_for_tests("独立登记"), cancel_observation_for_tests(watch, "saved-cancellation", `${obsolete} ${evidence.record_ref}`)]);
  assert.equal(app.commit(app.register(claim, batch, 0)).outcome.kind, "accepted");
  const registered = app.commit(app.register(claim, batch, 1)).outcome;
  assert.equal(registered.kind, "accepted");
  const cancel = app.commit(app.register(claim, batch, 2)).outcome;
  assert.equal(cancel.kind, "accepted");
  assert.equal(app.complete(claim, batch), "completed");
  const correction_origin = app.send(second, "单独提供更正");
  history_record(app, "correction", { content: { claim: "Synthetic replacement" }, input_ref: correction_origin },
    { predecessor: evidence.record_ref });
  const resumed = restart ? restart_session_for_tests(app, claim) : undefined;
  const next = app.reply(resumed?.claim ?? claim, [history_text("完成")], resumed?.core);
  const request_json = get_request_for_tests(app, next);
  const { messages } = JSON.parse(request_json);
  assert.deepEqual(messages[2].content, [{ type: "tool_result", tool_use_id: "saved-cancellation", content: JSON.stringify(cancel.value) }]);
  assert.deepEqual(JSON.parse(messages[0].content).context.watch_registrations, [registered.value]);
  assert.ok(!request_json.includes(obsolete), "old text reached model_calls.request_json");
  assert.ok(!request_json.includes(evidence.record_ref), "old ref reached model_calls.request_json");
  app.complete_single_tool(resumed?.claim ?? claim, next, resumed?.core);
  assert.match(String(app.result(active)?.text), /已取消 1 项观察/);
});

for (const mode of ["continue", "restart", "cancel", "later failure"] as const) {
  test(`Memory #43 C summarizes committed registrations at completion (${mode})`, t => {
    const app = setup_disk_session_for_tests(t);
    const version = create_history_version(app);
    const active = app.send("api-operator", "记住偏好并登记观察", "http");
    const claim = app.claim();
    const earlier = app.reply(claim, [failed_memory_for_tests(active)]);
    assert.equal(app.commit(app.register(claim, earlier, 0)).outcome.kind, "rejected");
    assert.equal(app.complete(claim, earlier), "completed");

    const registration = register_observation_for_tests("合法登记");
    const finish = history_tool("record_input_processing", { kind: "done", basis: "已检查", outcome: { kind: "no_reply",
      reason: "no_action_required", explanation: "没有其他动作" } });
    const bad_registration = register_observation_for_tests("无效登记", [{ record_ref: version, revision: 1 }]);
    const batch = app.reply(claim, mode === "later failure" ? [registration, bad_registration, finish] : [registration, finish]);
    const invocation = app.register(claim, batch, 0);
    const outcome = app.commit(invocation).outcome;
    const watch = get_watch_receipt_for_tests(outcome);
    assert.deepEqual(app.commit(invocation).outcome, outcome);
    assert.equal(app.db.prepare("SELECT status FROM agent_steps WHERE id=?").get(batch.step_ref)?.status, "running");

    const resumed = mode === "restart" ? restart_session_for_tests(app, claim) : null;
    const finishing_claim = resumed?.claim ?? claim;
    if (resumed) {
      const access = app.access(finishing_claim, resumed.core);
      assert.equal(access.allowed, true);
      assert.equal(access.receipts.length, 1);
      assert.deepEqual(app.commit(app.register(finishing_claim, batch, 0, resumed.core), resumed.core).outcome, outcome);
    }
    if (mode === "cancel") assert.equal(app.post({ kind: "cancel_watch", args: cancel_observation_for_tests(watch, "cancel").input }).state, "cancelled");
    if (mode === "later failure") {
      assert.equal(app.commit(app.register(claim, batch, 1)).outcome.kind, "rejected");
      assert.equal(app.commit(app.register(claim, batch, 2)).outcome.kind, "rejected");
      assert.equal(app.db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(active)?.semantic_status, "pending");
      assert.equal(app.complete(claim, batch), "completed");
      app.complete_single_tool(claim, app.reply(claim, [finish]));
    } else {
      const completion = app.register(finishing_claim, batch, 1, resumed?.core);
      const receipt = app.commit(completion, resumed?.core);
      assert.equal(receipt.outcome.kind, "accepted");
      assert.deepEqual(app.commit(completion, resumed?.core), receipt);
      assert.equal(app.complete(finishing_claim, batch), "completed");
    }
    const text = z.string().parse(app.result(active)?.text);
    assert.match(text, /记忆.*未成功/);
    if (mode === "cancel") assert.doesNotMatch(text, /观察登记/);
    else assert.match(text, /已保存 1 项观察登记/);
    assert.equal(app.db.prepare("SELECT count(*) n FROM watches").get()?.n, 1);
    assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${active}`)?.n, 1);
  });
}

function claim_session_reply_for_tests(app: HistoryFixture, message_ref: string, owner: string, now: number, simulate = false) {
  const claim = () => database_operations.claim_outbox_message.run(app.db, { owner, now, simulate });
  let delivery = claim();
  while (delivery && delivery.id !== message_ref) {
    database_operations.record_outbox_outcome.run(app.db, { id: delivery.id, owner, now,
      claim_generation: delivery.claim_generation, outcome: { kind: "cancelled" } });
    delivery = claim();
  }
  assert.equal(delivery?.id, message_ref);
  return delivery;
}

for (const [format, mode] of [
  ["feab858", "clarification"], ["feab858", "corrected context"], ["feab858", "invalid target"], ["feab858", "ordinary reply"],
  ["92e44dd", "clarification"], ["92e44dd", "corrected context"], ["92e44dd", "invalid target"], ["92e44dd", "ordinary reply"],
  ["92e44dd", "wrong body"], ["92e44dd", "wrong receipt"], ["92e44dd", "HTTP"],
] as const) {
  test(`Memory #43 D revalidates the queued legacy reply after upgrade (${format}, ${mode})`, t => {
    const app = setup_disk_session_for_tests(t);
    const evidence = history_record(app, "evidence", { content: { claim: "Synthetic clarification context" } });
    const item_ref = z.uuid().parse(app.db.prepare("SELECT id FROM proposal_items WHERE session_id=? AND kind='account_bind'")
      .get(app.session_ref)?.id);
    const channel = mode === "HTTP" ? "http" : "telegram";
    const active = app.send(channel === "http" ? "api-operator" : first, "记住偏好，待确认事项先问清楚", channel);
    const claim = app.claim();
    const failed = app.reply(claim, [failed_memory_for_tests(active)]);
    assert.equal(app.commit(app.register(claim, failed, 0)).outcome.kind, "rejected");
    assert.equal(app.complete(claim, failed), "completed");

    const draft = "旧版声称记忆保存成功。要修改待确认事项吗？";
    const blocking = mode !== "ordinary reply";
    const targets = [{ kind: "item", item_ref }];
    const args = blocking ? { kind: "blocking_clarification", targets, question: { content: draft } }
      : { kind: "done", basis: "旧版答复", memory_failure_acknowledged: true, outcome: { kind: "reply", reply: { content: draft } } };
    const finish = app.reply(claim, [history_tool("record_input_processing", args)]);
    const { host } = app.register(claim, finish, 0);
    const message_ref = randomUUID();
    const now = Date.now();
    const legacy_notice = "本条输入有记忆保存请求未成功。请使用当前可读、未被替换的上下文记录及其准确版本重试。若依据只有本条消息，请先将其记录为证据。";
    // Replay both persisted formats. Production 92e44dd saved the model's question verbatim.
    const legacy_body = JSON.stringify({ text: mode === "wrong body" ? `${draft}\n已记住所有偏好。`
      : format === "92e44dd" ? draft : `${legacy_notice}\n\n${draft}` });
    const http = channel === "http";
    run_transaction(app.db, "write", 1, undefined, () => {
      app.db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
        status,next_attempt_at,created_at,finished_at,delivery_result_json) VALUES (?,?,?,?,?,1,?,?,?,?,?)`)
        .run(message_ref, app.scope_ref, `${channel}:reply:${active}`, JSON.stringify(http ? { channel } : target), legacy_body,
          http ? "sent" : "queued", now, now, http ? now : null, http ? '{"kind":"api_available"}' : null);
      app.db.prepare(`UPDATE inbox_events SET semantic_status=?,needs_clarification=?,clarification_json=?,
        clarification_message_id=?,processed_at=?,processing_json=? WHERE id=?`)
        .run(blocking ? "needs_clarification" : "processed", Number(blocking), blocking ? JSON.stringify(args) : null,
          blocking ? message_ref : null, blocking ? null : now, JSON.stringify({ kind: "session", result: { session_ref: app.session_ref },
            message_ref, tool_call_ref: host.tool_call_ref, basis: blocking ? args.kind : args.basis, outcome: { kind: "reply" } }), active);
      app.db.prepare("UPDATE tool_calls SET status='succeeded',result_json=?,finished_at=? WHERE id=?")
        .run(JSON.stringify(blocking ? { kind: "blocking_clarification", clarification_ref: active, question_message_ref: message_ref,
          targets: mode === "wrong receipt" ? [{ kind: "item", item_ref: randomUUID() }] : targets }
          : { kind: "done", input_ref: active, message_refs: [message_ref] }), now, host.tool_call_ref);
    });
    assert.equal(app.complete(claim, finish), "completed");
    const owner = randomUUID();
    const dispatch = http ? undefined : claim_session_reply_for_tests(app, message_ref, owner, now);
    const retry_at = now + 30_000;
    if (dispatch) database_operations.record_outbox_outcome.run(app.db, { id: message_ref, owner, now,
      claim_generation: dispatch.claim_generation, outcome: { kind: "rejected", reason: "remote_rejected", retry_at } });
    app.reopen_for_tests();
    if (mode === "corrected context") history_record(app, "correction", { content: { claim: "Synthetic correction" } }, { predecessor: evidence.record_ref });
    if (mode === "invalid target") app.db.prepare("UPDATE proposal_items SET status='rejected' WHERE id=?").run(item_ref);

    const text = z.string().parse(app.result(active)?.text);
    assert.ok(!text.includes(draft));
    if (http) {
      assert.match(text, /记忆.*未成功/);
      assert.match(text, /说明要如何处理待确认事项/);
      return;
    }
    const retry = claim_session_reply_for_tests(app, message_ref, owner, retry_at);
    assert.equal(retry.attempts, 2);
    const identity = { id: message_ref, owner, source, claim_generation: retry.claim_generation };
    const is_current = database_operations.is_outbox_claim_current.run;
    assert.equal(is_current(app.db, { ...identity, users: [second] }), false);
    assert.equal(is_current(app.db, { ...identity, source: "telegram:999", users: [first] }), false);
    assert.equal(is_current(app.db, { ...identity, users: [first] }), mode === "clarification");
    if (mode !== "clarification") return;
    assert.equal(JSON.parse(retry.content_json).text, text);
    assert.match(retry.content_json, /记忆.*未成功/);
    assert.match(retry.content_json, /说明要如何处理待确认事项/);
    assert.ok(!retry.content_json.includes(draft));
    assert.equal(app.db.prepare("SELECT content_json FROM outbox_messages WHERE id=?").get(message_ref)?.content_json, legacy_body);
    database_operations.record_outbox_outcome.run(app.db, { ...identity, now: retry_at, outcome: { kind: "sent", remote_id: "1234" } });
    assert.equal(app.post(app.approve).reason, "pending_text");

    const response = app.send(first, "保持原安排，不做修改");
    app.complete_single_tool(claim, app.reply(claim, [history_tool("record_clarification_resolution", { clarification_refs: [active],
      resolution: { kind: "clarified_without_change", explanation: "保持原安排" } })]));
    assert.equal(app.db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(active)?.semantic_status, "resolved");
    assert.equal(app.db.prepare("SELECT resolved_by_event_id FROM inbox_events WHERE id=?").get(active)?.resolved_by_event_id, response);
  });
}

for (const mode of ["retry", "corrected context", "wrong receipt", "prior closure", "revoked batch"] as const) {
  test(`Memory #43 E summarizes only verified closures from this input (${mode})`, t => {
    const app = setup_disk_session_for_tests(t);
    const evidence = history_record(app, "evidence", { content: { claim: "Synthetic answer basis" } });
    const item_ref = z.uuid().parse(app.db.prepare("SELECT id FROM proposal_items WHERE session_id=? AND kind='account_bind'")
      .get(app.session_ref)?.id);
    const question = app.send(first, "绑定安排要核对一下");
    const claim = app.claim();
    app.complete_single_tool(claim, app.reply(claim, [history_tool("record_input_processing", {
      kind: "blocking_clarification", targets: [{ kind: "item", item_ref }], question: { content: "是否保持原绑定安排？" },
    })]));
    const explanation = "保持原安排的私有说明";
    const resolve = (id: string) => history_tool("record_clarification_resolution", { clarification_refs: [question],
      resolution: { kind: "clarified_without_change", explanation } }, id);
    if (mode === "prior closure") {
      app.send(first, "保持原绑定安排");
      app.complete_single_tool(claim, app.reply(claim, [resolve("prior") ]));
      app.complete_single_tool(claim, app.reply(claim, [history_text("已确认关闭。") ]));
    }
    const active = app.send(first, "保持原安排，另外查询观察并记住这个偏好");
    const batch = app.reply(claim, [resolve("close"), resolve("repeat"), history_tool("list_watches", {}), failed_memory_for_tests(active)]);
    const closure = app.register(claim, batch, 0);
    assert.equal(app.commit(closure).outcome.kind, "accepted");
    assert.equal(app.commit(app.register(claim, batch, 1)).outcome.kind, "duplicate");
    assert.equal(app.commit(app.register(claim, batch, 2)).outcome.kind, "accepted");
    assert.equal(app.commit(app.register(claim, batch, 3)).outcome.kind, "rejected");
    if (mode === "revoked batch") {
      assert.equal(app.access(claim, app.channels([second])).allowed, false);
      assert.equal(app.prepare(claim, app.access(claim, app.channels([second]))).kind, "blocked");
      const result = app.result(active);
      assert.equal(result?.state, "failed");
      assert.doesNotMatch(result.notice ?? "", /已关闭/u);
      return;
    }
    assert.equal(app.complete(claim, batch), "completed");
    assert.equal(app.db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(question)?.semantic_status, "resolved");
    if (mode === "wrong receipt") {
      app.db.exec("DROP TRIGGER tools_success_immutable");
      app.db.prepare("UPDATE tool_calls SET result_json=? WHERE id=?")
        .run(JSON.stringify({ closures: [{ clarification_ref: question, resolved_by_input_ref: question }] }), closure.host.tool_call_ref);
    }
    const resumed = restart_session_for_tests(app, claim);
    app.complete_single_tool(resumed.claim, app.reply(resumed.claim, [history_text("已记住，" + explanation)], resumed.core), resumed.core);
    const saved = app.result(active);
    const text = z.string().parse(saved?.text);
    assert.match(text, /记忆.*未成功/);
    assert.match(text, /观察查询返回 0 条可读结果/);
    assert.doesNotMatch(text, /私有说明|已记住/);
    if (mode === "wrong receipt" || mode === "prior closure") {
      assert.doesNotMatch(text, /已关闭/u);
      return;
    }
    assert.deepEqual(text.match(/已关闭 1 项澄清/gu), ["已关闭 1 项澄清"]);
    const message_ref = z.uuid().parse(app.db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?").get(`telegram:reply:${active}`)?.id);
    const owner = randomUUID();
    const now = Date.now();
    const first_claim = claim_session_reply_for_tests(app, message_ref, owner, now);
    const retry_at = now + 30_000;
    database_operations.record_outbox_outcome.run(app.db, { id: message_ref, owner, now,
      claim_generation: first_claim.claim_generation, outcome: { kind: "rejected", reason: "remote_rejected", retry_at } });
    app.reopen_for_tests();
    if (mode === "corrected context") history_record(app, "correction", { content: { claim: "Synthetic correction" } }, { predecessor: evidence.record_ref });
    const retry = claim_session_reply_for_tests(app, message_ref, owner, retry_at);
    const current = database_operations.is_outbox_claim_current.run;
    const identity = { id: message_ref, owner, source, claim_generation: retry.claim_generation };
    assert.equal(current(app.db, { ...identity, users: [second] }), false);
    assert.equal(current(app.db, { ...identity, users: [first] }), mode === "retry");
    if (mode === "retry") {
      assert.equal(JSON.parse(retry.content_json).text, text);
      database_operations.record_outbox_outcome.run(app.db, { ...identity, now: retry_at, outcome: { kind: "sent", remote_id: "1234" } });
    } else assert.doesNotMatch(z.string().parse(app.result(active)?.text), /已关闭/u);
  });
}

// Before confirmation cards, a Telegram model turn could write these effects directly.
// Recreate only the historical transaction. The caller replays it through the current host.
function record_legacy_effect_for_tests(app: HistoryFixture, claim: RunClaim, batch: ToolBatch, request: object) {
  const call = session_request.parse(request);
  const { input_ref, tool_call_ref } = call.host;
  const { model_call_ref } = batch;
  assert.equal(call.host.model_call_ref, model_call_ref);
  const { db, scope_ref, session_ref } = app;
  run_transaction(db, "write", 1, undefined, () => {
    const row = db.prepare(`SELECT e.seq,s.system_id system_ref,s.default_version_id version_ref FROM inbox_events e
      JOIN conversation_scopes c ON c.id=e.scope_id JOIN trading_sessions s ON s.id=c.session_id
      WHERE e.id=? AND e.scope_id=? AND e.run_id=? AND e.source=? AND e.semantic_status='pending'`)
      .get(input_ref, scope_ref, claim.run_ref, source);
    const fields = z.object({ seq: z.int(), system_ref: z.uuid(), version_ref: z.uuid() }).parse(row);
    const now = Date.now();
    const input: SessionInput = { ...fields, input_ref, session_ref, scope_ref, now, channel: "http" };
    let value: unknown;
    if (call.tool_name === "record_order_confirmation") {
      const { args } = call;
      const choices = "choices" in args ? args.choices : [args];
      const approvals = choices.flatMap(choice => choice.decision === "approve" ? choice.item_refs : []);
      const refusal = get_model_order_approval_refusal(db, input, approvals, { claim, model_call_ref });
      const result = "choices" in args ? record_order_choices(db, input, args.choices, refusal)
        : record_order_confirmation(db, input, args, { request_id: JSON.stringify(["session_tool", input_ref, args.view_ref]),
          ...(refusal && { refusal }) });
      assert.ok(result);
      const message_ref = enqueue_proposal_message(db, { ...input, channel: "telegram" }, target,
        `telegram:reply:${input_ref}`, result.text);
      db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=?,processing_json=? WHERE id=?`)
        .run(now, JSON.stringify({ kind: "session", result: { session_ref }, message_ref, tool_call_ref, outcome: { kind: "reply" } }), input_ref);
      value = { ...result, message_ref };
    } else {
      assert.ok(call.tool_name === "register_watch" || call.tool_name === "cancel_watch");
      value = apply_session_tool(db, { input, kind: "user", target: { channel: "http" } }, call);
      assert.ok(value);
    }
    const saved = db.prepare(`UPDATE tool_calls SET status='succeeded',result_json=?,finished_at=?
      WHERE id=? AND input_id=? AND status='running'`).run(JSON.stringify(value), now, tool_call_ref, input_ref);
    assert.equal(saved.changes, 1);
  });
}

function omit_legacy_memory_lookup_for_tests(t: TestContext, db: DatabaseSync) {
  // The legacy writer did not consult Memory attempts. Restore the lookup before exercising recovery.
  const prepare = db.prepare.bind(db);
  const memory_attempts = "WHERE t.input_id=? AND t.tool_name='record_memory' AND t.status IN ('succeeded','failed')";
  return t.mock.method(db, "prepare", (sql: string) => prepare(sql.replace(memory_attempts, `${memory_attempts} AND 0`)));
}

for (const mode of ["current", "corrected model", "ended", "revoked", "http", "simulation enabled", "simulation disabled"] as const) {
  test(`Memory #43 recovers a legacy proposal after Telegram 429 (${mode})`, async t => {
    const sealed_simulation = mode === "simulation disabled";
    const simulate = mode === "simulation enabled";
    const mode_changed = simulate !== sealed_simulation;
    const app = setup_disk_session_for_tests(t);
    const version_ref = create_history_version(app);
    const binding = app.post(app.approve);
    assert.equal(binding.state, "active");
    const intent = order_intent.parse({ action: "place", account_ref: "demo-empty", binding_ref: binding.binding_ref,
      system_version_ref: version_ref, market: "BTC", side: "buy", position_effect: "increase", method: { kind: "market" },
      protections: [], quantity: { kind: "absolute", quantity: "0.125", unit: "BTC" }, account_impact: "旧展示中的模型说明" });
    const evidence = mode === "corrected model" ? history_record(app, "evidence", { content: { claim: "Synthetic model evidence" } }) : undefined;
    const channel = mode === "http" ? "http" : "telegram";
    const request_id = channel === "http" ? randomUUID() : "500";
    const active = app.send(channel === "http" ? "api-operator" : first, "记住偏好并拟订一项订单", channel, request_id);
    const claim = app.claim();
    const memory = app.reply(claim, [failed_memory_for_tests(active)]);
    assert.deepEqual(app.commit(app.register(claim, memory, 0)).outcome, { kind: "rejected", reason: "invalid_reference" });
    assert.equal(app.complete(claim, memory), "completed");
    // Legacy commits skipped the failed Memory lookup, including when they served the first attempt.
    const legacy = omit_legacy_memory_lookup_for_tests(t, app.db);
    const core = app.channels([first]);
    const proposal = app.reply(claim, [history_tool("create_proposal", { items: [{ kind: "order", intent }] })], core);
    const commit_core = { ...core, simulate: sealed_simulation };
    const { outcome } = app.commit(app.register(claim, proposal, 0, core), commit_core);
    assert.equal(outcome.kind, "accepted");
    const original = order_publication.strip().extend({ message_ref: z.uuid() }).parse(outcome.value);
    assert.equal(app.complete(claim, proposal), "completed");
    assert.equal(app.finalize(claim), "succeeded");
    const { message_ref } = original;
    const { view_ref } = original.approve.args;
    const now = Date.now();
    const stored = z.string().parse(app.db.prepare("SELECT content_json FROM outbox_messages WHERE id=?").get(message_ref)?.content_json);
    assert.deepEqual(JSON.parse(stored).actionable_order_labels, ["1"]);
    const owner = randomUUID();
    const initial = claim_session_reply_for_tests(app, message_ref, owner, now, sealed_simulation);
    assert.equal(initial.content_json, stored);
    const retry_at = now + 30_000;
    database_operations.record_outbox_outcome.run(app.db, { id: message_ref, owner, now, claim_generation: initial.claim_generation,
      outcome: { kind: "rejected", reason: "remote_rejected", retry_at } });
    legacy.mock.restore();
    app.reopen_for_tests();
    if (evidence) {
      assert.ok(get_request_for_tests(app, proposal).includes(evidence.record_ref));
      history_record(app, "correction", { content: { claim: "Corrected synthetic evidence" } }, { predecessor: evidence.record_ref });
    }
    if (mode === "ended") app.db.prepare("UPDATE proposal_items SET status='rejected' WHERE kind='order' AND session_id=?").run(app.session_ref);
    const retry = claim_session_reply_for_tests(app, message_ref, owner, retry_at, simulate);
    assert.equal(retry.attempts, 2);
    const identity = { id: message_ref, owner, source, claim_generation: retry.claim_generation, content_json: retry.content_json, simulate };
    const current = database_operations.is_outbox_claim_current.run;
    assert.equal(current(app.db, { ...identity, users: [second] }), false);
    assert.equal(current(app.db, { ...identity, source: "telegram:999", users: [first] }), false);
    if (mode === "revoked") return;
    const body = JSON.parse(retry.content_json);
    const text = z.string().parse(app.result(active, simulate)?.text);
    assert.equal(body.text, text);
    assert.match(text, /记忆.*未成功/);
    assert.doesNotMatch(text, /旧展示中的模型说明|已记住/);
    assert.equal(body.order_labels, undefined);
    assert.equal(body.actionable_order_labels, undefined);
    assert.equal(current(app.db, { ...identity, users: [first] }), true);
    if (mode === "ended" || mode_changed || evidence) {
      assert.doesNotMatch(text, new RegExp(view_ref));
      assert.doesNotMatch(text, /record_order_confirmation|\/choose|当前可选项/);
      assert.match(text, /原订单展示当前不可用/);
    } else {
      assert.ok(text.includes(`/v1/sessions/${app.session_ref}/views/${view_ref}`));
      assert.match(text, /record_order_confirmation/);
    }
    assert.equal(app.db.prepare("SELECT content_json FROM outbox_messages WHERE id=?").get(message_ref)?.content_json, stored);
    assert.equal(app.db.prepare("SELECT count(*) n FROM proposal_views WHERE id=?").get(view_ref)?.n, 1);
    assert.equal(app.db.prepare("SELECT count(*) n FROM proposal_decisions WHERE input_id=?").get(active)?.n, 0);
    assert.equal(app.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
    if (mode_changed) {
      assert.equal(current(app.db, { ...identity, users: [first], content_json: initial.content_json }), false);
      assert.match(z.string().parse(app.result(active, null)?.text), /原订单展示当前不可用/);
    }
    const runtime = { order_mode: { simulate }, get_proposal_view: async (session_ref: string, view_ref: string) =>
      session_operations.get_proposal_view.run(app.db, { session_ref, view_ref, simulate }) } as unknown as SessionRuntime;
    const response = await route_api_request({} as Awaited<ReturnType<typeof open_database>>, {
      method: "GET", pathname: `/v1/sessions/${app.session_ref}/views/${view_ref}`, has_query: false,
      search_params: new URLSearchParams(), signal: new AbortController().signal, get_header: () => undefined,
      read_json: async () => assert.fail("Unexpected request body"), read_json_text: async () => assert.fail("Unexpected request body"),
    }, { last_poll_at: null, connected: false }, runtime, "");
    assert.equal(response.status, 200);
    const view = z.looseObject({ text: z.string(), actionable_item_refs: z.array(z.uuid()),
      items: z.array(z.object({ status: z.string() })) }).parse(response.body);
    assert.equal(view.text, original.text);
    assert.deepEqual(view.items, [{ status: mode === "ended" ? "rejected" : "proposed" }]);
    if (mode_changed || mode === "ended") {
      assert.equal(view.approve, undefined);
      assert.deepEqual(view.actionable_item_refs, []);
    } else {
      assert.deepEqual(view.approve, original.approve);
      assert.deepEqual(view.actionable_item_refs, original.approve.args.item_refs);
    }
    assert.doesNotMatch(text, /\/choose/);

    // Shutdown before dispatch can release the claim. The restarted sender recomputes its body and authorization.
    database_operations.record_outbox_outcome.run(app.db, { ...identity, now: retry_at, outcome: { kind: "deferred" } });
    app.reopen_for_tests();
    const db = await open_database(app.path);
    try {
      t.mock.timers.enable({ apis: ["Date"], now: retry_at });
      const remote_id = "1234";
      const end = new AbortController();
      const sends: object[] = [];
      const access = { source, chats: new Set([target.chat_id]), users: new Set([first]) };
      const client: TelegramClient = {
        async get_updates() { assert.fail("Outbox must not poll"); },
        async request(method, args) {
          assert.equal(method, "sendMessage");
          sends.push(args);
          end.abort();
          return { kind: "ok", value: { chat: { id: chat_id }, message_thread_id: topic_id, message_id: Number(remote_id) } };
        },
      };
      await db.execute("recover_outbox", retry_at);
      await run_outbox(db, client, access, AbortSignal.any([end.signal, AbortSignal.timeout(2_000)]), { simulate });
      assert.deepEqual(sends, [{ chat_id: target.chat_id, message_thread_id: topic_id, text }]);
      const receipt = { kind: "sent", remote_id, replacement_text: text };
      app.reopen_for_tests();
      assert.partialDeepStrictEqual(app.db.prepare("SELECT * FROM outbox_messages WHERE id=?").get(message_ref),
        { content_json: stored, delivery_result_json: JSON.stringify(receipt), status: "sent", result_remote_message_id: remote_id, attempts: 2 });
      assert.throws(() => database_operations.record_outbox_outcome.run(app.db,
        { ...identity, now: retry_at, outcome: { kind: "sent", remote_id } }), /outbox claim no longer current/);
      assert.deepEqual(get_delivered_topic_proposal(app.db,
        { scope_ref: app.scope_ref, source, target_json: JSON.stringify(target), remote_id }), { kind: "replacement", message_ref });
      const result_request = {
        method: "GET", pathname: `/v1/results/${channel === "http" ? request_id : `${chat_id}:${request_id}`}`, has_query: true,
        search_params: new URLSearchParams({ scope: `session:${app.session_ref}`, ...(channel === "telegram" && { telegram_user_id: first }) }),
        signal: new AbortController().signal, get_header: () => undefined,
        read_json: async () => assert.fail("Unexpected request body"), read_json_text: async () => assert.fail("Unexpected request body"),
      };
      const poll = { last_poll_at: null, connected: false };
      const read_result = (simulate: boolean, telegram = access) => route_api_request(db, result_request, poll,
        { order_mode: { simulate } } as SessionRuntime, "", telegram);
      for (const mode of [simulate, !simulate]) {
        const result = await read_result(mode);
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, { kind: "result", event_ref: active, state: "reply", text,
          delivery: { status: "sent", attempts: 2, finished_at: retry_at } });
      }
      if (channel === "telegram") {
        await assert.rejects(read_result(simulate, { ...access, users: new Set([second]) }), { status: 404 });
        await assert.rejects(read_result(simulate, { ...access, chats: new Set<string>() }), { status: 404 });
        await assert.rejects(read_result(simulate, { ...access, source: "telegram:999" }), { status: 404 });
        result_request.search_params.set("telegram_user_id", second);
        await assert.rejects(read_result(simulate, { ...access, users: new Set([first, second]) }), { status: 404 });
        result_request.search_params.set("telegram_user_id", first);
      }
      if (mode_changed) {
        const restored_view = session_operations.get_proposal_view.run(app.db, { session_ref: app.session_ref, view_ref, simulate: sealed_simulation });
        assert.ok(restored_view);
        assert.equal(restored_view.text, original.text);
        assert.deepEqual(restored_view.approve, original.approve);
        assert.deepEqual(restored_view.actionable_item_refs, original.approve.args.item_refs);
        const next = app.send(first, "复核历史");
        const context = build_session_context(app.db, app.session_ref, app.scope_ref, next);
        assert.deepEqual(context.history.map(row => [row.input_ref, row.text, row.reply]), [[active, "记住偏好并拟订一项订单", null]]);
        assert.equal(context.order_views.find(view => view.view_ref === view_ref)?.display_json, null);
      }
      if (evidence) {
        const parent = { ...telegram_message_for_tests(Number(remote_id), text, { thread: topic_id }).message,
          from: { id: 123, is_bot: true } };
        const choose = telegram_callback_for_tests(501, Number(first));
        const button = telegram_callback_for_tests(502, Number(first));
        const reply = telegram_message_for_tests(503, "那就按第一项执行", { thread: topic_id });
        await using sessions = await start_session_runtime(app.path);
        const polling = new AbortController();
        await poll_telegram(db, { ...client, async get_updates(offset) {
          if (offset !== undefined) { polling.abort(); return []; }
          return [{ ...choose, callback_query: { ...choose.callback_query, message: parent, data: `session:approve:${view_ref}` } },
            { ...button, callback_query: { ...button.callback_query, message: parent, data: `session:approve:${view_ref}:1` } },
            { ...reply, message: { ...reply.message, reply_to_message: parent } }];
        } }, access, { last_poll_at: null, connected: false }, sessions, polling.signal);
        const decisions = app.db.prepare(`SELECT processing_json->>'$.result.reason' reason FROM inbox_events
          WHERE source=? AND source_event_id IN ('501','502') ORDER BY seq`).all(source);
        assert.deepEqual(decisions.map(row => row.reason), ["invalid_display", "invalid_display"]);
        const resumed = app.claim();
        const follow_up = app.reply(resumed, [history_tool("record_order_confirmation", original.approve.args)]);
        const snapshot = z.string().parse(JSON.parse(get_request_for_tests(app, follow_up)).messages[0].content);
        assert.match(snapshot, /那就按第一项执行/);
        assert.doesNotMatch(snapshot, /proposal_reply|旧展示中的模型说明/);
        assert.equal(app.commit(app.register(resumed, follow_up, 0)).outcome.kind, "rejected");
        assert.equal(app.complete(resumed, follow_up), "completed");
        app.complete_single_tool(resumed, app.reply(resumed, [history_text("原回复不可用于确认。") ]));
        assert.equal(app.db.prepare("SELECT count(*) n FROM proposal_decisions WHERE view_id=?").get(view_ref)?.n, 0);
        assert.equal(app.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);

        const explicit_view = await sessions.get_proposal_view(app.session_ref, view_ref, result_request.signal);
        assert.equal(explicit_view?.text, original.text);
        assert.deepEqual(explicit_view?.approve, original.approve);
        const approved = await route_api_request(db, { ...result_request, method: "POST", has_query: false,
          pathname: `/v1/sessions/${app.session_ref}`, search_params: new URLSearchParams(),
          get_header: name => name === "idempotency-key" ? randomUUID() : undefined, read_json: async () => original.approve,
        }, poll, sessions, "");
        assert.equal(approved.status, 200);
        const decision = order_receipt.strip().parse(approved.body);
        assert.equal(decision.state, "approved");
        assert.deepEqual(decision.item_refs, original.approve.args.item_refs);
        assert.deepEqual(app.db.prepare("SELECT item_id,status FROM jobs WHERE kind='submit_order'").all().map(row => ({ ...row })),
          decision.item_refs.map(item_id => ({ item_id, status: "queued" })));
        assert.deepEqual((await read_result(false)).body, { kind: "result", event_ref: active, state: "reply", text,
          delivery: { status: "sent", attempts: 2, finished_at: retry_at } });
        assert.deepEqual({ ...app.db.prepare("SELECT content_json,delivery_result_json FROM outbox_messages WHERE id=?").get(message_ref) },
          { content_json: stored, delivery_result_json: JSON.stringify(receipt) });
      }
    } finally {
      t.mock.timers.reset();
      await db.close();
    }
  });
}

for (const [channel, mode] of [
  ["http", "active"], ["telegram", "active"], ["telegram", "expired"], ["telegram", "revoked"],
  ["http", "no grant"], ["http", "simulation"],
] as const) {
  test(`Memory #43 recovers a legacy Testnet order display (${channel}, ${mode})`, async t => {
    if (mode === "expired") t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 600_000 });
    const app = setup_disk_session_for_tests(t, channel);
    const version_ref = create_history_version(app);
    const account_ref = randomUUID();
    const account_address = `0x${"a".repeat(40)}`;
    const now = Date.now();
    const grant: TestnetGrant = { grant_ref: randomUUID(), account_ref, account_address, signer_address: `0x${"b".repeat(40)}`,
      read_revision: 1, starts_at_ms: now - 1000, expires_at_ms: now + 120_000, market: "BTC",
      max_order_usdc: "100", max_total_usdc: "100", max_actions: 1, allow_cancel: false };
    const configured = { account_ref, exchange: "hyperliquid", network: "TESTNET", external_account_id: account_address };
    const confirm_read = (action: "grant" | "revoke", expected_revision: number) =>
      run_transaction(app.db, "write", 1, undefined, () => session_operations.confirm_read_authorization.run(app.db,
        { account_ref, configured, confirmation: { action, expected_revision, confirmed: true }, now: Date.now() }));
    assert.partialDeepStrictEqual(confirm_read("grant", 0), { account_facts: true, revision: 1 });
    const binding = app.post(app.post({ kind: "account_bind", account_ref }).approve);
    assert.equal(binding.state, "active");
    const intent = order_intent.parse({ action: "place", account_ref, binding_ref: binding.binding_ref,
      system_version_ref: version_ref, market: "BTC", side: "buy", position_effect: "increase",
      method: { kind: "limit", price: "100", time_in_force: "GTC" }, protections: [],
      quantity: { kind: "absolute", quantity: "0.1", unit: "base" }, account_impact: "旧展示中的模型说明" });
    const request_id = channel === "telegram" ? "8501" : randomUUID();
    const sender = channel === "telegram" ? first : "api-operator";
    const input_ref = app.send(sender, "记住偏好并拟订一项测试网订单", channel, request_id);
    const claim = app.claim();
    const memory = app.reply(claim, [failed_memory_for_tests(input_ref)]);
    assert.deepEqual(app.commit(app.register(claim, memory, 0)).outcome, { kind: "rejected", reason: "invalid_reference" });
    assert.equal(app.complete(claim, memory), "completed");
    // 92e44dd wrote the order reply through the host without consulting failed Memory calls.
    const legacy = omit_legacy_memory_lookup_for_tests(t, app.db);
    const batch = app.reply(claim, [history_tool("create_proposal", { items: [{ kind: "order", intent }] })]);
    const server = app.channels([first]);
    const { outcome } = app.commit(app.register(claim, batch, 0, server), { ...server, testnet: grant });
    assert.equal(outcome.kind, "accepted");
    const original = order_publication.strip().extend({ message_ref: z.uuid() }).parse(outcome.value);
    assert.equal(app.complete(claim, batch), "completed");
    assert.equal(app.finalize(claim), "succeeded");
    const { message_ref } = original;
    const { view_ref, item_refs } = original.approve.args;
    const owner = randomUUID();
    if (channel === "telegram") {
      const initial = claim_session_reply_for_tests(app, message_ref, owner, Date.now());
      assert.equal(JSON.parse(initial.content_json).text, original.text);
      database_operations.record_outbox_outcome.run(app.db, { id: message_ref, owner, claim_generation: initial.claim_generation,
        now: Date.now(), outcome: { kind: "rejected", reason: "remote_rejected", retry_at: Date.now() } });
    }
    const stored = app.db.prepare("SELECT content_json FROM outbox_messages WHERE id=?").get(message_ref)?.content_json;
    legacy.mock.restore();
    app.reopen_for_tests();
    if (mode === "expired") t.mock.timers.reset();
    assert.deepEqual(get_input_memory_failure(app.db, input_ref), { saved: 0, failed: 1, unavailable: 0 });
    assert.equal(app.db.prepare("SELECT processing_json->'$.memory_failure' failure FROM inbox_events WHERE id=?").get(input_ref)?.failure, null);

    const unexpected_exchange_call = async () => assert.fail("Recovery and confirmation must stay offline");
    const simulate = mode === "simulation";
    const simulation = simulate ? { fault: "normal" as const, sender: { get_account: unexpected_exchange_call, submit_order: unexpected_exchange_call } } : undefined;
    const testnet = mode === "no grant" || simulate ? undefined : { grants: [grant], get_send: () => unexpected_exchange_call, notify_telegram: false };
    const db = await open_database(app.path);
    try {
      await using core = new AsyncDisposableStack();
      const sessions = core.use(await start_session_runtime(app.path, undefined, simulation, undefined, testnet));
      if (channel === "telegram" && mode !== "expired") {
        const retry = await db.execute("claim_outbox_message", { owner, now: Date.now(), ...sessions.order_mode });
        assert.equal(retry?.id, message_ref);
        const identity = { id: retry.id, owner, claim_generation: retry.claim_generation };
        const is_current = () => db.execute("is_outbox_claim_current", { ...identity, ...sessions.order_mode,
          source, users: [first], content_json: retry.content_json });
        assert.ok("replacement_text" in retry);
        assert.match(retry.replacement_text, /当前可选项 1。/);
        assert.equal(await is_current(), true);
        if (mode === "revoked") {
          assert.partialDeepStrictEqual(confirm_read("revoke", 1), { account_facts: false, revision: 2 });
          assert.equal(await is_current(), false);
        }
        await db.execute("record_outbox_outcome", { ...identity, now: Date.now(), outcome: { kind: "deferred" } });
        assert.equal(await is_current(), false);
      }
      const access = { source, chats: new Set([target.chat_id]), users: new Set([first]) };
      const poll = { last_poll_at: null, connected: false };
      const request = { method: "GET", pathname: `/v1/results/${channel === "telegram" ? `${chat_id}:${request_id}` : request_id}`,
        has_query: true, search_params: new URLSearchParams({ scope: `session:${app.session_ref}`,
          ...(channel === "telegram" && { telegram_user_id: sender }) }), signal: new AbortController().signal,
        get_header: () => undefined, read_json: async () => assert.fail("Unexpected request body"),
        read_json_text: async () => assert.fail("Unexpected request body") };
      const read_result = (telegram = access) => route_api_request(db, request, poll, sessions, "", telegram);
      if (mode === "no grant") {
        const search_params = new URLSearchParams(request.search_params);
        search_params.set("testnet", JSON.stringify(grant));
        await assert.rejects(route_api_request(db, { ...request, search_params }, poll, sessions, "", access), { status: 400 });
      }
      const view_path = `/v1/sessions/${app.session_ref}/views/${view_ref}`;
      const display = await route_api_request(db, { ...request, pathname: view_path, has_query: false,
        search_params: new URLSearchParams() }, poll, sessions, "", access);
      assert.equal(display.status, 200);
      assert.partialDeepStrictEqual(display.body, { text: original.text, actionable_item_refs: mode === "active" ? item_refs : [] });
      const read_before = await read_result();
      assert.equal(read_before.status, 200);
      const text = z.object({ text: z.string() }).parse(read_before.body).text;
      if (channel === "telegram") {
        await assert.rejects(read_result({ ...access, users: new Set([second]) }), { status: 404 });
        const end = new AbortController();
        const sends: object[] = [];
        const client: TelegramClient = {
          async get_updates() { assert.fail("Outbox must not poll"); },
          async request(method, args) {
            assert.equal(method, "sendMessage");
            sends.push(args);
            end.abort();
            return { kind: "ok", value: { chat: { id: chat_id }, message_thread_id: topic_id, message_id: 1001 } };
          },
        };
        await run_outbox(db, client, access, AbortSignal.any([end.signal, AbortSignal.timeout(2000)]), sessions.order_mode);
        assert.deepEqual(sends, [{ chat_id: target.chat_id, message_thread_id: topic_id, text }]);
        assert.partialDeepStrictEqual(app.db.prepare("SELECT * FROM outbox_messages WHERE id=?").get(message_ref),
          { status: "sent", attempts: 2, content_json: stored,
            delivery_result_json: JSON.stringify({ kind: "sent", remote_id: "1001", replacement_text: text }) });
        const refused = await sessions.record({ request_id: "8502", now: Date.now(),
          origin: { channel: "telegram", source, user_id: sender, target, raw: "synthetic" },
          operation: { kind: "button", session_ref: app.session_ref, view_ref, decision: "approve", message_id: 1001, ordinal: 1 } });
        assert.equal(refused.kind, "receipt");
        assert.equal(JSON.parse(refused.json).result.reason, "invalid_display");
      }
      const approved = await route_api_request(db, { ...request, method: "POST", has_query: false,
        pathname: `/v1/sessions/${app.session_ref}`, search_params: new URLSearchParams(),
        get_header: name => name === "idempotency-key" ? randomUUID() : undefined, read_json: async () => original.approve,
      }, poll, sessions, "", access);
      assert.equal(approved.status, 200);
      assert.partialDeepStrictEqual(approved.body, mode === "active" ? { state: "approved", item_refs }
        : { state: "refused", reason: "binding_or_basis_changed" });
      assert.deepEqual(app.db.prepare("SELECT item_id,status,payload_json FROM jobs WHERE kind='submit_order'").all().map(row => ({ ...row })),
        mode === "active" ? item_refs.map(item_id => ({ item_id, status: "queued", payload_json: testnet_job })) : []);
      if (channel === "telegram") {
        const delivered = await read_result();
        assert.partialDeepStrictEqual(delivered.body, { text });
        if (mode === "active") {
          await core.disposeAsync();
          app.reopen_for_tests();
          await using restarted = await start_session_runtime(app.path);
          await db.execute("recover_outbox", Date.now());
          assert.deepEqual(await route_api_request(db, request, poll, restarted, "", access), delivered);
        }
      }
      const next = app.send(sender, "复核历史", channel);
      const history = build_session_context(app.db, app.session_ref, app.scope_ref, next);
      assert.equal(history.history.find(row => row.input_ref === input_ref)?.reply, null);
      assert.doesNotMatch(JSON.stringify(history), /旧展示中的模型说明/);
      assert.ok(!JSON.stringify(history).includes(grant.signer_address));
      assert.match(text, /记忆.*未成功/);
      if (mode === "active") {
        assert.ok(text.includes(view_path), `HTTP view and confirmation were available, but the recovered reply was ${text}`);
        assert.match(text, /当前可选项 1。/);
      } else {
        assert.match(text, /原订单展示当前不可用/);
        assert.doesNotMatch(text, /record_order_confirmation|当前可选项/);
      }
    } finally {
      await db.close();
    }
  });
}

async function read_http_order_reply_for_tests(app: ReturnType<typeof setup_disk_session_for_tests>, input_ref: string,
  simulate = false) {
  const request_id = z.uuid().parse(app.db.prepare("SELECT source_event_id FROM inbox_events WHERE id=?").get(input_ref)?.source_event_id);
  const db = await open_database(app.path);
  try {
    const response = await route_api_request(db, { method: "GET", pathname: `/v1/results/${request_id}`, has_query: true,
      search_params: new URLSearchParams({ scope: `session:${app.session_ref}` }), signal: new AbortController().signal,
      get_header: () => undefined, read_json: async () => assert.fail("Unexpected request body"),
      read_json_text: async () => assert.fail("Unexpected request body") }, { last_poll_at: null, connected: false },
    { order_mode: { simulate } } as SessionRuntime, "");
    assert.equal(response.status, 200);
    return z.object({ kind: z.literal("result"), event_ref: z.literal(input_ref), state: z.literal("reply"), text: z.string(),
      delivery: z.object({ status: z.literal("available") }) }).parse(response.body).text;
  } finally {
    await db.close();
  }
}

for (const [kind, mode] of [
  ["replacement", "http"], ["replacement", "retry"], ["replacement", "delivered"],
  ["replacement", "superseded"], ["replacement", "version changed"], ["replacement", "wrong version"],
  ["single decision", "http"], ["single decision", "http on topic"], ["single decision", "retry"], ["single decision", "delivered"],
  ["grouped decisions", "http"], ["grouped decisions", "retry"], ["grouped decisions", "revoked"],
  ["grouped decisions", "superseded"], ["grouped decisions", "wrong receipt"], ["grouped decisions", "wrong items"],
  ["grouped decisions", "wrong refusal reason"],
] as const) {
  test(`Memory #43 recovers committed legacy order results (${kind}, ${mode})`, async t => {
    const channel = mode === "http" || mode === "http on topic" ? "http" : "telegram";
    const app = setup_disk_session_for_tests(t, mode === "http" ? "http" : "telegram");
    const version_ref = create_history_version(app);
    const binding = app.post(app.approve);
    assert.equal(binding.state, "active");
    const intent = order_intent.parse({ action: "place", account_ref: "demo-empty", binding_ref: binding.binding_ref,
      system_version_ref: version_ref, market: "BTC", side: "buy", position_effect: "increase", method: { kind: "market" },
      protections: [], quantity: { kind: "absolute", quantity: "0.125", unit: "BTC" }, account_impact: "旧展示中的模型说明" });
    const original = order_publication.strip().parse(app.post({ kind: "order", items: [intent, intent, intent, intent] }));
    const { view_ref: original_view, item_refs: items } = original.approve.args;
    const other = order_publication.strip().parse(app.post({ kind: "order", items: [intent] }));
    const replacement = { proposal_ref: original.proposal_ref, expected_view_ref: original_view, retained_item_refs: items.slice(0, 3),
      replacements: [{ kind: "replace" as const, old_item_refs: items.slice(3), new_items: [intent] }] };
    const [first_item, second_item, third_item] = z.tuple([z.uuid(), z.uuid(), z.uuid(), z.uuid()]).parse(items);
    const approval: OrderSelection = { view_ref: original_view, decision: "approve",
      item_refs: kind === "single decision" ? [first_item] : [third_item, first_item] };
    const deferral: OrderSelection = { ...other.approve.args, decision: "defer" };
    const selections: OrderSelection[] = [approval, { view_ref: original_view, item_refs: [second_item], decision: "reject" }, deferral];
    const prior_decision = mode === "wrong receipt"
      ? order_receipt.strip().parse(app.post({ kind: "record_order_confirmation", args: deferral })) : undefined;
    const instruction = kind === "replacement" ? `替换展示 ${original_view} 的第 4 项`
      : kind === "single decision" ? `批准展示 ${original_view} 的第 1 项`
      : `批准展示 ${original_view} 第 1、3 项，拒绝第 2 项，暂缓展示 ${other.approve.args.view_ref} 第 1 项`;
    const input_ref = app.send(channel === "http" ? "api-operator" : second, `记住偏好并${instruction}`, channel);
    const claim = app.claim();
    const memory = app.reply(claim, [failed_memory_for_tests(input_ref)]);
    assert.deepEqual(app.commit(app.register(claim, memory, 0)).outcome, { kind: "rejected", reason: "invalid_reference" });
    assert.equal(app.complete(claim, memory), "completed");

    const tool = kind === "replacement" ? history_tool("replace_proposal_items", { ...replacement,
      expected_view_ref: mode === "wrong version" ? other.approve.args.view_ref : original_view,
      replacements: replacement.replacements.map(group => ({ ...group, new_items: [{ kind: "order", intent }] })) })
      : history_tool("record_order_confirmation", kind === "grouped decisions" ? { choices: selections } : approval);
    const batch = app.reply(claim, [tool]);
    const request = app.register(claim, batch, 0);
    const now = Date.now();
    // Reproduce 92e44dd's last tool transaction using its persisted result and outbox formats.
    const { message_ref, view_ref, original_text } = run_transaction(app.db, "write", 1, undefined, () => {
      const system_ref = z.uuid().parse(app.db.prepare("SELECT system_id FROM trading_sessions WHERE id=?").get(app.session_ref)?.system_id);
      const seq = z.int().parse(app.db.prepare("SELECT seq FROM inbox_events WHERE id=?").get(input_ref)?.seq);
      const input: SessionInput = { session_ref: app.session_ref, scope_ref: app.scope_ref, system_ref, version_ref, input_ref, seq, now, channel };
      // Seed persisted pre-button decisions through the direct business path. Keep the original
      // Telegram input, delivery destination and sender for the recovery checks below.
      const direct = { ...input, channel: "http" as const };
      let view_ref: string | undefined;
      let labels: string[] | undefined;
      let result: { text: string } & Record<string, unknown>;
      if (kind === "replacement") {
        const display = replace_order_proposal_items(app.db, input, replacement);
        assert.equal(display.state, "presented");
        const { actionable_item_refs: _, ...publication } = display;
        result = { ...publication, closures: [] };
        view_ref = publication.approve.args.view_ref;
        labels = publication.approve.args.item_refs.map((_, index) => String(index + 1));
      } else if (kind === "single decision") {
        const decision = record_order_confirmation(app.db, direct, approval, {
          request_id: JSON.stringify(["session_tool", input_ref, approval.view_ref]),
        });
        result = order_receipt.parse(decision);
      } else {
        const barrier = mode === "wrong refusal reason" ? refuse_session_command("pending_text", "仍有待处理的文本。") : undefined;
        if (prior_decision) {
          // Earlier versions accepted a second deferral of the same item. Preserve both decisions
          // so substituting a valid receipt from the wrong input still exercises attribution.
          const reset = app.db.prepare("UPDATE proposal_items SET status='proposed' WHERE id=? AND status='deferred'")
            .run(z.uuid().parse(deferral.item_refs[0]));
          assert.equal(reset.changes, 1);
        }
        const decisions = record_order_choices(app.db, direct, selections, barrier);
        assert.ok(decisions);
        if (barrier) {
          assert.ok(decisions.choices.every(choice => choice.state === "refused"));
          const choices = decisions.choices.map((choice, index) => index === 1 ? { ...choice, reason: "stale_view" } : choice);
          result = { ...decisions, choices };
        } else {
          const choices = z.tuple([order_receipt, order_receipt, order_receipt]).parse(decisions.choices);
          if (prior_decision) choices[2] = prior_decision;
          if (mode === "wrong items") choices[0] = { ...choices[0], item_refs: [first_item, second_item] };
          result = { ...decisions, choices };
        }
      }
      const message_ref = enqueue_proposal_message(app.db, input, channel === "http" ? { channel } : target,
        `${channel}:reply:${input_ref}`, result.text, view_ref, labels);
      app.db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=?,processing_json=? WHERE id=?`)
        .run(now, JSON.stringify({ kind: "session", result: { session_ref: app.session_ref }, message_ref,
          tool_call_ref: request.host.tool_call_ref, outcome: { kind: "reply" } }), input_ref);
      app.db.prepare("UPDATE tool_calls SET status='succeeded',result_json=?,finished_at=? WHERE id=?")
        .run(JSON.stringify({ ...result, message_ref }), now, request.host.tool_call_ref);
      return { message_ref, view_ref, original_text: result.text };
    });
    assert.equal(app.complete(claim, batch), "completed");
    app.finalize(claim);
    const recorded = app.db.prepare("SELECT action FROM proposal_decisions WHERE input_id=? AND outcome='accepted' ORDER BY rowid").all(input_ref);
    const no_approval = kind === "replacement" || mode === "wrong refusal reason";
    assert.deepEqual(recorded.map(row => row.action), no_approval ? [] : kind === "single decision" ? ["approve"] : ["approve", "reject", "defer"]);
    const jobs = app.db.prepare("SELECT item_id FROM jobs WHERE kind='submit_order' ORDER BY rowid").all();
    assert.deepEqual(jobs.map(row => row.item_id), no_approval ? [] : kind === "single decision" ? [first_item] : [first_item, third_item]);

    const owner = randomUUID();
    const retry_at = now + 30_000;
    const get_message = () => app.db.prepare("SELECT * FROM outbox_messages WHERE id=?").get(message_ref);
    if (channel === "telegram") {
      const initial = claim_session_reply_for_tests(app, message_ref, owner, now);
      database_operations.record_outbox_outcome.run(app.db, { id: message_ref, owner, now, claim_generation: initial.claim_generation,
        outcome: mode === "delivered" ? { kind: "sent", remote_id: "1001" } : { kind: "rejected", reason: "remote_rejected", retry_at } });
    }
    const stored = get_message();
    assert.ok(stored);
    assert.equal(JSON.parse(z.string().parse(stored.content_json)).text, original_text);
    app.reopen_for_tests();
    let later_view: string | undefined;
    if (mode === "superseded") {
      const expected_view_ref = view_ref ?? original_view;
      const revised_items = app.db.prepare("SELECT item_id FROM proposal_view_items WHERE view_id=? ORDER BY ordinal")
        .all(expected_view_ref).map(row => z.uuid().parse(row.item_id));
      const newer = order_publication.strip().parse(app.post({ kind: "replace_proposal_items", args: { ...replacement, expected_view_ref,
        retained_item_refs: revised_items.slice(0, 3), replacements: [{ kind: "replace", old_item_refs: revised_items.slice(3), new_items: [intent] }] } }));
      later_view = newer.approve.args.view_ref;
      const stale = app.post({ kind: "record_order_confirmation", args: { view_ref: expected_view_ref, decision: "approve", item_refs: revised_items.slice(3) } });
      assert.equal(stale.reason, "stale_view");
    }
    if (mode === "version changed") {
      const { episode_ref } = create_history_episode(app, version_ref, now);
      const updated = confirm_history_command(app, { kind: "system_version", completed_episode_refs: [episode_ref],
        content: { trading_logic: "Updated synthetic rules", entry_exit_conditions: "Synthetic entry", position_management: "Synthetic limits" } });
      assert.notEqual(z.uuid().parse(updated.version_ref), version_ref);
    }
    const get_effects = () => ["proposals", "proposal_views", "proposal_items", "proposal_decisions", "proposal_decision_items", "jobs", "order_attempts", "orders"]
      .map(table => app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const effects = get_effects();
    const readback = app.result(input_ref);
    const text = channel === "http" ? await read_http_order_reply_for_tests(app, input_ref) : z.string().parse(readback?.text);
    assert.equal(text, readback?.text);
    const invalid = mode === "wrong receipt" || mode === "wrong version" || mode === "wrong items" || mode === "wrong refusal reason";
    if (invalid) assert.match(text, /当前无法查看这条回复/);
    else assert.match(text, /记忆.*未成功/);
    assert.doesNotMatch(text, /旧展示中的模型说明|已记住|尚未发送订单|复议时间/);
    if (view_ref) {
      if (mode === "superseded" || mode === "version changed") {
        assert.match(text, /原订单展示当前不可用/);
        assert.doesNotMatch(text, /record_order_confirmation|\/choose/);
      } else if (!invalid) {
        assert.ok(text.includes(`/v1/sessions/${app.session_ref}/views/${view_ref}`));
        assert.match(text, /当前可选项 1,2,3,4/);
      }
      if (later_view) assert.ok(!text.includes(later_view));
    } else if (!invalid) {
      assert.ok(text.includes(`展示 ${original_view} 第 ${kind === "single decision" ? "1" : "1、3"} 项已批准。`));
      if (kind === "grouped decisions") {
        assert.ok(text.includes(`展示 ${original_view} 第 2 项已拒绝。`));
        assert.ok(text.includes(`展示 ${other.approve.args.view_ref} 第 1 项已暂缓。`));
      }
      assert.doesNotMatch(text, /\/choose|record_order_confirmation/);
    }
    if (channel === "telegram" && mode !== "delivered") {
      const retry = claim_session_reply_for_tests(app, message_ref, owner, retry_at);
      assert.equal(retry.attempts, 2);
      const identity = { id: message_ref, owner, source, claim_generation: retry.claim_generation };
      const content_json = retry.content_json;
      const current = (users: string[], body = content_json, bot = source) => database_operations.is_outbox_claim_current.run(app.db,
        { ...identity, source: bot, users, content_json: body, simulate: false });
      assert.equal(current([first]), false);
      assert.equal(current([second]), false);
      assert.equal(current([first, second], content_json, "telegram:999"), false);
      assert.equal(current([first, second], z.string().parse(stored.content_json)), false);
      const authorized = !invalid && !(view_ref && mode === "superseded");
      assert.equal(current([first, second]), authorized);
      if (authorized) assert.deepEqual(JSON.parse(content_json), { text });
      const sent = authorized && mode !== "revoked";
      database_operations.record_outbox_outcome.run(app.db, { ...identity, now: retry_at,
        outcome: sent ? { kind: "sent", remote_id: "1002" } : { kind: "cancelled" } });
      assert.equal(get_message()?.status, sent ? "sent" : "cancelled");
      assert.equal(get_message()?.content_json, stored.content_json);
    } else assert.deepEqual(get_message(), stored);
    assert.deepEqual(get_effects(), effects);
    assert.deepEqual(app.result(input_ref)?.text, text);
  });
}

for (const [kind, mode] of [
  ["single", "http"], ["single", "retry"], ["single", "no second Memory"],
  ["grouped", "http"], ["grouped", "retry"], ["grouped", "delivered"],
  ["grouped", "sender revoked"], ["grouped", "history revoked"], ["grouped", "history corrected"],
  ["single", "refused http"], ["grouped", "refused 429"], ["grouped", "refused delivered"],
  ["replacement", "http"], ["replacement", "retry"], ["replacement", "version changed"], ["replacement", "corrected after claim"],
] as const) {
  test(`Memory #43 recovers the second legacy order turn (${kind}, ${mode})`, async t => {
    const channel = mode === "http" || mode === "refused http" ? "http" : "telegram";
    const refused = mode.startsWith("refused");
    const delivered = mode === "delivered" || mode === "refused delivered";
    const app = setup_disk_session_for_tests(t, channel);
    const version_ref = create_history_version(app);
    const binding = app.post(app.approve);
    assert.equal(binding.state, "active");
    const intent = order_intent.parse({ action: "place", account_ref: "demo-empty", binding_ref: binding.binding_ref,
      system_version_ref: version_ref, market: "BTC", side: "buy", position_effect: "increase", method: { kind: "market" },
      protections: [], quantity: { kind: "absolute", quantity: "0.125", unit: "BTC" }, account_impact: "旧模型订单声明" });
    const evidence = history_record(app, "evidence", { content: { claim: "First turn evidence" } });
    const correct_history = () => history_record(app, "correction", { content: { claim: "Corrected first turn evidence" } }, { predecessor: evidence.record_ref });
    const corrected_after_claim = mode === "corrected after claim";
    const sender = channel === "http" ? "api-operator" : second;
    const owner = randomUUID();
    const finish_delivery = (claim: ReturnType<typeof claim_session_reply_for_tests>,
      outcome: z.infer<typeof database_operations.record_outbox_outcome.input>["outcome"], now: number) => {
      database_operations.record_outbox_outcome.run(app.db, { id: claim.id, owner, claim_generation: claim.claim_generation, now, outcome });
    };
    // 92e44dd persisted failed Memory calls but neither the order commit nor history projection consulted them.
    // Run both turns through the host and order transactions with that lookup disabled until the upgrade.
    const legacy = omit_legacy_memory_lookup_for_tests(t, app.db);
    const fail_memory = (input_ref: string, claim: RunClaim) => {
      const batch = app.reply(claim, [failed_memory_for_tests(input_ref)]);
      assert.deepEqual(app.commit(app.register(claim, batch, 0)).outcome, { kind: "rejected", reason: "invalid_reference" });
      assert.equal(app.complete(claim, batch), "completed");
    };
    const finish_order = (claim: RunClaim, batch: ToolBatch, later?: string) => {
      const request = app.register(claim, batch, 0);
      if (channel === "telegram" && request.tool_name === "record_order_confirmation") {
        record_legacy_effect_for_tests(app, claim, batch, request);
      }
      const { outcome } = app.commit(request);
      assert.equal(outcome.kind, "accepted");
      assert.equal(app.complete(claim, batch), "completed");
      if (later) assert.equal(app.post({ kind: "withdraw_text", input_ref: later }, channel === "telegram" ? first : undefined).state, "withdrawn");
      assert.equal(app.finalize(claim), "succeeded");
      return outcome.value;
    };
    const prior = app.send(sender, "记住偏好并拟订四项订单", channel);
    const prior_claim = app.claim();
    fail_memory(prior, prior_claim);
    const draft = { kind: "order", intent };
    const first_batch = app.reply(prior_claim, [history_tool("create_proposal", { items: [draft, draft, draft, draft] })]);
    const first_reply = order_publication.strip().extend({ message_ref: z.uuid() }).parse(finish_order(prior_claim, first_batch));
    const { view_ref, item_refs } = first_reply.approve.args;
    const [one, two, three, four] = z.tuple([z.uuid(), z.uuid(), z.uuid(), z.uuid()]).parse(item_refs);
    if (channel === "telegram") {
      const now = Date.now();
      finish_delivery(claim_session_reply_for_tests(app, first_reply.message_ref, owner, now), { kind: "sent", remote_id: "1001" }, now);
    }
    let memory_source = evidence;
    if (mode === "history corrected" || corrected_after_claim) {
      // Keep the first evidence outside the second turn's bounded records.
      for (let n = 0; n < 5; n++) memory_source = history_record(app, "evidence", { content: { claim: `Later evidence ${n}` } });
    }
    const instruction = kind === "replacement" ? "替换第 4 项" : kind === "single" ? "批准第 1 项" : "批准第 1、3 项，拒绝第 2 项，暂缓第 4 项";
    const input_ref = app.send(sender, `展示 ${view_ref}：${instruction}`, channel);
    const claim = app.claim();
    const save_memory = kind !== "replacement" && mode !== "no second Memory";
    if (kind === "replacement") fail_memory(input_ref, claim);
    if (save_memory) app.complete_single_tool(claim, app.reply(claim, [history_tool("record_memory", {
      target: { kind: "create" }, sources: [memory_source], content: "第二轮保存的偏好",
    })]));
    const approval = { view_ref, decision: "approve", item_refs: kind === "single" ? [one] : [three, one] };
    const order_tool = kind === "replacement" ? history_tool("replace_proposal_items", { proposal_ref: first_reply.proposal_ref,
      expected_view_ref: view_ref, retained_item_refs: [one, two, three], replacements: [{ kind: "replace", old_item_refs: [four], new_items: [draft] }] })
      : history_tool("record_order_confirmation", kind === "single" ? approval : { choices: [approval,
        { view_ref, decision: "reject", item_refs: [two] }, { view_ref, decision: "defer", item_refs: [four] }] });
    const batch = app.reply(claim, [order_tool]);
    const later = refused ? app.send(channel === "http" ? sender : first, "请先暂停，稍后补充", channel) : undefined;
    const second_reply = z.object({ message_ref: z.uuid(), text: z.string() }).parse(finish_order(claim, batch, later));
    const request = JSON.parse(JSON.parse(get_request_for_tests(app, batch)).messages[0].content);
    assert.deepEqual(request.context.history.map(({ input_ref, reply }: { input_ref: string; reply: string }) => [input_ref, reply]), [[prior, first_reply.text]]);
    if (mode === "history corrected" || corrected_after_claim) {
      assert.ok(get_request_for_tests(app, first_batch).includes(evidence.record_ref));
      assert.ok(!request.context.records.some(({ record_ref }: { record_ref: string }) => record_ref === evidence.record_ref));
    }
    const { message_ref } = second_reply;
    const read_message = () => app.db.prepare("SELECT * FROM outbox_messages WHERE id=?").get(message_ref);
    const now = Date.now();
    const retry_at = now + 30_000;
    if (channel === "telegram") {
      const initial = claim_session_reply_for_tests(app, message_ref, owner, now);
      assert.equal(database_operations.is_outbox_claim_current.run(app.db,
        { id: message_ref, owner, claim_generation: initial.claim_generation, source, users: [first, second], content_json: initial.content_json }), true);
      assert.equal(JSON.parse(initial.content_json).text, second_reply.text);
      finish_delivery(initial, delivered ? { kind: "sent", remote_id: "1002" }
        : { kind: "rejected", reason: "remote_rejected", retry_at }, now);
    }
    const stored = read_message();
    assert.ok(stored);
    legacy.mock.restore();
    app.reopen_for_tests();
    const receipts = app.db.prepare("SELECT processing_json FROM inbox_events WHERE id IN (?,?) ORDER BY seq").all(prior, input_ref);
    assert.ok(receipts.every(row => !JSON.parse(z.string().parse(row.processing_json)).memory_failure));
    const failed = { saved: 0, failed: 1, unavailable: 0 };
    assert.deepEqual(get_input_memory_failure(app.db, prior), failed);
    assert.deepEqual(get_input_memory_failure(app.db, input_ref), kind === "replacement" ? failed
      : save_memory ? { saved: 0, failed: 0, unavailable: 1 } : undefined);
    assert.deepEqual(app.db.prepare("SELECT action,outcome FROM proposal_decisions WHERE input_id=? ORDER BY rowid").all(input_ref)
      .map(row => [row.action, row.outcome]), (kind === "replacement" ? [] : kind === "single" ? ["approve"] : ["approve", "reject", "defer"])
      .map(action => [action, refused ? "rejected" : "accepted"]));
    assert.deepEqual(app.db.prepare("SELECT item_id,status FROM jobs WHERE kind='submit_order' ORDER BY rowid").all()
      .map(row => [row.item_id, row.status]), (kind === "replacement" || refused ? [] : kind === "single" ? [one] : [one, three])
      .map(item => [item, "queued"]));
    if (mode === "history corrected") correct_history();
    if (mode === "history revoked") app.db.prepare("UPDATE agent_runs SET error_json=? WHERE id=?")
      .run(JSON.stringify({ kind: "access_denied", model_call_ref: first_batch.model_call_ref }), prior_claim.run_ref);
    if (mode === "version changed") {
      const { episode_ref } = create_history_episode(app, version_ref, now);
      const updated = confirm_history_command(app, { kind: "system_version", completed_episode_refs: [episode_ref],
        content: { trading_logic: "Updated synthetic rules", entry_exit_conditions: "Synthetic entry", position_management: "Synthetic limits" } });
      assert.notEqual(z.uuid().parse(updated.version_ref), version_ref);
    }
    const read_effects = () => ["proposal_views", "proposal_items", "proposal_decisions", "proposal_decision_items", "jobs", "order_attempts", "orders"]
      .map(table => app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const effects = read_effects();
    const unavailable = mode === "history corrected" || mode === "history revoked";
    const replacement_view = kind === "replacement" ? z.uuid().parse(stored.view_id) : undefined;
    const expected = kind === "single" ? `展示 ${view_ref} 第 1 项已批准。` : [
      `展示 ${view_ref} 第 1、3 项已批准。`, `展示 ${view_ref} 第 2 项已拒绝。`, `展示 ${view_ref} 第 4 项已暂缓。`,
    ].join("\n");
    const text = channel === "http" ? await read_http_order_reply_for_tests(app, input_ref) : z.string().parse(app.result(input_ref)?.text);
    if (unavailable) assert.match(text, /当前无法查看这条回复/);
    else if (replacement_view) {
      assert.match(text, /这次保存记忆未成功/);
      if (mode === "version changed") assert.match(text, /原订单展示当前不可用/);
      else assert.ok(text.includes(`/v1/sessions/${app.session_ref}/views/${replacement_view}`));
    } else if (refused) {
      assert.match(text, /第 1[、3]* 项的选择未受理（仍有待处理的文本或反馈）/);
      assert.equal(text.includes("本次整组选择均未生效"), kind === "grouped");
      assert.doesNotMatch(text, /pending_text/);
      assert.doesNotMatch(text, /已批准|已拒绝|已暂缓|\/choose|record_order_confirmation/);
    } else assert.equal(text, expected);
    assert.doesNotMatch(text, /旧模型订单声明|已记住|尚未发送订单|复议时间|曾写入/);
    if (kind === "grouped" && (mode === "retry" || mode === "refused 429")) {
      assert.equal(stored.status, "queued");
      assert.equal(stored.next_attempt_at, retry_at);
      t.mock.timers.enable({ apis: ["Date"], now: retry_at });
      const db = await open_database(app.path);
      const end = new AbortController();
      const sends: object[] = [];
      const client: TelegramClient = {
        async get_updates() { assert.fail("Outbox must not poll"); },
        async request(method, args) {
          assert.equal(method, "sendMessage");
          if (later && "text" in args && z.string().parse(args.text).startsWith("已放弃这条消息。")) {
            return { kind: "ok", value: { chat: { id: chat_id }, message_thread_id: topic_id, message_id: 1003 } };
          }
          sends.push(args);
          end.abort();
          return { kind: "ok", value: { chat: { id: chat_id }, message_thread_id: topic_id, message_id: 1002 } };
        },
      };
      try {
        await run_outbox(db, client, { source, chats: new Set([target.chat_id]), users: new Set([first, second]) },
          AbortSignal.any([end.signal, AbortSignal.timeout(2_000)]), { simulate: false });
      } finally {
        await db.close();
        t.mock.timers.reset();
      }
      assert.deepEqual(sends, [{ chat_id: target.chat_id, message_thread_id: topic_id, text }]);
      assert.partialDeepStrictEqual(read_message(), { status: "sent", attempts: 2, content_json: stored.content_json });
    } else if (channel === "telegram" && !delivered) {
      const retry = claim_session_reply_for_tests(app, message_ref, owner, retry_at);
      assert.equal(retry.attempts, 2);
      const current = (users: string[], content_json = retry.content_json, bot = source) => database_operations.is_outbox_claim_current.run(app.db,
        { id: message_ref, owner, claim_generation: retry.claim_generation, source: bot, users, content_json, simulate: false });
      assert.equal(current([first]), false);
      assert.equal(current([second]), false);
      assert.equal(current([first, second], retry.content_json, "telegram:999"), false);
      assert.equal(current([first, second], z.string().parse(stored.content_json)), false);
      assert.equal(current([first, second]), !unavailable);
      if (!unavailable) assert.deepEqual(JSON.parse(retry.content_json), { text });
      if (corrected_after_claim) {
        correct_history();
        assert.equal(current([first, second]), false);
      }
      const send = !unavailable && !corrected_after_claim && mode !== "sender revoked";
      finish_delivery(retry, send ? { kind: "sent", remote_id: "1002" } : { kind: "cancelled" }, retry_at);
      assert.equal(read_message()?.status, send ? "sent" : "cancelled");
      assert.equal(read_message()?.content_json, stored.content_json);
    } else assert.deepEqual(read_message(), stored);
    const readback = app.result(input_ref)?.text;
    if (corrected_after_claim) {
      assert.match(z.string().parse(readback), /原订单展示当前不可用/);
      assert.doesNotMatch(z.string().parse(readback), /record_order_confirmation|\/choose/);
    } else assert.equal(readback, text);
    assert.deepEqual(read_effects(), effects);
    const new_input = app.send(sender, "复核历史", channel);
    const projected = build_session_context(app.db, app.session_ref, app.scope_ref, new_input);
    assert.deepEqual(projected.history.map(row => [row.input_ref, row.reply]), [[prior, null], [input_ref, null]]);
    if (save_memory) {
      const saved = app.db.prepare(`SELECT id FROM context_records WHERE kind='memory' AND content_json->>'$.input_ref'=?`).get(input_ref);
      assert.ok(saved);
      assert.ok(projected.records.every(record => record.record_ref !== saved.id));
    }
  });
}

test("Memory #43 reports one current attribution and its new Episode after memory rejection", t => {
  const app = setup_disk_session_for_tests(t);
  const version = create_history_version(app);
  assert.equal(app.post(app.approve).state, "active");
  const at = Date.now();
  const observation = randomUUID();
  const fill_ref = randomUUID();
  const fact = { kind: "fill", fill_ref };
  const fill = { fill_id: "synthetic-attribution-fill", executed_at_ms: at, quantity: "0.2", price: "10.25" };
  app.db.prepare(`INSERT INTO context_records (id,kind,account_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
    VALUES (?,'observation','demo-empty','{}','simulator:fill_events',1,?,1,?,?)`)
    .run(observation, JSON.stringify({ order_id: 1, fills: [fill] }), at, at);
  app.db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,attribution_source,price,quantity,observation_id,executed_at,recorded_at)
    VALUES (?,'demo-empty','BTC',?,'exchange',?,?,?,?,?)`).run(fill_ref, fill.fill_id, fill.price, fill.quantity, observation, at, at);
  const args = { fact, target: { kind: "new_episode", system_version_ref: version, start: { fact, started_at_ms: at },
    previous: { kind: "first_episode" } }, basis: "用户提供的归因说明", expected_revision: 1 };
  const active = app.send("api-operator", `/attribute ${JSON.stringify(args)}`, "http");
  const claim = app.claim();
  const batch = app.reply(claim, [failed_memory_for_tests(active), history_tool("record_fact_attribution", args, "attribute"),
    history_tool("record_fact_attribution", args, "repeat-attribute")]);
  assert.deepEqual(app.commit(app.register(claim, batch, 0)).outcome, { kind: "rejected", reason: "invalid_reference" });
  const attributed = app.commit(app.register(claim, batch, 1)).outcome;
  assert.equal(attributed.kind, "accepted");
  const receipt = z.object({ attribution_record_ref: z.uuid(), target: z.object({ episode_ref: z.uuid(), disposition: z.literal("created") }) })
    .parse(attributed.value);
  assert.equal(app.commit(app.register(claim, batch, 2)).outcome.kind, "duplicate");
  assert.equal(app.complete(claim, batch), "completed");
  assert.deepEqual({ ...app.db.prepare("SELECT attribution_source,revision,episode_id FROM fills WHERE id=?").get(fill_ref) },
    { attribution_source: "user", revision: 2, episode_id: receipt.target.episode_ref });
  const resumed = restart_session_for_tests(app, claim);
  app.complete_single_tool(resumed.claim, app.reply(resumed.claim, [history_text("已记住。")], resumed.core), resumed.core);
  const text = z.string().parse(app.result(active)?.text);
  assert.match(text, /记忆.*未成功/);
  assert.deepEqual(text.match(/已记录 1 项事实归因/gu), ["已记录 1 项事实归因"]);
  assert.deepEqual(text.match(/已新建 1 个交易轮次/gu), ["已新建 1 个交易轮次"]);
  assert.doesNotMatch(text, /已记住|用户提供的归因说明/);
  assert.ok(!text.includes(fill_ref) && !text.includes(receipt.target.episode_ref));
  const binding_ref = z.uuid().parse(app.db.prepare("SELECT id FROM account_bindings WHERE session_id=?").get(app.session_ref)?.id);
  assert.equal(confirm_history_command(app, { kind: "account_unbind", binding_ref }).state, "closing");
  assert.doesNotMatch(z.string().parse(app.result(active)?.text), /事实归因|交易轮次/);
});

for (const channel of ["telegram", "http"] as const) {
  test(`Memory #43 reports a closure after a same-batch cancellation (${channel})`, t => {
    const app = setup_disk_session_for_tests(t);
    create_history_version(app);
    const item_ref = z.uuid().parse(app.db.prepare("SELECT id FROM proposal_items WHERE session_id=? AND kind='account_bind'")
      .get(app.session_ref)?.id);
    const send = (text: string) => app.send(channel === "http" ? "api-operator" : first, text, channel);
    const commit_watch = (batch: ToolBatch, index: number) => {
      const request = app.register(claim, batch, index);
      if (channel === "telegram") record_legacy_effect_for_tests(app, claim, batch, request);
      return app.commit(request).outcome;
    };
    const question = send("先核对绑定安排");
    const claim = app.claim();
    app.complete_single_tool(claim, app.reply(claim, [history_tool("record_input_processing", {
      kind: "blocking_clarification", targets: [{ kind: "item", item_ref }], question: { content: "是否保持原绑定安排？" },
    })]));
    send("另行登记一次观察");
    const registration = app.reply(claim, [register_observation_for_tests("previous-input-watch")]);
    const watch = get_watch_receipt_for_tests(commit_watch(registration, 0));
    assert.equal(app.complete(claim, registration), "completed");
    app.complete_single_tool(claim, app.reply(claim, [history_text("观察已登记。") ]));
    const active = send("保持绑定安排，记住偏好并取消观察");
    const batch = app.reply(claim, [history_tool("record_clarification_resolution", { clarification_refs: [question],
      resolution: { kind: "clarified_without_change", explanation: "保持原绑定" } }), failed_memory_for_tests(active),
      cancel_observation_for_tests(watch, "cancel-other-input-watch")]);
    for (const [index, kind] of ["accepted", "rejected", "accepted"].entries()) {
      const outcome = index === 2 ? commit_watch(batch, index) : app.commit(app.register(claim, batch, index)).outcome;
      assert.equal(outcome.kind, kind);
    }
    assert.equal(app.complete(claim, batch), "completed");
    assert.equal(app.db.prepare("SELECT resolved_by_event_id FROM inbox_events WHERE id=?").get(question)?.resolved_by_event_id, active);
    const resumed = channel === "http" ? restart_session_for_tests(app, claim) : { claim, core: app.channels([first]) };
    app.complete_single_tool(resumed.claim, app.reply(resumed.claim, [history_text("已记住。")], resumed.core), resumed.core);
    const text = z.string().parse(app.result(active)?.text);
    assert.match(text, /记忆.*未成功/);
    assert.match(text, /已取消 1 项观察/);
    assert.doesNotMatch(text, /已记住/);
    assert.deepEqual(text.match(/已关闭 1 项澄清/gu), ["已关闭 1 项澄清"]);
    if (channel === "telegram") {
      const message_ref = z.uuid().parse(app.db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?").get(`telegram:reply:${active}`)?.id);
      const owner = randomUUID();
      const delivery = claim_session_reply_for_tests(app, message_ref, owner, Date.now());
      assert.equal(database_operations.is_outbox_claim_current.run(app.db,
        { id: message_ref, owner, source, users: [first], claim_generation: delivery.claim_generation }), true);
      assert.equal(JSON.parse(delivery.content_json).text, text);
    }
  });
}

for (const mode of ["open", "resolved", "ended"] as const) {
  test(`Memory #43 revalidates a new clarification after Telegram 429 (${mode})`, t => {
    const app = setup_disk_session_for_tests(t);
    const active = app.send(first, "记住偏好，并确认如何处理绑定");
    const claim = app.claim();
    const memory = app.reply(claim, [failed_memory_for_tests(active)]);
    assert.deepEqual(app.commit(app.register(claim, memory, 0)).outcome, { kind: "rejected", reason: "invalid_reference" });
    assert.equal(app.complete(claim, memory), "completed");
    const item_ref = z.uuid().parse(app.db.prepare("SELECT id FROM proposal_items WHERE session_id=? AND kind='account_bind'")
      .get(app.session_ref)?.id);
    app.complete_single_tool(claim, app.reply(claim, [history_tool("record_input_processing", {
      kind: "blocking_clarification", targets: [{ kind: "item", item_ref }], question: { content: "是否保持原绑定安排？" },
    })]));
    const message_ref = z.uuid().parse(app.db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?").get(`telegram:reply:${active}`)?.id);
    const owner = randomUUID();
    const now = Date.now();
    const initial = claim_session_reply_for_tests(app, message_ref, owner, now);
    const identity = { id: message_ref, owner, source, users: [first] };
    assert.equal(database_operations.is_outbox_claim_current.run(app.db, { ...identity, claim_generation: initial.claim_generation }), true);
    assert.match(JSON.parse(initial.content_json).text, /说明要如何处理待确认事项/);
    const retry_at = now + 30_000;
    database_operations.record_outbox_outcome.run(app.db, { ...identity, claim_generation: initial.claim_generation, now,
      outcome: { kind: "rejected", reason: "remote_rejected", retry_at } });
    if (mode === "resolved") {
      app.send(first, "保持原绑定安排");
      app.complete_single_tool(claim, app.reply(claim, [history_tool("record_clarification_resolution", { clarification_refs: [active],
        resolution: { kind: "clarified_without_change", explanation: "保持原绑定" } })]));
      assert.equal(app.db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(active)?.semantic_status, "resolved");
    }
    if (mode === "ended") app.db.prepare("UPDATE proposal_items SET status='rejected' WHERE id=?").run(item_ref);
    app.reopen_for_tests();
    const retry = claim_session_reply_for_tests(app, message_ref, owner, retry_at);
    assert.equal(retry.attempts, 2);
    assert.equal(database_operations.is_outbox_claim_current.run(app.db, { ...identity, claim_generation: retry.claim_generation }), mode === "open");
  });
}

function create_history_episode(app: HistoryFixture, version: string, time: number, scope: object = {}) {
  const episode_ref = randomUUID();
  const opening = history_record(app, "evidence", { content: { claim: "Synthetic participation" } }, { scope });
  const closure = history_record(app, "evidence", { content: { claim: "Synthetic closure" } }, { scope });
  app.db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
    closure_record_id,started_at,finished_at) SELECT ?,id,system_id,?,'ended',?,?,?,? FROM trading_sessions WHERE id=?`)
    .run(episode_ref, version, opening.record_ref, closure.record_ref, time, time + 1, app.session_ref);
  return { episode_ref, opening, closure };
}

test("Session history searches beyond the recent window by literal phrase and replays exact citations", t => {
  const app = setup_for_tests(t);
  const phrase = "走势_100% 'A+B'";
  const old_text = `当时的观点 ${phrase}，等回撤确认。`;
  const old_input = app.send(first, old_text);
  const claim = app.claim();
  app.complete_single_tool(claim, app.reply(claim, [history_text("已记下当时的观点") ]));
  const source = history_record(app, "evidence", { content: { claim: `${"前情".repeat(200)} ${phrase} 原证据` }, input_ref: old_input,
    credential_config_ref: "sensitive-field-canary" });
  const discussion = app.post({ kind: "discuss", text: `${phrase} 的原讨论` }, first);
  assert.equal(discussion.state, "discussed");
  for (let index = 0; index < 7; index++) {
    app.send(first, `近况 ${index} 走势X100Y 'AAAB'`);
    app.complete_single_tool(claim, app.reply(claim, [history_text("已阅读") ]));
    history_record(app, "evidence", { content: { claim: `较近的依据 ${index}` } });
  }
  app.send(second, `${phrase} private speaker canary`);
  app.complete_single_tool(claim, app.reply(claim, [history_text("另一个人已回复") ]));
  const other = app.command({ kind: "create", args: { name: "Another Session" } }).session_ref;
  history_record(app, "memory", { content: `${phrase} cross-Session canary` }, { session: other });
  history_record(app, "memory", { content: `${phrase} account canary` }, { account: "demo-empty" });
  const input = app.send(first, "请找回早先的判断及出处");
  const results = [history_tool("search_context", { query: phrase.toLowerCase() }),
    history_tool("search_context", { query: phrase, limit: 1 }, "bounded"),
    history_tool("search_context", { query: "unmatched _% '" }, "empty")];
  const batch = app.reply(claim, results);
  const request = z.string().parse(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(batch.model_call_ref)?.request_json);
  for (const name of ["search_context", "list_episodes", "get_episode", "list_watches"]) assert.match(request, new RegExp(`"name":"${name}"`, "u"));
  assert.doesNotMatch(request, /等回撤确认|原证据|private speaker canary|cross-Session canary|account canary/u);
  const [full, bounded, empty] = results.map((_, index) => history_result(app.commit(app.register(claim, batch, index))));
  assert.equal(full.matches.length, 3);
  assert.equal(full.truncated, false);
  assert.deepEqual(full.matches.find((hit: { kind: string }) => hit.kind === "discussion"), {
    kind: "discussion", input_ref: old_input, seq: 2 + 1, received_at_ms: full.matches.find((hit: { kind: string }) => hit.kind === "discussion").received_at_ms,
    excerpt: old_text, partial: false,
  });
  assert.ok(full.matches.some((hit: { source?: typeof source; discussion?: { input_ref: string }; partial: boolean }) =>
    hit.source?.record_ref === source.record_ref && hit.source.revision === 1 && hit.discussion?.input_ref === old_input && hit.partial));
  assert.ok(full.matches.some((hit: { source?: typeof source }) => hit.source?.record_ref === discussion.record_ref));
  assert.equal(bounded.matches.length, 1);
  assert.equal(bounded.truncated, true);
  assert.deepEqual([empty.matches, empty.truncated], [[], false]);
  assert.doesNotMatch(JSON.stringify(full), /canary|credential_config_ref|走势X100Y/u);
  assert.equal(app.complete(claim, batch), "completed");
  const answer = app.reply(claim, [history_text("当时的观点是等回撤确认，见原讨论和第 1 版证据。")]);
  const follow_up = z.string().parse(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(answer.model_call_ref)?.request_json);
  assert.match(follow_up, /等回撤确认/u);
  assert.match(follow_up, /原证据/u);
  assert.doesNotMatch(follow_up, /canary/u);
  app.complete_single_tool(claim, answer);
  assert.match(String(app.result(input)?.state === "reply" && app.result(input)?.text), /第 1 版证据/u);
  assert.equal(app.db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 0);
});

test("P2 finds BTC synonyms and delivered assistant words, compacts discussion copies, and recalls beyond eight turns", t => {
  const app = setup_for_tests(t, undefined, true, "http");
  const actor = "api-operator";
  const send = (text: string) => app.send(actor, text, "http");
  const original = "BTC 小时线回踩企稳后再观察。";
  const reply = "仅助手说过的承接力度仍待核实。";
  const prior = send(original);
  const claim = app.claim();
  app.complete_single_tool(claim, app.reply(claim, [history_text(reply)]));
  const message_ref = app.db.prepare("SELECT processing_json->>'$.message_ref' ref FROM inbox_events WHERE id=?").get(prior)?.ref;
  const discussion = app.post({ kind: "discuss", text: "钴蓝复盘要点", branches: ["钴蓝复盘分支甲", "钴蓝复盘分支乙"] });
  assert.equal(discussion.state, "discussed");
  const work = session_operations.claim_memory_work.run(app.db, randomUUID());
  assert.ok(work);
  assert.equal(session_operations.commit_memory.run(app.db, work), true);
  for (let index = 0; index < 8; index++) {
    send(`日常闲聊 ${index}`);
    app.complete_single_tool(claim, app.reply(claim, [history_text("收到") ]));
  }
  send("比特币回踩站稳了吗？");
  const tools = [history_tool("search_context", { query: "比特币回踩站稳" }, "btc"),
    history_tool("search_context", { query: "承接力度" }, "assistant"), history_tool("search_context", { query: "钴蓝复盘" }, "copies"),
    history_tool("search_context", { query: "原提问", alternatives: ["承接力度", "比特币回踩站稳"] }, "alternatives")];
  const batch = app.reply(claim, tools);
  const context = JSON.parse(JSON.parse(z.string().parse(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?")
    .get(batch.model_call_ref)?.request_json)).messages[0].content).context;
  const [btc, assistant, copies, alternatives] = tools.map((_, index) => history_result(app.commit(app.register(claim, batch, index))));
  assert.deepEqual({ btc: btc.matches.some((hit: { excerpt: string }) => hit.excerpt === original),
    assistant: assistant.matches.some((hit: { excerpt: string; message_ref?: string }) => hit.excerpt === reply && hit.message_ref === message_ref),
    copies: copies.matches.length, recalled: JSON.stringify(context.history_recall)?.includes(original) ?? false },
  { btc: true, assistant: true, copies: 3, recalled: true });
  assert.equal(context.history.length, 6);
  assert.equal(context.recent_history_truncated, true);
  assert.ok(context.history_recall.matches.length <= 4);
  assert.ok(btc.matches.some((hit: { kind: string; message_ref?: string; excerpt: string }) =>
    hit.kind === "assistant" && hit.message_ref === message_ref && hit.excerpt === reply),
    "include the separately attributed answer when only the question matches");
  assert.equal(context.records.filter((record: { source: string }) => record.source === "discussion").length, 1);
  assert.deepEqual(copies.matches.map((hit: { excerpt: string }) => hit.excerpt).sort(), ["钴蓝复盘分支乙", "钴蓝复盘分支甲", "钴蓝复盘要点"].sort());
  for (const hit of copies.matches) {
    assert.equal(hit.source.record_ref, discussion.record_ref);
    assert.equal(hit.sources.length, 1);
    assert.equal(hit.sources[0].record_kind, "memory");
  }
  assert.equal(alternatives.history_query.args.query, "原提问");
  assert.deepEqual(alternatives.history_query.args.alternatives, ["承接力度", "比特币回踩站稳"]);
  assert.ok(alternatives.matches.some((hit: { excerpt: string }) => hit.excerpt === original));
  assert.ok(alternatives.matches.some((hit: { excerpt: string }) => hit.excerpt === reply));
  const original_hit = btc.matches.find((hit: { input_ref?: string }) => hit.input_ref === prior);
  const legacy = { history_query: { tool_name: "search_context", args: { query: "小时线" } }, input_ref: btc.input_ref,
    access_digest: btc.access_digest, matches: [original_hit], truncated: false };
  assert.equal(is_session_context_result_current(app.db, app.session_ref, btc.input_ref, { context_json: JSON.stringify(legacy) }), true);
  assert.equal(app.complete(claim, batch), "completed");
  const continued = app.reply(claim, [history_text("见 BTC 旧判断和上次答复。")]);
  const request = z.string().parse(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(continued.model_call_ref)?.request_json);
  assert.match(request, /仅助手说过的承接力度仍待核实/u);
  app.complete_single_tool(claim, continued);
});

test("P2 replays the selected citations, with independent counterevidence and the exact version known at the cutoff", t => {
  const app = setup_for_tests(t);
  const cutoff = Date.now() - 1000;
  const claim = (claim: string) => ({ content: { claim } });
  const old = history_record(app, "evidence", claim("均线周期先用10"), { created_at_ms: cutoff - 10 });
  const counter = history_record(app, "correction", claim("均线周期缺少量能支持"), { created_at_ms: cutoff - 5 });
  app.db.prepare(`INSERT INTO context_links (id,source_record_id,target_record_id,relation,created_at)
    VALUES (?,?,?,'contradicts',?)`).run(randomUUID(), counter.record_ref, old.record_ref, cutoff - 5);
  const next = history_record(app, "correction", claim("均线周期改用12"), { predecessor: old.record_ref, created_at_ms: cutoff + 1 });
  history_record(app, "evidence", claim("均线周期迟到的依据"), { created_at_ms: cutoff - 6, observed_at_ms: cutoff + 2 });
  const active = app.send(first, "查询先前的设置");
  const run = app.claim();
  const tool = history_tool("search_context", { query: "均线周期", known_at_ms: cutoff });
  const batch = app.reply(run, [tool, history_tool("search_context", { query: "均线周期" }, "current")]);
  const invocation = app.register(run, batch, 0);
  const historical = history_result(app.commit(invocation));
  const current = history_result(app.commit(app.register(run, batch, 1)));
  assert.equal(historical.known_at_ms, cutoff);
  assert.deepEqual(historical.matches.map((hit: { source: object; excerpt: string; counterevidence?: boolean }) =>
    [hit.source, hit.excerpt, hit.counterevidence]), [[counter, "均线周期缺少量能支持", true], [old, "均线周期先用10", undefined]]);
  assert.ok(current.matches.some((hit: { source: typeof next; replacement?: boolean }) => hit.source.record_ref === next.record_ref && hit.replacement));
  assert.ok(current.matches.some((hit: { excerpt: string }) => hit.excerpt.includes("迟到")));
  assert.ok(!current.matches.some((hit: { source: typeof old }) => hit.source.record_ref === old.record_ref));

  // A newly visible candidate can change a fresh ranking without replacing the saved tool selection.
  const late = history_record(app, "evidence", claim("均线周期另一个同分来源"), { created_at_ms: cutoff });
  const fresh = read_session_history(app.db, app.session_ref, active, { tool_name: "search_context", args: tool.input as { query: string; known_at_ms: number } });
  assert.ok(fresh && "matches" in fresh && fresh.matches.some(hit => hit.kind === "record" && hit.source.record_ref === late.record_ref));
  assert.deepEqual(history_result(app.commit(invocation)), historical);
  assert.equal(is_session_context_result_current(app.db, app.session_ref, randomUUID(), { context_json: JSON.stringify(historical) }), false);
  assert.equal(app.complete(run, batch), "completed");
  const answer = app.reply(run, [history_text("先用10，之后修订为12。")]);
  assert.match(z.string().parse(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(answer.model_call_ref)?.request_json), /先用10/u);
  app.complete_single_tool(run, answer);
});

test("P2 gates assistant history by delivery time, route, and current read access", t => {
  const app = setup_for_tests(t);
  const account_ref = randomUUID();
  app.db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,capabilities_json,
    read_authorization_json,schema_version,created_at) VALUES (?,'backpack','replay','synthetic-history','core:backpack:read',
    '{"read_only":true}','{"account_facts":true,"revision":1}',1,0)`).run(account_ref);
  const binding_ref = confirm_history_command(app, { kind: "account_bind", account_ref }).binding_ref;
  history_record(app, "evidence", { content: { claim: "读取受限的合成依据" } }, { scope: { binding_ref, generation: 1, read_grant_revision: 1 } });
  const origin = app.send(first, "有什么依据？");
  const claim = app.claim();
  const answer = "来自受限依据的翡翠回收系数";
  app.complete_single_tool(claim, app.reply(claim, [history_text(answer)]));
  const message_ref = z.uuid().parse(app.db.prepare("SELECT processing_json->>'$.message_ref' ref FROM inbox_events WHERE id=?").get(origin)?.ref);
  const before = app.send(first, "看看先前答复");
  const query = { tool_name: "search_context" as const, args: { query: "翡翠回收系数" } };
  const search = (active: string, known_at_ms?: number) => {
    const result = read_session_history(app.db, app.session_ref, active, { ...query, args: { ...query.args, known_at_ms } });
    assert.ok(result && "matches" in result);
    return result;
  };
  const context = (active: string) => build_session_context(app.db, app.session_ref, app.scope_ref, active);
  assert.equal(search(before).coverage.unavailable, true);
  assert.deepEqual(search(before).matches, []);
  assert.equal(context(before).history[0]?.reply, null);
  const owner = randomUUID();
  const finished_at = z.int().parse(app.db.prepare("SELECT received_at FROM inbox_events WHERE id=?").get(before)?.received_at) + 1;
  const delivery = claim_session_reply_for_tests(app, message_ref, owner, finished_at);
  database_operations.record_outbox_outcome.run(app.db, { id: message_ref, owner, now: finished_at,
    claim_generation: delivery.claim_generation, outcome: { kind: "sent", remote_id: "101" } });
  assert.deepEqual(search(before).matches, []);
  app.complete_single_tool(claim, app.reply(claim, [history_text("可以按当前权限复核。") ]));

  const after = app.send(first, "翡翠回收系数是什么？");
  assert.deepEqual(search(after, finished_at - 1).matches, []);
  const saved = search(after);
  assert.ok(saved.matches.some(hit => hit.kind === "assistant" && hit.input_ref === origin && hit.message_ref === message_ref
    && hit.delivered_at_ms === finished_at && hit.excerpt === answer));
  assert.ok(context(after).history.some(turn => turn.reply === answer));
  const current = () => is_session_context_result_current(app.db, app.session_ref, after, { context_json: JSON.stringify(saved) });
  assert.equal(current(), true);
  const cross_speaker = app.send(second, "翡翠回收系数是什么？");
  assert.deepEqual(search(cross_speaker).matches, []);
  assert.doesNotMatch(JSON.stringify(context(cross_speaker)), /翡翠回收系数/u);
  const cross_channel = app.send("api-operator", "翡翠回收系数是什么？", "http");
  assert.deepEqual(search(cross_channel).matches, []);
  app.db.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?").run(JSON.stringify({ ...target, topic: { kind: "topic", topic_id: "999" } }), app.session_ref);
  assert.equal(read_session_history(app.db, app.session_ref, after, query), undefined);
  assert.deepEqual(context(after).history, []);
  assert.equal(current(), false);
  app.db.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?").run(JSON.stringify(target), app.session_ref);
  app.db.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?").run('{"account_facts":false,"revision":2}', account_ref);
  assert.equal(current(), false);
  assert.deepEqual(search(after).matches, []);
  assert.equal(context(after).history.find(turn => turn.input_ref === origin)?.reply, null);
  assert.equal(context(after).recent_reply_unavailable, true);
});

test("Session history gives separate bounded Episode and Watch projections with pinned versions", t => {
  const app = setup_for_tests(t);
  const version = create_history_version(app);
  const oldest = create_history_episode(app, version, 100);
  for (let n = 0; n < 7; n++) create_history_episode(app, version, 200 + n);
  const other = app.command({ kind: "create", args: { name: "Foreign episode" } }).session_ref;
  const foreign = randomUUID();
  const foreign_version = create_history_version(app, other);
  const foreign_record = history_record(app, "evidence", { content: { claim: "Foreign episode basis" } }, { session: other });
  app.db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
    SELECT ?,id,system_id,?,'ongoing',?,0 FROM trading_sessions WHERE id=?`)
    .run(foreign, foreign_version, foreign_record.record_ref, other);
  const watch_refs = Array.from({ length: 13 }, (_, index) => {
    const id = randomUUID();
    app.db.prepare(`INSERT INTO watches (id,session_id,system_id,pinned_version_id,kind,intent_json,scope_json,registration_json,
      capability_status,status,schema_version,created_at) SELECT ?,id,system_id,?,'observation',?,?,'{}','unverified','pending',1,?
      FROM trading_sessions WHERE id=?`).run(id, version, '{"credential_config_ref":"watch canary"}',
      JSON.stringify({ kind: "session", session_ref: app.session_ref }), index, app.session_ref);
    return id;
  });
  const upgrade = confirm_history_command(app, { kind: "system_version", completed_episode_refs: [oldest.episode_ref],
    content: { trading_logic: "Updated synthetic rules", entry_exit_conditions: "Updated entry", position_management: "Updated limits" } });
  assert.notEqual(z.uuid().parse(upgrade.version_ref), version);
  app.send(first, "查早期轮次和观察安排");
  const claim = app.claim();
  const batch = app.reply(claim, [history_tool("list_episodes", { status: "ended", limit: 1, offset: 7 }),
    history_tool("get_episode", { episode_ref: oldest.episode_ref }),
    history_tool("get_episode", { episode_ref: foreign }, "foreign"),
    history_tool("list_watches", { kind: "observation", status: "pending", limit: 1, offset: 12 }),
    history_tool("list_watches", { limit: 1 }, "recent")]);
  const [episodes, detail, inaccessible, watches, recent] = batch.tools.map((_, index) =>
    history_result(app.commit(app.register(claim, batch, index))));
  assert.deepEqual(episodes.episodes, [{ episode_ref: oldest.episode_ref, pinned_version_ref: version, version_revision: 1,
    status: "ended", started_at_ms: 100, finished_at_ms: 101 }]);
  assert.equal(episodes.truncated, false);
  assert.equal(detail.episode.participation.record_ref, oldest.opening.record_ref);
  assert.equal(detail.episode.closure.record_ref, oldest.closure.record_ref);
  assert.equal(detail.episode.closure.revision, 1);
  assert.equal(inaccessible.episode, null);
  assert.deepEqual(watches.watches.map((watch: { watch_ref: string; revision: number; version_ref: string }) =>
    [watch.watch_ref, watch.revision, watch.version_ref]), [[watch_refs[0], 1, version]]);
  assert.equal(watches.truncated, false);
  assert.equal(recent.truncated, true);
  assert.doesNotMatch(JSON.stringify([episodes, detail, inaccessible, watches, recent]), /canary|intent_json|account_id|registration_json/u);
  assert.equal(app.complete(claim, batch), "completed");
  app.complete_single_tool(claim, app.reply(claim, [history_text("已找到早期轮次和观察安排") ]));
});

for (const change of ["revision", "read grant", "binding", "connection"] as const) {
  test(`Session history discards a cached result and suppresses a prior reply after a ${change} change`, t => {
    const app = setup_for_tests(t);
    const account_ref = randomUUID();
    const connection_ref = randomUUID();
    const managed = change === "connection";
    const exchange = managed ? "hyperliquid" : "backpack";
    const network = managed ? "TESTNET" : "replay";
    const address = managed ? `0x${"ab".repeat(20)}` : "synthetic-history";
    app.db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,capabilities_json,
      read_authorization_json,schema_version,created_at) VALUES (?,?,?,?,?,
      '{"read_only":true}','{"account_facts":true,"revision":1}',1,0)`).run(account_ref, exchange, network, address, `core:${exchange}:read`);
    if (managed) {
      app.db.prepare(`INSERT INTO exchange_connections (id,exchange,network,master_address,state,desired_version,effective_version)
        VALUES (?,'hyperliquid','TESTNET',?,'active',1,1)`).run(connection_ref, address);
      app.db.prepare(`INSERT INTO exchange_connection_accounts (account_id,connection_id,role,present)
        VALUES (?,?,'main',1)`).run(account_ref, connection_ref);
    }
    const binding_ref = z.uuid().parse(confirm_history_command(app, { kind: "account_bind", account_ref }).binding_ref);
    const secret = `历史追溯词 ${change} 受保护正文`;
    const record = history_record(app, "evidence", { content: { claim: secret } }, {
      scope: { binding_ref, generation: 1, read_grant_revision: 1 },
    });
    for (let index = 0; index < 6; index++) history_record(app, "evidence", { content: { claim: `较近依据 ${index}` } });
    const echoed = app.send(first, "第一次请引用历史追溯词");
    const claim = app.claim();
    const find = history_tool("search_context", { query: "历史追溯词" });
    const batch = app.reply(claim, [find]);
    assert.match(JSON.stringify(history_result(app.commit(app.register(claim, batch, 0)))), /受保护正文/u);
    assert.equal(app.complete(claim, batch), "completed");
    app.complete_single_tool(claim, app.reply(claim, [history_text(secret)]));
    const before = app.result(echoed);
    assert.equal(before?.state, "reply");
    assert.equal(before.text, secret);

    const pending = change === "binding" ? null : (() => {
      app.send(second, "再次查历史追溯词");
      const batch = app.reply(claim, [find]);
      const request = z.string().parse(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(batch.model_call_ref)?.request_json);
      assert.doesNotMatch(request, /受保护正文/u);
      const invocation = app.register(claim, batch, 0);
      assert.match(JSON.stringify(history_result(app.commit(invocation))), /受保护正文/u);
      assert.equal(app.access(claim).receipts[0]?.outcome.kind, "accepted");
      return { batch, invocation };
    })();
    if (change === "revision") {
      history_record(app, "correction", { content: { claim: "已更新历史追溯词" } }, { predecessor: record.record_ref });
    } else if (change === "read grant") {
      app.db.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?")
        .run('{"account_facts":false,"revision":2}', account_ref);
    } else if (managed) {
      app.db.prepare(`UPDATE exchange_connections SET state='disabled', desired_version=2, effective_version=2 WHERE id=?`).run(connection_ref);
    } else {
      assert.equal(confirm_history_command(app, { kind: "account_unbind", binding_ref }).state, "closing");
    }
    if (pending) {
      assert.deepEqual(app.commit(pending.invocation).outcome, { kind: "rejected", reason: "item_not_applicable" });
      const receipts = app.access(claim).receipts;
      assert.deepEqual(receipts.map(receipt => receipt.outcome.kind), ["rejected"]);
      assert.doesNotMatch(JSON.stringify(receipts), /受保护正文/u);
      assert.equal(app.complete(claim, pending.batch), "completed");
    } else app.send(first, "再次查历史追溯词");
    const after = app.result(echoed);
    assert.equal(after?.state, "reply");
    assert.doesNotMatch(after.text, /受保护正文/u);
    const fresh = app.reply(claim, [find]);
    const request = z.string().parse(app.db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(fresh.model_call_ref)?.request_json);
    assert.doesNotMatch(request, /受保护正文/u);
    const result = history_result(app.commit(app.register(claim, fresh, 0)));
    assert.doesNotMatch(JSON.stringify(result), /受保护正文/u);
    const records = result.matches.filter((match: { kind: string }) => match.kind === "record");
    assert.equal(records.length, change === "revision" ? 1 : 0);
    if (change === "revision") assert.equal(records[0].source.revision, 2);
  });
}

test("Session revocation of a visible sender after a read never resends the prior conversation", t => {
  const app = setup_for_tests(t);
  const a = app.send(first, "read context");
  const b = app.send(second, private_text);
  const claim = app.claim();
  const batch = app.reply(claim, [{ type: "text", text: private_text }, read]);
  assert.deepEqual(batch.input.visible_input_refs, [a, b]);
  assert.equal(app.commit(app.register(claim, batch, 0)).outcome.kind, "accepted");
  assert.equal(app.complete(claim, batch), "completed");
  const checkpoints = app.db.prepare("SELECT * FROM checkpoints ORDER BY sequence").all();
  const result = app.db.prepare("SELECT * FROM tool_calls").get();
  const next = app.prepare(claim, app.access(claim, app.channels([first])));
  assert.equal(next.kind, "blocked");
  assert.equal(app.result(a)?.state, "failed");
  assert.equal(app.result(b)?.state, "failed");
  assert.deepEqual(app.db.prepare("SELECT * FROM checkpoints ORDER BY sequence").all().slice(0, checkpoints.length), checkpoints);
  assert.deepEqual(app.db.prepare("SELECT * FROM tool_calls").get(), result);
  assert.equal(app.db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 1);
  app.assert_stopped();
  assert.equal(app.withdraw(a, first).state, "withdrawn");
  assert.equal(app.post(app.approve).reason, "pending_text");
  assert.equal(app.withdraw(b, second).state, "withdrawn");
  app.assert_stopped();
});
