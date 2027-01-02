import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { source_version } from "../contracts/facts.js";
import type { EpisodeRef, SourceVersion } from "../contracts/protocols.js";
import type { stored_recap_authorization } from "../contracts/recap.js";
import { define_operation } from "../store/db-operation.js";
import { get_closure } from "./episode-closure.js";
import { get_confirmed_fill, pending_participation, type ConfirmedFill } from "./episode-facts.js";
import { is_fresh_execution_observation } from "./synthetic-execution-facts.js";

const episode_ref = z.custom<EpisodeRef>(value => z.uuid().safeParse(value).success);
const episode = z.object({ id: episode_ref, status: z.enum(["ongoing", "ended"]), pinned_version_id: z.uuid(),
  session_id: z.uuid(), started_at: z.int(), finished_at: z.int().nullable(), attribution_record_id: z.uuid(),
  binding_ref: z.uuid(), generation: z.int().positive(), manual: z.literal([0, 1]).transform(Boolean) });
export type Episode = z.infer<typeof episode>;
const select_episode = `SELECT e.*,r.source='user' manual,json_extract(r.scope_json,'$.binding_ref') binding_ref,
  json_extract(r.scope_json,'$.generation') generation FROM trading_episodes e
  JOIN context_records r ON r.id=e.attribution_record_id AND r.session_id=e.session_id`;

type Change = { kind: "participation"; fact: ConfirmedFill; current: Episode | null }
  | { kind: "closure"; current: Episode; proof: Closure };

function get_fill_change(db: DatabaseSync, fill_ref: string, now: number): Change | undefined {
  const fact = get_confirmed_fill(db, fill_ref, now);
  if (!fact) return;
  const { row, trade } = fact;
  const active = db.prepare(`${select_episode} WHERE e.session_id=? AND e.status='ongoing'`).get(row.session_ref);
  const ongoing = active && episode.safeParse(active);
  if (ongoing && !ongoing.success) return;
  let current = ongoing?.data ?? null;
  if (row.fill_episode && row.order_episode && row.fill_episode !== row.order_episode) {
    // get_confirmed_fill has verified the explicit assignment and the original order's prior participation.
    if (current?.id !== row.fill_episode) return;
  } else if (!current || row.sent_at <= current.started_at) {
    const prior = db.prepare(`${select_episode} WHERE e.session_id=? AND e.status='ended'
      AND e.finished_at>=? ORDER BY e.finished_at LIMIT 1`).get(row.session_ref, row.sent_at);
    if (prior) {
      const parsed = episode.safeParse(prior);
      if (!parsed.success || parsed.data.finished_at === null || row.executed_at < parsed.data.started_at
        || row.executed_at > parsed.data.finished_at) return;
      current = parsed.data;
    }
  }
  if (row.fill_episode && row.fill_episode !== current?.id) return;
  if (current && (current.binding_ref !== row.binding_ref || current.generation !== row.generation)) return;
  if (current && row.executed_at < current.started_at && (current.manual || trade.position_effect === "reduce")) return;
  if (current?.status === "ongoing" && row.executed_at > current.started_at) {
    const proof = get_closure(db, current, now, row.executed_at);
    if (proof?.kind === "deferred") return;
    if (proof) return { kind: "closure", current, proof };
  }
  if (current) {
    if (current.pinned_version_id !== row.version_ref || (row.order_episode && row.order_episode !== current.id
      && row.fill_episode !== current.id)) return;
  } else if (row.order_episode || trade.position_effect !== "increase") return;
  return { kind: "participation", fact, current };
}

function record_evidence(db: DatabaseSync, args: { session_id: string; episode_id: EpisodeRef; binding_ref: string;
  generation: number; source: string; observed_at: number; now: number; content: object; sources: SourceVersion[] }) {
  const { session_id, episode_id, binding_ref, generation, source, observed_at, now } = args;
  const sources = [...new Map(args.sources.map(item => [item.record_ref, item])).values()];
  const id = randomUUID();
  db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
    VALUES (?,'attribution',?,?,?,1,?,1,?,?)`).run(id, session_id, JSON.stringify({ episode_ref: episode_id, binding_ref, generation }),
      source, JSON.stringify({ ...args.content, sources }), observed_at, now);
  const link = db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
    VALUES (?,?,'derived_from',?,?)`);
  for (const target of sources) link.run(randomUUID(), id, target.record_ref, now);
  return source_version.parse({ record_ref: id, revision: 1 });
}

