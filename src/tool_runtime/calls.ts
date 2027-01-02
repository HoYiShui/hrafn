import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { telegram_user_id } from "../adapters/telegram/protocol.js";
import { get_pending_tool_batch, is_tool_finished } from "../agent/loop.js";
import { is_input_memory_current } from "../context/conversation.js";
import type { SessionTool } from "../contracts/conversation.js";
import type { GeneralRequest } from "../contracts/general.js";
import type { PersonalBinding } from "../contracts/personal.js";
import { is_public_source_tool } from "../contracts/research.js";
import { is_session_read_tool } from "../contracts/session-search.js";
import { run_claim, verify_run_claim } from "../runtime/run_lifecycle.js";

export const channels = z.strictObject({ api_enabled: z.boolean(),
  telegram: z.strictObject({ source: z.string(), users: z.array(telegram_user_id), chats: z.array(z.string()) }).nullable() });
type Request = GeneralRequest | SessionTool;
type Work = Pick<Request["host"], "scope" | "run_ref" | "claim_generation">;

export function verify_work(db: DatabaseSync, { scope, run_ref, claim_generation }: Work) {
  const row = db.prepare("SELECT lease_owner,lease_expires_at AS lease_expires_at_ms FROM agent_runs WHERE id=?").get(run_ref);
  const claim = run_claim.parse({ ...row, scope, run_ref, claim_generation });
  return { claim, now: verify_run_claim(db, claim) };
}

export function verify_tool_binding(db: DatabaseSync, { host, tool_name, args, kind }: Request) {
  const { claim, now } = verify_work(db, host);
  const batch = get_pending_tool_batch(db, claim);
  const index = batch.tools.findIndex(t => t.tool_call_ref === host.tool_call_ref);
  const call = batch.tools[index];
  const preceding = batch.tools.slice(0, index);
  // Public reads share a group and wait for the last preceding serial call.
  const required = is_public_source_tool(tool_name)
    ? preceding.slice(0, preceding.findLastIndex(t => !is_public_source_tool(t.tool_name)) + 1) : preceding;
  if (!call || batch.model_call_ref !== host.model_call_ref || batch.input.active_input_ref !== host.input_ref
    || call.tool_name !== tool_name || call.args_json !== JSON.stringify(args)
    || (kind === "session_tool" && !required.every(is_tool_finished))) {
    throw new Error(kind === "session_tool" ? "Unbound Session tool" : "Unbound tool request");
  }
  return { claim, now, step: batch.step_ref, model_call_ref: batch.model_call_ref, preceding, following: batch.tools.slice(index + 1), visible_input_refs: batch.input.visible_input_refs };
}

function get_tool_identity({ host: { input_ref }, tool_name, args, kind }: Request) {
  const json = JSON.stringify(args);
  const digest = createHash("sha256").update(json).digest("hex");
  const key = kind === "general_tool" ? (tool_name === "record_general_input_processing" ? `general:${input_ref}` : null)
    : is_session_read_tool(tool_name) ? null
    : tool_name === "record_input_processing" ? `session:${input_ref}`
    : tool_name === "record_order_confirmation" ? `session:${input_ref}:${"choices" in args ? "choices" : args.view_ref}`
    : tool_name === "replace_proposal_items" ? `session:${input_ref}:${args.expected_view_ref}`
    : `session:${input_ref}:${digest}`;
  return { json, digest, key };
}

