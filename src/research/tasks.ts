import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal, restore_user_message } from "../adapters/http/protocol.js";
import { candles_result } from "../contracts/market.js";
import { market_study_args, market_study_receipt, personal_study_source, study_limit, type PersonalStudySummary } from "../contracts/study.js";
import type { can_delegate_study } from "../context/personal.js";
import { http_session_input_owner } from "../runtime/session-stop.js";
import { define_operation } from "../store/db-operation.js";
import { regular_conversation } from "../store/side-chat-access.js";

const principal = JSON.stringify(api_principal);
const key = z.strictObject({ task_ref: z.uuid(), revision: z.int().positive() });
const session = z.strictObject({ session_ref: z.uuid() });
const pages = z.strictObject({ completed_pages: z.int().nonnegative(), total_pages: z.int().nonnegative() });
// SQL may also select an artifact or cursor. Strip those before building the public summary.
const fields = z.object({ ...key.shape, ...pages.shape, ...session.shape, tool_call_id: z.uuid(),
  status: z.enum(["queued", "running", "completed", "failed", "cancelled"]),
  summary: z.string(), created_at_ms: z.int(), updated_at_ms: z.int(), options_json: z.string(), receipt: z.string() });
const instrument = market_study_args.shape.instruments.element;
const samples = z.int().positive().max(20); // calculate_study selects at most 20 matches.
// Match the six-place Decimal representation emitted by the study engine and displayed by Desktop.
const percentage = z.string().regex(/^-?(?:0|[1-9]\d*)\.\d{6}$/);
const highlights = z.array(z.strictObject({ instrument, samples, median_24h_pct: percentage, median_7d_pct: percentage }));
const report = z.object({
  spec: z.object({ instrument }), instrument: instrument.optional(),
  after_24h: z.object({ count: samples, median_pct: percentage }),
  after_7d: z.object({ count: samples.optional(), median_pct: percentage }),
  matches: z.array(z.unknown()).optional(), requested_matches: samples.optional(),
}).refine(r => (r.instrument === undefined || r.instrument === r.spec.instrument)
  && (r.after_7d.count === undefined || r.after_7d.count === r.after_24h.count)
  && (r.matches === undefined || r.matches.length === r.after_24h.count)
  && (r.requested_matches === undefined || r.requested_matches >= r.after_24h.count));
const artifact = z.object({ results: z.array(z.object({ report })) });

function has_expected_instruments(rows: { instrument: string }[], instruments: string[]) {
  return rows.length === instruments.length && rows.every((row, i) => row.instrument === instruments[i]);
}

function build_highlights_from_artifact(json: string, instruments: string[]) {
  const parsed = artifact.safeParse(JSON.parse(json));
  if (!parsed.success) return [];
  const rows = parsed.data.results.map(({ report: r }) => ({ instrument: r.spec.instrument, samples: r.after_24h.count,
    median_24h_pct: r.after_24h.median_pct, median_7d_pct: r.after_7d.median_pct }));
  return has_expected_instruments(rows, instruments) ? rows : [];
}

function read_highlights(study: StudyTask["study"], json: unknown) {
  if (study.status !== "completed") return [];
  const parsed = highlights.safeParse(JSON.parse(String(json)));
  return parsed.success && has_expected_instruments(parsed.data, study.instruments) ? parsed.data : [];
}
const revision = z.int().positive();
const change_base = z.strictObject({ expected_revision: revision, personal: personal_study_source.optional() });
const study_options = market_study_args.omit({ annotation_index: true });
export const study_change = z.discriminatedUnion("action", [
  change_base.extend({ action: z.literal("cancel") }),
  change_base.extend({ action: z.literal("retry") }),
  change_base.extend({ action: z.literal("extend"), instruments: study_options.shape.instruments, include_volume: z.boolean() }),
  change_base.extend({ action: z.literal("update"), ...study_options.partial().shape }).refine(change =>
    change.instruments !== undefined || change.include_volume !== undefined || change.lookback_days !== undefined),
]);

