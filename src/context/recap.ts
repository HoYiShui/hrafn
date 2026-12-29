import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { telegram_target } from "../adapters/telegram/protocol.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { parse_claim_generation } from "../contracts/parsers.js";
import type { BackgroundResultRequest, ClaimGeneration, ToolCallRef, WorkRef } from "../contracts/protocols.js";
import { recap_basis, stored_recap_authorization } from "../contracts/recap.js";
import { insert_outbox_message } from "../delivery/outbox-message.js";
import { define_operation } from "../store/db-operation.js";
import { read_telegram_recap_notice, telegram_text_limit } from "./active-recap.js";
import { get_current_recap_evidence, type RecapFill, type RecapTrade } from "./recap-evidence.js";

const instant = z.int().min(0).max(8_640_000_000_000_000);
const work_ref = z.custom<WorkRef>(value => z.uuid().safeParse(value).success);
const tool_call_ref = z.custom<ToolCallRef>(value => z.uuid().safeParse(value).success);
const claim_generation = z.custom<ClaimGeneration>(value => parse_claim_generation(value).kind === "ok");
const host = z.strictObject({ work_ref, tool_call_ref, claim_generation });
const request: z.ZodType<BackgroundResultRequest, BackgroundResultRequest> = z.strictObject({ kind: z.literal("background_result"),
  tool_name: z.literal("submit_background_result"), host, payload: recap_basis.extend({ content: z.string().min(1) }) });
const receipt = z.strictObject({ record_ref: z.uuid(), revision: z.literal(1), message_ref: z.uuid() });
const route = z.union([z.strictObject({ channel: z.literal("http") }), telegram_target]);
const job = z.object({ work_ref, scope_id: z.uuid(), session_id: z.uuid(), dedupe_key: z.string(), payload_json: z.string(),
  claim_generation, owner: z.uuid() });
type Job = z.output<typeof job>;
type Basis = Omit<NonNullable<ReturnType<typeof get_current_recap_evidence>>, "trades"> & {
  authorized: z.output<typeof recap_basis>; activity?: string[]; review?: { before: string; during: string; costs: string };
};
export type RecapClaim = z.output<typeof host> & Basis & { owner: string };

function summarize_trades(trades: RecapTrade[]) {
  const actions = new Map<string, { count: number; detail: string }>();
  for (const { market, side, position_effect, quantity, price } of trades) {
    const label = `${market} ${side === "buy" ? "买入" : "卖出"}${position_effect === "increase" ? "增仓" : "减仓"}`;
    const existing = actions.get(label);
    if (existing) existing.count++;
    else actions.set(label, { count: 1, detail: `${quantity ? ` ${quantity}` : ""}${price ? `，成交价 ${price}` : ""}` });
  }
  return Array.from(actions, ([label, { count, detail }]) => `${label}${count === 1 ? detail : ` ${count} 笔`}。`);
}

function summarize_order_traces(trades: RecapFill[], started_at_ms: number) {
  const orders = trades.flatMap(fill => fill.order ? [{ ...fill.order, source: fill.source, effect: fill.position_effect }] : [])
    .sort((a, b) => a.presented_at_ms - b.presented_at_ms || a.view_ref.localeCompare(b.view_ref));
  function summarize(phase: typeof orders, reference = phase[0]) {
    if (!reference) return "暂无与成交关联的已核验展示。";
    const count = new Set(phase.map(order => order.view_ref)).size;
    return `${count} 份展示。${new Date(reference.presented_at_ms).toISOString()} 封存展示 ${reference.view_ref}，`
      + `批准 ${reference.decision_ref}，成交关联依据 ${reference.source.record_ref}（修订 ${reference.source.revision}）。其余依据见轮次档案。`;
  }
  const during = orders.filter(order => order.presented_at_ms > started_at_ms);
  return { before: summarize(orders.filter(order => order.presented_at_ms <= started_at_ms)),
    during: summarize(during, during.find(order => order.effect === "reduce")) };
}

