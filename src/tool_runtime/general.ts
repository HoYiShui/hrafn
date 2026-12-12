import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal, user_message } from "../adapters/http/protocol.js";
import { telegram_target, telegram_user_id } from "../adapters/telegram/protocol.js";
import { get_pending_general_batch } from "../agent/loop.js";
import { completion_result, general_request, health_result, tool_receipt, type GeneralRequest } from "../contracts/general.js";
import { health_operations } from "../delivery/health.js";
import type { TelegramTarget } from "../contracts/protocols.js";
import { run_claim, verify_run_claim } from "../runtime/run_lifecycle.js";
import { define_operation } from "../store/db-operation.js";

const invocation = z.strictObject({ request: general_request, api_enabled: z.boolean(),
  telegram: z.strictObject({ source: z.string(), users: z.array(telegram_user_id), chats: z.array(z.string()) }).nullable() });
type Invocation = z.infer<typeof invocation>;
type Target = TelegramTarget | { channel: "http"; input_ref: string };
const principal = z.strictObject({ kind: z.literal("user"), id: z.string() });
const message = z.strictObject({ text: z.string().min(1), target: telegram_target });
const callback = z.strictObject({ data: z.string().min(1), target: telegram_target });

function get_authorized_target(db: DatabaseSync, { request: { host }, api_enabled, telegram }: Invocation): Target {
  const row = db.prepare(`SELECT source,principal_json,kind,payload_json FROM inbox_events
    WHERE id=? AND run_id=? AND scope_id=? AND incorporated_checkpoint_id IS NOT NULL
      AND semantic_status IN ('pending','processed') AND kind IN ('user_message','user_callback')`)
    .get(host.input_ref, host.run_ref, host.scope.scope_ref);
  const user = principal.parse(JSON.parse(z.string().parse(row?.principal_json)));
  const payload: unknown = JSON.parse(z.string().parse(row?.payload_json));
  if (row?.source === "http" && api_enabled && user.id === api_principal.id && row.kind === "user_message") {
    user_message.parse(payload);
    return { channel: "http", input_ref: host.input_ref };
  }
  if (telegram && row?.source === telegram.source && telegram.users.includes(user.id)) {
    const event = (row.kind === "user_callback" ? callback : message).parse(payload);
    if ("text" in event && ["/health", "/hrafn_receipt"].includes(event.text)) throw new Error("Deterministic command");
    if (event.target.topic.kind === "general" && telegram.chats.includes(event.target.chat_id)) return event.target;
  }
  throw new Error("Unauthorized input");
}

function verify_invocation(db: DatabaseSync, args: Invocation) {
  const { host, args: input, tool_name } = args.request;
  const run = db.prepare("SELECT lease_owner,lease_expires_at AS lease_expires_at_ms FROM agent_runs WHERE id=?").get(host.run_ref);
  const claim = run_claim.parse({ ...run, scope: host.scope, run_ref: host.run_ref, claim_generation: host.claim_generation });
  const now = verify_run_claim(db, claim);
  const batch = get_pending_general_batch(db, claim);
  const call = batch.tools.find(tool => tool.tool_call_ref === host.tool_call_ref);
  const json = JSON.stringify(input);
  if (!call || batch.input.active_input_ref !== host.input_ref || batch.model_call_ref !== host.model_call_ref
    || call.tool_name !== tool_name || call.args_json !== json) throw new Error("Unbound tool request");
  const target = get_authorized_target(db, args);
  const digest = createHash("sha256").update(json).digest("hex");
  const key = tool_name === "get_health_status" ? null : `general:${host.input_ref}`;
  return { now, step: batch.step_ref, key, json, digest, target, claim };
}

