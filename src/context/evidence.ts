import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { restore_user_message } from "../adapters/http/protocol.js";
import type { Evidence, EvidenceTarget } from "../contracts/evidence.js";
import { refuse_session_command, type SessionInput, type SessionResult } from "../contracts/session.js";
import { enqueue_follow_up } from "../watch/events.js";
import { applicable } from "../watch/lifecycle.js";
import { can_reference_position_review } from "./position-review.js";

const user_statement = z.union([
  z.object({ text: z.string() }).transform(payload => payload.text),
  z.object({ operation: z.object({ kind: z.literal("command"), command: z.object({ kind: z.literal("record_evidence"),
    args: z.object({ content: z.object({ claim: z.string() }) }),
  }) }) }).transform(payload => payload.operation.command.args.content.claim),
]);

type Source = { record_ref: string; revision: number };

function get_evidence_source(db: DatabaseSync, session: string, ref: Source) {
  const row = db.prepare(`SELECT source FROM context_records WHERE session_id=? AND id=? AND revision=? AND account_id IS NULL
    AND kind IN ('evidence','correction','memory','summary','observation')`).get(session, ref.record_ref, ref.revision);
  if (!row || (row.source === "position_review" && !can_reference_position_review(db, session, ref.record_ref))) return;
  return row;
}

export function can_read_source(db: DatabaseSync, session: string, source: Source) {
  return !!get_evidence_source(db, session, source);
}

function get_target(db: DatabaseSync, input: SessionInput, target: EvidenceTarget) {
  const session = input.session_ref;
  switch (target.kind) {
    case "record": return can_read_source(db, session, target.source) && { column: "target_record_id", id: target.source.record_ref };
    case "watch": return db.prepare("SELECT 1 FROM watches WHERE session_id=? AND id=?").get(session, target.watch_ref)
      && { column: "target_watch_id", id: target.watch_ref };
    case "episode": return db.prepare("SELECT 1 FROM trading_episodes WHERE session_id=? AND id=?").get(session, target.episode_ref)
      && { column: "target_episode_id", id: target.episode_ref };
    case "system_version": return db.prepare("SELECT 1 FROM system_versions WHERE system_id=? AND id=?")
      .get(input.system_ref, target.system_version_ref) && { column: "target_version_id", id: target.system_version_ref };
    case "item": return db.prepare("SELECT 1 FROM proposal_items WHERE session_id=? AND id=?").get(session, target.item_ref)
      && { column: "target_item_id", id: target.item_ref };
  }
}

function list_dependents(db: DatabaseSync, ref: string) {
  return db.prepare(`WITH RECURSIVE basis(id) AS (
      SELECT ? UNION SELECT r.supersedes_id FROM context_records r JOIN basis b ON r.id=b.id WHERE r.supersedes_id IS NOT NULL
      UNION SELECT l.source_record_id FROM context_links l JOIN basis b ON l.target_record_id=b.id WHERE l.relation='derived_from'
    ) SELECT DISTINCT w.id,w.session_id FROM basis b JOIN context_links l ON l.source_record_id=b.id AND l.relation='depends_on'
      JOIN watches w ON w.id=l.target_watch_id WHERE w.status IN ('active','pending') AND ${applicable}
      AND EXISTS (SELECT 1 FROM json_each(w.intent_json,'$.basis') x JOIN context_records r
        ON r.id=json_extract(x.value,'$.record_ref') AND r.revision=json_extract(x.value,'$.revision') WHERE r.id=b.id)
    ORDER BY w.session_id,w.id`).all(ref).map(row => z.object({ id: z.uuid(), session_id: z.uuid() }).parse(row));
}

type ModelEvidence = { can_reference: (source: Source) => boolean; can_notify_watch_dependents?: boolean };

