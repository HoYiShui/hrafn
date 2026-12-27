import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal, post_user_message } from "../adapters/http/protocol.js";
import { ingress_operations } from "../runtime/ingress.js";
import { session_progress_operations } from "../runtime/session-progress.js";
import { session_stop_operations } from "../runtime/session-stop.js";
import { define_operation } from "../store/db-operation.js";
import { get_personal_messages } from "../context/personal.js";
import { list_personal_studies, study_operations } from "./tasks.js";

const target = z.strictObject({ session_ref: z.uuid(), task_ref: z.uuid(), revision: z.int().positive() });
const run = target.extend({ run_ref: z.uuid() });
const question = z.string().max(4096).refine(s => !!s.trim() && s.isWellFormed() && !s.includes("\0"));
export const personal_source = z.strictObject({ personal_ref: z.uuid(), source_ref: z.union([z.uuid(), z.literal("today")]) });
export const analysis_change = z.strictObject({ revision: target.shape.revision, run_ref: z.uuid(),
  expected_run_ref: z.uuid().nullable().optional(),
  personal: personal_source.extend({ expected_run_ref: z.uuid().nullable() }).optional(),
  action: z.enum(["start", "cancel"]), question: question.optional() }).refine(c => c.action !== "start" || !!c.question);
const row = z.object({ ...run.shape, question, status: z.enum(["queued", "generating", "running", "completed", "failed", "cancelled"]),
  reply_sha256: z.string().nullable(), code: z.string().nullable(), result_json: z.string().nullable(), error: z.string().nullable(),
  request_id: z.uuid(), event_ref: z.uuid().nullable(), started_at: z.int().nullable(), evidence_sha256: z.string().nullable() });
type Target = z.infer<typeof target>;
type Analysis = z.infer<typeof row>;
const pending = "a.status IN ('queued','generating','running')";
const select = `SELECT a.*,q.session_id session_ref FROM study_analyses a JOIN market_studies q USING(task_ref,revision)`;

function get_latest(db: DatabaseSync, { task_ref, revision }: Target) {
  const current = db.prepare(`${select} WHERE a.task_ref=? AND a.revision=? ORDER BY a.rowid DESC LIMIT 1`).get(task_ref, revision);
  return current ? row.parse(current) : null;
}

const reply_hash = (text: string) => createHash("sha256").update(text).digest("hex");

function get_public_analysis(db: DatabaseSync, current: Analysis | null) {
  if (!current) return null;
  if (current.code) {
    const reply = get_reply(db, current);
    if (!reply || reply === "pending") return null;
  }
  const { run_ref, revision, question, status, code, result_json, error } = current;
  // Page by immutable run identity. Never load an unbounded set of reports into one response.
  const previous = db.prepare(`SELECT run_ref FROM study_analyses WHERE task_ref=? AND revision=?
    AND rowid < (SELECT rowid FROM study_analyses WHERE run_ref=?) ORDER BY rowid DESC LIMIT 1`)
    .get(current.task_ref, revision, run_ref);
  return { run_ref, revision, previous_run_ref: previous?.run_ref ?? null, question, status, code,
    result: result_json ? JSON.parse(result_json) : null, error };
}

function get_study(db: DatabaseSync, { session_ref, task_ref, revision }: Target, include_artifact = false) {
  return study_operations.read_market_study.run(db, { session_ref, task_ref, revision, include_artifact });
}

function cancel_analysis(db: DatabaseSync, current: Analysis) {
  const { session_ref, request_id, event_ref, run_ref } = current;
  if (!db.prepare(`UPDATE study_analyses AS a SET status='cancelled' WHERE run_ref=? AND ${pending}`).run(run_ref).changes) return;
  if (event_ref && current.status === "generating") {
    const stopped = session_stop_operations.stop_session_input_if_current.run(db, { session_ref, request_id, event_ref });
    // The normal Stop command targets an active model call. Retire our own unclaimed
    // input too, before a later Session run can spend model quota on cancelled work.
    if (stopped === "inactive") db.prepare(`UPDATE inbox_events SET semantic_status='processed',
      processed_at=max(received_at,?),processing_json=? WHERE id=? AND source_event_id=? AND source='http'
      AND run_id IS NULL AND semantic_status='pending' AND processing_json IS NULL`)
      .run(Date.now(), JSON.stringify({ kind: "withdrawn_text", run_ref, outcome: { kind: "no_reply",
        reason: "no_action_required", explanation: "Study analysis cancelled before admission" } }), event_ref, request_id);
  }
  return { run_ref, event_ref };
}

