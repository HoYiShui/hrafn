import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { analysis_report_receipt, study_analysis_status, study_source, type StudySource } from "../contracts/study.js";
import { is_session_reply_current } from "../context/conversation.js";

export const analysis_question = z.string().max(4096).refine(s => !!s.trim() && s.isWellFormed() && !s.includes("\0"));
export const analysis_row = z.object({ ...study_source.extend({ run_ref: z.uuid() }).shape, question: analysis_question, status: study_analysis_status,
  reply_sha256: z.string().nullable(), code: z.string().nullable(), result_json: z.string().nullable(), error: z.string().nullable(),
  request_id: z.uuid(), event_ref: z.uuid().nullable(), started_at: z.int().nullable(), evidence_sha256: z.string().nullable() });
export type Analysis = z.infer<typeof analysis_row>;
export const analysis_select = `SELECT a.*,q.session_id session_ref FROM study_analyses a JOIN market_studies q USING(task_ref,revision)`;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function get_study_analysis_run(db: DatabaseSync, key: StudySource) {
  const current = db.prepare(`${analysis_select} WHERE a.task_ref=? AND a.revision=? AND q.session_id=?
    AND (? IS NULL OR a.run_ref=?) ORDER BY a.rowid DESC LIMIT 1`)
    .get(key.task_ref, key.revision, key.session_ref, key.run_ref ?? null, key.run_ref ?? null);
  return current ? analysis_row.parse(current) : null;
}

// The caller still checks the study and reply permissions for each candidate.
export function list_study_analysis_refs(db: DatabaseSync, session_ref: string, query?: string) {
  const terms = query?.trim().split(/\s+/) ?? [];
  const conditions = terms.map(() => "instr(lower(a.question),lower(?))>0");
  return db.prepare(`SELECT a.task_ref,a.revision,a.run_ref FROM study_analyses a JOIN market_studies q USING(task_ref,revision)
    WHERE ${["q.session_id=?", ...conditions].join(" AND ")} ORDER BY a.rowid DESC`).iterate(session_ref, ...terms);
}

export function is_study_analysis_readable(db: DatabaseSync, current: Analysis) {
  if (!current.code) return true;
  const { event_ref, request_id, session_ref, reply_sha256 } = current;
  const reply = db.prepare(`SELECT o.content_json->>'$.text' text FROM inbox_events e
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.session_id=?
    JOIN outbox_messages o ON o.scope_id=c.id AND o.id=e.processing_json->>'$.message_ref'
    WHERE e.id=? AND e.source_event_id=? AND e.semantic_status='processed' AND e.processing_json->>'$.outcome.kind'='reply'
      AND o.status='sent' AND o.dedupe_key='http:reply:'||e.id AND o.delivery_result_json->>'$.kind'='api_available'`)
    .get(session_ref, event_ref, request_id);
  return !!event_ref && typeof reply?.text === "string" && sha256(reply.text) === reply_sha256
    && is_session_reply_current(db, event_ref);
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
