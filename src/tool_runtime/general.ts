import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal, user_message } from "../adapters/http/protocol.js";
import { telegram_target } from "../adapters/telegram/protocol.js";
import { get_latest_model, get_pending_tool_batch } from "../agent/loop.js";
import { completion_result, general_access, general_access_request, general_request, general_work, health_result,
  parse_general_tool_result, tool_receipt, type GeneralRequest } from "../contracts/general.js";
import { is_market_tool, public_market_result } from "../contracts/market.js";
import { health_operations } from "../delivery/health.js";
import { insert_outbox_message } from "../delivery/outbox-message.js";
import type { TelegramTarget } from "../contracts/protocols.js";
import { verify_run_claim } from "../runtime/run_lifecycle.js";
import { define_operation } from "../store/db-operation.js";
import { channels, get_tool_state, record_tool_result, register_tool_call, verify_tool_binding, verify_work, type ToolState } from "./calls.js";

const invocation = channels.extend({ request: general_request });
const commit_request = invocation.extend({ market_result: public_market_result.optional(), market_enabled: z.boolean().optional() });
const access_request = channels.extend({ work: general_access_request });
type Invocation = z.infer<typeof invocation>;
type Target = TelegramTarget | { channel: "http"; input_ref: string };
const principal = z.strictObject({ kind: z.literal("user"), id: z.string() });
const message = z.strictObject({ text: z.string().min(1), target: telegram_target });
const callback = z.strictObject({ data: z.string().min(1), target: telegram_target });

function get_authorized_target(db: DatabaseSync, { api_enabled, telegram }: z.infer<typeof channels>,
  work: z.infer<typeof general_work>, input_ref: string, run_ref: string | null): Target | null {
  const row = db.prepare(`SELECT source,principal_json,kind,payload_json FROM inbox_events
    WHERE id=? AND run_id IS ? AND scope_id=? AND (run_id IS NULL OR incorporated_checkpoint_id IS NOT NULL)
      AND semantic_status IN ('pending','processed') AND kind IN ('user_message','user_callback')`)
    .get(input_ref, run_ref, work.scope.scope_ref);
  const user = principal.parse(JSON.parse(z.string().parse(row?.principal_json)));
  const payload: unknown = JSON.parse(z.string().parse(row?.payload_json));
  if (row?.source === "http" && api_enabled && user.id === api_principal.id && row.kind === "user_message") {
    user_message.parse(payload);
    return { channel: "http", input_ref };
  }
  if (telegram && row?.source === telegram.source && telegram.users.includes(user.id)) {
    const event = (row.kind === "user_callback" ? callback : message).parse(payload);
    if ("text" in event && ["/health", "/hrafn_receipt"].includes(event.text)) throw new Error("Deterministic command");
    if (event.target.topic.kind === "general" && telegram.chats.includes(event.target.chat_id)) return event.target;
  }
  return null;
}