// An attachment and its evidence belong to the original HTTP owner. A shared Topic,
// a different API input or a replacement session cannot act as a proxy for it.
const owned = `EXISTS (SELECT 1 ${http_session_input_owner} AND s.id=q.session_id AND e.id=q.task_ref
  AND s.route_json->>'$.channel'='http' AND e.processing_json->>'$.kind' IS NOT 'withdrawn_text'
  AND EXISTS (SELECT 1 FROM inbox_events first WHERE first.scope_id=e.scope_id AND first.seq=1
    AND first.source='http' AND first.principal_json=e.principal_json)
  AND EXISTS (SELECT 1 FROM tool_calls call JOIN agent_steps step ON step.id=call.step_id AND step.run_id=e.run_id
    JOIN model_calls model ON model.id=call.model_call_id AND model.step_id=step.id AND model.status='succeeded'
    JOIN agent_runs r ON r.id=step.run_id AND r.scope_id=c.id
    WHERE call.id=q.tool_call_id AND call.input_id=e.id AND call.tool_name='start_market_study'
      AND call.result_json->>'$.task_ref'=e.id AND call.status='succeeded' AND call.canonical_call_id IS NULL
      AND NOT (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS model.id)))`;
const columns = `q.task_ref,q.revision,q.session_id AS session_ref,q.tool_call_id,q.status,q.options_json,
  q.completed_pages,q.total_pages,q.summary,q.created_at AS created_at_ms,q.updated_at AS updated_at_ms,
  (SELECT result_json FROM tool_calls WHERE id=q.tool_call_id) AS receipt`;
const latest = `NOT EXISTS (SELECT 1 FROM market_studies n WHERE n.task_ref=q.task_ref AND n.revision>q.revision)`;
const pending = "status IN ('queued','running')";

function read_task(value: unknown) {
  const { receipt, options_json, session_ref, tool_call_id, ...item } = fields.parse(value);
  const { selection } = market_study_receipt.parse(JSON.parse(receipt));
  const { annotation_index, ...options } = market_study_args.parse(JSON.parse(options_json));
  const { interval, start_ms, end_ms } = selection;
  return { session_ref, tool_call_id, selection, annotation_index,
    study: { ...item, ...options, interval, start_ms, end_ms } };
}
export type StudyTask = ReturnType<typeof read_task> & { saved: Partial<Record<z.output<typeof instrument>, z.output<typeof candles_result>[]>> };

export function list_current_studies(db: DatabaseSync, session_ref: string, limit: number, before?: number) {
  return db.prepare(`SELECT ${columns}, q.highlights_json, q.rowid AS position FROM market_studies q WHERE ${owned}
    AND q.session_id=? AND ${latest} ${before === undefined ? "" : "AND q.rowid<?"} ORDER BY q.rowid DESC LIMIT ?`)
    .all(principal, session_ref, ...(before === undefined ? [] : [before]), limit)
    .map(row => {
      const { study } = read_task(row);
      return { study, highlights: read_highlights(study, row.highlights_json), position: Number(row.position) };
    });
}

// Use the Session model's study budget independently for each group so completed
// reports cannot crowd out work in progress. Only rank readable latest revisions.
export function list_personal_studies(db: DatabaseSync): PersonalStudySummary {
  const result: PersonalStudySummary = { studies: [], more: [] };
  for (const group of ["pending", "completed", "other"] as const) {
    const filter = group === "pending" ? pending : group === "completed" ? "status='completed'" : "status IN ('failed','cancelled')";
    const rows = db.prepare(`SELECT ${columns} FROM market_studies q WHERE ${filter} AND ${latest} AND ${owned}
      ORDER BY q.updated_at DESC,q.rowid DESC LIMIT ?`).all(principal, study_limit + 1);
    if (rows.length > study_limit) result.more.push(group);
    for (const row of rows.slice(0, study_limit)) {
      const { session_ref, selection, study } = read_task(row);
      result.studies.push({ session_ref, chart_instrument: selection.instrument, as_of_ms: selection.as_of_ms, ...study });
    }
  }
  return result;
}

export function can_read_studies(db: DatabaseSync, { studies }: PersonalStudySummary) {
  // Explicit historical citations retain their original revision while access lasts.
  const query = db.prepare(`SELECT 1 FROM market_studies q WHERE q.task_ref=? AND q.revision=? AND q.session_id=? AND ${owned}`);
  return studies.every(({ task_ref, revision, session_ref }) => query.get(task_ref, revision, session_ref, principal));
}

export function are_study_reads_current(db: DatabaseSync, studies: { task_ref: string; revision: number; session_ref: string; status: string }[]) {
  const query = db.prepare(`SELECT status FROM market_studies q WHERE q.task_ref=? AND q.revision=? AND q.session_id=? AND ${owned} AND ${latest}`);
  return studies.every(({ task_ref, revision, session_ref, status }) => {
    const current = query.get(task_ref, revision, session_ref, principal);
    return !!current && (current.status !== "cancelled" || status === "cancelled");
  });
}