export function register_tool_call(db: DatabaseSync, request: Request, step: string, now: number, personal?: PersonalBinding) {
  const { host, tool_name, kind } = request;
  if (db.prepare("SELECT 1 FROM tool_calls WHERE id=?").get(host.tool_call_ref)) return "existing";
  const { key, json, digest } = get_tool_identity(request);
  const find = db.prepare(`SELECT id,step_id,input_id,args_json,args_digest,status FROM tool_calls
    WHERE tool_name=? AND idempotency_key=?`);
  let effect_key = key;
  let original = find.get(tool_name, effect_key);
  // General aliases stay in the same step, even when the original is still running.
  // Session retries retain the legacy first retry key and skip superseded Memory.
  while (kind === "session_tool" && key && original?.input_id === host.input_ref && (original.status === "failed"
    || (tool_name === "record_memory" && !("quote" in request.args) && original.status === "succeeded"
      && !is_input_memory_current(db, host.input_ref, z.uuid().parse(original.id), { personal })))) {
    effect_key = effect_key === key ? `${key}:retry` : `${key}:retry:${z.uuid().parse(original.id)}`;
    original = find.get(tool_name, effect_key);
  }
  if (original && (original.input_id !== host.input_ref || original.args_json !== json || original.args_digest !== digest
      || (kind === "general_tool" ? original.step_id !== step : original.status !== "succeeded"))) {
    throw new Error(kind === "general_tool" ? "Conflicting completion" : "Conflicting Session effect");
  }
  db.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,
    idempotency_key,canonical_call_id,status,claim_generation,schema_version,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,'running',?,1,?)`).run(host.tool_call_ref, step, host.model_call_ref, host.input_ref,
      host.tool_call_ref, tool_name, digest, json, original ? null : effect_key, original?.id ?? null, host.claim_generation, now);
  return "registered";
}

const session_attempts = `WITH RECURSIVE attempts(id,idempotency_key,status) AS (
    SELECT id,idempotency_key,status FROM tool_calls WHERE tool_name=:tool AND idempotency_key=:key AND input_id=:input
    UNION ALL
    SELECT t.id,t.idempotency_key,t.status FROM attempts a JOIN tool_calls t ON t.tool_name=:tool AND t.input_id=:input
      AND t.idempotency_key=CASE WHEN a.idempotency_key=:key THEN :key||':retry' ELSE :key||':retry:'||a.id END
    WHERE a.status='failed' OR (:tool='record_memory' AND a.status='succeeded')
  )`;
const session_key = `(coalesce(c.idempotency_key,t.idempotency_key) IS :key
    OR (t.status='failed' AND t.idempotency_key=:key||':failed:'||t.id)
    OR EXISTS (SELECT 1 FROM attempts WHERE id=coalesce(t.canonical_call_id,t.id)))`;
const general_key = `((t.canonical_call_id IS NULL AND t.idempotency_key IS :key)
    OR (c.idempotency_key=:key AND c.step_id=t.step_id))`;

// A running alias may reuse the value but still needs its own terminal write.
export type ToolState = { kind: "pending" } | { kind: "failed"; error: unknown }
  | { kind: "alias"; canonical: string; value: unknown } | { kind: "succeeded"; canonical: string | null; value: unknown };

export function get_tool_state(db: DatabaseSync, request: Request, step: string): ToolState {
  const { host, tool_name } = request;
  const session = request.kind === "session_tool";
  const row = db.prepare(`${session ? session_attempts : ""}
    SELECT t.status,t.canonical_call_id,coalesce(c.result_json,t.result_json) result,t.error_json
    FROM tool_calls t LEFT JOIN tool_calls c ON c.id=t.canonical_call_id
    WHERE t.id=:call AND t.host_call_id=t.id AND t.step_id=:step AND t.model_call_id=:model AND t.input_id=:input AND t.tool_name=:tool
      AND t.args_json=:json AND t.args_digest=:digest AND t.claim_generation<=:generation
      AND (t.canonical_call_id IS NULL OR (c.idempotency_key IS NOT NULL AND c.status='succeeded' AND c.input_id=t.input_id
        AND c.args_json=t.args_json AND c.args_digest=t.args_digest AND c.tool_name=t.tool_name AND c.canonical_call_id IS NULL))
      AND ${session ? session_key : general_key}`)
    .get({ call: host.tool_call_ref, step, model: host.model_call_ref, input: host.input_ref, tool: tool_name,
      generation: host.claim_generation, ...get_tool_identity(request) });
  if (!row) throw new Error(session ? "Invalid saved Session call" : "Conflicting tool identity");
  if (row.status === "failed") return { kind: "failed", error: JSON.parse(z.string().parse(row.error_json)) };
  const canonical = z.string().nullable().parse(row.canonical_call_id);
  if (row.status === "succeeded") return { kind: "succeeded", canonical, value: JSON.parse(z.string().parse(row.result)) };
  return canonical ? { kind: "alias", canonical, value: JSON.parse(z.string().parse(row.result)) } : { kind: "pending" };
}

export function record_tool_result(db: DatabaseSync, host: Request["host"], now: number,
  outcome: { kind: "accepted"; value: unknown } | { kind: "rejected" } | { kind: "duplicate" }) {
  const changed = db.prepare(`UPDATE tool_calls SET status=?,result_json=?,error_json=?,claim_generation=?,finished_at=max(?,created_at)
    WHERE id=? AND status IN ('running','response_lost')`).run(outcome.kind === "rejected" ? "failed" : "succeeded",
      outcome.kind === "accepted" ? JSON.stringify(outcome.value) : null, outcome.kind === "rejected" ? JSON.stringify(outcome) : null,
      host.claim_generation, now, host.tool_call_ref);
  if (changed.changes !== 1) throw new Error("Tool result conflict");
}