function get_reply(db: DatabaseSync, current: Analysis) {
  const { event_ref, request_id, session_ref } = current;
  const scope = db.prepare(`SELECT e.scope_id FROM inbox_events e JOIN conversation_scopes c ON e.scope_id=c.id
    WHERE c.session_id=? AND e.source_event_id=? AND e.id=?`).get(session_ref, request_id, event_ref);
  if (!event_ref || !scope) return null;
  const result = session_progress_operations.get_session_progress.run(db, { scope_ref: scope.scope_id, event_ref })?.result;
  if (!result || result.state === "pending") return result ? "pending" as const : null;
  if (result.state !== "reply" || result.progress.stage !== "completed") return null;
  if (current.reply_sha256 && current.reply_sha256 !== reply_hash(result.text)) return null;
  return { event_ref, state: result.state, text: result.text };
}

// Recheck the projected Personal source in the same transaction as the change.
function can_delegate_study(db: DatabaseSync, key: Target, source: z.infer<typeof personal_source>) {
  const { personal_ref, source_ref } = source;
  const matches = (s: Target) => s.session_ref === key.session_ref && s.task_ref === key.task_ref && s.revision === key.revision;
  if (source_ref === "today") {
    return !!db.prepare("SELECT 1 FROM conversation_scopes WHERE kind='general' AND id=?").get(personal_ref)
      && list_personal_studies(db).studies.some(matches);
  }
  const row = db.prepare("SELECT seq FROM inbox_events WHERE scope_id=? AND id=?").get(personal_ref, source_ref);
  if (!row) return false;
  const page = get_personal_messages.run(db, { limit: 1, before: Number(row.seq) + 1 });
  return !!page && page !== "item_too_large" && page.session_ref === personal_ref
    && page.messages.some(m => m.event_ref === source_ref && m.study_links?.some(matches));
}