function summarize_costs(trades: RecapFill[], fill_count: number, previous_args: unknown) {
  const markets = new Map<string, { quantity: InstanceType<typeof Finance>; difference: InstanceType<typeof Finance> }>();
  const incomplete = new Set<string>();
  const fees = new Map<string, InstanceType<typeof Finance>>();
  let reported_fees = 0;
  for (const fill of trades) {
    if (fill.fee) {
      const { fee, fee_asset } = fill.fee;
      fees.set(fee_asset, new Finance(fees.get(fee_asset) ?? 0).plus(fee));
      reported_fees++;
    }
    const long = (fill.side === "buy") === (fill.position_effect === "increase");
    const key = `${fill.market} ${long ? "多头" : "空头"}`;
    if (!fill.quantity || !fill.price) {
      incomplete.add(key);
      continue;
    }
    const group = markets.get(key) ?? { quantity: new Finance(0), difference: new Finance(0) };
    const quantity = new Finance(fill.quantity).times(fill.side === "buy" ? 1 : -1);
    group.quantity = group.quantity.plus(quantity);
    group.difference = group.difference.minus(quantity.times(fill.price));
    markets.set(key, group);
  }
  const differences = trades.length === fill_count ? [...markets].flatMap(([key, group]) =>
    group.quantity.isZero() && !incomplete.has(key) ? [`${key} ${group.difference.toFixed()}`] : []) : [];
  const amounts = [...fees].map(([asset, fee]) => `${fee.toFixed()} ${asset}`);
  const legacy = typeof previous_args === "string" && previous_args.includes("成交费 未报告。资金费及净损益未核实。");
  const fees_text = !reported_fees && legacy ? "未报告"
    : `${amounts.join("、") || "未报告"}（${reported_fees}/${fill_count} 笔有记录）${reported_fees ? "" : "。缺失金额未知"}`;
  return `平衡成交毛价差（卖出额减买入额，按市场及方向计，价格单位 × 基础数量）${differences.join("、") || "未知"}。`
    + `成交费 ${fees_text}。资金费及净损益未核实。`;
}

export function build_recap_result(claim: RecapClaim) {
  const { work_ref, tool_call_ref, claim_generation, authorized, participation, closure, review } = claim;
  const content = [
    `交易轮次 ${authorized.episode_refs[0]} 已结束。适用系统版本 ${claim.pinned_version_ref}。`,
    ...(review ? [`事前依据（截至首笔成交） · ${review.before}`, `事中调整 · ${review.during}`, "执行事实"] : []),
    `${new Date(claim.started_at_ms).toISOString()} 确认参与，依据 ${participation.record_ref}（修订 ${participation.revision}）。`,
    ...(claim.activity ?? []),
    `${new Date(claim.finished_at_ms).toISOString()} 核实本轮持仓全部平仓，依据 ${closure.record_ref}（修订 ${closure.revision}）。`,
    ...(review ? [`成本口径 · ${review.costs}`, "事后解读 · 仅凭成交价差无法判断当时的理由或执行是否恰当。系统改进须另行提案确认。"] : []),
    "余单和观察安排独立跟进。本次回顾未修改系统或发起交易。",
  ].join("\n");
  return { kind: "background_result", tool_name: "submit_background_result",
    host: { work_ref, claim_generation, tool_call_ref }, payload: { ...authorized, content } } satisfies BackgroundResultRequest;
}

const due = `kind='recap' AND ((status='queued' AND available_at<=:now) OR (status='running' AND lease_expires_at<=:now))`;
const job_fields = `SELECT j.id work_ref,j.scope_id,c.session_id,j.dedupe_key,j.payload_json,j.claim_generation,j.lease_owner owner
  FROM jobs j JOIN conversation_scopes c ON c.id=j.scope_id AND c.kind='session'`;

function get_basis(db: DatabaseSync, row: Job, previous_args: unknown): Basis | null {
  const parsed = stored_recap_authorization.safeParse(JSON.parse(row.payload_json));
  if (!parsed.success) return null;
  const { authorized, format } = parsed.data;
  const [ref] = authorized.episode_refs;
  if (row.dedupe_key !== `recap:${ref}`) return null;
  // Existing jobs retain their renderer so that an in-flight tool call can still be reclaimed byte for byte.
  const include_review = format === "episode_review";
  const evidence = get_current_recap_evidence(db, { session_ref: row.session_id, episode_ref: ref,
    sources: authorized.sources, include_review });
  if (!evidence) return null;
  const { trades, ...basis } = evidence;
  const review = include_review ? { ...summarize_order_traces(trades, basis.started_at_ms),
    costs: summarize_costs(trades, authorized.sources.length - 1, previous_args) } : undefined;
  return { ...basis, authorized, ...(trades.length ? { activity: summarize_trades(trades) } : {}), ...(review && { review }) };
}

