import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { source_version } from "../contracts/facts.js";
import type { BackgroundJobAuthorization, EpisodeRef, SourceVersion } from "../contracts/protocols.js";
import { define_operation } from "../store/db-operation.js";
import { get_closure } from "./episode-closure.js";
import { get_confirmed_fill, type ConfirmedFill } from "./episode-facts.js";
import { is_fresh_execution_observation } from "./synthetic-execution-facts.js";

const episode_ref = z.custom<EpisodeRef>(value => z.uuid().safeParse(value).success);
const episode = z.object({ id: episode_ref, status: z.enum(["ongoing", "ended"]), pinned_version_id: z.uuid(),
  session_id: z.uuid(), started_at: z.int(), finished_at: z.int().nullable(), attribution_record_id: z.uuid(),
  binding_ref: z.uuid(), generation: z.int().positive() });
export type Episode = z.infer<typeof episode>;
const select_episode = `SELECT e.*,json_extract(r.scope_json,'$.binding_ref') binding_ref,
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
  if (!current || row.sent_at < current.started_at) {
    const prior = db.prepare(`${select_episode} WHERE e.session_id=? AND e.status='ended'
      AND e.finished_at>=? ORDER BY e.finished_at LIMIT 1`).get(row.session_ref, row.sent_at);
    if (prior) {
      const parsed = episode.safeParse(prior);
      if (!parsed.success || row.executed_at < parsed.data.started_at || row.executed_at > parsed.data.finished_at!) return;
      current = parsed.data;
    }
  }
  if (current?.status === "ongoing" && trade.position_effect === "increase" && row.executed_at > current.started_at) {
    const proof = get_closure(db, current, now);
    if (proof && proof.observed_at < row.executed_at) return { kind: "closure", current, proof };
  }
  if (current) {
    if (current.binding_ref !== row.binding_ref || current.generation !== row.generation
      || current.pinned_version_id !== row.version_ref || (row.order_episode && row.order_episode !== current.id)) return;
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
      executed_at_ms: row.executed_at, fill_ref: row.fill_ref, fill_revision: row.fill_revision + 1,
      order_ref: row.order_ref, order_revision: row.order_revision + (row.order_episode ? 0 : 1),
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
      WHERE id=? AND revision=? AND attribution_source='submission' AND episode_id IS NULL`)
      .run(id, attribution.record_ref, row.order_ref, row.order_revision);
    if (change.changes !== 1) throw new Error("Order attribution conflict");
  }
  const change = db.prepare(`UPDATE fills SET episode_id=?,attribution_record_id=?,revision=revision+1
    WHERE id=? AND revision=? AND attribution_source='submission' AND episode_id IS NULL`)
    .run(id, attribution.record_ref, row.fill_ref, row.fill_revision);
  if (change.changes !== 1) throw new Error("Fill attribution conflict");
}

type Closure = NonNullable<ReturnType<typeof get_closure>>;
type Recap = Extract<BackgroundJobAuthorization, { job_kind: "recap" }>;
type RecapPayload = Omit<Recap, "authorized"> & { authorized: Omit<Recap["authorized"], "kind"> };

// The closure evidence, terminal state and fixed authorization must commit together.
function finish_episode(db: DatabaseSync, current: Episode, proof: Closure, now: number) {
  const { id, session_id, binding_ref, generation } = current;
  const closure = record_evidence(db, { session_id, episode_id: id, binding_ref, generation, source: "episode:closure",
    observed_at: proof.finished_at, now, sources: [proof.snapshot], content: { finished_at_ms: proof.finished_at,
      pinned_version_ref: current.pinned_version_id, participation: proof.sources } });
  const updated = db.prepare(`UPDATE trading_episodes SET status='ended',finished_at=?,closure_record_id=?
    WHERE id=? AND status='ongoing'`).run(proof.finished_at, closure.record_ref, id);
  if (updated.changes !== 1) throw new Error("Episode closure conflict");
  const payload = { job_kind: "recap", product_kind: "recap", authorized: {
    episode_refs: [id], sources: [closure, ...proof.sources], target: { kind: "create" },
  } } satisfies RecapPayload;
  db.prepare(`INSERT INTO jobs (id,kind,scope_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    VALUES (?,'recap',(SELECT id FROM conversation_scopes WHERE session_id=?),?,?,1,'queued',?,3,?)`)
    .run(randomUUID(), session_id, `recap:${id}`, JSON.stringify(payload), now, now);
}

// Cursors are only scan hints. Restart reads the append-only inputs again, and a rollback leaves the candidate visible.
const cursors = new WeakMap<DatabaseSync, { fill: number; context: number }>();
function get_next_change(db: DatabaseSync, now: number): Change | undefined {
  const cursor = cursors.get(db) ?? { fill: 0, context: 0 };
  cursors.set(db, cursor);
  const rows = db.prepare(`SELECT rowid,id,episode_id,attribution_source FROM fills WHERE rowid>? ORDER BY rowid LIMIT 32`).all(cursor.fill);
  for (const row of rows) {
    if (!row.episode_id && row.attribution_source === "submission") {
      const change = get_fill_change(db, z.string().parse(row.id), now);
      if (change) return change;
    }
    cursor.fill = z.int().parse(row.rowid);
  }
  const checked = new Set<string>();
  const events = db.prepare(`SELECT rowid,session_id,source FROM context_records WHERE rowid>? ORDER BY rowid LIMIT 128`).all(cursor.context);
  for (const event of events) {
    if ((event.source === "synthetic" || event.source === "episode:participation")
      && typeof event.session_id === "string" && !checked.has(event.session_id)) {
      checked.add(event.session_id);
      const result = episode.safeParse(db.prepare(`${select_episode} WHERE e.session_id=? AND e.status='ongoing'`).get(event.session_id));
      if (result.success) {
        const proof = get_closure(db, result.data, now);
        if (proof) return { kind: "closure", current: result.data, proof } as const;
      }
    }
    cursor.context = z.int().parse(event.rowid);
  }
}

// data_version covers other connections, total_changes covers this worker. Never apply a stale read plan.
function get_database_revision(db: DatabaseSync) {
  return db.prepare(`SELECT data_version||'/'||total_changes() revision FROM pragma_data_version`).get()?.revision;
}
const pending = new WeakMap<DatabaseSync, { change: Change; revision: string }>();

export const episode_operations = {
  has_episode_work: define_operation("read", z.int().nonnegative(), (db, now) => {
    pending.delete(db);
    const change = get_next_change(db, now);
    if (!change) return false;
    pending.set(db, { change, revision: z.string().parse(get_database_revision(db)) });
    return true;
  }),
  advance_episodes: define_operation("write", z.undefined(), db => {
    const now = Date.now();
    const plan = pending.get(db);
    pending.delete(db);
    if (plan && plan.revision !== get_database_revision(db)) return null;
    const change = plan?.change ?? get_next_change(db, now);
    if (change?.kind === "participation") record_participation(db, change.fact, change.current, now);
    if (change?.kind === "closure" && is_fresh_execution_observation(change.proof, now)) {
      finish_episode(db, change.current, change.proof, now);
    }
    return null;
  }),
};
