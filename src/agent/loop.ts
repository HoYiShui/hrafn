import { setTimeout as wait } from "node:timers/promises";
import { read_fill_replay_request } from "../context/fill-replay.js";
import { get_answer_prefix, get_model_feedback, length_reminder, can_continue_output, can_recover_queued_input, get_fraser_credit, get_turn_budget, is_action_promise, reminders } from "./turn.js";
import { is_session_steered, is_tool_skipped, record_skipped_tools_if_steered } from "../runtime/session-steering.js";
import { has_pending_model_retry } from "../bootstrap/model-retry.js";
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
const tool_status = z.enum(["unregistered", "skipped", "running", "response_lost", "succeeded", "failed"]);
const mapping = tool.extend({ tool_call_ref, host_call_id: identifier });
export const model_reply = z.strictObject({ response_json: z.string(), tools: z.array(tool) })
  .refine(({ tools }) => new Set(tools.map(call => call.tool_use_id)).size === tools.length);
const model_plan = z.union([model.refine(value => value.provider !== "anthropic"),
  z.strictObject({ provider: z.literal("anthropic"), model: identifier, access: z.union([general_access, session_access]),
    max_tokens: z.int().positive().optional() })]);
const preparation = z.object({ input: z.string(), prior: z.string().nullable(), instruction: identifier.optional() });
const request = z.strictObject({ claim: run_claim, model: model_plan, batch_size: z.int().positive().max(128).optional(),
  prepared: preparation.optional(), driver: z.boolean().optional() });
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
  return status === "succeeded" || status === "failed" || status === "skipped";
}
export type RunStep = ModelStep | ToolBatch | { kind: "idle" } | { kind: "blocked" } | { kind: "reauthorize" };
const feedback = z.object({ kind: z.enum(["text", "truncated_tool_input", "invalid_tool_input", "missing_results"]),
  request_json: z.string(), response_json: z.string() });
type ModelOutcome = ModelReply | null | { kind: "retry"; retry_at_ms: number } | { kind: "stopped" }
  | { kind: "feedback"; output: z.infer<typeof feedback> };
type Awaitable<T> = T | Promise<T>;
export type PrepareStep = (claim: RunClaim, input: RunInput) => Awaitable<string | undefined>;
export type DeferToolCalls = (claim: RunClaim, batch: ToolBatch) => Awaitable<boolean>;
export type StopWhen = (claim: RunClaim, step: ModelStep | ToolBatch) => Awaitable<boolean>;
export type OnStepFinish = (claim: RunClaim, step: ModelStep | ToolBatch) => void;
export type OnRetry = (claim: RunClaim, step: ModelStep, retry_at_ms: number) => void;
export type OnError = (claim: RunClaim, error: unknown) => void;
export type OnFinish = (claim: RunClaim, outcome: "succeeded" | "failed" | "cancelled") => void;
export type RunStepper = {
  prepare_step?: PrepareStep;
  reauthorize?: (claim: RunClaim) => Promise<RunStepper>;
  defer_tool_calls?: DeferToolCalls;
  stop_when?: StopWhen;
  on_step_finish?: OnStepFinish;
  on_retry?: OnRetry;
  on_error?: OnError;
  on_finish?: OnFinish;
  wait_for_retry?: (retry_at_ms: number) => Promise<void>;
  renew_before_dispatch?: (claim: RunClaim, phase: "model" | "tools") => Promise<RunClaim>;
  model: z.infer<typeof model_plan>;
  batch_size?: number;
  request_model(claim: RunClaim, step: ModelStep): Promise<ModelOutcome>;
  resume_model(claim: RunClaim, step: ModelStep): Promise<ModelOutcome>;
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
  if (row.provider === "anthropic" && state.tools.length) {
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
    return { ...call, status: tool_status.parse(record?.status ?? (is_tool_skipped(db, row.step_ref, call.tool_call_ref) ? "skipped" : "unregistered")) };
  });
  return { ...bound, kind: "tools", tools };
}

