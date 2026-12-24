import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { parse_session_reply, session_request } from "../../src/contracts/conversation.js";
import { database_operations as ops } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";

export function claim_attribution_run_for_tests(
  run: <R>(op: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) => R,
  scope_ref: string, received_at: number, args: object, model: string,
) {
  const event = run(ops.record_inbound_event, { received_at, authorization: { scope_ref, source: "http", principal: api_principal },
    event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify({ text: `/attribute ${JSON.stringify(args)}` }) } });
  assert.equal(event.kind, "accepted");
  const { event_ref } = event;
  const claim = run(ops.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
  assert.ok(claim);
  const core = { core_instance: randomUUID(), api_enabled: true, telegram: null };
  const work = { scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation };
  function prepare_tool(tool: object) {
    const access = run(session_operations.get_session_access, { ...core, work });
    const step = run(ops.prepare_run_step, { claim, model: { provider: "anthropic", model, access } });
    assert.equal(step.kind, "model");
    const { model_call_ref } = step;
    const response_json = JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model, stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 10 }, content: [tool] });
    const batch = run(ops.record_model_reply, { claim, model_call_ref,
      reply: { response_json, tools: parse_session_reply(response_json).tools } });
    assert.equal(batch?.tools.length, 1);
    const [call] = batch.tools;
    assert.ok(call);
    const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
      host: { ...work, core_instance: core.core_instance, input_ref: event_ref, tool_call_ref: call.tool_call_ref, model_call_ref } });
    return { model_call_ref, tool_name: call.tool_name, request: { ...core, request } };
  }
  return { claim, prepare_tool };
}
