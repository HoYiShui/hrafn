import { personal_ranking } from "../context/personal-ranking.js";
import { get_personal_memory, list_personal_candidates, record_personal_memory } from "../context/personal-memory.js";
import { get_personal_watch_summary } from "../context/personal-watch.js";
import { dialogue_parent, personal_binding } from "../contracts/personal.js";
import { get_personal_study_summary, get_personal_turns, get_saved_personal_memory, personal_context_current } from "../context/personal.js";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal, stored_user_message } from "../adapters/http/protocol.js";
import { telegram_target, telegram_user_id } from "../adapters/telegram/protocol.js";
import { get_pending_tool_batch } from "../agent/loop.js";
import { completion_result, general_access, general_access_request, general_request, general_work, health_result,
  parse_general_tool_result, tool_receipt, type GeneralRequest } from "../contracts/general.js";
import { is_market_tool, public_market_result } from "../contracts/market.js";
import { health_operations } from "../delivery/health.js";
import type { TelegramTarget } from "../contracts/protocols.js";
import { run_claim, verify_run_claim } from "../runtime/run_lifecycle.js";
import { define_operation } from "../store/db-operation.js";

const channels = z.strictObject({ api_enabled: z.boolean(), personal: personal_binding.optional(),
  telegram: z.strictObject({ source: z.string(), users: z.array(telegram_user_id), chats: z.array(z.string()) }).nullable() });
const invocation = channels.extend({ request: general_request });
const commit_request = invocation.extend({ market_result: public_market_result.optional(), market_enabled: z.boolean().optional() });
const access_request = channels.extend({ work: general_access_request, ranking: personal_ranking.optional() });
type Invocation = z.infer<typeof invocation>;
type Target = TelegramTarget | { channel: "http"; input_ref: string };
const principal = z.strictObject({ kind: z.literal("user"), id: z.string() });
const message = z.strictObject({ text: z.string().min(1), target: telegram_target,
  message_id: z.string().optional(), dialogue_parent: dialogue_parent.optional() });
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
    stored_user_message.parse(payload);
    return { channel: "http", input_ref };
  }
  if (telegram && row?.source === telegram.source && telegram.users.includes(user.id)) {
    const event = (row.kind === "user_callback" ? callback : message).parse(payload);
    if (event.target.topic.kind === "general" && telegram.chats.includes(event.target.chat_id)) return event.target;
  }
  return null;
}

function verify_general_work(db: DatabaseSync, host: z.infer<typeof general_work>) {
  const run = db.prepare("SELECT lease_owner,lease_expires_at AS lease_expires_at_ms FROM agent_runs WHERE id=?").get(host.run_ref);
  const claim = run_claim.parse({ ...run, scope: host.scope, run_ref: host.run_ref, claim_generation: host.claim_generation });
  return { claim, now: verify_run_claim(db, claim) };
}

function get_general_input(db: DatabaseSync, args: z.infer<typeof access_request>) {
  const { bound_inputs_only, ...work } = args.work;
  const { claim } = verify_general_work(db, work);
  const current = db.prepare(`SELECT json_extract(c.state_json,'$.active_input_ref') AS id,s.run_id,m.status,m.request_json
    FROM agent_steps s JOIN model_calls m ON m.step_id=s.id JOIN checkpoints c ON c.id=m.input_checkpoint_id
    WHERE s.run_id=? AND s.status='running' AND m.provider='anthropic' ORDER BY c.sequence DESC LIMIT 1`)
    .get(work.run_ref) ?? db.prepare(`SELECT e.id,e.run_id,
      (SELECT m.request_json FROM checkpoints c JOIN model_calls m ON m.input_checkpoint_id=c.id
        WHERE c.run_id=e.run_id AND c.state_json->>'active_input_ref'=e.id AND m.status='succeeded'
        ORDER BY c.sequence DESC LIMIT 1) AS previous_request
      FROM inbox_events e WHERE scope_id=? AND semantic_status='pending'
      AND (run_id=? OR (?=0 AND run_id IS NULL)) ORDER BY seq LIMIT 1`)
    .get(work.scope.scope_ref, work.run_ref, Number(bound_inputs_only ?? false));
  const input_ref = general_access.shape.input_ref.parse(current?.id ?? null);
  const authorized = input_ref !== null && !!get_authorized_target(db, args, work, input_ref, current?.run_id === null ? null : work.run_ref)
    && (typeof current?.request_json !== "string" || personal_context_current(db, input_ref, current.request_json, args.personal));
  return { authorized, input_ref, work, claim, current };
}

