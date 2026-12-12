import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Evidence, EvidenceTarget } from "../contracts/evidence.js";
import { refuse_session_command, type SessionInput, type SessionResult } from "../contracts/session.js";
import { enqueue_follow_up } from "../watch/events.js";
import { applicable } from "../watch/lifecycle.js";

type Source = { record_ref: string; revision: number };
export function can_read_source(db: DatabaseSync, session: string, source: Source) {
  return !!db.prepare(`SELECT 1 FROM context_records WHERE session_id=? AND id=? AND revision=? AND account_id IS NULL
    AND kind IN ('evidence','correction','memory','summary','observation')`).get(session, source.record_ref, source.revision);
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

export function record_evidence(db: DatabaseSync, input: SessionInput, args: Evidence): SessionResult {
  const { session_ref, now, input_ref } = input;
  const { content } = args;
  const denied = refuse_session_command("invalid_evidence", "来源、时点或依赖不能在本会话核实，请核对原始记录。未改写证据。");
  const origin = db.prepare(`SELECT kind,received_at,payload_json FROM inbox_events WHERE id=? AND scope_id=? AND seq=?
    AND semantic_status='pending' AND (kind='watch' OR (kind='user_message' AND principal_json IS NOT NULL))`)
    .get(input_ref, input.scope_ref, input.seq);
  if (!origin || [content.event_time, content.published_time, content.acquired_time].some(t => t.kind === "known" && t.at_ms > now)) return denied;
  for (const source of content.sources) {
    if (source.kind === "record" && !can_read_source(db, session_ref, source.source)) return denied;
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
  const dependents = parent ? list_dependents(db, parent.record_ref) : [];
  if (content.dependents.some(target => target.kind !== "watch" || !dependents.some(d =>
    d.session_id === session_ref && d.id === target.watch_ref))) return denied;
  const links = new Map<string, { column: string; id: string; relation: string }>();
  function link(column: string, id: string, relation: string) {
    links.set(`${column}:${id}:${relation}`, { column, id, relation });
  }
  for (const assessment of content.assessments) {
    const target = get_target(db, input, assessment.target);
    if (!target) return denied;
    link(target.column, target.id, assessment.relation);
  }
  for (const source of content.sources) if (source.kind === "record") link("target_record_id", source.source.record_ref, "derived_from");
  if (correction?.kind === "counterevidence") link("target_record_id", correction.against.record_ref, "contradicts");
  const record_ref = randomUUID();
  const revision = correction?.kind === "replace" ? correction.expected_revision + 1 : 1;
  const source = origin.kind === "watch" ? "watch" : "user";
  const original = JSON.parse(z.string().parse(origin.payload_json));
  const saved = { ...args, input_ref, source, received_at_ms: origin.received_at, verification_by: source,
    ...(content.sources.some(s => s.kind === "current_input") && { original: source === "watch" ? original : original.text }),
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
  const change = correction?.kind === "counterevidence" ? "新增独立反证材料" : "证据已更正";
  for (const [session, rows] of Map.groupBy(dependents, row => row.session_id)) {
    const detail = session === session_ref ? `\n${content.claim}\n核实限制：${content.verification.limitations}` : "";
    const event = enqueue_follow_up(db, session, `evidence:${record_ref}:${session}`,
      { kind: "evidence", record_ref, revision, dependents: rows.map(row => row.id) },
      `${change}，请复核依赖它的 ${rows.length} 项观察。${detail}\n材料尚未独立核实，未改变系统或持仓安排。`, now);
    affected_sessions.push({ session_ref: session, input_ref: event.input_ref, notification: { kind: "queued" as const, message_ref: event.message_ref } });
  }
  return { state: "recorded", record_ref, revision, affected_sessions,
    text: `${correction ? change : "已记录陈述"} ${record_ref} v${revision}。${saved.boundary} ${content.verification.limitations}` };
}

export function list_session_context(db: DatabaseSync, session_ref: string) {
  const records = db.prepare(`SELECT r.id record_ref,r.kind,r.source,r.revision,r.supersedes_id,r.created_at created_at_ms,
    r.content_json, (SELECT id FROM context_records WHERE supersedes_id=r.id) successor_ref
    FROM context_records r WHERE session_id=? AND account_id IS NULL AND
    (kind IN ('evidence','correction','memory','summary') OR source IN ('mark_replay','discussion')) ORDER BY rowid`).all(session_ref);
  const links = db.prepare(`SELECT source_record_id,relation,target_record_id,target_watch_id,target_item_id,target_episode_id,target_version_id
    FROM context_links l JOIN context_records r ON l.source_record_id=r.id WHERE r.session_id=? AND r.account_id IS NULL ORDER BY l.rowid`)
    .all(session_ref);
  return { records: records.map(({ content_json, ...row }) => ({ ...row, content: JSON.parse(z.string().parse(content_json)) })), links };
}
