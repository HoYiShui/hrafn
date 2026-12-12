import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Discussion } from "../contracts/evidence.js";
import { source_version } from "../contracts/facts.js";
import { refuse_session_command, type SessionInput, type SessionResult } from "../contracts/session.js";
import { define_operation } from "../store/db-operation.js";
import { can_read_source } from "./evidence.js";

export function record_discussion(db: DatabaseSync, input: SessionInput, discussion: Discussion): SessionResult {
  const { session_ref, scope_ref, now, input_ref } = input;
  const { follow_up_ref, text, branches, sources = [] } = discussion;
  if (sources.some(source => !can_read_source(db, session_ref, source))) {
    return refuse_session_command("invalid_source", "无法引用这条材料，请核对本会话的记录和修订号。");
  }
  if (follow_up_ref) {
    const event = db.prepare(`SELECT e.id FROM inbox_events e LEFT JOIN watches w ON w.session_id=?
      AND w.id=json_extract(e.payload_json,'$.watch_ref') WHERE e.id=? AND e.scope_id=? AND e.source='core:follow'
      AND e.kind='watch' AND e.seq<? AND (json_extract(e.payload_json,'$.watch_ref') IS NULL OR
        (w.status IN ('active','completed') AND w.trigger_generation=json_extract(e.payload_json,'$.trigger_generation')
          AND (w.pinned_version_id=? OR EXISTS (SELECT 1 FROM trading_episodes p WHERE p.id=w.episode_id AND p.status='ongoing'
            AND p.pinned_version_id=w.pinned_version_id))))`).get(session_ref, follow_up_ref, scope_ref, input.seq, input.version_ref);
    if (!event) return refuse_session_command("invalid_follow_up", "这条提醒不属于本会话或已失效。可另行记录新观点。");
    db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=?,processing_json=?
      WHERE id=? AND semantic_status='pending' AND run_id IS NULL`)
      .run(now, JSON.stringify({ kind: "discussion", input_ref }), follow_up_ref);
    db.prepare(`UPDATE jobs SET status='succeeded',finished_at=max(created_at,?) WHERE scope_id=? AND kind='session_driver'
      AND run_id IS NULL AND status='queued' AND NOT EXISTS (SELECT 1 FROM inbox_events WHERE scope_id=? AND semantic_status='pending')`)
      .run(now, scope_ref, scope_ref);
  }
  const record_ref = randomUUID(), work_ref = randomUUID();
  db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'receipt',?,?,'discussion',1,?,1,?)`).run(record_ref, session_ref,
      JSON.stringify({ system_version_ref: input.version_ref }), JSON.stringify({ ...discussion, input_ref }), now);
  for (const id of new Set(sources.map(source => source.record_ref))) {
    db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at) VALUES (?,?,'derived_from',?,?)`)
      .run(randomUUID(), record_ref, id, now);
  }
  const authorization = { job_kind: "context_compaction", product_kind: "memory",
    authorized: { sources: [{ record_ref, revision: 1 }], target: { kind: "create" } } };
  db.prepare(`INSERT INTO jobs (id,kind,scope_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    VALUES (?,'context_compaction',?,?,?,1,'queued',?,3,?)`)
    .run(work_ref, scope_ref, `discussion:${input_ref}`, JSON.stringify(authorization), now, now);
  const future = branches ? `\n未来分支\n${branches.join("\n")}\n已保存供后续讨论，未新增实时来源。` : "";
  return { state: "discussed", record_ref, work_ref,
    text: `已记录本次观点「${text}」。${future}\n反馈将写入 Memory。未修改系统、批准或执行安排。` };
}

const ready = `kind='context_compaction' AND dedupe_key LIKE 'discussion:%' AND
  ((status='queued' AND available_at<=?) OR (status='running' AND lease_expires_at<=?))`;
const claim = z.strictObject({ work_ref: z.uuid(), claim_generation: z.int().positive(), owner: z.uuid() });
const authorization = z.strictObject({ job_kind: z.literal("context_compaction"), product_kind: z.literal("memory"),
  authorized: z.strictObject({ sources: z.tuple([source_version]), target: z.strictObject({ kind: z.literal("create") }) }) });

export const memory_operations = {
  has_memory_work: define_operation("read", z.int(), (db, now) =>
    !!db.prepare(`SELECT 1 FROM jobs WHERE ${ready} LIMIT 1`).get(now, now)),
  claim_memory_work: define_operation("write", z.uuid(), (db, owner) => {
    const now = Date.now();
    const row = db.prepare(`UPDATE jobs SET status='running',claim_generation=claim_generation+1,attempts=attempts+1,
      lease_owner=?,lease_expires_at=? WHERE id=(SELECT id FROM jobs WHERE ${ready} ORDER BY rowid LIMIT 1)
      RETURNING id work_ref,claim_generation,lease_owner owner`).get(owner, now + 5000, now, now);
    return row ? claim.parse(row) : null;
  }),
  commit_memory: define_operation("write", claim, (db, host) => {
    const now = Date.now();
    const row = db.prepare(`SELECT c.session_id,j.payload_json FROM jobs j JOIN conversation_scopes c ON c.id=j.scope_id
      WHERE j.id=? AND j.kind='context_compaction' AND j.dedupe_key LIKE 'discussion:%' AND j.status='running'
        AND j.lease_owner=? AND j.claim_generation=? AND j.lease_expires_at>?`)
      .get(host.work_ref, host.owner, host.claim_generation, now);
    if (!row) return false;
    const session = z.uuid().parse(row.session_id);
    const { authorized } = authorization.parse(JSON.parse(z.string().parse(row.payload_json)));
    const [source] = authorized.sources;
    const receipt = db.prepare(`SELECT content_json FROM context_records r WHERE r.id=? AND r.session_id=? AND r.revision=?
      AND r.source='discussion' AND r.kind='receipt' AND NOT EXISTS (SELECT 1 FROM context_records WHERE supersedes_id=r.id)`)
      .get(source.record_ref, session, source.revision);
    if (!receipt) {
      db.prepare(`UPDATE jobs SET status='cancelled',lease_owner=NULL,lease_expires_at=NULL,finished_at=?,
        error_json='{"kind":"source_changed"}' WHERE id=?`).run(now, host.work_ref);
      return false;
    }
    const { text, branches } = z.object({ text: z.string(), branches: z.array(z.string()).optional() })
      .parse(JSON.parse(z.string().parse(receipt.content_json)));
    const content = [text, ...branches ?? []].join("\n");
    const args = JSON.stringify({ content, kind: "memory", ...authorized });
    const record_ref = randomUUID(), step = randomUUID(), tool = randomUUID();
    db.prepare(`INSERT INTO agent_steps (id,background_job_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at,finished_at)
      VALUES (?,?,0,'tool','succeeded',?,1,?,?)`).run(step, host.work_ref, JSON.stringify([tool]), now, now);
    db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
      VALUES (?,'memory',?,'{}','discussion',1,?,1,?)`).run(record_ref, session, args, now);
    db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at) VALUES (?,?,'derived_from',?,?)`)
      .run(randomUUID(), record_ref, source.record_ref, now);
    db.prepare(`INSERT INTO tool_calls (id,step_id,host_call_id,tool_name,args_digest,args_json,idempotency_key,
      status,result_json,claim_generation,schema_version,created_at,finished_at)
      VALUES (?,?,?,'submit_background_result',?,?,?,'succeeded',?,?,1,?,?)`)
      .run(tool, step, tool, createHash("sha256").update(args).digest("hex"), args, `memory:${host.work_ref}`,
        JSON.stringify({ record_ref, revision: 1 }), host.claim_generation, now, now);
    db.prepare(`UPDATE jobs SET status='succeeded',finished_at=?,lease_owner=NULL,lease_expires_at=NULL WHERE id=?`)
      .run(now, host.work_ref);
    return true;
  }),
};