// Call only after checking access to the task in its original Session.
export function get_market_study_request(db: DatabaseSync, task_ref: string) {
  const row = db.prepare("SELECT payload_json->>'$.text' text FROM inbox_events WHERE id=?").get(task_ref);
  return typeof row?.text === "string" ? restore_user_message(row.text).text ?? undefined : undefined;
}

export function get_study_analysis_input(db: DatabaseSync, event_ref: string, session_ref: string) {
  const row = db.prepare(`SELECT a.task_ref,a.revision,a.run_ref,a.question,a.evidence_sha256 FROM study_analyses a
    JOIN market_studies q USING(task_ref,revision) WHERE a.event_ref=? AND q.session_id=? AND ${owned}`)
    .get(event_ref, session_ref, principal);
  if (!row) return;
  const original_study_request = get_market_study_request(db, String(row.task_ref));
  return { ...row, session_ref, ...(original_study_request !== undefined && { original_study_request }) };
}

export function can_access_analysis_input(db: DatabaseSync, event_ref: string, session_ref: string, generating = false) {
  return !db.prepare(`SELECT 1 FROM study_analyses a WHERE a.event_ref=? AND (
    ${generating ? "a.status<>'generating' OR" : ""} NOT EXISTS (SELECT 1 FROM market_studies q
      WHERE q.task_ref=a.task_ref AND q.revision=a.revision AND q.session_id=? AND ${owned}${generating ? ` AND ${latest}` : ""}))`)
    .get(event_ref, session_ref, principal);
}

function get_current(db: DatabaseSync, session_ref: string, task_ref: string) {
  const row = db.prepare(`SELECT ${columns} FROM market_studies q WHERE ${owned} AND q.session_id=?
    AND q.task_ref=? ORDER BY q.revision DESC LIMIT 1`).get(principal, session_ref, task_ref);
  return row && read_task(row);
}

// Bind Personal authorization at the database boundary. Session-only readers
// must not import the Personal projection that in turn reads session results.
export function study_access_operations(can_delegate: typeof can_delegate_study) {
  return {
    read_market_study: define_operation("read", session.extend({ task_ref: z.uuid(), revision: revision.optional(),
      include_artifact: z.boolean().optional(), personal: personal_study_source.optional() }), (db, input) => {
      if (input.personal && !can_delegate(db, { session_ref: input.session_ref, task_ref: input.task_ref }, input.personal)) return;
      const row = db.prepare(`SELECT ${columns}, q.highlights_json${input.include_artifact ? ", q.artifact_json" : ""} FROM market_studies q WHERE ${owned} AND q.session_id=?
        AND q.task_ref=? AND (? IS NULL OR q.revision=?) ORDER BY q.revision DESC LIMIT 1`)
        .get(principal, input.session_ref, input.task_ref, input.revision ?? null, input.revision ?? null);
      if (!row) return;
      const { study, selection, tool_call_id } = read_task(row);
      return { study, selection, tool_call_id, highlights: read_highlights(study, row.highlights_json),
        artifact_json: typeof row.artifact_json === "string" ? row.artifact_json : null };
    }),
    change_market_study: define_operation("write", session.extend({ task_ref: z.uuid(), change: study_change }), (db, input) => {
      const { task_ref, session_ref, change } = input;
      const current = get_current(db, session_ref, task_ref);
      if (!current || (change.personal && !can_delegate(db, { session_ref, task_ref }, change.personal))) return;
      const { study, annotation_index, tool_call_id } = current;
      if (study.revision !== change.expected_revision) return "conflict" as const;
      const active = study.status === "queued" || study.status === "running";
      const now = Math.max(Date.now(), study.updated_at_ms);
      if (change.action === "retry" && study.status !== "failed" && study.status !== "cancelled") return "conflict" as const;
      if (change.action === "cancel" && !active) return study.status === "cancelled" ? study : "conflict" as const;
      let { instruments, include_volume, lookback_days } = study;
      if (change.action === "update") {
        instruments = change.instruments ?? instruments;
        include_volume = change.include_volume ?? include_volume;
        lookback_days = change.lookback_days ?? lookback_days;
      } else if (change.action === "extend") {
        instruments = [...new Set([...instruments, ...change.instruments])];
        include_volume ||= change.include_volume;
      }
      if ((change.action === "update" || change.action === "extend") && instruments.length === study.instruments.length
        && instruments.every((value, i) => value === study.instruments[i]) && include_volume === study.include_volume
        && lookback_days === study.lookback_days) return study;
      if (active) db.prepare(`UPDATE market_studies SET status='cancelled',updated_at=?,summary=? WHERE task_ref=? AND revision=?`)
        .run(now, change.action === "cancel" ? "研究已取消" : "研究要求已修改，旧版停止取样", task_ref, study.revision);
      if (change.action !== "cancel") {
        const options = { annotation_index, instruments, include_volume, lookback_days };
        db.prepare(`INSERT INTO market_studies(task_ref,revision,session_id,tool_call_id,options_json,status,created_at,updated_at)
          VALUES (?,?,?,?,?,'queued',?,?)`).run(task_ref, study.revision + 1, session_ref, tool_call_id, JSON.stringify(options), study.created_at_ms, now);
        if (change.action === "retry") db.prepare(`UPDATE market_studies SET (pages_json,completed_pages,total_pages)=(
          SELECT pages_json,completed_pages,total_pages FROM market_studies WHERE task_ref=? AND revision=?)
          WHERE task_ref=? AND revision=?`).run(task_ref, study.revision, task_ref, study.revision + 1);
      }
      return get_current(db, session_ref, task_ref)?.study;
    }),
  };
}

