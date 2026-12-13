import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { simulator_trade } from "../adapters/exchanges/simulator/protocol.js";
import { telegram_target } from "../adapters/telegram/protocol.js";
import { decimal, source_version } from "../contracts/facts.js";
import { parse_claim_generation } from "../contracts/parsers.js";
import type { BackgroundJobAuthorization, BackgroundResultRequest, ClaimGeneration, EpisodeRef, ToolCallRef, WorkRef } from "../contracts/protocols.js";
import { define_operation } from "../store/db-operation.js";

const instant = z.int().min(0).max(8_640_000_000_000_000);
const work_ref = z.custom<WorkRef>(value => z.uuid().safeParse(value).success);
const tool_call_ref = z.custom<ToolCallRef>(value => z.uuid().safeParse(value).success);
const claim_generation = z.custom<ClaimGeneration>(value => parse_claim_generation(value).kind === "ok");
const host = z.strictObject({ work_ref, tool_call_ref, claim_generation });
const sources = z.tuple([source_version], source_version).refine(rows => new Set(rows.map(r => r.record_ref)).size === rows.length);
const authorized = z.strictObject({ kind: z.literal("recap"),
  episode_refs: z.tuple([z.custom<EpisodeRef>(value => z.uuid().safeParse(value).success)]), sources,
  target: z.strictObject({ kind: z.literal("create") }) });
const authorization = z.strictObject({ job_kind: z.literal("recap"), product_kind: z.literal("recap"),
  authorized: authorized.extend({ kind: authorized.shape.kind.default("recap") }) }) satisfies z.ZodType<BackgroundJobAuthorization>;
const request: z.ZodType<BackgroundResultRequest, BackgroundResultRequest> = z.strictObject({ kind: z.literal("background_result"),
  tool_name: z.literal("submit_background_result"), host, payload: authorized.extend({ content: z.string().min(1) }) });
const receipt = z.strictObject({ record_ref: z.uuid(), revision: z.literal(1), message_ref: z.uuid() });
const route = z.union([z.strictObject({ channel: z.literal("http") }), telegram_target]);
const episode = z.object({ pinned_version_ref: z.uuid(), started_at_ms: instant, finished_at_ms: instant,
  participation: source_version, closure: source_version });
const closure_content = z.object({ pinned_version_ref: z.uuid(), finished_at_ms: instant, participation: sources });
const participation_content = z.object({ pinned_version_ref: z.uuid(), executed_at_ms: instant });
const amount = decimal.refine(value => !value.startsWith("-") && /[1-9]/.test(value)).optional().catch(undefined);
const trade = z.object({ ...simulator_trade.shape, quantity: amount, price: amount });
const job = z.object({ work_ref, scope_id: z.uuid(), session_id: z.uuid(), dedupe_key: z.string(), payload_json: z.string(),
  claim_generation, owner: z.uuid() });
type Job = z.output<typeof job>;
type Basis = z.output<typeof episode> & { authorized: z.output<typeof authorized>; activity?: string[] };
export type RecapClaim = z.output<typeof host> & Basis & { owner: string };

function summarize_trades(trades: z.output<typeof trade>[]) {
  const actions = new Map<string, { count: number; detail: string }>();
  for (const { market, side, position_effect, quantity, price } of trades) {
    const label = `${market} ${side === "buy" ? "买入" : "卖出"}${position_effect === "increase" ? "增仓" : "减仓"}`;
    const existing = actions.get(label);
    if (existing) existing.count++;
    else actions.set(label, { count: 1, detail: `${quantity ? ` ${quantity}` : ""}${price ? `，成交价 ${price}` : ""}` });
  }
  return Array.from(actions, ([label, { count, detail }]) => `${label}${count === 1 ? detail : ` ${count} 笔`}。`);
}

