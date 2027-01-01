import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { parse_claim_generation, parse_timestamp_ms } from "../contracts/parsers.js";
import type {
  CheckpointRef, ClaimGeneration, ConversationScopeRef, ModelCallRef, RunRef, SessionRef, TimestampMs,
} from "../contracts/protocols.js";
import { run_model_binding } from "../contracts/model-config.js";
import { define_operation } from "../store/db-operation.js";
import { bind_run_model, get_effective_model_config } from "../store/model-config.js";
import { bind_model_parameters, get_effective_session_model } from "../store/session-model-config.js";
import { failed_session_input, unresolved_session_text } from "./session-queue.js";

const identifier = z.string().min(1).refine(value => value.isWellFormed() && !value.includes("\0"));
const scope_ref = z.custom<ConversationScopeRef>(value => identifier.safeParse(value).success);
const session_ref = z.custom<SessionRef>(value => identifier.safeParse(value).success);
const scope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("general"), scope_ref }),
  z.strictObject({ kind: z.literal("session"), scope_ref, session_ref }),
]);
const lease = z.strictObject({ lease_owner: identifier, lease_ms: z.int().positive() });
export const run_claim = z.strictObject({
  run_ref: z.custom<RunRef>(value => identifier.safeParse(value).success),
  scope,
  lease_owner: identifier,
  claim_generation: z.custom<ClaimGeneration>(value => parse_claim_generation(value).kind === "ok"),
  lease_expires_at_ms: z.custom<TimestampMs>(value => parse_timestamp_ms(value).kind === "ok"),
  bound_inputs_only: z.literal(true).optional(),
});
export type RunClaim = Readonly<z.infer<typeof run_claim>>;
export type RunWorker = Readonly<z.infer<typeof lease>>;
export type FinalizeOutcome = "continue" | "unfinished" | "succeeded";

function get_run_scope(db: DatabaseSync, id: string) {
  const row = db.prepare("SELECT kind, id AS scope_ref, session_id AS session_ref FROM conversation_scopes WHERE id=?").get(id);
  return scope.parse(row?.kind === "general" ? { kind: row.kind, scope_ref: row.scope_ref } : row);
}

export function verify_run_claim(db: DatabaseSync, claim: RunClaim): number {
  const now = Date.now();
  const valid = db.prepare(`SELECT 1 FROM agent_runs r JOIN conversation_scopes c ON c.id=r.scope_id
    JOIN jobs j ON j.run_id=r.id AND j.research=r.research AND j.kind='session_driver' AND j.status='running'
    WHERE r.id=? AND r.status='running' AND r.scope_id=? AND c.kind=? AND c.session_id IS ?
      AND r.lease_owner=? AND r.claim_generation=? AND r.lease_expires_at=? AND r.lease_expires_at>?`)
    .get(claim.run_ref, claim.scope.scope_ref, claim.scope.kind,
      claim.scope.kind === "session" ? claim.scope.session_ref : null,
      claim.lease_owner, claim.claim_generation, claim.lease_expires_at_ms, now);
  if (!valid) throw new Error("Invalid or expired Run claim");
  if (db.prepare(`SELECT 1 FROM checkpoints WHERE run_id=? AND
    (schema_version<>1 OR json_extract(state_json,'$.version') IS NOT 1) LIMIT 1`).get(claim.run_ref)) {
    throw new Error("Unsupported checkpoint version");
  }
  return now;
}

type RunEvent = { kind: "run_started" | "run_finished" }
  | { kind: "input_incorporated"; input_checkpoint_ref: CheckpointRef }
  | { kind: "step_finished"; model_call_ref: ModelCallRef };

export function append_run_event(db: DatabaseSync, claim: RunClaim, { kind, ...payload }: RunEvent): void {
  const now = verify_run_claim(db, claim);
  db.prepare(`INSERT INTO run_events (id,run_id,sequence,kind,payload_json,schema_version,created_at)
    VALUES (?,?,(SELECT coalesce(max(sequence),0)+1 FROM run_events WHERE run_id=?),?,?,1,?)`)
    .run(randomUUID(), claim.run_ref, claim.run_ref, kind, JSON.stringify(payload), now);
}

