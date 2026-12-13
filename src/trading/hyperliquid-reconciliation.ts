import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { parse_exchange_observation, type Observation, type ObservationEnvelope } from "../adapters/exchanges/hyperliquid/observations.js";
import type { AccountScope, OrderLookup } from "../adapters/exchanges/hyperliquid/scope.js";
import { order_intent } from "../contracts/order-proposals.js";
import type { AttemptRef } from "../contracts/protocols.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import { run_transaction } from "../store/db-connection.js";
import { has_replay_submission_conflict, merge_replay_facts } from "./hyperliquid-facts.js";
import { build_replay_request, get_replay_grant, prepare_replay_action, record_replay_evidence, replay_account,
  replay_job, replay_request, require_one, submission_scope, type ReplayAccount, type SubmissionScope } from "./hyperliquid-replay.js";

export type ReplayReader = {
  get_observations(query: { scope: AccountScope; market: string; lookup: OrderLookup },
    signal: AbortSignal): Promise<readonly ObservationEnvelope[]>;
};
const job_row = submission_scope.extend({ item_ref: z.uuid(), request_json: z.string(), intent_json: z.string(),
  sent_at: z.int(), job_ref: z.uuid(), claim_generation: z.int(), attempts: z.int(), max_attempts: z.int(),
  revision: z.int(), status: z.enum(["running", "response_lost", "succeeded", "failed"]) });
type Job = z.infer<typeof job_row>;
type State = "unknown" | "conflict" | "unauthorized" | "pending" | "complete";
const lease_ms = 15_000;
const jobs = `SELECT a.id attempt_ref,a.session_id session_ref,a.account_id account_ref,a.binding_id binding_ref,
  b.binding_generation generation,a.client_order_id,a.item_id item_ref,a.request_json,i.intent_json,a.sent_at,
  j.id job_ref,j.claim_generation,j.attempts,j.max_attempts,a.revision,a.status
  FROM order_attempts a JOIN accounts ac ON ac.id=a.account_id AND ac.exchange='hyperliquid' AND ac.network='replay'
  JOIN proposal_items i ON i.id=a.item_id AND i.kind='order'
  JOIN account_bindings b ON b.id=a.binding_id AND b.session_id=a.session_id AND b.account_id=a.account_id
  JOIN conversation_scopes c ON c.session_id=a.session_id
  JOIN jobs j ON j.attempt_id=a.id AND j.scope_id=c.id AND j.kind='reconcile_order' AND j.dedupe_key='reconcile_order:'||a.id
  WHERE a.account_id=? AND j.payload_json=? AND a.operation_key IN ('place','cancel') AND a.operation_key=json_extract(a.request_json,'$.operation_key') AND a.sent_at IS NOT NULL
    AND a.status IN ('running','response_lost','succeeded','failed')`;

function request_replay_review_if_missing(db: DatabaseSync, scope: SubmissionScope, reason: string, now: number) {
  const attempt = db.prepare("SELECT revision FROM order_attempts WHERE id=? AND manual_review_requested_at IS NULL")
    .get(scope.attempt_ref);
  if (!attempt) return;
  require_one(db.prepare(`UPDATE order_attempts SET manual_review_requested_at=?,revision=revision+1 WHERE id=? AND revision=?`)
    .run(now, scope.attempt_ref, z.int().parse(attempt.revision)));
  record_replay_evidence(db, scope, "observation", "manual_review", { reason }, now);
}

export function reopen_replay_job_if_submission_conflicts(db: DatabaseSync, scope: SubmissionScope, now: number) {
  if (!has_replay_submission_conflict(db, scope)) return;
  request_replay_review_if_missing(db, scope, "conflict", now);
  db.prepare(`UPDATE jobs SET status='queued',available_at=?,finished_at=NULL,error_json='{"reason":"conflict"}'
    WHERE attempt_id=? AND kind='reconcile_order' AND payload_json=? AND status IN ('queued','succeeded')`)
    .run(now, scope.attempt_ref, replay_job);
}

function finish_job(db: DatabaseSync, job: Job, state: State, now: number) {
  const retry = state !== "pending" && state !== "complete";
  const delay = retry ? Math.min(60_000, 250 * 2 ** Math.min(job.attempts, 8)) : 1000;
  const reason = state === "unauthorized" ? "read_authorization_unavailable" : state;
  if (retry) {
    if (job.status === "running") {
      require_one(db.prepare(`UPDATE order_attempts SET status='response_lost',
        reconciliation_outcome=coalesce(reconciliation_outcome,'unknown'),revision=revision+1 WHERE id=? AND revision=?`)
        .run(job.attempt_ref, job.revision));
    }
    if (state !== "unknown" || job.attempts + 1 >= job.max_attempts) request_replay_review_if_missing(db, job, reason, now);
  }
  const complete = state === "complete";
  require_one(db.prepare(`UPDATE jobs SET status=?,available_at=?,finished_at=?,lease_owner=NULL,lease_expires_at=NULL,
    attempts=?,error_json=? WHERE id=? AND status='running' AND claim_generation=?`)
    .run(complete ? "succeeded" : "queued", now + delay, complete ? now : null, retry ? job.attempts + 1 : 0,
      retry ? JSON.stringify({ reason }) : null, job.job_ref, job.claim_generation));
  return state;
}