function register_general_tool(db: DatabaseSync, args: Invocation) {
  const { host, tool_name } = args.request;
  const { now, step, key, json, digest } = verify_invocation(db, args);
  if (db.prepare("SELECT 1 FROM tool_calls WHERE id=?").get(host.tool_call_ref)) return null;
  const original = db.prepare(`SELECT id,args_json,args_digest,step_id,input_id FROM tool_calls
    WHERE tool_name=? AND idempotency_key=?`).get(tool_name, key);
  if (original && (original.args_json !== json || original.args_digest !== digest || original.step_id !== step
      || original.input_id !== host.input_ref)) throw new Error("Conflicting completion");
  db.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,
    idempotency_key,canonical_call_id,status,claim_generation,schema_version,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,'running',?,1,?)`).run(host.tool_call_ref, step, host.model_call_ref, host.input_ref,
      host.tool_call_ref, tool_name, digest, json, original ? null : key, original?.id ?? null, host.claim_generation, now);
  return null;
}

function record_general_input_processing(db: DatabaseSync, request: Extract<GeneralRequest, { tool_name: "record_general_input_processing" }>,
  target: Target, now: number) {
  const { host, args: { outcome, basis } } = request;
  const message_ref = outcome.kind === "reply" ? randomUUID() : null;
  if (outcome.kind === "reply") {
    const published = target.channel === "http";
    db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
      status,next_attempt_at,created_at,finished_at,delivery_result_json) VALUES (?,?,?,?,?,1,?,?,?,?,?)`).run(
      message_ref, host.scope.scope_ref, `${target.channel}:reply:${host.input_ref}`, JSON.stringify(target),
      JSON.stringify({ text: outcome.reply.content }), published ? "sent" : "queued", now, now,
      published ? now : null, published ? JSON.stringify({ kind: "api_available" }) : null);
  }
  const disposition = { kind: "general", basis, tool_call_ref: host.tool_call_ref, message_ref,
    outcome: outcome.kind === "reply" ? { kind: "reply" } : outcome };
  const update = db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(?,received_at),processing_json=?
    WHERE id=? AND scope_id=? AND run_id=? AND semantic_status='pending' AND processing_json IS NULL`)
    .run(now, JSON.stringify(disposition), host.input_ref, host.scope.scope_ref, host.run_ref);
  if (update.changes !== 1) throw new Error("Input disposition conflict");
  return completion_result.parse({ input_ref: host.input_ref, message_refs: message_ref ? [message_ref] : [] });
}

function commit_general_tool(db: DatabaseSync, args: Invocation) {
  const { request } = args;
  const { host, tool_name } = request;
  const { now, step, key, json, digest, target, claim } = verify_invocation(db, args);
  const row = db.prepare(`SELECT t.status,t.canonical_call_id,coalesce(c.result_json,t.result_json) AS result_json
    FROM tool_calls t LEFT JOIN tool_calls c ON c.id=t.canonical_call_id
    WHERE t.id=? AND t.host_call_id=t.id AND t.step_id=? AND t.model_call_id=? AND t.input_id=? AND t.tool_name=?
    AND t.args_json=? AND t.args_digest=? AND t.claim_generation<=?
    AND ((t.canonical_call_id IS NULL AND t.idempotency_key IS ?) OR (c.idempotency_key=? AND c.status='succeeded'
      AND c.step_id=t.step_id AND c.input_id=t.input_id AND c.tool_name=t.tool_name AND c.args_json=t.args_json
      AND c.args_digest=t.args_digest AND c.canonical_call_id IS NULL))`)
    .get(host.tool_call_ref, step, host.model_call_ref, host.input_ref, tool_name, json, digest, host.claim_generation, key, key);
  if (!row) throw new Error("Conflicting tool identity");
  const schema = tool_name === "get_health_status" ? health_result : completion_result;
  let result;
  if (row.status === "succeeded" || row.canonical_call_id) {
    result = schema.parse(JSON.parse(z.string().parse(row.result_json)));
    if ("input_ref" in result && result.input_ref !== host.input_ref) throw new Error("Mismatched saved input");
  } else if (request.tool_name === "get_health_status") {
    const { pin } = health_operations.get_delivery_status.run(db, undefined);
    result = health_result.parse({ core: "ready", accounts: "not_connected", market_data: "not_connected",
      desired: pin && { enabled: pin.enabled, revision: pin.revision },
      pending: pin?.pending.map(({ operation, status }) => ({ operation, status })) ?? [] });
  } else {
    result = record_general_input_processing(db, request, target, now);
  }
  const accepted = { kind: "accepted", value: result };
  const receipt = tool_receipt.parse({ schema_version: 1, kind: "general_tool", tool_name, tool_call_ref: host.tool_call_ref,
    outcome: row.canonical_call_id ? { kind: "duplicate", canonical_tool_call_ref: row.canonical_call_id, result: accepted } : accepted });
  verify_run_claim(db, claim);
  if (row.status === "succeeded") return receipt;
  const updated = db.prepare(`UPDATE tool_calls SET status='succeeded',result_json=?,claim_generation=?,finished_at=max(?,created_at)
    WHERE id=? AND status IN ('running','response_lost')`).run(row.canonical_call_id ? null : JSON.stringify(result),
      host.claim_generation, now, host.tool_call_ref);
  if (updated.changes !== 1) throw new Error("Tool result conflict");
  return receipt;
}

export const general_operations = {
  register_general_tool: define_operation("write", invocation, register_general_tool),
  commit_general_tool: define_operation("write", invocation, commit_general_tool),
};