function get_general_access(db: DatabaseSync, args: z.infer<typeof access_request>) {
  const { authorized, input_ref, work, claim, current } = get_general_input(db, args);
  const study_summary = authorized && input_ref
    ? get_personal_study_summary(db, input_ref, current?.request_json ?? current?.previous_request) : undefined;
  const memory = authorized && input_ref && study_summary !== null
    ? get_personal_memory(db, input_ref, args.personal, current?.request_json ?? current?.previous_request, args.ranking) : undefined;
  const allowed = authorized && study_summary !== null && memory !== null;
  const history = allowed && input_ref ? get_personal_turns(db, input_ref, args.personal, study_summary, memory ?? undefined) : undefined;
  const watch_summary = allowed && input_ref ? get_personal_watch_summary(db, input_ref) : undefined;
  const receipts = [];
  if (allowed && current?.status === "succeeded") {
    const batch = get_pending_tool_batch(db, claim);
    if (batch.input.active_input_ref !== input_ref) throw new Error("Unbound tool batch");
    for (const call of batch.tools) {
      if (call.status !== "succeeded") continue;
      const request = general_request.parse({ kind: "general_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work, input_ref, model_call_ref: batch.model_call_ref, tool_call_ref: call.tool_call_ref } });
      const row = get_registered_tool(db, request, batch.step_ref);
      if (row.status !== "succeeded" || !row.result) throw new Error("Missing saved result");
      receipts.push(build_tool_receipt(request, row.result, row.canonical_call_id));
    }
  }
  return general_access.parse({ ...work, schema_version: 1, kind: "general_access", input_ref, allowed, receipts,
    ...(memory && { personal_memory: memory }), ...(study_summary && { study_summary }), ...(history && { personal_history: history }), ...(watch_summary && { watch_summary }) });
}

function verify_invocation(db: DatabaseSync, args: Invocation) {
  const { host, args: input, tool_name } = args.request;
  const { claim, now } = verify_general_work(db, host);
  const batch = get_pending_tool_batch(db, claim);
  const call = batch.tools.find(tool => tool.tool_call_ref === host.tool_call_ref);
  const json = JSON.stringify(input);
  if (!call || batch.input.active_input_ref !== host.input_ref || batch.model_call_ref !== host.model_call_ref
    || call.tool_name !== tool_name || call.args_json !== json) throw new Error("Unbound tool request");
  const target = get_authorized_target(db, args, host, host.input_ref, host.run_ref);
  if (!target) throw new Error("Unauthorized input");
  const request = db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(host.model_call_ref);
  const request_json = z.string().parse(request?.request_json);
  if (!personal_context_current(db, host.input_ref, request_json, args.personal)) {
    throw new Error("Personal context is no longer readable");
  }
  if (tool_name === "record_general_input_processing" && input.outcome.kind === "personal_memory_edit") {
    const { edit, quote } = input.outcome;
    const row = db.prepare("SELECT payload_json FROM inbox_events WHERE id=? AND semantic_status='pending'").get(host.input_ref);
    const message = target.channel === "http" && row && stored_user_message.parse(JSON.parse(String(row.payload_json)));
    const visible = get_saved_personal_memory(request_json)?.memories.some(item =>
      item.record_ref === edit.record_ref && item.revision === edit.expected_revision);
    if (!message || message.forum_audience || !message.text.includes(quote) || !visible) {
      throw new Error("Personal memory edit requires a visible revision and an exact quote from the active private Desktop message");
    }
  }
  return { now, step: batch.step_ref, target, claim };
}

function get_tool_identity({ host, tool_name, args }: GeneralRequest) {
  const json = JSON.stringify(args);
  const digest = createHash("sha256").update(json).digest("hex");
  const key = tool_name === "record_general_input_processing" ? `general:${host.input_ref}` : null;
  return { key, json, digest };
}

function register_general_tool(db: DatabaseSync, args: Invocation) {
  const { host, tool_name } = args.request;
  const { now, step } = verify_invocation(db, args);
  const { key, json, digest } = get_tool_identity(args.request);
  if (db.prepare("SELECT 1 FROM tool_calls WHERE id=?").get(host.tool_call_ref)) {
    if (is_market_tool(tool_name)) {
      const { result, canonical_call_id } = get_registered_tool(db, args.request, step);
      if (result) return build_tool_receipt(args.request, result, canonical_call_id);
    }
    return null;
  }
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
  target: Target, now: number, personal?: z.infer<typeof personal_binding>) {
  const { host, args: { outcome, basis } } = request;
  // The Memory revision, input disposition, and acknowledgement commit together.
  const memory = outcome.kind === "personal_memory_edit" ? record_personal_memory(db, personal, outcome.edit,
    { event_ref: host.input_ref, quote: outcome.quote }) : undefined;
  if (typeof memory === "string") throw new Error("Personal memory revision is no longer writable");
  const message_ref = outcome.kind !== "no_reply" ? randomUUID() : null;
  if (outcome.kind !== "no_reply") {
    const published = target.channel === "http";
    db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
      status,next_attempt_at,created_at,finished_at,delivery_result_json) VALUES (?,?,?,?,?,1,?,?,?,?,?)`).run(
      message_ref, host.scope.scope_ref, `${target.channel}:reply:${host.input_ref}`, JSON.stringify(target),
      JSON.stringify({ text: outcome.reply.content }), published ? "sent" : "queued", now, now,
      published ? now : null, published ? JSON.stringify({ kind: "api_available" }) : null);
  }
  const disposition = { kind: "general", basis, tool_call_ref: host.tool_call_ref, message_ref,
    ...(memory && { memory }), outcome: outcome.kind === "no_reply" ? outcome : { kind: "reply" } };
  const update = db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(?,received_at),processing_json=?
    WHERE id=? AND scope_id=? AND run_id=? AND semantic_status='pending' AND processing_json IS NULL`)
    .run(now, JSON.stringify(disposition), host.input_ref, host.scope.scope_ref, host.run_ref);
  if (update.changes !== 1) throw new Error("Input disposition conflict");
  return completion_result.parse({ input_ref: host.input_ref, message_refs: message_ref ? [message_ref] : [] });
}

function get_registered_tool(db: DatabaseSync, request: GeneralRequest, step: string) {
  const { host, tool_name } = request;
  const { key, json, digest } = get_tool_identity(request);
  const row = db.prepare(`SELECT t.status,t.canonical_call_id,coalesce(c.result_json,t.result_json) AS result_json
    FROM tool_calls t LEFT JOIN tool_calls c ON c.id=t.canonical_call_id
    WHERE t.id=? AND t.host_call_id=t.id AND t.step_id=? AND t.model_call_id=? AND t.input_id=? AND t.tool_name=?
    AND t.args_json=? AND t.args_digest=? AND t.claim_generation<=?
    AND ((t.canonical_call_id IS NULL AND t.idempotency_key IS ?) OR (c.idempotency_key=? AND c.status='succeeded'
      AND c.step_id=t.step_id AND c.input_id=t.input_id AND c.tool_name=t.tool_name AND c.args_json=t.args_json
      AND c.args_digest=t.args_digest AND c.canonical_call_id IS NULL))`)
    .get(host.tool_call_ref, step, host.model_call_ref, host.input_ref, tool_name, json, digest, host.claim_generation, key, key);
  if (!row) throw new Error("Conflicting tool identity");
  let result;
  if (row.status === "succeeded" || row.canonical_call_id) {
    result = parse_general_tool_result(tool_name, request.args, JSON.parse(z.string().parse(row.result_json)));
    if ("input_ref" in result && result.input_ref !== host.input_ref) throw new Error("Mismatched saved input");
  }
  return { status: row.status, canonical_call_id: z.string().nullable().parse(row.canonical_call_id), result };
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
  const row = get_registered_tool(db, request, step);
  let result;
  if (row.result) {
    result = row.result;
  } else if (request.tool_name === "get_health_status") {
    const { pin } = health_operations.get_delivery_status.run(db, undefined);
    result = health_result.parse({ core: "ready", accounts: "not_connected",
      market_data: args.market_enabled ? "configured" : "not_connected",
      desired: pin && { enabled: pin.enabled, revision: pin.revision },
      pending: pin?.pending.map(({ operation, status }) => ({ operation, status })) ?? [] });
  } else if (request.tool_name === "record_general_input_processing") {
    result = record_general_input_processing(db, request, target, now, args.personal);
  } else {
    result = parse_general_tool_result(request.tool_name, request.args, args.market_result);
  }
  const receipt = build_tool_receipt(request, result, row.canonical_call_id);
  verify_run_claim(db, claim);
  if (row.status === "succeeded") return receipt;
  const updated = db.prepare(`UPDATE tool_calls SET status='succeeded',result_json=?,claim_generation=?,finished_at=max(?,created_at)
    WHERE id=? AND status IN ('running','response_lost')`).run(row.canonical_call_id ? null : JSON.stringify(result),
      host.claim_generation, now, host.tool_call_ref);
  if (updated.changes !== 1) throw new Error("Tool result conflict");
  return receipt;
}

export const general_operations = {
  list_personal_candidates: define_operation("read", access_request, (db, args) => {
    const { authorized, input_ref, current } = get_general_input(db, args);
    if (!authorized || !input_ref || current?.request_json || current?.previous_request) return null;
    return list_personal_candidates(db, input_ref, args.personal);
  }),
  get_general_access: define_operation("read", access_request, get_general_access),
  register_general_tool: define_operation("write", invocation, register_general_tool),
  commit_general_tool: define_operation("write", commit_request, commit_general_tool),
};
