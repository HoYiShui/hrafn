import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { run_transaction } from "../../src/store/db-connection.js";

type SourceRevision = { record_ref: string; revision: number };

// The caller owns the write transaction that persists the Episode and its evidence.
export function insert_recap_job_for_tests(db: DatabaseSync, scope_ref: string, episode_ref: string,
  authorized: object, available_at_ms: number, work = randomUUID()) {
  const key = `recap:${episode_ref}`;
  const payload = { job_kind: "recap", product_kind: "recap", authorized };
  db.prepare(`INSERT INTO jobs (id,scope_id,kind,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    VALUES (?,?,'recap',?,?,1,'queued',?,3,?)`).run(work, scope_ref, key, JSON.stringify(payload), available_at_ms, available_at_ms);
  return { work, key };
}

// Seed the durable worker boundary with Session-only evidence. Native fills use closed-episode.ts.
export function queue_legacy_recap_for_tests(db: DatabaseSync,
  { session_ref, system_ref, scope_ref, pinned_version_ref }: {
    session_ref: string; system_ref: string; scope_ref: string; pinned_version_ref: string;
  }, { executed_at_ms, finished_at_ms, evidence_created_at_ms, available_at_ms }: {
    executed_at_ms: number; finished_at_ms: number; evidence_created_at_ms: number; available_at_ms: number;
  }, authorize: (episode_ref: string, participation: SourceRevision, closure: SourceRevision) => object) {
  const episode = randomUUID();
  const participation = { record_ref: randomUUID(), revision: 1 };
  const closure = { record_ref: randomUUID(), revision: 1 };
  const { work, key } = run_transaction(db, "write", 1, undefined, () => {
    const add = db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,
      schema_version,created_at) VALUES (?,'attribution',?,?,?,1,?,1,?)`);
    const scope = JSON.stringify({ episode_ref: episode });
    add.run(participation.record_ref, session_ref, scope, "episode:participation",
      JSON.stringify({ pinned_version_ref, executed_at_ms }), evidence_created_at_ms);
    add.run(closure.record_ref, session_ref, scope, "episode:closure",
      JSON.stringify({ pinned_version_ref, finished_at_ms, participation: [participation] }), evidence_created_at_ms);
    db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
      closure_record_id,started_at,finished_at) VALUES (?,?,?,?,'ended',?,?,?,?)`)
      .run(episode, session_ref, system_ref, pinned_version_ref, participation.record_ref, closure.record_ref, executed_at_ms, finished_at_ms);
    return insert_recap_job_for_tests(db, scope_ref, episode, authorize(episode, participation, closure), available_at_ms);
  });
  return { episode, work, key, session_ref };
}