function has_pending_input(db: DatabaseSync, id: string, run: string | null, bound_inputs_only = false, research = 0): boolean {
  return !!db.prepare(`SELECT 1 FROM inbox_events WHERE scope_id=? AND semantic_status='pending'
    AND (run_id=? OR (?=0 AND run_id IS NULL AND EXISTS (SELECT 1 FROM study_analyses WHERE event_ref=inbox_events.id)
      = coalesce((SELECT research FROM agent_runs WHERE id=?),?))) LIMIT 1`).get(id, run, Number(bound_inputs_only), run, research);
}

const awaits_input_recovery = `EXISTS (SELECT 1 FROM inbox_events e WHERE e.scope_id=r.scope_id AND e.run_id=r.id
  AND e.semantic_status='pending' AND ${failed_session_input})`;

function claim_scope_work(db: DatabaseSync, request: RunWorker & { scope_ref: string; research?: boolean | undefined }): RunClaim | null {
  const { scope_ref: id, lease_owner, lease_ms } = request;
  const now = Date.now();
  const research = Number(!!request.research);
  const current = db.prepare(`SELECT id,lease_expires_at,started_at,(status='queued' AND ${awaits_input_recovery}) paused
    FROM agent_runs r WHERE scope_id=? AND research=? AND status IN ('queued','running')`).get(id, research);
  if (current && (current.paused === 1 || Number(current.lease_expires_at) > now)) return null;
  db.prepare(`UPDATE jobs SET status=CASE WHEN r.status='succeeded' THEN 'succeeded' ELSE 'cancelled' END,
      finished_at=max(?,jobs.created_at,r.finished_at) FROM agent_runs r
    WHERE jobs.scope_id=? AND jobs.kind='session_driver' AND jobs.status IN ('queued','running')
      AND jobs.run_id=r.id AND r.status IN ('succeeded','failed','cancelled')`).run(now, id);
  if (!current && !has_pending_input(db, id, null, false, research)) {
    db.prepare(`UPDATE jobs SET status='succeeded', finished_at=max(?,created_at)
      WHERE scope_id=? AND research=? AND kind='session_driver' AND status='queued' AND available_at<=?`).run(now, id, research, now);
    return null;
  }

  const run = current?.id ?? randomUUID();
  const expires = z.int().parse(now + lease_ms);
  const row = current
    ? db.prepare(`UPDATE agent_runs SET status='running', started_at=coalesce(started_at,?),
        lease_owner=?, lease_expires_at=?, claim_generation=claim_generation+1
        WHERE id=? AND (status='queued' OR (status='running' AND lease_expires_at<=?))
        RETURNING claim_generation`).get(now, lease_owner, expires, run, now)
    : db.prepare(`INSERT INTO agent_runs
        (id,scope_id,status,claim_generation,lease_owner,lease_expires_at,created_at,started_at,research)
        VALUES (?,?,'running',1,?,?,?,?,?) RETURNING claim_generation`).get(run, id, lease_owner, expires, now, now, research);
  const claim = run_claim.parse({ run_ref: run, scope: get_run_scope(db, id), lease_owner,
    lease_expires_at_ms: expires, claim_generation: row?.claim_generation });
  const driver = randomUUID();
  const result = db.prepare(`INSERT INTO jobs (id,kind,scope_id,run_id,dedupe_key,payload_json,schema_version,
      status,available_at,max_attempts,created_at,research) VALUES (?,'session_driver',?,?,?,'{}',1,'running',?,1,?,?)
    ON CONFLICT(scope_id,research) WHERE kind='session_driver' AND status IN ('queued','running')
    DO UPDATE SET status='running', run_id=excluded.run_id WHERE jobs.run_id IS NULL OR jobs.run_id=excluded.run_id`)
    .run(driver, id, run, `session_driver:${driver}`, now, now, research);
  if (result.changes !== 1) throw new Error("Conflicting session driver");
  if (!current || current.started_at === null) append_run_event(db, claim, { kind: "run_started" });
  return claim;
}