export const analysis_operations = {
  read_study_analysis: define_operation("read", target.extend({ personal: personal_source.optional(), run_ref: z.uuid().optional() }), (db, key) => {
    const source = get_study(db, key);
    if (!source || (key.personal && !can_delegate_study(db, key, key.personal))) return;
    const selected = key.run_ref ? db.prepare(`${select} WHERE a.task_ref=? AND a.revision=? AND a.run_ref=?`)
      .get(key.task_ref, key.revision, key.run_ref) : get_latest(db, key);
    const analysis = selected ? get_public_analysis(db, row.parse(selected)) : null;
    if (key.run_ref && !analysis) return;
    return { ...(key.personal && { study: source.study }), analysis };
  }),
  change_study_analysis: define_operation("write", z.strictObject({ session_ref: z.uuid(), task_ref: z.uuid(),
    change: analysis_change, enabled: z.boolean() }), (db, { session_ref, task_ref, change, enabled }) => {
    const { run_ref, revision, action, question } = change;
    const key = { session_ref, task_ref, revision };
    const source = get_study(db, key);
    if (!source || (change.personal && !can_delegate_study(db, key, change.personal))) return;
    if (source.study.status !== "completed") return "conflict" as const;
    const current = get_latest(db, key);
    const prior = db.prepare("SELECT task_ref,revision,question FROM study_analyses WHERE run_ref=?").get(run_ref);
    if (prior && (prior.task_ref !== task_ref || prior.revision !== revision || (action === "start" && prior.question !== question))) {
      return "conflict" as const;
    }
    // Replaying a superseded request must never replace or cancel the current run.
    if (prior && current?.run_ref !== run_ref) {
      const previous = row.parse(db.prepare(`${select} WHERE a.run_ref=?`).get(run_ref));
      return { analysis: get_public_analysis(db, previous), cancelled: undefined };
    }
    if (!prior && [change.expected_run_ref, change.personal?.expected_run_ref].some(expected =>
      expected !== undefined && expected !== (current?.run_ref ?? null))) return "conflict" as const;
    let cancelled;
    if (action === "cancel") {
      if (!prior) return "conflict" as const;
      if (current?.run_ref === run_ref) cancelled = cancel_analysis(db, current);
    } else if (!prior && question) {
      if (!enabled) return "disabled" as const;
      if (current) cancelled = cancel_analysis(db, current);
      db.prepare(`INSERT INTO study_analyses(run_ref, task_ref, revision, question, status, request_id)
        VALUES (?,?,?,?,'queued',?)`).run(run_ref, task_ref, revision, question, randomUUID());
    }
    return { analysis: get_public_analysis(db, get_latest(db, key)), cancelled };
  }),
  next_study_analysis: define_operation("write", z.undefined(), db => {
    const value = db.prepare(`${select} WHERE ${pending} ORDER BY a.rowid LIMIT 1`).get();
    if (!value) return;
    const current = row.parse(value);
    const source = get_study(db, current, true);
    if (!source?.artifact_json) {
      cancel_analysis(db, current);
      return null;
    }
    const { study, selection, highlights, artifact_json } = source;
    return { current, response: { schema_version: 1, study: { ...study, highlights }, selection, artifact: JSON.parse(artifact_json) } };
  }),
  // Recording the Session input and its receipt in one transaction closes the crash/replay window.
  start_analysis_generation: define_operation("write", run.extend({ text: z.string(), evidence_sha256: z.hash("sha256") }), (db, args) => {
    const current = get_latest(db, args);
    if (current?.run_ref !== args.run_ref || current.status !== "queued" || !get_study(db, args)) return false;
    const scope = db.prepare("SELECT id FROM conversation_scopes WHERE kind='session' AND session_id=?").get(args.session_ref);
    const payload = post_user_message.parse({ text: args.text, discussion_only: true });
    const now = Date.now();
    const receipt = ingress_operations.record_inbound_event.run(db, {
      authorization: { source: "http", scope_ref: scope?.id, principal: api_principal }, received_at: now,
      event: { kind: "user_message", source_event_id: current.request_id, payload_json: JSON.stringify(payload) },
    });
    if (receipt.kind !== "accepted") throw new Error("Session input rejected");
    db.prepare(`UPDATE study_analyses SET status='generating',event_ref=?,started_at=?,evidence_sha256=? WHERE run_ref=?`)
      .run(receipt.event_ref, now, args.evidence_sha256, args.run_ref);
    return true;
  }),
  read_analysis_reply: define_operation("read", run, (db, key) => {
    const current = get_latest(db, key);
    if (current?.run_ref !== key.run_ref || !get_study(db, key)) return null;
    return get_reply(db, current);
  }),
  advance_study_analysis: define_operation("write", run.extend({ update: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("running"), text: z.string(), code: z.string().min(1) }),
    z.strictObject({ status: z.literal("completed"), text: z.string(), result_json: z.string() }),
    z.strictObject({ status: z.literal("failed"), error: z.string() }),
  ]) }), (db, key) => {
    const { run_ref, update } = key;
    const current = get_latest(db, key);
    if (current?.run_ref !== run_ref || !get_study(db, key)) return false;
    if (update.status === "failed") {
      return !!db.prepare(`UPDATE study_analyses AS a SET status='failed',error=? WHERE run_ref=? AND ${pending}`)
        .run(update.error, run_ref).changes;
    }
    const reply = get_reply(db, current);
    if (!reply || reply === "pending" || reply.text !== update.text) return false;
    if (update.status === "running") {
      return !!db.prepare(`UPDATE study_analyses SET status='running',code=?,reply_sha256=? WHERE run_ref=? AND status='generating'`)
        .run(update.code, reply_hash(reply.text), run_ref).changes;
    }
    return !!db.prepare(`UPDATE study_analyses SET status='completed',result_json=? WHERE run_ref=? AND status='running'`)
      .run(update.result_json, run_ref).changes;
  }),
};