const recap_call = `SELECT j.status,j.lease_expires_at,t.result_json,s.id step_id,t.id tool_call_ref,t.args_json
  FROM jobs j
  JOIN agent_steps s ON s.background_job_id=j.id AND s.step_index=0 AND s.kind='tool' AND s.status=j.status
  JOIN checkpoints p ON p.background_job_id=j.id AND p.step_id=s.id AND p.sequence=j.claim_generation
  JOIN tool_calls t ON t.step_id=s.id AND t.status=j.status AND t.claim_generation=j.claim_generation
  WHERE j.id=? AND j.kind='recap' AND t.host_call_id=t.id AND t.tool_name='submit_background_result'
    AND t.idempotency_key=j.dedupe_key AND s.tool_call_refs_json=json_array(t.id) AND p.state_json->>'tool_call_ref'=t.id
    AND (j.status='succeeded' OR (j.status='running' AND p.state_json->>'owner'=j.lease_owner))`;

function close_failed_work(db: DatabaseSync, id: string, now: number, reason: "attempts_exhausted" | "source_changed" | "invalid_checkpoint" | "invalid_route") {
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
  const basis = get_basis(db, row, previous?.args_json);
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
  const lease_expires_at = z.int().parse(call.lease_expires_at);
  const row = job.parse(db.prepare(`${job_fields} WHERE j.id=?`).get(host.work_ref));
  const basis = get_basis(db, row, call.args_json);
  if (!basis || JSON.stringify(build_recap_result({ ...basis, ...host, owner }).payload) !== args) {
    close_failed_work(db, row.work_ref, now, "source_changed");
    return null;
  }
  const session = db.prepare("SELECT route_json FROM trading_sessions WHERE id=?").get(row.session_id);
  const destination = route.safeParse(typeof session?.route_json === "string" ? JSON.parse(session.route_json) : null);
  if (!destination.success) {
    close_failed_work(db, row.work_ref, now, "invalid_route");
    return null;
  }
  const target = destination.data;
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
  db.prepare("UPDATE tool_calls SET status='succeeded',result_json=?,finished_at=? WHERE id=?")
    .run(JSON.stringify(result), now, host.tool_call_ref);
  db.prepare("UPDATE agent_steps SET status='succeeded',finished_at=? WHERE id=?").run(now, z.uuid().parse(call.step_id));
  const finished = db.prepare(`UPDATE jobs SET status='succeeded',finished_at=?,lease_owner=NULL,lease_expires_at=NULL
    WHERE id=? AND status='running' AND lease_owner=? AND claim_generation=? AND lease_expires_at>?`)
    .run(now, host.work_ref, owner, host.claim_generation, Date.now());
  if (finished.changes === 1) {
    const text = target.channel === "telegram" && payload.content.length > telegram_text_limit
      ? read_telegram_recap_notice(db, { session_ref: row.session_id, scope_ref: row.scope_id }, scope.episode_ref).text
      : payload.content;
    insert_outbox_message(db, { id: result.message_ref, scope_id: row.scope_id, key: row.dedupe_key, target_json: JSON.stringify(target),
      content_json: JSON.stringify({ text }), delivery: target.channel, now });
  }
  // The Job completion required by the long notice clears the lease before the Outbox write.
  const completed = finished.changes === 1 && Date.now() < lease_expires_at;
  if (!completed) db.exec("ROLLBACK TO recap_result");
  db.exec("RELEASE recap_result");
  return completed ? result : null;
}

export const recap_operations = {
  has_recap_work: define_operation("read", instant, (db, now) => !!db.prepare(`SELECT 1 FROM jobs WHERE ${due} LIMIT 1`).get({ now })),
  claim_recap_work: define_operation("write", z.uuid(), claim_recap_work),
  submit_background_result: define_operation("write", submission, submit_background_result),
};