export function has_approval_barrier(db: DatabaseSync, claim: RunClaim, call: ModelCallRef): boolean {
  verify_run_claim(db, claim);
  if (claim.scope.kind !== "session") return true;
  return !db.prepare(`SELECT 1 FROM model_calls m JOIN agent_steps s ON s.id=m.step_id
    JOIN checkpoints c ON c.id=m.input_checkpoint_id
    JOIN inbox_events active ON active.id=json_extract(c.state_json,'$.active_input_ref') AND active.run_id=s.run_id
    WHERE m.id=? AND s.run_id=? AND m.status='succeeded' AND s.status='running'
      AND active.kind IN ('user_message','user_callback') AND active.semantic_status='pending'
      AND active.principal_json IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM inbox_events e WHERE e.scope_id=active.scope_id AND e.kind='user_message'
        AND NOT EXISTS (SELECT 1 FROM study_analyses a WHERE a.event_ref=e.id)
        AND ${unresolved_session_text} AND (e.seq<active.seq OR NOT EXISTS (
          SELECT 1 FROM json_each(c.state_json,'$.visible_input_refs') v WHERE v.value=e.id)))`)
    .get(call, claim.run_ref);
}

export const tool_call_statuses_sql = `SELECT t.id,t.step_id,t.model_call_id,t.input_id,t.host_call_id,t.tool_name,
    CASE WHEN t.status IN ('running','response_lost') THEN t.status ELSE coalesce(c.status,t.status) END AS status
  FROM tool_calls t LEFT JOIN tool_calls c ON c.id=t.canonical_call_id`;

export function has_unfinished_steps(db: DatabaseSync, run: RunRef): boolean {
  return !!db.prepare(`SELECT 1 FROM agent_steps s LEFT JOIN model_calls m ON m.step_id=s.id
    WHERE s.run_id=? AND NOT (s.status='failed' AND m.status IS 'failed' AND EXISTS (
      SELECT 1 FROM checkpoints f JOIN inbox_events e ON e.id=json_extract(f.state_json,'$.input_ref')
      JOIN checkpoints c ON c.id=m.input_checkpoint_id AND e.id=json_extract(c.state_json,'$.active_input_ref')
      WHERE f.run_id=s.run_id AND f.step_id=s.id AND json_extract(f.state_json,'$.kind')='session_input_failed'
        AND json_extract(f.state_json,'$.model_call_ref')=m.id AND e.run_id=s.run_id AND e.semantic_status='processed'))
    AND NOT (s.status='failed' AND EXISTS (SELECT 1 FROM checkpoints c JOIN inbox_events e
      ON e.id=c.state_json->>'$.active_input_ref' AND e.run_id=s.run_id
      WHERE c.id=m.input_checkpoint_id AND e.semantic_status='processed'
        AND e.processing_json->>'$.model_call_ref'=m.id AND (e.processing_json->>'$.kind'='generation_stopped'
          OR (e.processing_json->>'$.kind'='steered' AND m.status='failed' AND json_array_length(s.tool_call_refs_json)=0))))
    AND (s.status<>'succeeded' OR m.status<>'succeeded'
    OR (s.kind='model' AND (m.id IS NULL OR NOT EXISTS (
      SELECT 1 FROM checkpoints c WHERE c.run_id=s.run_id AND c.step_id=s.id AND c.schema_version=1
        AND json_extract(c.state_json,'$.model_call_ref')=m.id AND json_extract(c.state_json,'$.kind')=
          CASE WHEN json_array_length(s.tool_call_refs_json)>0 THEN 'tool_result' ELSE 'model_result' END)))
    OR EXISTS (SELECT 1 FROM (${tool_call_statuses_sql}) t WHERE t.step_id=s.id AND t.status NOT IN ('succeeded','failed'))
    OR EXISTS (SELECT 1 FROM json_each(s.tool_call_refs_json) ref WHERE ref.type<>'object' OR NOT EXISTS (
      SELECT 1 FROM tool_calls t WHERE t.step_id=s.id AND t.model_call_id=m.id
        AND t.id=json_extract(ref.value,'$.tool_call_ref')) AND NOT EXISTS (
      SELECT 1 FROM checkpoints skip JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=s.run_id
      JOIN inbox_events e ON e.id=c.state_json->>'$.active_input_ref' AND e.run_id=s.run_id
      WHERE skip.run_id=s.run_id AND skip.step_id=s.id AND skip.schema_version=1
        AND e.semantic_status='processed' AND e.processing_json->>'$.kind'='steered'
        AND e.processing_json->>'$.model_call_ref'=m.id AND skip.state_json->>'$.event_ref'=e.id
        AND skip.state_json->>'$.kind'='tool_skipped' AND skip.state_json->>'$.status'='skipped'
        AND skip.state_json->>'$.model_call_ref'=m.id AND skip.state_json->>'$.tool_call_ref'=ref.value->>'$.tool_call_ref'
        AND skip.state_json->>'$.tool_use_id'=ref.value->>'$.tool_use_id' AND skip.state_json->>'$.tool_name'=ref.value->>'$.tool_name'
    ))) LIMIT 1`).get(run);
}