function fail_run(db: DatabaseSync, claim: RunClaim, reason: "step_limit" | "model_failure" | "model_unavailable" | "access_denied",
  step?: StepRef, exhausted_input?: string) {
  const now = verify_run_claim(db, claim);
  // A revoked input can also be present in the saved conversation of another sender.
  const prior = reason !== "access_denied" && claim.scope.kind === "session" && get_latest_model(db, claim.run_ref);
  // Steering can retire the last model's input before the next budget check.
  const active = prior && (reason === "step_limit" ? exhausted_input : get_binding(claim, prior).input.active_input_ref);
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

function prepare_run_step(db: DatabaseSync, { claim, model: plan, batch_size = 32, prepared, driver }: z.infer<typeof request>): RunStep {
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
      if (phase === "running" && is_session_steered(db, active)) {
        close_steered_model(db, claim, prior, now);
        return { kind: "reauthorize" };
      }
      if (!denied && phase === "running" && has_pending_model_retry(db, run, step_ref)) {
        return { ...bound, kind: "resume_model", model: { provider, model, request_json } };
      }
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
  if (driver && prior?.provider === "anthropic" && !db.prepare("SELECT 1 FROM inbox_events WHERE run_id=? AND semantic_status='pending'").get(run)) {
    return { kind: "idle" };
  }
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
  if (prepared && (prepared.input !== JSON.stringify(input) || prepared.prior !== (prior?.model_call_ref ?? null))) {
    return { kind: "reauthorize" };
  }
  let reminder: string | undefined;
  if (plan.provider === "anthropic" && prior && input.active_input_ref) {
    const budget = get_turn_budget(db, run);
    if (budget.full) {
      const input_ref = input.active_input_ref;
      const credit = get_fraser_credit(db, run, input_ref);
      if (credit) {
        append_checkpoint(db, run, prior.step_ref, { version: 1, kind: "fraser_step", input_ref, ...credit }, now);
      } else if (budget.can_continue) {
        const reason = "tool_calls";
        append_checkpoint(db, run, prior.step_ref, { version: 1, kind: "auto_continue", input_ref,
          model_call_ref: prior.model_call_ref, reason }, now);
        if (previous === input_ref) reminder = reminders[reason];
      } else if (previous !== input_ref && can_recover_queued_input(db, run, input_ref, budget.recovery)) {
        append_checkpoint(db, run, prior.step_ref, { version: 1, kind: "turn_recovered", input_ref, previous }, now);
      } else {
        fail_run(db, claim, "step_limit", undefined, active?.run_id === run ? input_ref : undefined);
        return { kind: "blocked" };
      }
    }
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
  // Study and side chat build a fresh, tool-free snapshot outside normal tool replay.
  // Carry the generated suffix only when the authorized input still matches.
  if (!("request_json" in plan) && prior?.tool_call_refs_json === "[]" && previous === input.active_input_ref) {
    const feedback = get_model_feedback(db, prior.step_ref);
    if (feedback) {
      const current = JSON.parse(model.request_json);
      const saved = JSON.parse(prior.request_json);
      if (!current.tools.length && !saved.tools.length && current.messages.length === 1
          && isDeepStrictEqual(current.messages[0], saved.messages[0])) {
        current.messages.push(...saved.messages.slice(1), ...feedback);
        model.request_json = JSON.stringify(current);
      }
    }
  }
  if (reminder || prepared?.instruction) {
    const payload = JSON.parse(model.request_json);
    if (prepared?.instruction) payload.system = [payload.system, prepared.instruction].filter(Boolean).join("\n");
    if (reminder) payload.messages.push({ role: "user", content: reminder });
    model.request_json = JSON.stringify(payload);
  }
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

function close_steered_model(db: DatabaseSync, claim: RunClaim, row: ModelRow, now: number) {
  record_model_failure(db, claim, row, "failed", now);
  db.prepare("UPDATE agent_steps SET status='failed',finished_at=max(?,created_at) WHERE id=? AND status='running'")
    .run(now, row.step_ref);
}

function record_model_feedback(db: DatabaseSync, claim: RunClaim, row: ModelRow, now: number,
  output: z.infer<typeof feedback> | { kind: "promise"; response_json: string }) {
  const { step_ref: step, model_call_ref } = row;
  const { run_ref: run } = claim;
  const input_ref = get_binding(claim, row).input.active_input_ref;
  if (is_session_steered(db, input_ref)) {
    close_steered_model(db, claim, row, now);
    return true;
  }
  const reason = output.kind === "text" ? "length" : output.kind;
  // Fill replay has an exact one-message evidence contract and cannot accept a continuation.
  if (!can_continue_output(db, run, reason) || (reason === "length" && claim.scope.kind === "session"
      && read_fill_replay_request(row.request_json))) {
    if (reason === "promise") return false;
    record_model_failure(db, claim, row, reason === "invalid_tool_input" ? "failed" : "max_tokens", now);
    db.prepare("UPDATE model_calls SET response_json=? WHERE id=?").run(output.response_json, model_call_ref);
    fail_run(db, claim, "model_failure", step);
    return false;
  }
  const raw = JSON.parse(output.response_json);
  const messages = output.kind === "promise"
    ? [{ role: "assistant", content: raw.content }, { role: "user", content: reminders.promise }]
    : JSON.parse(output.request_json).messages.slice(-2);
  if (reason === "length") messages[1].content = length_reminder;
  if (reason === "missing_results") messages[1].content += " " + reminders.missing_results;
  // Never make rejected or partial calls dispatchable. The original response is
  // preserved independently of its safe, non-executable model feedback.
  if (messages[0]?.role !== "assistant" || messages[1]?.role !== "user" || typeof messages[1].content !== "string"
      || !Array.isArray(messages[0].content) || messages[0].content.some((block: { type: string }) => block.type === "tool_use")) {
    throw new Error("Invalid model feedback");
  }
  db.prepare(`UPDATE model_calls SET status='succeeded',response_json=?,finished_at=max(created_at,?),latency_ms=max(0,?-created_at),
    input_tokens=?,output_tokens=?,cached_tokens=?,error_json=NULL WHERE id=?`)
    .run(output.response_json, now, now, raw.usage.input_tokens, raw.usage.output_tokens, raw.usage.cache_read_input_tokens ?? null, model_call_ref);
  db.prepare("UPDATE agent_steps SET status='succeeded',finished_at=max(created_at,?) WHERE id=?").run(now, step);
  append_checkpoint(db, run, step, { version: 1, kind: "model_result", last: "model_result", model_call_ref, tools: [] }, now);
  append_checkpoint(db, run, step, { version: 1, kind: "model_feedback", model_call_ref, input_ref, reason,
    instruction: messages[1].content }, now);
  if (reason !== "invalid_tool_input" || get_turn_budget(db, run).full) {
    append_checkpoint(db, run, step, { version: 1, kind: "auto_continue", model_call_ref, input_ref, reason }, now);
  }
  append_run_event(db, claim, { kind: "step_finished", model_call_ref });
  return true;
}

function record_model_reply(db: DatabaseSync, claim: RunClaim, call: ModelCallRef, result: ModelReply): ToolBatch | null {
  const now = verify_run_claim(db, claim);
  const row = get_latest_model(db, claim.run_ref);
  if (!row || row.model_call_ref !== call || (row.phase !== "running" && row.phase !== "response_lost")) throw new Error("Model request is not open");
  const parse = claim.scope.kind === "session" ? parse_session_reply : parse_general_reply;
  let parsed = row.provider === "anthropic" ? parse(result.response_json) : null;
  if (parsed && !isDeepStrictEqual(parsed.tools, result.tools)) throw new Error("Incomplete model tool batch");
  if (parsed && !parsed.content.some(block => block.type === "tool_use")) {
    const text = parsed.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    const prefix = get_answer_prefix(row.request_json);
    if (prefix && !text.startsWith(prefix)) {
      const raw = JSON.parse(result.response_json);
      const first = raw.content.find((block: { type: string }) => block.type === "text");
      first.text = prefix + first.text;
      const response_json = JSON.stringify(raw);
      parsed = parse(response_json);
      result = { response_json, tools: parsed.tools };
    } else if (!prefix && JSON.parse(result.response_json).stop_reason === "end_turn" && is_action_promise(text)
      && JSON.parse(row.request_json).tools.length && record_model_feedback(db, claim, row, now,
        { kind: "promise", response_json: result.response_json })) return null;
  }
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
  if (claim.scope.kind === "session" && tools.length && record_skipped_tools_if_steered(db, claim.run_ref, row.step_ref, call, now)) {
    return { ...get_binding(claim, row), kind: "tools", tools: tools.map(tool => ({ ...tool, status: "skipped" })) };
  }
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
  const refused = row.provider === "anthropic" && !is_session_steered(db, batch.input.active_input_ref) && (denied || (claim.scope.kind === "session"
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

// A length continuation crosses a step boundary. The original owner may renew
// its lease there. Keep the original expiry as an upper bound for the handoff.
export function get_preview_model_call(db: DatabaseSync, claim: RunClaim, call: string, continuation?: string) {
  if (continuation) {
    const lease = db.prepare(`SELECT lease_expires_at FROM agent_runs WHERE id=? AND lease_owner=?
      AND claim_generation=? AND lease_expires_at>=?`).get(claim.run_ref, claim.lease_owner,
      claim.claim_generation, claim.lease_expires_at_ms);
    if (!lease || claim.lease_expires_at_ms <= Date.now()) return null;
    claim = run_claim.parse({ ...claim, lease_expires_at_ms: lease.lease_expires_at });
  }
  verify_run_claim(db, claim);
  const row = get_latest_model(db, claim.run_ref);
  if (!row || row.provider !== "anthropic") return null;
  if (continuation && (row.phase === "completed" || row.model_call_ref !== call)) {
    const input = get_binding(claim, row).input;
    const prior = db.prepare(`SELECT c.state_json->>'$.model_call_ref' id FROM checkpoints c
      WHERE c.run_id=? AND c.state_json->>'$.kind'='auto_continue' AND c.state_json->>'$.reason'='length'
        AND c.state_json->>'$.input_ref'=? ORDER BY c.sequence DESC LIMIT 1`).get(claim.run_ref, input.active_input_ref);
    if (prior?.id !== call) return null;
    if (row.model_call_ref === call) return { input, request_json: row.request_json, model_call_ref: call };
    // Between preparation and dispatch only the accepted prefix of the next request is eligible.
    if (row.phase !== "running" || has_model_stream_dispatch(db, claim.run_ref, row.step_ref)
      || get_answer_prefix(row.request_json) !== continuation) return null;
    return { input, request_json: row.request_json, model_call_ref: row.model_call_ref };
  }
  if (row.model_call_ref !== call) return null;
  if (row.phase === "tools") {
    const { tools } = get_pending_tool_batch(db, claim);
    const finish = tools[0];
    if (tools.length !== 1 || finish?.tool_use_id !== "final_reply" ||
        finish.tool_name !== (claim.scope.kind === "session" ? "record_input_processing" : "record_general_input_processing") ||
        (finish.status !== "unregistered" && finish.status !== "running")) return null;
  } else if (row.phase !== "running") return null;
  return { input: get_binding(claim, row).input, request_json: row.request_json, model_call_ref: call };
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
  // Release the preview before awaiting preparation. Rebuild in the writer
  // with fresh authorization and the same active and visible inputs.
  preview_run_input: define_operation("write", request, (db, args) => {
    const prior = get_latest_model(db, args.claim.run_ref)?.model_call_ref ?? null;
    db.exec("SAVEPOINT preview_input");
    try {
      const step = prepare_run_step(db, args);
      return step.kind === "model" ? { input: step.input, prior } : null;
    } finally {
      db.exec("ROLLBACK TO preview_input; RELEASE preview_input");
    }
  }),
  get_run_terminal_status: define_operation("read", run_claim, (db, claim) => {
    const status = db.prepare(`SELECT status FROM agent_runs WHERE id=? AND scope_id=? AND claim_generation=?`)
      .get(claim.run_ref, claim.scope.scope_ref, claim.claim_generation)?.status;
    return status === "succeeded" || status === "failed" || status === "cancelled" ? status : null;
  }),
  read_tool_batch: define_operation("read", binding, (db, { claim, model_call_ref }) => {
    verify_run_claim(db, claim);
    const row = get_latest_model(db, claim.run_ref);
    if (row?.phase !== "tools" || row.model_call_ref !== model_call_ref) throw new Error("Tool step changed");
    return get_tool_batch(db, claim, row);
  }),
  record_model_feedback: define_operation("write", binding.extend({ output: feedback.optional() }),
    (db, { claim, model_call_ref: call, output }) => {
      const now = verify_run_claim(db, claim);
      const row = get_latest_model(db, claim.run_ref);
      if (row?.model_call_ref !== call || row.phase !== "running") throw new Error("Model request is not open");
      if (output) return record_model_feedback(db, claim, row, now, output);
      if (!is_session_steered(db, get_binding(claim, row).input.active_input_ref)) return false;
      close_steered_model(db, claim, row, now);
      return true;
    }),
  record_model_failure: define_operation("write", binding.extend({ status: model_failure }),
    (db, { claim, model_call_ref: call, status }) => {
      const now = verify_run_claim(db, claim);
      const row = get_latest_model(db, claim.run_ref);
      if (row?.model_call_ref !== call || row.phase !== "running") throw new Error("Model request is not open");
      if (is_session_steered(db, get_binding(claim, row).input.active_input_ref)) {
        close_steered_model(db, claim, row, now);
        return true;
      }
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
  try {
    const outcome = await run_one_step(db, claim, stepper);
    if (stepper.on_finish && outcome !== "continue") {
      // A pause, deferred batch or lost claim is not a terminal Run.
      const status = outcome === "succeeded" ? outcome : await db.execute("get_run_terminal_status", claim);
      if (status) stepper.on_finish(claim, status);
    }
    return outcome;
  } catch (error) {
    stepper.on_error?.(claim, error);
    throw error;
  }
}

async function run_one_step(db: Database, claim: RunClaim, stepper: RunStepper): Promise<FinalizeOutcome> {
  let prepared: z.infer<typeof preparation> | undefined;
  if (stepper.prepare_step) {
    const preview = await db.execute("preview_run_input", { claim, model: stepper.model, driver: true, batch_size: stepper.batch_size });
    if (preview) {
      const input = JSON.stringify(preview.input);
      const instruction = await stepper.prepare_step(structuredClone(claim), preview.input);
      if (stepper.model.provider === "anthropic") {
        if (!stepper.reauthorize) throw new Error("Fresh model access required after preparation");
        const fresh = await stepper.reauthorize(claim);
        stepper = { ...stepper, ...fresh };
      }
      prepared = { input, prior: preview.prior, instruction };
    }
  }
  const step = await db.execute("prepare_run_step", { claim, model: stepper.model, driver: true, batch_size: stepper.batch_size, prepared });
  if (step.kind === "blocked") return "unfinished";
  if (step.kind === "reauthorize") return "continue";
  if (step.kind === "idle") return db.execute("finalize_run_if_idle", claim);
  let batch: ToolBatch | null;
  if (step.kind === "tools") batch = step;
  else {
    if (stepper.renew_before_dispatch) claim = await stepper.renew_before_dispatch(claim, "model");
    const result = step.kind === "model" ? await stepper.request_model(claim, step) : await stepper.resume_model(claim, step);
    if (!result) return "unfinished";
    if ("kind" in result) {
      if (result.kind === "retry") {
        // Re-enter through authorization and lease renewal. Check Stop/Steering
        // while waiting, even when Retry-After outlives the current lease.
        stepper.on_retry?.(claim, step, result.retry_at_ms);
        if (stepper.wait_for_retry) await stepper.wait_for_retry(result.retry_at_ms);
        else await wait(Math.min(500, Math.max(0, result.retry_at_ms - Date.now())));
        return "continue";
      }
      const saved = await db.execute("record_model_feedback", { claim, model_call_ref: step.model_call_ref,
        ...(result.kind === "feedback" && { output: result.output }) });
      if (!saved) return "unfinished";
      stepper.on_step_finish?.(claim, step);
      return await stepper.stop_when?.(claim, step) ? "unfinished" : "continue";
    }
    batch = await db.execute("record_model_reply", { claim, model_call_ref: step.model_call_ref, reply: result });
  }
  if (batch) {
    if (!batch.tools.every(is_tool_finished) && stepper.defer_tool_calls) {
      if (await stepper.defer_tool_calls(structuredClone(claim), structuredClone(batch))) return "continue";
      batch = await db.execute("read_tool_batch", { claim, model_call_ref: batch.model_call_ref });
    }
    const complete = batch.tools.every(is_tool_finished);
    if (!complete && stepper.renew_before_dispatch) claim = await stepper.renew_before_dispatch(claim, "tools");
    const outcome = complete ? undefined : await stepper.resume_tools(claim, batch);
    if (outcome === "renew") return "continue";
    const saved = await db.execute("record_step_completion", { claim, model_call_ref: batch.model_call_ref, denied: outcome === "denied" });
    if (saved === "unfinished") return saved;
  }
  stepper.on_step_finish?.(claim, step);
  if (stepper.stop_when && await stepper.stop_when(claim, step)) return "unfinished";
  return db.execute("finalize_run_if_idle", claim);
}
