import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { api_principal, post_user_message } from "../../src/adapters/http/protocol.js";
import { chart_context_result, chart_drawing_result } from "../../src/contracts/chart.js";
import type { WorkspaceValue } from "../../src/contracts/client-sync.js";
import { parse_session_reply, session_request } from "../../src/contracts/conversation.js";
import { public_market_identity } from "../../src/contracts/market.js";
import { market_watch_source } from "../../src/contracts/watch.js";
import { is_workspace_source_readable, list_workspace_watches, matches_workspace_submission } from "../../src/runtime/workspace-sources.js";
import { market_watch_operations } from "../../src/watch/market.js";
import { open_session_store_for_tests } from "./session-store-fixture.js";

const hour = 3_600_000;
const minute = 60_000;
const as_of_ms = Date.UTC(2026, 4, 1);
const market = { instrument: "ETH", interval: "1h", as_of_ms } as const;
const line = { kind: "horizontal_line", start_ms: as_of_ms - hour, price: "3470.5" } as const;
const original: WorkspaceValue = { ...market, annotation: line };
const second_line = { ...line, start_ms: line.start_ms + minute };
const discussion = { ...public_market_identity, ...market, annotations: [line, second_line] };
const command_result = z.looseObject({ state: z.string() });

function setup_workspace_sources_for_tests(t: TestContext) {
  const { db, operations, execute } = open_session_store_for_tests(t);
  function command(operation: object) {
    const receipt = execute(operations.record_session_command, { operation, origin: { channel: "http" }, request_id: randomUUID(), now: as_of_ms + 1 });
    assert.equal(receipt.kind, "receipt");
    return command_result.parse(JSON.parse(receipt.json).result);
  }
  function create_session_for_tests() {
    const receipt = command({ kind: "create", args: { name: "Workspace source test" } });
    assert.equal(receipt.state, "created");
    return z.uuid().parse(receipt.session_ref);
  }
  const session_ref = create_session_for_tests();
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const post = (body: unknown) => command({ kind: "command", session_ref, command: body });
  function send_for_tests(body: object, principal: string = api_principal.id) {
    const message = post_user_message.parse(body);
    const result = execute(operations.record_inbound_event, { received_at: as_of_ms + 1,
      authorization: { scope_ref, source: "http", principal: { kind: "user", id: principal } },
      event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify(message) } });
    assert.equal(result.kind, "accepted");
    return result.event_ref;
  }
  function begin_turn_for_tests(input_ref: string) {
    const core = { api_enabled: true, core_instance: randomUUID(), telegram: { source: "telegram:123", chats: [], users: [] } };
    const claim = execute(operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
    assert.ok(claim);
    const { scope, run_ref, claim_generation } = claim;
    const work = { scope, run_ref, claim_generation };
    function run_step_for_tests(content: object, stop_reason: string, market_result?: object) {
      const model = "synthetic-workspace";
      const access = execute(operations.get_session_access, { ...core, work });
      const step = execute(operations.prepare_run_step, { claim, model: { provider: "anthropic", model, access } });
      assert.equal(step.kind, "model");
      assert.equal(step.input.active_input_ref, input_ref);
      const response_json = JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), content: [content],
        usage: { input_tokens: 5, output_tokens: 8 }, stop_reason });
      const batch = execute(operations.record_model_reply, { claim, model_call_ref: step.model_call_ref,
        reply: { response_json, tools: parse_session_reply(response_json).tools } });
      assert.ok(batch);
      const [call] = batch.tools;
      assert.ok(call);
      const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work, input_ref, core_instance: core.core_instance, model_call_ref: batch.model_call_ref, tool_call_ref: call.tool_call_ref } });
      execute(operations.register_session_tool, { ...core, request });
      const { outcome } = execute(operations.commit_session_tool, { ...core, request, market_result });
      assert.equal(outcome.kind, "accepted");
      assert.equal(execute(operations.record_step_completion, { claim, model_call_ref: batch.model_call_ref }), "completed");
      return { value: outcome.value, model_call_ref: batch.model_call_ref };
    }
    return { run_ref,
      tool: (name: string, input: object, market_result?: object) => run_step_for_tests({ type: "tool_use", id: name, name, input }, "tool_use", market_result),
      finish() {
        run_step_for_tests({ type: "text", text: "Synthetic chart reply" }, "end_turn");
        assert.equal(execute(operations.finalize_run_if_idle, claim), "succeeded");
      },
    };
  }
  return { db, operations, execute, session_ref, send_for_tests, begin_turn_for_tests, post, create_session_for_tests };
}