function finalize_run_if_idle(db: DatabaseSync, claim: RunClaim): FinalizeOutcome {
  const now = verify_run_claim(db, claim);
  if (has_unfinished_steps(db, claim.run_ref)) return "unfinished";
  // Once a model has run, an independent, as yet unbound task belongs to a fresh Run.
  const bound_only = claim.bound_inputs_only || !!db.prepare(`SELECT 1 FROM agent_steps s JOIN model_calls m ON m.step_id=s.id
    WHERE s.run_id=? AND m.provider='anthropic' LIMIT 1`).get(claim.run_ref);
  if (has_pending_input(db, claim.scope.scope_ref, claim.run_ref, bound_only)) return "continue";
  append_run_event(db, claim, { kind: "run_finished" });
  const run = db.prepare(`UPDATE agent_runs SET status='succeeded', finished_at=max(?,created_at,started_at),
    lease_owner=NULL, lease_expires_at=NULL WHERE id=? AND status='running'`).run(now, claim.run_ref);
  const driver = db.prepare(`UPDATE jobs SET status='succeeded', finished_at=max(?,created_at)
    WHERE kind='session_driver' AND run_id=? AND status='running'`).run(now, claim.run_ref);
  if (run.changes !== 1 || driver.changes !== 1) throw new Error("Run and driver must finish together");
  return "succeeded";
}