function get_prepared_action(db: DatabaseSync, job: Job, account: ReplayAccount) {
  const request = replay_request.parse(parse_json_with_unique_keys(job.request_json));
  const intent = order_intent.parse(parse_json_with_unique_keys(job.intent_json));
  if (!isDeepStrictEqual(account, request.account) || job.client_order_id !== request.client_order_id
    || intent.binding_ref !== job.binding_ref) return;
  const prepared = prepare_replay_action(db, request, job.item_ref, intent);
  if (!prepared || !isDeepStrictEqual(request,
    build_replay_request(request, prepared, request.nonce, job.sent_at, request.expiresAfter))) return;
  return prepared;
}

function claim_job(db: DatabaseSync, account: ReplayAccount, owner: string, attempt?: AttemptRef) {
  const now = Date.now();
  const row = db.prepare(`${jobs} AND (? IS NULL OR a.id=?) AND ((j.status='queued' AND (j.available_at<=? OR a.id=?))
    OR (j.status='running' AND j.lease_expires_at<=?)) ORDER BY j.available_at,j.rowid LIMIT 1`)
    .get(account.account_ref, replay_job, attempt ?? null, attempt ?? null, now, attempt ?? null, now);
  if (!row) return { kind: "idle" } as const;
  const job = job_row.parse(row);
  job.claim_generation++;
  require_one(db.prepare(`UPDATE jobs SET status='running',claim_generation=?,lease_owner=?,lease_expires_at=? WHERE id=?`)
    .run(job.claim_generation, owner, now + lease_ms, job.job_ref));
  const grant = get_replay_grant(db, account);
  if (grant === undefined) return { kind: finish_job(db, job, "unauthorized", now) };
  let prepared;
  try { prepared = get_prepared_action(db, job, account); }
  catch { return { kind: finish_job(db, job, "conflict", now) }; }
  if (!prepared) return { kind: finish_job(db, job, "conflict", now) };
  return { kind: "claimed", job, prepared, grant } as const;
}

export function create_hyperliquid_replay_reconciler(options: { db: DatabaseSync; account: ReplayAccount; reader: ReplayReader }) {
  const { db, reader } = options;
  const account = replay_account.parse(options.account);
  return { async reconcile_submission(attempt?: AttemptRef, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const owner = randomUUID();
    const claim = run_transaction(db, "write", 1, undefined, () => claim_job(db, account, owner, attempt));
    if (claim.kind !== "claimed") return claim.kind;
    const { job, prepared } = claim;
    const scope = prepared.account.scope;
    const deadline = AbortSignal.timeout(10_000);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let observations: Observation[] = [];
    try {
      const batch = await reader.get_observations({ scope, market: prepared.market,
        lookup: prepared.kind === "cancel" ? prepared.target : { kind: "cloid", value: job.client_order_id } }, stop);
      stop.throwIfAborted();
      observations = batch.map(input => parse_exchange_observation(scope, input));
    } catch {
      signal?.throwIfAborted();
    }
    return run_transaction(db, "write", 1, undefined, () => {
      const now = Date.now();
      const row = db.prepare(`${jobs} AND a.id=? AND j.status='running' AND j.lease_owner=? AND j.claim_generation=?
        AND j.lease_expires_at>?`).get(account.account_ref, replay_job, job.attempt_ref, owner, job.claim_generation, now);
      if (!row) return "idle";
      const current = job_row.parse(row);
      if (get_replay_grant(db, account) !== claim.grant) return finish_job(db, current, "unauthorized", now);
      if (observations.some(entry => entry.observed_at_ms > now || entry.market !== prepared.market
        || entry.observed_at_ms < current.sent_at)) return finish_job(db, current, "conflict", now);
      const merged = merge_replay_facts(db, current, prepared, observations, current.sent_at, now);
      if (merged.kind === "verified" && (current.status === "running" || current.status === "response_lost")) {
        const status = merged.rejected ? "failed" : "succeeded";
        require_one(db.prepare(`UPDATE order_attempts SET status=?,reconciliation_outcome=?,finished_at=?,receipt_record_id=?,
          revision=revision+1 WHERE id=? AND revision=?`).run(status, status, now, merged.evidence, current.attempt_ref, current.revision));
        current.status = status;
        current.revision++;
      }
      if (prepared.kind === "place" && has_replay_submission_conflict(db, current)) return finish_job(db, current, "conflict", now);
      const state = merged.kind === "verified" ? (merged.complete ? "complete" : "pending") : merged.kind;
      return finish_job(db, current, state, now);
    });
  } };
}