export const study_operations = {
  list_personal_studies: define_operation("read", z.uuid(), (db, ref) => {
    if (!db.prepare(`SELECT 1 FROM conversation_scopes c WHERE c.id=? AND c.kind='general' AND ${regular_conversation}`).get(ref)) return null;
    return list_personal_studies(db);
  }),
  list_market_studies: define_operation("read", session.extend({ before: z.int().positive().optional() }), (db, input) => {
    const rows = list_current_studies(db, input.session_ref, 51, input.before);
    return { studies: rows.slice(0, 50).map(row => ({ ...row.study, highlights: row.highlights })), ...(rows[50] && rows[49] && { next_before: rows[49].position }) };
  }),
  ...study_access_operations(() => false),
  next_market_study: define_operation("write", z.undefined(), db => {
    // Core owns a single database lock. A running revision left on start is
    // resumed from its immutable selection and committed page prefixes.
    const now = Date.now();
    db.prepare(`UPDATE market_studies AS q SET status='cancelled',updated_at=max(updated_at,?),summary='已失去原会话访问权限'
      WHERE ${pending} AND NOT ${owned}`).run(now, principal);
    const row = db.prepare(`SELECT ${columns},q.pages_json FROM market_studies q WHERE ${pending} ORDER BY q.created_at,q.rowid LIMIT 1`).get();
    if (!row) return;
    const task = read_task(row);
    const saved = z.partialRecord(instrument, z.array(candles_result).max(50)).parse(JSON.parse(String(row.pages_json ?? "{}")));
    db.prepare(`UPDATE market_studies SET status='running',updated_at=max(updated_at,?),
      summary=? WHERE task_ref=? AND revision=?`).run(now, task.study.status === "running" ? "已恢复，继续读取历史行情" : "正在取样",
        task.study.task_ref, task.study.revision);
    return { ...task, saved };
  }),
  advance_market_study: define_operation("write", key.extend({ ...pages.shape, summary: z.string(),
    pages_json: z.string().optional(), status: z.enum(["running", "completed", "failed"]), artifact_json: z.string().optional() }), (db, args) => {
    const { task_ref, revision, status, completed_pages, total_pages, summary, artifact_json } = args;
    let highlights_json = "[]";
    if (status === "completed" && artifact_json) {
      const row = db.prepare("SELECT options_json FROM market_studies WHERE task_ref=? AND revision=? AND status='running'")
        .get(task_ref, revision);
      if (!row) return false;
      const { instruments } = market_study_args.parse(JSON.parse(String(row.options_json)));
      highlights_json = JSON.stringify(build_highlights_from_artifact(artifact_json, instruments));
    }
    return db.prepare(`UPDATE market_studies AS q SET status=?,completed_pages=?,total_pages=?,summary=?,
      highlights_json=?,artifact_json=?,pages_json=?,
      updated_at=max(updated_at,?) WHERE task_ref=? AND revision=? AND status='running' AND ${owned}`)
      .run(status, completed_pages, total_pages, summary, highlights_json, artifact_json ?? null,
        status === "completed" ? null : args.pages_json ?? null, Date.now(), task_ref, revision, principal).changes === 1;
  }),
};