function get_general_access(db: DatabaseSync, args: z.infer<typeof access_request>) {
  const { bound_inputs_only, ...work } = args.work;
  const { claim } = verify_work(db, work);
  const prior = get_latest_model(db, work.run_ref, "general");
  const current = prior ? { id: JSON.parse(prior.state_json).active_input_ref, run_id: work.run_ref } : db.prepare(`SELECT id,run_id FROM inbox_events WHERE scope_id=? AND semantic_status='pending'
      AND (run_id=? OR (?=0 AND run_id IS NULL)) ORDER BY seq LIMIT 1`)
    .get(work.scope.scope_ref, work.run_ref, Number(bound_inputs_only ?? false));
  const input_ref = general_access.shape.input_ref.parse(current?.id ?? null);
  const allowed = input_ref !== null && !!get_authorized_target(db, args, work, input_ref, current?.run_id === null ? null : work.run_ref);
  const receipts = [];
  if (allowed && prior?.phase === "tools") {
    const batch = get_pending_tool_batch(db, claim);
    if (batch.input.active_input_ref !== input_ref) throw new Error("Unbound tool batch");
    for (const call of batch.tools) {
      if (call.status !== "succeeded") continue;
      const request = general_request.parse({ kind: "general_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work, input_ref, model_call_ref: batch.model_call_ref, tool_call_ref: call.tool_call_ref } });
      const state = get_tool_state(db, request, batch.step_ref);
      if (state.kind !== "succeeded") throw new Error("Missing saved result");
      receipts.push(restore_tool_receipt(request, state));
    }
  }
  return general_access.parse({ ...work, schema_version: 1, kind: "general_access", input_ref, allowed, receipts });
}

function verify_invocation(db: DatabaseSync, args: Invocation) {
  const { host } = args.request;
  const { claim, now, step } = verify_tool_binding(db, args.request);
  const target = get_authorized_target(db, args, host, host.input_ref, host.run_ref);
  if (!target) throw new Error("Unauthorized input");
  return { now, step, target, claim };
}

function register_general_tool(db: DatabaseSync, args: Invocation) {
  const { now, step } = verify_invocation(db, args);
  const { request } = args;
  if (register_tool_call(db, request, step, now) === "existing" && is_market_tool(request.tool_name)) {
    const state = get_tool_state(db, request, step);
    if (state.kind === "succeeded") return restore_tool_receipt(request, state);
  }
  return null;
}

function record_general_input_processing(db: DatabaseSync, request: Extract<GeneralRequest, { tool_name: "record_general_input_processing" }>,
  target: Target, now: number) {
  const { host, args: { outcome, basis } } = request;
  const message_ref = outcome.kind === "reply" ? insert_outbox_message(db, {
    scope_id: host.scope.scope_ref, key: `${target.channel}:reply:${host.input_ref}`, target_json: JSON.stringify(target),
    content_json: JSON.stringify({ text: outcome.reply.content }), delivery: target.channel, now,
  }) : null;
  const disposition = { kind: "general", basis, tool_call_ref: host.tool_call_ref, message_ref,
    outcome: outcome.kind === "reply" ? { kind: "reply" } : outcome };
  const update = db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(?,received_at),processing_json=?
    WHERE id=? AND scope_id=? AND run_id=? AND semantic_status='pending' AND processing_json IS NULL`)
    .run(now, JSON.stringify(disposition), host.input_ref, host.scope.scope_ref, host.run_ref);
  if (update.changes !== 1) throw new Error("Input disposition conflict");
  return completion_result.parse({ input_ref: host.input_ref, message_refs: message_ref ? [message_ref] : [] });
}

function restore_tool_receipt(request: GeneralRequest, state: Extract<ToolState, { kind: "succeeded" | "alias" }>) {
  const result = parse_general_tool_result(request.tool_name, request.args, state.value);
  if ("input_ref" in result && result.input_ref !== request.host.input_ref) throw new Error("Mismatched saved input");
  return build_tool_receipt(request, result, state.canonical);
}

function build_tool_receipt({ host, tool_name }: GeneralRequest,
  result: ReturnType<typeof parse_general_tool_result>, canonical: string | null) {
  const accepted = { kind: "accepted", value: result };
  return tool_receipt.parse({ schema_version: 1, kind: "general_tool", tool_name, tool_call_ref: host.tool_call_ref,
    outcome: canonical ? { kind: "duplicate", canonical_tool_call_ref: canonical, result: accepted } : accepted });
}

function commit_general_tool(db: DatabaseSync, args: z.infer<typeof commit_request>) {
  const { request } = args;
  const { host } = request;
  const { now, step, target, claim } = verify_invocation(db, args);
  const state = get_tool_state(db, request, step);
  if (state.kind === "failed") throw new Error("Tool result conflict");
  function apply_general_tool() {
    if (request.tool_name === "record_general_input_processing") return record_general_input_processing(db, request, target, now);
    if (request.tool_name !== "get_health_status") return parse_general_tool_result(request.tool_name, request.args, args.market_result);
    const { pin } = health_operations.get_delivery_status.run(db, undefined);
    return health_result.parse({ core: "ready", accounts: "not_connected",
      market_data: args.market_enabled ? "configured" : "not_connected",
      desired: pin && { enabled: pin.enabled, revision: pin.revision },
      pending: pin?.pending.map(({ operation, status }) => ({ operation, status })) ?? [] });
  }
  const receipt = state.kind === "pending" ? build_tool_receipt(request, apply_general_tool(), null) : restore_tool_receipt(request, state);
  verify_run_claim(db, claim);
  if (state.kind !== "succeeded") record_tool_result(db, host, now, receipt.outcome);
  return receipt;
}

export const general_operations = {
  get_general_access: define_operation("read", access_request, get_general_access),
  register_general_tool: define_operation("write", invocation, register_general_tool),
  commit_general_tool: define_operation("write", commit_request, commit_general_tool),
};
