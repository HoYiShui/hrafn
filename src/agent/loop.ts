import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { general_access, parse_general_reply } from "../contracts/general.js";
import { parse_session_reply, session_access } from "../contracts/conversation.js";
import { is_model_session_context_current } from "../context/conversation.js";
import { build_session_request } from "./session.js";
import { build_general_request } from "./general.js";
import { get_model_preferences, get_model_preferences_from_run } from "./preferences.js";
import type {
  CheckpointRef, GeneralInputCheckpoint, GeneralInputRef, InputRef, ModelCallRef,
  ModelInputBinding, RunRef, SessionInputCheckpoint, StepRef, ToolCallRef,
} from "../contracts/protocols.js";
import {
  append_run_event, has_unfinished_steps, run_claim, tool_call_statuses_sql, verify_run_claim,
  type FinalizeOutcome, type RunClaim,
} from "../runtime/run_lifecycle.js";
import { get_session_active, is_session_batch_revoked, list_session_candidates } from "../runtime/session-queue.js";
import { define_operation } from "../store/db-operation.js";
import type { Database } from "../store/db.js";

const identifier = z.string().min(1).refine(value => value.isWellFormed() && !value.includes("\0"));
const model_call_ref = z.custom<ModelCallRef>(value => identifier.safeParse(value).success);
const checkpoint_ref = z.custom<CheckpointRef>(value => identifier.safeParse(value).success);
const step_ref = z.custom<StepRef>(value => identifier.safeParse(value).success);
const tool_call_ref = z.custom<ToolCallRef>(value => identifier.safeParse(value).success);
const model = z.strictObject({ provider: identifier, model: identifier, request_json: z.string() });
const tool = z.strictObject({ tool_use_id: identifier, tool_name: identifier, args_json: z.string() });
const pending_input = z.object({ id: identifier, kind: identifier, run_id: identifier.nullable() });
const tool_status = z.enum(["unregistered", "running", "response_lost", "succeeded", "failed"]);
const mapping = tool.extend({ tool_call_ref, host_call_id: identifier });
export const model_reply = z.strictObject({ response_json: z.string(), tools: z.array(tool) })
  .refine(({ tools }) => new Set(tools.map(call => call.tool_use_id)).size === tools.length);
const model_plan = z.union([model.refine(value => value.provider !== "anthropic"),
  z.strictObject({ provider: z.literal("anthropic"), model: identifier, access: z.union([general_access, session_access]),
    max_tokens: z.int().positive().optional() })]);
const request = z.strictObject({ claim: run_claim, model: model_plan, batch_size: z.int().positive().max(128).optional() });
const binding = z.strictObject({ claim: run_claim, model_call_ref });
const model_row = model.extend({
  model_call_ref, step_ref, input_checkpoint_ref: checkpoint_ref,
  state_json: z.string(), tool_call_refs_json: z.string(), response_json: z.string().nullable(),
  status: z.enum(["running", "response_lost", "succeeded", "failed"]),
  step_status: z.enum(["running", "succeeded", "failed"]),
}).transform(({ step_status, status, ...row }) => ({ ...row,
  // The open step owns either a model request or a saved batch, never both.
  phase: step_status === "running" ? (status === "succeeded" ? "tools" : status)
    : step_status === "succeeded" && status === "succeeded" ? "completed" : "stopped",
} as const));
type ModelRow = z.infer<typeof model_row>;
type RunInput = GeneralInputCheckpoint | SessionInputCheckpoint;
type BoundStep = ModelInputBinding & { step_ref: StepRef; input: RunInput };
export type ModelStep = BoundStep & { kind: "model" | "resume_model"; model: z.infer<typeof model> };
export type ModelReply = z.infer<typeof model_reply>;
export type ToolBatch = BoundStep & {
  kind: "tools";
  tools: (z.infer<typeof mapping> & { status: z.infer<typeof tool_status> })[];
};
export function is_tool_finished({ status }: ToolBatch["tools"][number]) {
  return status === "succeeded" || status === "failed";
}
export type RunStep = ModelStep | ToolBatch | { kind: "idle" } | { kind: "blocked" } | { kind: "reauthorize" };
export type RunStepper = {
  model: z.infer<typeof model_plan>;
  batch_size?: number;
  request_model(claim: RunClaim, step: ModelStep): Promise<ModelReply | null>;
  resume_model(claim: RunClaim, step: ModelStep): Promise<ModelReply | null>;
  resume_tools(claim: RunClaim, batch: ToolBatch): Promise<void | "denied" | "renew">;
};