test("Workspace submission binds the original market and annotation, then retains the link through a move", t => {
  const { db, session_ref, send_for_tests, create_session_for_tests } = setup_workspace_sources_for_tests(t);
  const event_ref = send_for_tests({ text: "Discuss these levels", discussion });
  const submitted = { event_ref, annotation_index: 0 };
  const bound: WorkspaceValue = { ...original, submitted };
  assert.equal(is_workspace_source_readable(db, session_ref, original, "write"), true);
  assert.equal(matches_workspace_submission(db, session_ref, original), true);
  assert.equal(matches_workspace_submission(db, session_ref, bound), true);
  const sibling = { ...bound, submitted: { event_ref, annotation_index: 1 } };
  assert.equal(matches_workspace_submission(db, session_ref, sibling), false);
  assert.equal(matches_workspace_submission(db, session_ref, { ...sibling, annotation: second_line }), true);
  const moved = { ...bound, annotation: { ...line, price: "3450.5" } };
  assert.equal(matches_workspace_submission(db, session_ref, moved), false);
  for (const mode of ["write", "read"] as const) {
    assert.equal(is_workspace_source_readable(db, session_ref, moved, mode), true);
    assert.equal(is_workspace_source_readable(db, session_ref, { ...moved, instrument: "BTC" }, mode), false);
    assert.equal(is_workspace_source_readable(db, session_ref, { ...moved, interval: "15m" }, mode), false);
    assert.equal(is_workspace_source_readable(db, session_ref, { ...moved, as_of_ms: as_of_ms + 1 }, mode), false);
  }
  assert.equal(matches_workspace_submission(db, create_session_for_tests(), bound), false);
});

test("Workspace Watch lookup uses the confirmed ETH down-cross and exact zero-based submitted index", t => {
  const { db, operations, execute, session_ref, post, send_for_tests, create_session_for_tests } = setup_workspace_sources_for_tests(t);
  const proposal = post({ kind: "system_version", content: { trading_logic: "Observe", entry_exit_conditions: "Discuss", position_management: "None" } });
  const approved = post(proposal.approve);
  assert.equal(approved.state, "confirmed");
  const foreign_session = create_session_for_tests();
  const event_ref = send_for_tests({ text: "Keep the second support line", discussion });
  const another_ref = send_for_tests({ text: "Same levels again", discussion });
  const unauthorized_ref = send_for_tests({ text: "Another principal", discussion }, "synthetic-other-user");
  const submitted = { event_ref, annotation_index: 1 };
  const purpose = "ETH support down-cross";
  function request_watch_for_tests(source?: typeof submitted) {
    return post({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
      system_version_ref: approved.version_ref, scope: { kind: "session", session_ref }, purpose,
      trigger: { kind: "price_cross", instrument: "ETH", price: line.price, direction: "down", cooldown_ms: 0, line: source } } } });
  }
  const requested = request_watch_for_tests(submitted);
  assert.equal(requested.registration, "pending");
  const watch_ref = z.uuid().parse(requested.watch_ref);
  assert.deepEqual(list_workspace_watches(db, session_ref, event_ref, 1), []);
  assert.equal(request_watch_for_tests({ ...submitted, event_ref: unauthorized_ref }).state, "refused");
  assert.equal(request_watch_for_tests().registration, "pending");
  for (const ticket of execute(operations.list_pending_watches, undefined)) {
    assert.equal(execute(operations.record_registration, { ...ticket, now: as_of_ms + 1, market_watch: true }), true);
  }
  const recorded = { watch_ref, revision: 2, status: "active", name: purpose, price: "3470.5", direction: "down" };
  const watch_rows = db.prepare("SELECT id, revision, status, intent_json FROM watches ORDER BY id");
  const before = watch_rows.all();
  const input_count = db.prepare("SELECT count(*) count FROM inbox_events");
  const before_inputs = input_count.get();
  const moved: WorkspaceValue = { ...market, submitted, annotation: { ...second_line, price: "3450.5" } };
  assert.equal(is_workspace_source_readable(db, session_ref, moved, "write"), true);
  assert.deepEqual(list_workspace_watches(db, session_ref, event_ref, 1), [recorded]);
  assert.deepEqual(list_workspace_watches(db, session_ref, event_ref, 0), []);
  assert.deepEqual(list_workspace_watches(db, session_ref, another_ref, 1), []);
  for (const index of [-1, 0.5, 2]) assert.equal(list_workspace_watches(db, session_ref, event_ref, index), undefined);
  assert.equal(list_workspace_watches(db, session_ref, unauthorized_ref, 1), undefined);
  assert.equal(list_workspace_watches(db, foreign_session, event_ref, 1), undefined);
  assert.equal(is_workspace_source_readable(db, session_ref, { ...moved, submitted: { ...submitted, event_ref: unauthorized_ref } }, "read"), false);
  assert.deepEqual(watch_rows.all(), before);
  assert.deepEqual(input_count.get(), before_inputs);

  for (const [offset, price] of [[minute, "3480"], [2 * minute, "3460"]] as const) {
    const slot = as_of_ms + offset;
    const checked_at_ms = slot + 12_000;
    const tickets = execute(market_watch_operations.list_due_market_watches, { slot });
    const query = tickets.find(ticket => ticket.watch_ref === watch_ref)?.query;
    assert.ok(query);
    execute(market_watch_operations.record_market_watch_samples, { slot, checked_at_ms, tickets, readings: [{ query,
      sample: { ...public_market_identity, kind: "best_bid", status: "current", instrument: "ETH", price,
        observed_at_ms: checked_at_ms, source_time_ms: slot + 11_000 } }] });
  }
  const receipt = db.prepare(`SELECT entry.value->>'$.disposition' disposition,entry.value->>'$.trigger.price' price,
      entry.value->>'$.trigger.line.annotation_index' annotation_index
    FROM inbox_events e JOIN json_each(e.payload_json,'$.checks') entry
    WHERE e.source=? AND entry.value->>'$.watch_ref'=?`).get(market_watch_source, watch_ref);
  assert.deepEqual({ ...receipt }, { disposition: "triggered", price: "3470.5", annotation_index: 1 });
});