export const run_operations = {
  scan_ready_scopes: define_operation("read", z.literal("research").optional(), (db, lane) => {
    const now = Date.now();
    return db.prepare(`WITH work(scope_id,research) AS (
      SELECT scope_id,research FROM agent_runs WHERE status='queued' OR (status='running' AND lease_expires_at<=?)
      UNION SELECT scope_id,research FROM jobs WHERE kind='session_driver' AND status='queued' AND available_at<=?
      UNION SELECT j.scope_id,j.research FROM jobs j JOIN agent_runs r ON r.id=j.run_id
        WHERE j.kind='session_driver' AND j.status IN ('queued','running') AND r.status IN ('succeeded','failed','cancelled')
      UNION SELECT scope_id,EXISTS (SELECT 1 FROM study_analyses WHERE event_ref=inbox_events.id) FROM inbox_events WHERE semantic_status='pending' AND run_id IS NULL
    ) SELECT scope_id FROM work WHERE research=? AND NOT EXISTS (SELECT 1 FROM agent_runs r
      WHERE r.scope_id=work.scope_id AND r.research=work.research
      AND ((r.status='running' AND r.lease_expires_at>?) OR (r.status='queued' AND ${awaits_input_recovery})))
      ORDER BY scope_id`).all(now, now, Number(lane === "research"), now)
      .map(row => scope_ref.parse(row.scope_id));
  }),
  claim_scope_work: define_operation("write", lease.extend({ scope_ref: identifier }), claim_scope_work),
  claim_model_scope_work: define_operation("write", lease.extend({ scope_ref: identifier, research: z.boolean().optional(),
    replay_lease_ms: lease.shape.lease_ms.optional() }),
    (db, request) => {
      const config = get_effective_model_config(db);
      const scope = db.prepare("SELECT session_id FROM conversation_scopes WHERE id=?").get(request.scope_ref);
      const preference_scope = typeof scope?.session_id === "string"
        ? { kind: "session" as const, session_ref: scope.session_id } : { kind: "global" as const };
      const session = preference_scope.kind === "session" && config.kind !== "disabled"
        ? get_effective_session_model(db, preference_scope) : null;
      const existing = db.prepare(`SELECT r.id,r.started_at,b.binding_json FROM agent_runs r
        LEFT JOIN run_model_bindings b ON b.run_id=r.id WHERE r.scope_id=? AND r.research=? AND r.status IN ('queued','running')`)
        .get(request.scope_ref, Number(!!request.research));
      // A resumed Watch may need to verify every prior source before its first renewal.
      // New Runs and ordinary takeovers retain the short authorization lease.
      if (typeof existing?.id === "string" && request.replay_lease_ms && preference_scope.kind === "session" && db.prepare(`SELECT 1 FROM checkpoints
        WHERE run_id=? AND state_json->>'$.kind'='watch_request' LIMIT 1`).get(existing.id)) {
        request = { ...request, lease_ms: Math.max(request.lease_ms, request.replay_lease_ms) };
      }
      if (!session?.selection && config.kind === "startup") {
        if (typeof existing?.binding_json !== "string") return null;
        const binding = run_model_binding.safeParse(JSON.parse(existing.binding_json));
        if (!binding.success || (binding.data.kind !== "reference" && binding.data.kind !== "managed")) return null;
        const claim = claim_scope_work(db, request);
        return claim && { claim: { ...claim, bound_inputs_only: true as const }, binding: binding.data };
      }
      const claim = claim_scope_work(db, request);
      if (!claim) return null;
      const has_started = claim.run_ref === existing?.id && existing.started_at !== null;
      const binding = bind_run_model(db, claim.run_ref, has_started, () => {
        if (config.kind === "disabled") return { kind: "unavailable" };
        if (session?.selection && preference_scope.kind === "session") {
          return bind_model_parameters(db, preference_scope, { kind: "managed", version: session.version,
            scope: preference_scope, selection: session.selection });
        }
        return bind_model_parameters(db, preference_scope, config.kind === "managed" ? config : { kind: "unavailable" });
      });
      return { claim, binding };
    }),
  release_agent_run_claims: define_operation("write", lease.pick({ lease_owner: true }), (db, { lease_owner }) => {
    // Keep the driver and checkpoints bound. The next claim increments the generation before authorization.
    return db.prepare(`UPDATE agent_runs SET status='queued', lease_owner=NULL, lease_expires_at=NULL
      WHERE status='running' AND lease_owner=? AND lease_expires_at>?`).run(lease_owner, Date.now()).changes;
  }),
  is_watch_input: define_operation("read", z.strictObject({ scope_ref, input_ref: identifier }), (db, input) =>
    !!db.prepare("SELECT 1 FROM inbox_events WHERE id=? AND scope_id=? AND kind='watch'").get(input.input_ref, input.scope_ref)),
  renew_run_claim: define_operation("write", z.strictObject({ claim: run_claim, lease_ms: z.int().positive() }),
    (db, { claim, lease_ms }): RunClaim => {
      const now = verify_run_claim(db, claim);
      const expires = run_claim.shape.lease_expires_at_ms.parse(Math.max(now + lease_ms, claim.lease_expires_at_ms));
      const result = db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(expires, claim.run_ref);
      if (result.changes !== 1) throw new Error("Run claim renewal failed");
      return { ...claim, lease_expires_at_ms: expires };
    }),
  finalize_run_if_idle: define_operation("write", run_claim, finalize_run_if_idle),
};