export function build_recap_result(claim: RecapClaim) {
  const { work_ref, tool_call_ref, claim_generation, authorized, participation, closure } = claim;
  const content = [
    `交易轮次 ${authorized.episode_refs[0]} 已结束。适用系统版本 ${claim.pinned_version_ref}。`,
    `${new Date(claim.started_at_ms).toISOString()} 确认参与，依据 ${participation.record_ref}（修订 ${participation.revision}）。`,
    ...(claim.activity ?? []),
    `${new Date(claim.finished_at_ms).toISOString()} 核实本轮持仓全部平仓，依据 ${closure.record_ref}（修订 ${closure.revision}）。`,
    "余单和观察安排独立跟进。本次回顾未修改系统或发起交易。",
  ].join("\n");
  return { kind: "background_result", tool_name: "submit_background_result",
    host: { work_ref, claim_generation, tool_call_ref }, payload: { ...authorized, content } } satisfies BackgroundResultRequest;
}

const due = `kind='recap' AND ((status='queued' AND available_at<=:now) OR (status='running' AND lease_expires_at<=:now))`;
const job_fields = `SELECT j.id work_ref,j.scope_id,c.session_id,j.dedupe_key,j.payload_json,j.claim_generation,j.lease_owner owner
  FROM jobs j JOIN conversation_scopes c ON c.id=j.scope_id AND c.kind='session'`;

function get_basis(db: DatabaseSync, row: Job): Basis | null {
  const parsed = authorization.safeParse(JSON.parse(row.payload_json));
  if (!parsed.success) return null;
  const { authorized } = parsed.data;
  const [ref] = authorized.episode_refs;
  if (row.dedupe_key !== `recap:${ref}`) return null;
  const ended = db.prepare(`SELECT pinned_version_id pinned_version_ref,started_at started_at_ms,finished_at finished_at_ms,
    attribution_record_id,closure_record_id FROM trading_episodes WHERE id=? AND session_id=? AND status='ended'`)
    .get(ref, row.session_id);
  if (!ended) return null;
  const participation = authorized.sources.find(s => s.record_ref === ended.attribution_record_id);
  const closure = authorized.sources.find(s => s.record_ref === ended.closure_record_id);
  if (!participation || !closure || participation.record_ref === closure.record_ref) return null;
  const data = episode.safeParse({ ...ended, participation, closure });
  if (!data.success) return null;
  const { pinned_version_ref, started_at_ms, finished_at_ms } = data.data;
  const records = db.prepare(`SELECT r.id,r.content_json FROM json_each(?) s JOIN context_records r
    ON r.id=s.value->>'record_ref' AND r.revision=s.value->>'revision'
    WHERE r.session_id=? AND r.account_id IS NULL AND r.kind='attribution' AND r.scope_json->>'episode_ref'=?
      AND r.source=CASE WHEN r.id=? THEN 'episode:closure' ELSE 'episode:participation' END
      AND NOT EXISTS (SELECT 1 FROM context_records WHERE supersedes_id=r.id)
    ORDER BY r.content_json->>'executed_at_ms',s.key`).all(JSON.stringify(authorized.sources), row.session_id, ref, closure.record_ref);
  if (records.length !== authorized.sources.length) return null;
  const revisions = new Map(authorized.sources.map(s => [s.record_ref, s.revision]));
  revisions.delete(closure.record_ref);
  const trades: z.output<typeof trade>[] = [];
  for (const record of records) {
    const content: unknown = JSON.parse(z.string().parse(record.content_json));
    if (record.id === closure.record_ref) {
      const proof = closure_content.safeParse(content);
      if (!proof.success || proof.data.pinned_version_ref !== pinned_version_ref || proof.data.finished_at_ms !== finished_at_ms
        || proof.data.participation.length !== revisions.size
        || proof.data.participation.some(s => revisions.get(s.record_ref) !== s.revision)) return null;
    } else {
      const fill = participation_content.safeParse(content);
      if (!fill.success || fill.data.pinned_version_ref !== pinned_version_ref || fill.data.executed_at_ms < started_at_ms
        || fill.data.executed_at_ms > finished_at_ms) return null;
      const detail = trade.safeParse(content);
      if (detail.success) trades.push(detail.data);
    }
  }
  return { ...data.data, authorized, ...(trades.length ? { activity: summarize_trades(trades) } : {}) };
}