test("Workspace Agent drawings require the current write revision and revalidate exact historical sources", t => {
  const { db, session_ref, send_for_tests, begin_turn_for_tests, create_session_for_tests } = setup_workspace_sources_for_tests(t);
  function get_chart_for_tests(turn: ReturnType<typeof begin_turn_for_tests>) {
    return chart_context_result.parse(turn.tool("get_chart_context", { ...market, limit: 1 }, {
      ...public_market_identity, ...market, kind: "candles", status: "current", observed_at_ms: as_of_ms + 1,
      basis: "perpetual_trade_ohlcv", requested_count: 1, source_time_ms: as_of_ms, forming_excluded: false, missing_count: 0,
      candles: [{ open_time_ms: as_of_ms - hour, close_time_ms: as_of_ms, open: "3480", high: "3500", low: "3460", close: "3480", volume: "2" }],
    }).value).context_ref;
  }
  const viewport = { ...market, visible_from_ms: as_of_ms - hour, visible_to_ms: as_of_ms };
  const origin = begin_turn_for_tests(send_for_tests({ text: "Draw the original level", chart_context: viewport }));
  const context_ref = get_chart_for_tests(origin);
  const drawn = origin.tool("draw_chart", { context_ref, drawings: [{ annotation: line, label: "Original support" }] });
  const drawing_ref = chart_drawing_result.parse(drawn.value).chart_drawings[0]!.drawing_ref;
  const source = { drawing_ref, revision: 1 };
  const value = { ...original, source };
  assert.equal(is_workspace_source_readable(db, session_ref, value, "read"), false);
  origin.finish();
  assert.equal(is_workspace_source_readable(db, session_ref, value, "write"), true);
  assert.equal(is_workspace_source_readable(db, create_session_for_tests(), value, "read"), false);

  const event_ref = send_for_tests({ text: "Discuss a copy of the original", discussion: {
    ...discussion, adjustments: [{ annotation_index: 0, ...source }, { annotation_index: 1, drawing_ref, revision: 2 }],
  } });
  begin_turn_for_tests(event_ref).finish();
  const submitted = { event_ref, annotation_index: 0 };
  const bound = { ...value, submitted };
  assert.equal(matches_workspace_submission(db, session_ref, bound), true);
  assert.equal(is_workspace_source_readable(db, session_ref, bound, "write"), true);
  const update = begin_turn_for_tests(send_for_tests({ text: "Update the original level", chart_context: viewport }));
  const revision = update.tool("update_drawing", { drawing_ref, expected_revision: 1, context_ref: get_chart_for_tests(update),
    annotation: { ...line, price: "3460.5" } });
  assert.equal(chart_drawing_result.parse(revision.value).chart_drawings[0]?.revision, 2);
  update.finish();
  assert.equal(is_workspace_source_readable(db, session_ref, value, "write"), false);
  assert.equal(is_workspace_source_readable(db, session_ref, { ...value, source: { drawing_ref, revision: 2 } }, "write"), true);
  assert.equal(is_workspace_source_readable(db, session_ref, { ...bound, source: { drawing_ref, revision: 2 } }, "read"), false);
  assert.equal(is_workspace_source_readable(db, session_ref, bound, "read"), true);
  assert.equal(is_workspace_source_readable(db, session_ref, { ...original, submitted }, "read"), true);
  assert.equal(is_workspace_source_readable(db, session_ref, { ...value, source: { drawing_ref, revision: 3 } }, "read"), false);
  assert.equal(list_workspace_watches(db, session_ref, event_ref, 1), undefined);

  // Simulate the persisted access-denied record for the original drawing call in this isolated database.
  db.prepare("UPDATE agent_runs SET error_json=? WHERE id=?").run(
    JSON.stringify({ kind: "access_denied", model_call_ref: drawn.model_call_ref }), origin.run_ref);
  assert.equal(is_workspace_source_readable(db, session_ref, value, "read"), false);
  assert.equal(is_workspace_source_readable(db, session_ref, { ...value, source: { drawing_ref, revision: 2 } }, "read"), false);
  assert.equal(is_workspace_source_readable(db, session_ref, { ...original, submitted }, "read"), false);
  assert.equal(matches_workspace_submission(db, session_ref, bound), false);
  assert.equal(list_workspace_watches(db, session_ref, event_ref, 0), undefined);
});