export function record_evidence(db: DatabaseSync, input: SessionInput, args: Evidence, model?: ModelEvidence): SessionResult {
  const { session_ref, now, input_ref } = input;
  const { content } = args;
  const denied = refuse_session_command("invalid_evidence", "来源、时点或依赖不能在本会话核实，请核对原始记录。未改写证据。");
  const origin = db.prepare(`SELECT kind,received_at,payload_json FROM inbox_events WHERE id=? AND scope_id=? AND seq=?
    AND semantic_status='pending' AND (kind='watch' OR (kind='user_message' AND principal_json IS NOT NULL))`)
    .get(input_ref, input.scope_ref, input.seq);
  if (!origin || [content.event_time, content.published_time, content.acquired_time].some(t => t.kind === "known" && t.at_ms > now)) return denied;
  if (model && (origin.kind !== "user_message" || content.dependents.length)) return denied;
  const from_input = content.sources.some(source => source.kind === "current_input");
  let review_ref: string | null = null;
  for (const source of content.sources) {
    if (source.kind !== "record") continue;
    const record = get_evidence_source(db, session_ref, source.source);
    if (!record || (model && !model.can_reference(source.source))) return denied;
    if (record.source === "position_review") {
      if (origin.kind !== "user_message" || !from_input || content.verification.kind !== "unverified"
        || (review_ref && review_ref !== source.source.record_ref)) return denied;
      review_ref = source.source.record_ref;
    }
  }
  const correction = args.kind === "correction" ? args.correction : null;
  const parent = correction?.kind === "replace" ? { record_ref: correction.record_ref, revision: correction.expected_revision }
    : correction?.against;
  const supersedes = correction?.kind === "replace" ? correction.record_ref : null;
  if (parent) {
    const old = db.prepare(`SELECT id FROM context_records r WHERE id=? AND revision=? AND session_id=?
      AND kind IN ('evidence','correction') AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM context_records WHERE supersedes_id=r.id))`)
      .get(parent.record_ref, parent.revision, session_ref, supersedes);
    if (!old) return refuse_session_command("revision_conflict", "原证据不存在或已被修订，请查看最新版本。独立反证可单独追加。");
  }
  if (supersedes && db.prepare(`SELECT 1 FROM context_links l JOIN context_records r ON r.id=l.target_record_id
    WHERE l.source_record_id=? AND l.relation='derived_from' AND r.source='position_review' AND r.id IS NOT ?`)
    .get(supersedes, review_ref)) return denied;
  const dependents = new Map((parent ? list_dependents(db, parent.record_ref) : []).map(watch => [watch.id, watch]));
  if (content.dependents.some(target => target.kind !== "watch" || dependents.get(target.watch_ref)?.session_id !== session_ref)) return denied;
  const links = new Map<string, { column: string; id: string; relation: string }>();
  function link(column: string, id: string, relation: string) {
    links.set(`${column}:${id}:${relation}`, { column, id, relation });
  }
  const assessed = new Set<string>();
  for (const assessment of content.assessments) {
    const target = get_target(db, input, assessment.target);
    if (!target) return denied;
    if (model) {
      if (assessment.target.kind !== "record" || !assessment.reason || assessed.has(target.id)
        || content.sources.some(source => source.kind === "record" && source.source.record_ref === target.id)
        || !model.can_reference(assessment.target.source)) return denied;
      assessed.add(target.id);
      for (const watch of list_dependents(db, target.id)) if (watch.session_id === session_ref) dependents.set(watch.id, watch);
    }
    link(target.column, target.id, assessment.relation);
  }
  if (dependents.size && model?.can_notify_watch_dependents === false) return denied;
  for (const source of content.sources) if (source.kind === "record") link("target_record_id", source.source.record_ref, "derived_from");
  if (correction?.kind === "counterevidence") link("target_record_id", correction.against.record_ref, "contradicts");
  const record_ref = randomUUID();
  const revision = correction?.kind === "replace" ? correction.expected_revision + 1 : 1;
  const source = origin.kind === "watch" ? "watch" : "user";
  const payload: unknown = JSON.parse(z.string().parse(origin.payload_json));
  const statement = from_input && source === "user" ? user_statement.safeParse(payload) : undefined;
  if (statement && !statement.success) return denied;
  const original = source === "watch" ? payload : model && input.channel === "http" && statement?.data !== undefined
    ? restore_user_message(statement.data).text : statement?.data;
  if (from_input && original === null) return denied;
  const saved = { ...args, input_ref, source, received_at_ms: origin.received_at, verification_by: source,
    ...(model && content.assessments.length > 0 && { model_assessment: true }),
    ...(from_input && { original }),
    boundary: "来源陈述按原样保存，未独立核实。未知不等于反证。" };
  db.prepare(`INSERT INTO context_records (id,kind,session_id,supersedes_id,scope_json,source,revision,
    content_json,schema_version,observed_at,created_at) VALUES (?,?,?,?,?,?,?, ?,1,?,?)`)
    .run(record_ref, args.kind, session_ref, supersedes, JSON.stringify({ system_version_ref: input.version_ref }), source,
      revision, JSON.stringify(saved), content.acquired_time.kind === "known" ? content.acquired_time.at_ms : null, now);
  for (const { column, id, relation } of links.values()) {
    db.prepare(`INSERT INTO context_links (id,source_record_id,relation,${column},created_at) VALUES (?,?,?,?,?)`)
      .run(randomUUID(), record_ref, relation, id, now);
  }
  const affected_sessions = [];
  const change = model && assessed.size ? (content.assessments.some(item => item.relation === "contradicts")
    ? "新增独立反证材料" : "新增支持材料") : correction?.kind === "counterevidence" ? "新增独立反证材料" : "证据已更正";
  for (const [session, rows] of Map.groupBy(dependents.values(), row => row.session_id)) {
    const detail = !model && session === session_ref ? `\n${content.claim}\n核实限制：${content.verification.limitations}` : "";
    const event = enqueue_follow_up(db, session, `evidence:${record_ref}:${session}`,
      { kind: "evidence", record_ref, revision, dependents: rows.map(row => row.id) },
      `${change}，请复核依赖它的 ${rows.length} 项观察。${detail}\n材料尚未独立核实，未改变系统或持仓安排。`, now);
    affected_sessions.push({ session_ref: session, input_ref: event.input_ref, notification: { kind: "queued" as const, message_ref: event.message_ref } });
  }
  return { state: "recorded", record_ref, revision, affected_sessions,
    text: `${correction ? change : "已记录陈述"} ${record_ref} v${revision}。${saved.boundary} ${content.verification.limitations}` };
}