const recap_call = `SELECT j.status,t.result_json,s.id step_id,t.id tool_call_ref,t.args_json FROM jobs j
  JOIN agent_steps s ON s.background_job_id=j.id AND s.step_index=0 AND s.kind='tool' AND s.status=j.status
  JOIN checkpoints p ON p.background_job_id=j.id AND p.step_id=s.id AND p.sequence=j.claim_generation
  JOIN tool_calls t ON t.step_id=s.id AND t.status=j.status AND t.claim_generation=j.claim_generation
  WHERE j.id=? AND j.kind='recap' AND t.host_call_id=t.id AND t.tool_name='submit_background_result'
    AND t.idempotency_key=j.dedupe_key AND s.tool_call_refs_json=json_array(t.id) AND p.state_json->>'tool_call_ref'=t.id
    AND (j.status='succeeded' OR (j.status='running' AND p.state_json->>'owner'=j.lease_owner))`;

function close_failed_work(db: DatabaseSync, id: string, now: number, reason: "attempts_exhausted" | "source_changed" | "invalid_checkpoint") {
  const error = JSON.stringify({ kind: reason });
  db.prepare(`UPDATE jobs SET status=?,lease_owner=NULL,lease_expires_at=NULL,finished_at=max(created_at,?),error_json=?
    WHERE id=?`).run(reason === "attempts_exhausted" ? "dead_letter" : "cancelled", now, error, id);
  db.prepare(`UPDATE tool_calls SET status='failed',finished_at=max(created_at,?),error_json=?
    WHERE step_id IN (SELECT id FROM agent_steps WHERE background_job_id=?) AND status='running'`).run(now, error, id);
  db.prepare(`UPDATE agent_steps SET status='failed',finished_at=max(created_at,?) WHERE background_job_id=? AND status='running'`)
    .run(now, id);
}

function claim_recap_work(db: DatabaseSync, owner: string): RecapClaim | null {
  const now = Date.now();
  const next = db.prepare(`SELECT id,status,attempts>=max_attempts exhausted FROM jobs WHERE ${due} ORDER BY rowid LIMIT 1`).get({ now });
  if (!next) return null;
  const id = z.string().parse(next.id);
  if (next.exhausted) {
    close_failed_work(db, id, now, "attempts_exhausted");
    return null;
  }
  const previous = next.status === "running" ? db.prepare(recap_call).get(id) : undefined;
  if (next.status === "running" && !previous) {
    close_failed_work(db, id, now, "invalid_checkpoint");
    return null;
  }
  db.prepare(`UPDATE jobs SET status='running',claim_generation=claim_generation+1,attempts=attempts+1,
    lease_owner=?,lease_expires_at=? WHERE id=?`).run(owner, now + 15_000, id);
  const row = job.parse(db.prepare(`${job_fields} WHERE j.id=?`).get(id));
  const basis = get_basis(db, row);
  if (!basis) {
    close_failed_work(db, id, now, "source_changed");
    return null;
  }
  const step = z.uuid().parse(previous?.step_id ?? randomUUID());
  const claim = { ...basis, owner, work_ref: row.work_ref, claim_generation: row.claim_generation,
    tool_call_ref: tool_call_ref.parse(previous?.tool_call_ref ?? randomUUID()) };
  const args = JSON.stringify(build_recap_result(claim).payload);
  if (previous) {
    if (previous.args_json !== args) {
      close_failed_work(db, id, now, "source_changed");
      return null;
    }
    db.prepare("UPDATE tool_calls SET claim_generation=? WHERE id=?").run(claim.claim_generation, claim.tool_call_ref);
  } else {
    db.prepare(`INSERT INTO agent_steps (id,background_job_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at)
      VALUES (?,?,0,'tool','running',?,1,?)`).run(step, id, JSON.stringify([claim.tool_call_ref]), now);
    db.prepare(`INSERT INTO tool_calls (id,step_id,host_call_id,tool_name,args_digest,args_json,idempotency_key,
      status,claim_generation,schema_version,created_at) VALUES (?,?,?,'submit_background_result',?,?,?,'running',?,1,?)`)
      .run(claim.tool_call_ref, step, claim.tool_call_ref, createHash("sha256").update(args).digest("hex"), args,
        row.dedupe_key, claim.claim_generation, now);
  }
  // Completion clears lease_owner. The final checkpoint identifies who can replay the receipt.
  db.prepare(`INSERT INTO checkpoints (id,background_job_id,step_id,sequence,schema_version,state_json,created_at)
    VALUES (?,?,?,?,1,?,?)`).run(randomUUID(), id, step, claim.claim_generation, JSON.stringify({ owner, tool_call_ref: claim.tool_call_ref }), now);
  return claim;
}