function record_participation(db: DatabaseSync, fact: ConfirmedFill, current: Episode | null, now: number) {
  const { row, trade, sources } = fact;
  const id = current?.id ?? episode_ref.parse(randomUUID());
  const attribution = record_evidence(db, { session_id: row.session_ref, episode_id: id, binding_ref: row.binding_ref,
    generation: row.generation, source: "episode:participation", observed_at: row.executed_at, now, sources: [...sources, fact.basis],
    content: { ...trade, basis: fact.basis, accepted_at_ms: fact.order.accepted_at_ms,
      quantity: row.quantity, price: row.price, fee: row.fee, fee_asset: row.fee_asset,
      executed_at_ms: row.executed_at, fill_ref: row.fill_ref, fill_revision: row.fill_revision + (row.fill_episode ? 0 : 1),
      order_ref: row.order_ref, order_revision: row.order_revision + (row.order_episode ? 0 : 1),
      ...(row.order_episode && row.order_episode !== id ? { order_episode_ref: row.order_episode } : {}),
      attempt_ref: row.attempt_ref, attempt_revision: row.attempt_revision, item_ref: row.item_ref,
      decision_ref: row.decision_ref, pinned_version_ref: row.version_ref } });
  if (!current) {
    db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
      VALUES (?,?,?,?,'ongoing',?,?)`).run(id, row.session_ref, row.system_ref, row.version_ref, attribution.record_ref, row.executed_at);
  } else if (row.executed_at < current.started_at) {
    db.prepare(`UPDATE trading_episodes SET started_at=?,attribution_record_id=? WHERE id=? AND status='ongoing'`)
      .run(row.executed_at, attribution.record_ref, id);
  }
  if (!row.order_episode) {
    const change = db.prepare(`UPDATE orders SET episode_id=?,attribution_record_id=?,revision=revision+1
      WHERE id=? AND revision=? AND attribution_source='submission' AND episode_id IS NULL AND attribution_record_id IS NULL`)
      .run(id, attribution.record_ref, row.order_ref, row.order_revision);
    if (change.changes !== 1) throw new Error("Order attribution conflict");
  }
  if (row.fill_episode) return;
  const change = db.prepare(`UPDATE fills SET episode_id=?,attribution_record_id=?,revision=revision+1
    WHERE id=? AND revision=? AND attribution_source='submission' AND episode_id IS NULL AND attribution_record_id IS NULL`)
    .run(id, attribution.record_ref, row.fill_ref, row.fill_revision);
  if (change.changes !== 1) throw new Error("Fill attribution conflict");
}

type Closure = Extract<ReturnType<typeof get_closure>, { kind: "verified" }>;

// The closure evidence, terminal state and fixed authorization must commit together.
function finish_episode(db: DatabaseSync, current: Episode, proof: Closure, now: number) {
  const { id, session_id, binding_ref, generation } = current;
  const sources = [proof.snapshot];
  if (proof.start) sources.push(proof.start);
  if (proof.boundary) sources.push(proof.boundary.closure, proof.boundary.snapshot);
  const closure = record_evidence(db, { session_id, episode_id: id, binding_ref, generation, source: "episode:closure",
    observed_at: proof.finished_at, now, sources,
    content: { finished_at_ms: proof.finished_at, boundary: proof.boundary,
      manual_start_ref: current.manual ? current.attribution_record_id : null,
      pinned_version_ref: current.pinned_version_id, participation: proof.sources } });
  if (current.manual) {
    // Keep the private decision traceable without adding it to the authorized sources.
    db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_episode_id,created_at)
      VALUES (?,?,'supports',?,?)`).run(randomUUID(), current.attribution_record_id, id, now);
  }
  const updated = db.prepare(`UPDATE trading_episodes SET status='ended',finished_at=?,closure_record_id=?,attribution_record_id=?
    WHERE id=? AND status='ongoing' AND attribution_record_id=?`)
    .run(proof.finished_at, closure.record_ref, proof.participation_ref, id, current.attribution_record_id);
  if (updated.changes !== 1) throw new Error("Episode closure conflict");
  const payload = { job_kind: "recap", product_kind: "recap", format: "episode_review", authorized: {
    kind: "recap", episode_refs: [id], sources: [closure, ...proof.sources], target: { kind: "create" },
  } } satisfies z.output<typeof stored_recap_authorization>;
  db.prepare(`INSERT INTO jobs (id,kind,scope_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    VALUES (?,'recap',(SELECT id FROM conversation_scopes WHERE session_id=?),?,?,1,'queued',?,3,?)`)
    .run(randomUUID(), session_id, `recap:${id}`, JSON.stringify(payload), now, now);
}

