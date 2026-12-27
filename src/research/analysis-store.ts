import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal, post_user_message } from "../adapters/http/protocol.js";
import { ingress_operations } from "../runtime/ingress.js";
import { session_progress_operations } from "../runtime/session-progress.js";
import { session_stop_operations } from "../runtime/session-stop.js";
import { define_operation } from "../store/db-operation.js";
import { can_delegate_study } from "../context/personal.js";
import { is_session_reply_current } from "../context/conversation.js";
import { analysis_report_receipt, personal_study_source, study_analysis_status, study_source, type StudySource } from "../contracts/study.js";
import { get_study_export_artifact_json } from "./export.js";
import { study_operations } from "./tasks.js";

const target = study_source.omit({ run_ref: true });
const run = study_source.extend({ run_ref: z.uuid() });
const question = z.string().max(4096).refine(s => !!s.trim() && s.isWellFormed() && !s.includes("\0"));
export const analysis_change = z.strictObject({ revision: target.shape.revision, run_ref: z.uuid(),
  expected_run_ref: z.uuid().nullable().optional(),
  personal: personal_study_source.extend({ expected_run_ref: z.uuid().nullable() }).optional(),
  action: z.enum(["start", "cancel"]), question: question.optional() }).refine(c => c.action !== "start" || !!c.question);