function parse_run_input(claim: RunClaim, state: unknown): RunInput {
  const input = z.strictObject({ version: z.literal(1), kind: z.literal("run_input"),
    visible_input_refs: z.array(identifier), active_input_ref: identifier.nullable() });
  if (claim.scope.kind === "general") {
    const ref = z.custom<GeneralInputRef>(value => identifier.safeParse(value).success);
    return input.extend({ visible_input_refs: z.array(ref), active_input_ref: ref.nullable() }).parse(state);
  }
  const ref = z.custom<InputRef>(value => identifier.safeParse(value).success);
  return input.extend({ visible_input_refs: z.array(ref), active_input_ref: ref.nullable() }).parse(state);
}

export function append_checkpoint(db: DatabaseSync, run: RunRef, step: StepRef, state: object, now: number): CheckpointRef {
  const id = checkpoint_ref.parse(randomUUID());
  db.prepare(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
    VALUES (?,?,?,(SELECT coalesce(max(sequence),0)+1 FROM checkpoints WHERE run_id=?),1,?,?)`)
    .run(id, run, step, run, JSON.stringify(state), now);
  return id;
}

export function has_model_stream_dispatch(db: DatabaseSync, run_ref: RunRef, step_ref: StepRef): boolean {
  return !!db.prepare(`SELECT 1 FROM checkpoints WHERE run_id=? AND step_id=? AND state_json->>'$.kind'='model_stream_dispatch'`)
    .get(run_ref, step_ref);
}

export function record_model_stream_dispatch(db: DatabaseSync, run_ref: RunRef, step_ref: StepRef, model_call_ref: string, now: number) {
  append_checkpoint(db, run_ref, step_ref, { version: 1, kind: "model_stream_dispatch", model_call_ref }, now);
}

function start_step(db: DatabaseSync, run: RunRef, kind: "input_boundary" | "model", now: number): StepRef {
  const id = step_ref.parse(randomUUID());
  const boundary = kind === "input_boundary";
  db.prepare(`INSERT INTO agent_steps
    (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at,finished_at)
    VALUES (?,?,(SELECT coalesce(max(step_index),-1)+1 FROM agent_steps WHERE run_id=?),?,?,'[]',1,?,?)`)
    .run(id, run, run, kind, boundary ? "succeeded" : "running", now, boundary ? now : null);
  return id;
}

export function get_latest_model(db: DatabaseSync, run: RunRef, access?: RunClaim["scope"]["kind"]): ModelRow | null {
  const row = db.prepare(`SELECT m.id AS model_call_ref,m.step_id AS step_ref,m.provider,m.model,m.request_json,
      m.response_json,m.status,m.input_checkpoint_id AS input_checkpoint_ref,s.status AS step_status,
      s.tool_call_refs_json,c.state_json FROM agent_steps s JOIN model_calls m ON m.step_id=s.id
      JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=s.run_id
      WHERE s.run_id=? ${access ? "AND m.provider='anthropic'" : ""} ${access === "general" ? "AND s.status='running'" : ""} ORDER BY c.sequence DESC LIMIT 1`).get(run);
  return row ? model_row.parse(row) : null;
}

function get_binding(claim: RunClaim, row: ModelRow): BoundStep {
  return { model_call_ref: row.model_call_ref, step_ref: row.step_ref, input_checkpoint_ref: row.input_checkpoint_ref,
    input: parse_run_input(claim, JSON.parse(row.state_json)) };
}

function get_tool_batch(db: DatabaseSync, claim: RunClaim, row: ModelRow): ToolBatch {
  const bound = get_binding(claim, row);
  const saved = db.prepare(`SELECT state_json FROM checkpoints WHERE run_id=? AND step_id=?
    AND schema_version=1 AND json_extract(state_json,'$.kind')='model_result'`).get(claim.run_ref, row.step_ref);
  const state = z.object({ version: z.literal(1), model_call_ref, tools: z.array(mapping) })
    .parse(JSON.parse(z.string().parse(saved?.state_json)));
  if (state.model_call_ref !== row.model_call_ref || JSON.stringify(state.tools) !== row.tool_call_refs_json) {
    throw new Error("Inconsistent saved tool batch");
  }
  if (row.provider === "anthropic") {
    const parse = claim.scope.kind === "session" ? parse_session_reply : parse_general_reply;
    const expected = parse(z.string().parse(row.response_json)).tools;
    const actual = state.tools.map(({ tool_name, args_json, tool_use_id }) => ({ tool_name, args_json, tool_use_id }));
    if (!isDeepStrictEqual(actual, expected) || new Set(state.tools.map(t => t.tool_call_ref)).size !== actual.length
        || state.tools.some(t => t.host_call_id !== t.tool_call_ref)) throw new Error("Invalid stored tool mapping");
  }
  const lookup = db.prepare(`SELECT status FROM (${tool_call_statuses_sql})
    WHERE id=? AND step_id=? AND model_call_id=? AND input_id IS ? AND host_call_id=? AND tool_name=?`);
  const tools = state.tools.map(call => {
    const record = lookup.get(call.tool_call_ref, row.step_ref, row.model_call_ref,
      bound.input.active_input_ref, call.host_call_id, call.tool_name);
    return { ...call, status: tool_status.parse(record?.status ?? "unregistered") };
  });
  return { ...bound, kind: "tools", tools };
}

function fail_run(db: DatabaseSync, claim: RunClaim, reason: "step_limit" | "model_failure" | "model_unavailable" | "access_denied", step?: StepRef) {
  const now = verify_run_claim(db, claim);
  // A revoked input can also be present in the saved conversation of another sender.
  const prior = reason !== "access_denied" && claim.scope.kind === "session" && get_latest_model(db, claim.run_ref);
  const active = prior && get_binding(claim, prior).input.active_input_ref;
  const followers = active && db.prepare(`SELECT 1 FROM inbox_events WHERE run_id=? AND id<>? AND semantic_status='pending' LIMIT 1`)
    .get(claim.run_ref, active);
  if (step) {
    const update = db.prepare(`UPDATE agent_steps SET status='failed',finished_at=max(?,created_at)
      WHERE id=? AND run_id=? AND status='running'`).run(now, step, claim.run_ref);
    if (update.changes !== 1) throw new Error("Missing open step");
  }
  if (followers && prior && active && (step || reason === "step_limit")) {
    if (prior.phase === "response_lost") db.prepare("UPDATE model_calls SET status='failed' WHERE id=?").run(prior.model_call_ref);
    append_checkpoint(db, claim.run_ref, prior.step_ref, { version: 1, kind: "session_input_failed", input_ref: active,
      model_call_ref: prior.model_call_ref, reason }, now);
    const run = db.prepare(`UPDATE agent_runs SET status='queued',lease_owner=NULL,lease_expires_at=NULL
      WHERE id=? AND status='running'`).run(claim.run_ref);
    if (run.changes !== 1) throw new Error("Failed Session input lost its Run");
    return;
  }
  const error = JSON.stringify({ kind: reason });
  const job = db.prepare(`UPDATE jobs SET status='dead_letter',error_json=?,finished_at=max(?,created_at)
    WHERE kind='session_driver' AND run_id=? AND status='running'`).run(error, now, claim.run_ref);
  const run = db.prepare(`UPDATE agent_runs SET status='failed',error_json=coalesce(error_json,?),finished_at=max(?,started_at),
    lease_owner=NULL,lease_expires_at=NULL WHERE id=? AND status='running'`).run(error, now, claim.run_ref);
  if (job.changes !== 1 || run.changes !== 1) throw new Error("Run and driver must fail together");
}

export const model_failure = z.enum(["failed", "response_lost", "max_tokens", "not_dispatched", "unavailable"]);

function record_model_failure(db: DatabaseSync, claim: RunClaim, row: ModelRow, reason: z.infer<typeof model_failure>, now: number) {
  const status = reason === "response_lost" ? "response_lost" : "failed";
  db.prepare(`UPDATE model_calls SET status=?,error_json=?,finished_at=max(?,created_at) WHERE id=?`)
    .run(status, JSON.stringify({ kind: reason }), now, row.model_call_ref);
  if (reason === "not_dispatched") return;
  append_checkpoint(db, claim.run_ref, row.step_ref, { version: 1, kind: status, model_call_ref: row.model_call_ref }, now);
}

function fail_model_step_if_terminal(db: DatabaseSync, claim: RunClaim, step: StepRef, reason?: z.infer<typeof model_failure>) {
  const exhausted = reason === "max_tokens" || (reason === "response_lost" && has_model_stream_dispatch(db, claim.run_ref, step))
    || db.prepare(`SELECT 1 FROM checkpoints WHERE run_id=? AND step_id=?
    AND json_extract(state_json,'$.kind') IN ('failed','response_lost') LIMIT 1 OFFSET 2`).get(claim.run_ref, step);
  if (!exhausted) return false;
  const unavailable = reason === "unavailable" || reason === "response_lost";
  fail_run(db, claim, unavailable ? "model_unavailable" : "model_failure", step);
  return true;
}

function get_model_access(plan: z.infer<typeof model_plan>, input: RunInput) {
  if (!("access" in plan) || !input.active_input_ref || plan.access.input_ref !== input.active_input_ref
      || (plan.access.kind === "session_access" ? plan.access.allowed && !isDeepStrictEqual(plan.access.visible_input_refs, input.visible_input_refs)
        : input.visible_input_refs.length !== 1 || input.visible_input_refs[0] !== input.active_input_ref)) {
    throw new Error("Access does not match the active input");
  }
  return plan.access;
}

function prepare_run_step(db: DatabaseSync, { claim, model: plan, batch_size = 32 }: z.infer<typeof request>): RunStep {
  const now = verify_run_claim(db, claim);
  const run = claim.run_ref;
  if ("access" in plan && (!isDeepStrictEqual(plan.access.scope, claim.scope)
      || plan.access.run_ref !== run || plan.access.claim_generation !== claim.claim_generation)) {
    throw new Error("Access does not match the Run claim");
  }
  const prior = get_latest_model(db, run);
  if (prior && prior.phase !== "completed" && prior.phase !== "stopped") {
    const bound = get_binding(claim, prior);
    const { provider, model, request_json, phase, model_call_ref: call, step_ref } = prior;
    if ((provider === "anthropic") !== (plan.provider === "anthropic")) throw new Error("Unexpected model provider");
    const access = provider === "anthropic" ? get_model_access(plan, bound.input) : null;
    const active = bound.input.active_input_ref;
    const denied = access && (!access.allowed || (claim.scope.kind === "session" && (!active
      || !is_model_session_context_current(db, claim.scope.session_ref, active, request_json,
        { model_call_ref: call, include_watch_cancellations: phase === "tools",
          personal: access.kind === "session_access" ? access.personal : undefined })
      || (phase === "tools" && is_session_batch_revoked(db, run, call)))));
    if (phase === "tools") {
      if (denied) {
        const saved = record_step_completion(db, { claim, model_call_ref: call, denied: true });
        return { kind: saved === "completed" ? "idle" : "blocked" };
      }
      const batch = get_tool_batch(db, claim, prior);
      if (access) {
        const saved = batch.tools.filter(t => t.status === "succeeded" || (claim.scope.kind === "session" && t.status === "failed"));
        if (saved.length !== access.receipts.length || saved.some((t, i) => t.tool_call_ref !== access.receipts[i]?.tool_call_ref
          || t.tool_name !== access.receipts[i]?.tool_name)) throw new Error("Tool batch changed during recovery");
      }
      return batch;
    }
    if (access) {
      if (phase === "running") record_model_failure(db, claim, prior, "response_lost", now);
      if (denied) {
        fail_run(db, claim, "access_denied", step_ref);
        return { kind: "blocked" };
      }
      const reason = phase === "running" || phase === "response_lost" ? "response_lost" : "failed";
      if (fail_model_step_if_terminal(db, claim, step_ref, reason)) return { kind: "blocked" };
      db.prepare("UPDATE model_calls SET status='running',finished_at=NULL WHERE id=?").run(call);
    } else if (phase === "failed") return { kind: "blocked" };
    return { ...bound, kind: "resume_model", model: { provider, model, request_json } };
  }
  if (has_unfinished_steps(db, run)) return { kind: "blocked" };

  const previous = prior && get_binding(claim, prior).input.active_input_ref;
  let pending: z.infer<typeof pending_input>[];
  let active: z.infer<typeof pending_input> | undefined;
  if ("access" in plan && plan.access.kind === "session_access") {
    const candidates = list_session_candidates(db, claim.scope.scope_ref, run, previous, claim.bound_inputs_only);
    const readable = new Set(plan.access.visible_input_refs);
    active = get_session_active(candidates, previous, readable);
    if (plan.access.input_ref !== (active?.id ?? null)
      || !isDeepStrictEqual(plan.access.candidate_input_refs, candidates.map(row => row.id))) return { kind: "reauthorize" };
    if (!active) return { kind: "idle" };
    pending = plan.access.allowed ? candidates.filter(row => readable.has(row.id)) : [active];
    if (candidates.some(row => row.run_id !== null && !readable.has(row.id))) {
      fail_run(db, claim, "access_denied");
      return { kind: "blocked" };
    }
  } else {
    pending = db.prepare(`SELECT id,kind,run_id FROM inbox_events WHERE scope_id=? AND semantic_status='pending'
      AND (run_id=? OR (?=0 AND run_id IS NULL)) ORDER BY seq LIMIT max(?,(SELECT count(*) FROM inbox_events
        WHERE scope_id=? AND run_id=? AND semantic_status='pending'))`)
      .all(claim.scope.scope_ref, run, Number(claim.bound_inputs_only ?? false), batch_size, claim.scope.scope_ref, run)
      .map(row => pending_input.parse(row));
    if (!pending.length) return { kind: "idle" };
    active = pending.find(row => row.id === previous)
      ?? pending.find(row => row.kind === "user_message" || row.kind === "user_callback") ?? pending[0];
  }
  const input = parse_run_input(claim, { version: 1, kind: "run_input",
    visible_input_refs: pending.map(row => row.id), active_input_ref: active?.id });
  if (plan.provider === "anthropic" && claim.scope.kind === "general" && pending.length !== 1) {
    throw new Error("Expected one General input");
  }
  if (plan.provider === "anthropic" && previous === input.active_input_ref && db.prepare(`SELECT 1 FROM model_calls m
    JOIN checkpoints c ON c.id=m.input_checkpoint_id WHERE c.run_id=? AND json_extract(c.state_json,'$.active_input_ref')=?
    LIMIT 1 OFFSET (11 + (
      -- Credit only distinct successful FRASER page advances, bounded to one long edition.
      SELECT min(24, count(DISTINCT t.result_json->>'$.coverage.start')) FROM tool_calls t
      JOIN agent_steps s ON s.id=t.step_id WHERE s.run_id=? AND t.input_id=?
        AND t.tool_name='read_web_fetch' AND t.status='succeeded' AND t.result_json->>'$.source'='fraser'
        AND t.args_json->>'$.page_ref' IS NOT NULL
    ))`).get(run, previous, run, previous)) {
    fail_run(db, claim, "step_limit");
    return { kind: "blocked" };
  }
  const boundary = start_step(db, run, "input_boundary", now);
  const checkpoint = append_checkpoint(db, run, boundary, input, now);
  const incorporate = db.prepare(`UPDATE inbox_events SET run_id=?,incorporated_at=?,incorporated_checkpoint_id=?
    WHERE id=? AND scope_id=? AND run_id IS NULL AND semantic_status='pending'`);
  for (const row of pending) {
    if (row.run_id === null && incorporate.run(run, now, checkpoint, row.id, claim.scope.scope_ref).changes !== 1) {
      throw new Error("Input incorporation failed");
    }
  }
  if (pending.some(row => row.run_id === null)) {
    append_run_event(db, claim, { kind: "input_incorporated", input_checkpoint_ref: checkpoint });
  }
  if (plan.provider === "anthropic" && !get_model_access(plan, input).allowed) {
    fail_run(db, claim, "access_denied");
    return { kind: "blocked" };
  }
  const first_preferences = plan.provider === "anthropic" && !prior ? get_model_preferences(db, claim.scope) : undefined;
  const preferences = plan.provider === "anthropic" && prior ? get_model_preferences_from_run(db, run) : first_preferences?.preferences;
  const session_request = !("request_json" in plan) && claim.scope.kind === "session"
    ? build_session_request(db, claim, plan.model, identifier.parse(input.active_input_ref), input.visible_input_refs,
      plan.max_tokens, preferences, plan.access.kind === "session_access" ? plan.access.paired_history : undefined,
      plan.access.kind === "session_access" && plan.access.paired === true,
      plan.access.kind === "session_access" ? plan.access.personal : undefined)
    : undefined;
  const model = "request_json" in plan ? plan : { provider: plan.provider, model: plan.model,
    request_json: session_request?.request_json ?? build_general_request(db, claim, plan.model, input.active_input_ref,
      prior && get_tool_batch(db, claim, prior), plan.max_tokens, preferences,
      plan.access.kind === "general_access" ? plan.access.personal_history : undefined,
      plan.access.kind === "general_access" ? plan.access.watch_summary : undefined,
      plan.access.kind === "general_access" ? plan.access.study_summary : undefined,
      plan.access.kind === "general_access" ? plan.access.personal_memory : undefined,
      plan.access.kind === "general_access" ? plan.access.side_chat : undefined) };
  const step = start_step(db, run, "model", now);
  const call = model_call_ref.parse(randomUUID());
  if (first_preferences) {
    const { preferences, applied_version } = first_preferences;
    if (preferences.language !== "auto" || preferences.timezone !== null) append_checkpoint(db, run, step, preferences, now);
    append_checkpoint(db, run, step, { version: 1, kind: "preference_adoption", applied_version }, now);
  }
  const replayed_model_call_refs = session_request?.watch_replay_refs;
  if (replayed_model_call_refs) {
    append_checkpoint(db, run, step, { version: 1, kind: "watch_request", model_call_ref: call, replayed_model_call_refs,
      request_digest: createHash("sha256").update(model.request_json).digest("hex") }, now);
  }
  db.prepare(`INSERT INTO model_calls
    (id,step_id,input_checkpoint_id,provider,model,request_json,status,schema_version,created_at)
    VALUES (?,?,?,?,?,?,'running',?,?)`).run(call, step, checkpoint, model.provider, model.model, model.request_json,
      replayed_model_call_refs ? 2 : 1, now);
  return { kind: "model", model_call_ref: call, input_checkpoint_ref: checkpoint, step_ref: step, input, model };
}

function record_model_reply(db: DatabaseSync, claim: RunClaim, call: ModelCallRef, result: ModelReply): ToolBatch | null {
  const now = verify_run_claim(db, claim);
  const row = get_latest_model(db, claim.run_ref);
  if (!row || row.model_call_ref !== call || (row.phase !== "running" && row.phase !== "response_lost")) throw new Error("Model request is not open");
  const parse = claim.scope.kind === "session" ? parse_session_reply : parse_general_reply;
  const parsed = row.provider === "anthropic" ? parse(result.response_json) : null;
  if (parsed && !isDeepStrictEqual(parsed.tools, result.tools)) throw new Error("Incomplete model tool batch");
  const valid_json = db.prepare("SELECT json_valid(?) AS valid");
  const tools = result.tools.map(tool => {
    if (!valid_json.get(tool.args_json)?.valid) throw new Error("Invalid tool arguments");
    const id = tool_call_ref.parse(randomUUID());
    return { ...tool, tool_call_ref: id, host_call_id: id };
  });
  const updated = db.prepare(`UPDATE model_calls SET status='succeeded', response_json=?, finished_at=max(?,created_at),
    latency_ms=max(0,?-created_at),input_tokens=?,output_tokens=?,cached_tokens=?,error_json=NULL
    WHERE id=? AND status IN ('running','response_lost')`).run(result.response_json, now, now,
      parsed?.usage.input_tokens ?? null, parsed?.usage.output_tokens ?? null, parsed?.usage.cache_read_input_tokens ?? null, call);
  const step = db.prepare(`UPDATE agent_steps SET tool_call_refs_json=?, status=?, finished_at=CASE WHEN ?=0
    THEN max(?,created_at) END WHERE id=? AND status='running'`).run(JSON.stringify(tools),
      tools.length ? "running" : "succeeded", tools.length, now, row.step_ref);
  if (updated.changes !== 1 || step.changes !== 1) throw new Error("Model reply lost its step");
  append_checkpoint(db, claim.run_ref, row.step_ref, {
    version: 1, kind: "model_result", last: "model_result", model_call_ref: call, tools,
  }, now);
  if (!tools.length) {
    append_run_event(db, claim, { kind: "step_finished", model_call_ref: call });
    return null;
  }
  return { ...get_binding(claim, row), kind: "tools",
    tools: tools.map(tool => ({ ...tool, status: "unregistered" })) };
}

const completion = binding.extend({ denied: z.boolean().optional() });

function record_step_completion(db: DatabaseSync, { claim, model_call_ref: call, denied }: z.infer<typeof completion>): "completed" | "unfinished" {
  const now = verify_run_claim(db, claim);
  const row = get_latest_model(db, claim.run_ref);
  if (!row || row.model_call_ref !== call || (row.phase !== "tools" && row.phase !== "completed")) throw new Error("Missing saved model reply");
  const batch = get_tool_batch(db, claim, row);
  const refused = row.provider === "anthropic" && (denied || (claim.scope.kind === "session"
    && is_session_batch_revoked(db, claim.run_ref, call)));
  if (!batch.tools.every(is_tool_finished)) {
    if (refused) fail_run(db, claim, "access_denied", row.step_ref);
    return "unfinished";
  }
  if (row.phase === "completed") return "completed";
  append_checkpoint(db, claim.run_ref, row.step_ref, {
    version: 1, kind: "tool_result", last: "tool_result", model_call_ref: call,
    completed_tool_result: batch.tools.map(({ tool_call_ref, tool_use_id, status }) => ({ tool_call_ref, tool_use_id, status })),
  }, now);
  const step = db.prepare(`UPDATE agent_steps SET status='succeeded', finished_at=max(?,created_at)
    WHERE id=? AND status='running'`).run(now, row.step_ref);
  if (step.changes !== 1) throw new Error("Tool batch lost its step");
  append_run_event(db, claim, { kind: "step_finished", model_call_ref: call });
  if (refused && claim.scope.kind === "session" && db.prepare(`SELECT 1 FROM inbox_events
    WHERE id=? AND run_id=? AND (semantic_status='pending' OR (kind='watch' AND json_extract(processing_json,'$.kind')='inapplicable'))`)
    .get(batch.input.active_input_ref, claim.run_ref)) {
    fail_run(db, claim, "access_denied");
    return "unfinished";
  }
  return "completed";
}

export function get_pending_model_call(db: DatabaseSync, claim: RunClaim, call: string) {
  verify_run_claim(db, claim);
  const row = get_latest_model(db, claim.run_ref);
  if (!row || row.model_call_ref !== call || row.provider !== "anthropic" ||
      row.phase !== "running") throw new Error("Unbound model request");
  const { input } = get_binding(claim, row);
  return { input, step_ref: row.step_ref, model: row.model, request_json: row.request_json };
}

export function get_pending_tool_batch(db: DatabaseSync, claim: RunClaim) {
  const row = get_latest_model(db, claim.run_ref);
  if (row?.provider !== "anthropic" || row.phase !== "tools") {
    throw new Error("Expected a pending tool batch");
  }
  if (claim.scope.kind === "session" && is_session_batch_revoked(db, claim.run_ref, row.model_call_ref)) {
    throw new Error("Revoked Session tool batch");
  }
  return get_tool_batch(db, claim, row);
}

export const step_operations = {
  record_model_failure: define_operation("write", binding.extend({ status: model_failure }),
    (db, { claim, model_call_ref: call, status }) => {
      const now = verify_run_claim(db, claim);
      const row = get_latest_model(db, claim.run_ref);
      if (row?.model_call_ref !== call || row.phase !== "running") throw new Error("Model request is not open");
      record_model_failure(db, claim, row, status, now);
      if (status === "not_dispatched") return true;
      fail_run(db, claim, status === "unavailable" || status === "response_lost" ? "model_unavailable" : "model_failure", row.step_ref);
      return false;
    }),
  prepare_run_step: define_operation("write", request, prepare_run_step),
  record_model_reply: define_operation("write", binding.extend({ reply: model_reply }),
    (db, args) => record_model_reply(db, args.claim, args.model_call_ref, args.reply)),
  record_step_completion: define_operation("write", completion, record_step_completion),
};

export async function advance_run(db: Database, claim: RunClaim, stepper: RunStepper): Promise<FinalizeOutcome> {
  const step = await db.execute("prepare_run_step", { claim, model: stepper.model, batch_size: stepper.batch_size });
  if (step.kind === "blocked") return "unfinished";
  if (step.kind === "reauthorize") return "continue";
  if (step.kind === "idle") return db.execute("finalize_run_if_idle", claim);
  let batch: ToolBatch | null;
  if (step.kind === "tools") batch = step;
  else {
    const result = step.kind === "model" ? await stepper.request_model(claim, step) : await stepper.resume_model(claim, step);
    if (!result) return "unfinished";
    batch = await db.execute("record_model_reply", { claim, model_call_ref: step.model_call_ref, reply: result });
  }
  if (batch) {
    const outcome = batch.tools.every(is_tool_finished) ? undefined : await stepper.resume_tools(claim, batch);
    if (outcome === "renew") return "continue";
    const saved = await db.execute("record_step_completion", { claim, model_call_ref: batch.model_call_ref, denied: outcome === "denied" });
    if (saved === "unfinished") return saved;
  }
  return db.execute("finalize_run_if_idle", claim);
}