type Scan = {
  revision: string;
  retry_at: number;
  fills: { through: number; executed_at: number; rowid: number } | null;
  session: string;
  complete: boolean;
};
const scans = new WeakMap<DatabaseSync, Scan>();
const batch = 32;

// Bound each pass by insertion order, but evaluate participation in execution order.
// A revision change during the pass schedules another pass instead of starving later pages.
function get_next_change(db: DatabaseSync, now: number, revision: string): Change | undefined {
  let scan = scans.get(db);
  if (scan?.complete && scan.revision === revision && now < scan.retry_at) return;
  if (!scan || scan.complete) {
    const through = z.int().parse(db.prepare("SELECT coalesce(max(rowid),0) last_fill FROM fills").get()?.last_fill);
    scan = { revision, retry_at: Infinity, fills: { through, executed_at: -1, rowid: 0 }, session: "", complete: false };
    scans.set(db, scan);
  }
  if (scan.fills) {
    const rows = db.prepare(`SELECT f.rowid,f.id,f.executed_at,max(f.recorded_at,o.recorded_at) ready_at
      FROM fills f JOIN orders o ON o.id=f.order_id
      WHERE f.rowid<=? AND ${pending_participation}
        AND f.executed_at BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER} AND ready_at BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
        AND (f.executed_at,f.rowid)>(?,?) ORDER BY f.executed_at,f.rowid LIMIT ?`)
      .all(scan.fills.through, scan.fills.executed_at, scan.fills.rowid, batch);
    for (const row of rows) {
      const ready = z.int().parse(row.ready_at);
      if (ready > now) scan.retry_at = Math.min(scan.retry_at, ready);
      else {
        const change = get_fill_change(db, z.string().parse(row.id), now);
        if (change) return change;
      }
      scan.fills.executed_at = z.int().parse(row.executed_at);
      scan.fills.rowid = z.int().parse(row.rowid);
    }
    if (rows.length === batch) return;
    scan.fills = null;
  }
  const active = db.prepare(`${select_episode} WHERE e.status='ongoing' AND e.session_id>?
    ORDER BY e.session_id LIMIT ?`).all(scan.session, batch);
  for (const row of active) {
    const result = episode.safeParse(row);
    if (result.success) {
      const proof = get_closure(db, result.data, now);
      if (proof?.kind === "verified") return { kind: "closure", current: result.data, proof };
      if (proof?.kind === "deferred") scan.retry_at = Math.min(scan.retry_at, proof.retry_at);
    }
    scan.session = z.string().parse(row.session_id);
  }
  scan.complete = active.length < batch;
}

// data_version covers other connections, total_changes covers this worker. Never apply a stale read plan.
function get_database_revision(db: DatabaseSync) {
  return db.prepare(`SELECT data_version||'/'||total_changes() revision FROM pragma_data_version`).get()?.revision;
}
const pending = new WeakMap<DatabaseSync, { change: Change; revision: string }>();

export const episode_operations = {
  has_episode_work: define_operation("read", z.int().nonnegative(), (db, now) => {
    pending.delete(db);
    const revision = z.string().parse(get_database_revision(db));
    const change = get_next_change(db, now, revision);
    if (!change) return false;
    scans.delete(db);
    pending.set(db, { change, revision });
    return true;
  }),
  advance_episodes: define_operation("write", z.undefined(), db => {
    const now = Date.now();
    const plan = pending.get(db);
    pending.delete(db);
    if (!plan || plan.revision !== get_database_revision(db)) return null;
    const { change } = plan;
    if (change.kind === "participation") record_participation(db, change.fact, change.current, now);
    if (change.kind === "closure" && (change.proof.historical
      ? change.proof.created_at <= now : is_fresh_execution_observation(change.proof, now))) {
      finish_episode(db, change.current, change.proof, now);
    }
    return null;
  }),
};