const submission = z.strictObject({ owner: z.uuid(), request });
function submit_background_result(db: DatabaseSync, { owner, request }: z.output<typeof submission>) {
  const { host, payload } = request;
  const now = Date.now();
  const args = JSON.stringify(payload);
  const call = db.prepare(`${recap_call} AND j.claim_generation=? AND t.id=? AND t.args_json=?
    AND p.state_json->>'owner'=? AND (j.status='succeeded' OR j.lease_expires_at>?)`)
    .get(host.work_ref, host.claim_generation, host.tool_call_ref, args, owner, now);
  if (!call) return null;
  if (call.status === "succeeded") return receipt.parse(JSON.parse(z.string().parse(call.result_json)));
  const row = job.parse(db.prepare(`${job_fields} WHERE j.id=?`).get(host.work_ref));
  const basis = get_basis(db, row);
  if (!basis || JSON.stringify(build_recap_result({ ...basis, ...host, owner }).payload) !== args) {
    close_failed_work(db, row.work_ref, now, "source_changed");
    return null;
  }
  const session = db.prepare("SELECT route_json FROM trading_sessions WHERE id=?").get(row.session_id);
  const target = route.parse(JSON.parse(z.string().parse(session?.route_json)));
  const result = receipt.parse({ record_ref: randomUUID(), revision: 1, message_ref: randomUUID() });
  const scope = { episode_ref: basis.authorized.episode_refs[0], system_version_ref: basis.pinned_version_ref };
  // A lost lease must discard the product, delivery and receipt together without failing the worker request.
  db.exec("SAVEPOINT recap_result");
  db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'recap',?,?,'recap',1,?,1,?)`).run(result.record_ref, row.session_id, JSON.stringify(scope), args, now);
  const link = db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
    VALUES (?,?,'derived_from',?,?)`);
  for (const source of basis.authorized.sources) link.run(randomUUID(), result.record_ref, source.record_ref, now);
  db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_episode_id,created_at)
    VALUES (?,?,'derived_from',?,?)`).run(randomUUID(), result.record_ref, scope.episode_ref, now);
  const http = target.channel === "http";
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
    status,next_attempt_at,created_at,finished_at,delivery_result_json) VALUES (?,?,?,?,?,1,?,?,?,?,?)`)
    .run(result.message_ref, row.scope_id, row.dedupe_key, JSON.stringify(target), JSON.stringify({ text: payload.content }),
      http ? "sent" : "queued", now, now, http ? now : null, http ? '{"kind":"api_available"}' : null);
  db.prepare("UPDATE tool_calls SET status='succeeded',result_json=?,finished_at=? WHERE id=?")
    .run(JSON.stringify(result), now, host.tool_call_ref);
  db.prepare("UPDATE agent_steps SET status='succeeded',finished_at=? WHERE id=?").run(now, z.uuid().parse(call.step_id));
  const finished = db.prepare(`UPDATE jobs SET status='succeeded',finished_at=?,lease_owner=NULL,lease_expires_at=NULL
    WHERE id=? AND status='running' AND lease_owner=? AND claim_generation=? AND lease_expires_at>?`)
    .run(now, host.work_ref, owner, host.claim_generation, Date.now());
  if (finished.changes !== 1) db.exec("ROLLBACK TO recap_result");
  db.exec("RELEASE recap_result");
  return finished.changes === 1 ? result : null;
}

export const recap_operations = {
  has_recap_work: define_operation("read", instant, (db, now) => !!db.prepare(`SELECT 1 FROM jobs WHERE ${due} LIMIT 1`).get({ now })),
  claim_recap_work: define_operation("write", z.uuid(), claim_recap_work),
  submit_background_result: define_operation("write", submission, submit_background_result),
};