const row = z.object({ ...run.shape, question, status: study_analysis_status,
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

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function get_study_analysis_run(db: DatabaseSync, key: StudySource) {
  if (!key.run_ref) return get_latest(db, key);
  const current = db.prepare(`${select} WHERE a.task_ref=? AND a.revision=? AND a.run_ref=? AND q.session_id=?`)
    .get(key.task_ref, key.revision, key.run_ref, key.session_ref);
  return current ? row.parse(current) : null;
}

// The caller still checks the study and reply permissions for each candidate.
export function list_study_analysis_refs(db: DatabaseSync, session_ref: string) {
  return db.prepare(`SELECT a.task_ref,a.revision,a.run_ref FROM study_analyses a JOIN market_studies q USING(task_ref,revision)
    WHERE q.session_id=? ORDER BY a.rowid DESC`).iterate(session_ref);
}

export function is_study_analysis_readable(db: DatabaseSync, current: Analysis) {
  // A script and any report relying on it can only survive while the original reply is readable.
  const reply = current.code ? get_reply(db, current) : undefined;
  return !current.code || (!!reply && typeof reply !== "string");
}

export function get_previous_study_analysis_ref(db: DatabaseSync, { task_ref, revision, run_ref }: Analysis) {
  const previous = db.prepare(`SELECT run_ref FROM study_analyses WHERE task_ref=? AND revision=?
    AND rowid < (SELECT rowid FROM study_analyses WHERE run_ref=?) ORDER BY rowid DESC LIMIT 1`).get(task_ref, revision, run_ref);
  return typeof previous?.run_ref === "string" ? previous.run_ref : null;
}

export function get_saved_analysis_report(current: Analysis) {
  if (current.status !== "completed" || !current.code || !current.result_json || !current.reply_sha256) return;
  try {
    const report = analysis_report_receipt.parse(JSON.parse(current.result_json));
    const { source, script_sha256 } = report;
    if (source.task_ref === current.task_ref && source.revision === current.revision
      && source.evidence_sha256 === current.evidence_sha256 && script_sha256 === sha256(current.code)) return report;
  } catch { return; }
}

function get_public_analysis(db: DatabaseSync, current: Analysis | null) {
  if (!current || !is_study_analysis_readable(db, current)) return null;
  const { run_ref, revision, question, status, code, result_json, error } = current;
  // Page by immutable run identity. Never load an unbounded set of reports into one response.
  return { run_ref, revision, previous_run_ref: get_previous_study_analysis_ref(db, current), question, status, code,
    result: result_json ? JSON.parse(result_json) : null, error };
}

function get_study(db: DatabaseSync, { session_ref, task_ref, revision }: Target) {
  return study_operations.read_market_study.run(db, { session_ref, task_ref, revision });
}

function get_current_completed_study(db: DatabaseSync, { session_ref, task_ref, revision }: Target, include_artifact = false) {
  const source = study_operations.read_market_study.run(db, { session_ref, task_ref, include_artifact });
  if (source?.study.revision === revision && source.study.status === "completed") return source;
}

function retire_analysis_input(db: DatabaseSync, current: Analysis) {
  const { session_ref, request_id, event_ref, run_ref } = current;
  if (!event_ref || current.status !== "generating") return;
  const stopped = session_stop_operations.stop_session_input_if_current.run(db, { session_ref, request_id, event_ref });
  // Stop fences a live claim. Retire any remaining pending input, including one
  // whose model Run already failed or whose original Session was archived.
  if (stopped !== "stopped") db.prepare(`UPDATE inbox_events SET semantic_status='processed',
    processed_at=max(received_at,?),processing_json=? WHERE id=? AND source_event_id=? AND source='http'
    AND semantic_status='pending' AND processing_json IS NULL`)
    .run(Date.now(), JSON.stringify({ kind: "withdrawn_text", run_ref, outcome: { kind: "no_reply",
      reason: "no_action_required", explanation: "Study analysis ended" } }), event_ref, request_id);
}

function cancel_analysis(db: DatabaseSync, current: Analysis) {
  const { run_ref, event_ref } = current;
  if (!db.prepare(`UPDATE study_analyses AS a SET status='cancelled' WHERE run_ref=? AND ${pending}`).run(run_ref).changes) return;
  retire_analysis_input(db, current);
  return { run_ref, event_ref };
}

function get_reply(db: DatabaseSync, current: Analysis) {
  const { event_ref, request_id, session_ref } = current;
  const scope = db.prepare(`SELECT e.scope_id FROM inbox_events e JOIN conversation_scopes c ON e.scope_id=c.id
    WHERE c.session_id=? AND e.source_event_id=? AND e.id=?`).get(session_ref, request_id, event_ref);
  if (!event_ref || !scope) return null;
  const result = session_progress_operations.get_session_progress.run(db, { scope_ref: scope.scope_id, event_ref })?.result;
  if (!result || result.state === "pending") return result ? "pending" as const : null;
  if (result.state === "failed" || result.state === "stopped" || result.state === "no_reply") return result.state;
  if (result.state !== "reply" || result.progress.stage !== "completed" || !is_session_reply_current(db, event_ref)) return null;
  if (current.reply_sha256 && current.reply_sha256 !== sha256(result.text)) return null;
  return { event_ref, state: result.state, text: result.text };
}

export const analysis_operations = {
  read_study_export: define_operation("read", target.extend({ run_ref: z.uuid().optional(), personal: personal_study_source.optional() }), (db, key) => {
    const { session_ref, task_ref, revision, run_ref, personal } = key;
    const source = study_operations.read_market_study.run(db, { session_ref, task_ref, revision, include_artifact: true });
    if (!source || (personal && !can_delegate_study(db, key, personal))) return;
    let analysis = null;
    if (run_ref) {
      const current = get_study_analysis_run(db, { session_ref, task_ref, revision, run_ref });
      if (!current || !is_study_analysis_readable(db, current)) return;
      if (!current.code || !current.result_json || !get_saved_analysis_report(current)) return "incomplete" as const;
      analysis = { run_ref, revision, question: current.question, code: current.code, result_json: current.result_json };
    }
    const artifact_json = get_study_export_artifact_json(source);
    if (!artifact_json) return "incomplete" as const;
    const { study, highlights, selection } = source;
    return { session_ref, study: { ...study, highlights }, selection, artifact_json, analysis };
  }),
  read_study_analysis: define_operation("read", target.extend({ personal: personal_study_source.optional(), run_ref: z.uuid().optional() }), (db, key) => {
    const source = get_study(db, key);
    if (!source || (key.personal && !can_delegate_study(db, key, key.personal))) return;
    const analysis = get_public_analysis(db, get_study_analysis_run(db, key));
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
      if (!get_current_completed_study(db, key)) return "conflict" as const;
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
    const source = get_current_completed_study(db, current, true);
    if (!source?.artifact_json) return { cancelled: cancel_analysis(db, current) };
    const { study, selection, highlights, artifact_json } = source;
    return { current, response: { schema_version: 1, study: { ...study, highlights }, selection, artifact: JSON.parse(artifact_json) } };
  }),
  // Recording the Session input and its receipt in one transaction closes the crash/replay window.
  start_analysis_generation: define_operation("write", run.extend({ text: z.string(), evidence_sha256: z.hash("sha256") }), (db, args) => {
    const current = get_latest(db, args);
    if (current?.run_ref !== args.run_ref || current.status !== "queued" || !get_current_completed_study(db, args)) return false;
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
    if (current?.run_ref !== key.run_ref || !get_current_completed_study(db, key)) return null;
    return get_reply(db, current);
  }),
  advance_study_analysis: define_operation("write", run.extend({ update: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("running"), text: z.string(), code: z.string().min(1) }),
    z.strictObject({ status: z.literal("completed"), text: z.string(), result_json: z.string() }),
    z.strictObject({ status: z.literal("failed"), error: z.string() }),
  ]) }), (db, key) => {
    const { run_ref, update } = key;
    const current = get_latest(db, key);
    if (current?.run_ref !== run_ref || !get_current_completed_study(db, key)) return false;
    if (update.status === "failed") {
      const failed = !!db.prepare(`UPDATE study_analyses AS a SET status='failed',error=? WHERE run_ref=? AND ${pending}`)
        .run(update.error, run_ref).changes;
      if (failed) retire_analysis_input(db, current);
      return failed;
    }
    const reply = get_reply(db, current);
    if (!reply || typeof reply === "string" || reply.text !== update.text) return false;
    if (update.status === "running") {
      return !!db.prepare(`UPDATE study_analyses SET status='running',code=?,reply_sha256=? WHERE run_ref=? AND status='generating'`)
        .run(update.code, sha256(reply.text), run_ref).changes;
    }
    return !!db.prepare(`UPDATE study_analyses SET status='completed',result_json=? WHERE run_ref=? AND status='running'`)
      .run(update.result_json, run_ref).changes;
  }),
};
