import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { allocate_replay_nonce } from "../adapters/exchanges/hyperliquid/nonce.js";
import { nonnegative_decimal } from "../adapters/exchanges/hyperliquid/native.js";
import { parse_submission_receipt, unresolved_submission } from "../adapters/exchanges/hyperliquid/receipts.js";
import { validate_signing_window } from "../adapters/exchanges/hyperliquid/signing.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { order_confirmation, order_intent, order_receipt } from "../contracts/order-proposals.js";
import type { CoreTrading, ItemRef, SubmissionOutcome } from "../contracts/protocols.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import { run_transaction } from "../store/db-connection.js";
import { binding_identity, type BindingIdentity } from "./bindings.js";
import { reopen_replay_job_if_submission_conflicts } from "./hyperliquid-reconciliation.js";
import { attempt_id, build_replay_request, get_replay_grant, prepare_replay_action, record_replay_evidence,
  replay_job, replay_route, require_one, type ReplayRequest, type ReplayRoute } from "./hyperliquid-replay.js";
import { get_proposal_view } from "./proposal-views.js";
import { is_fresh_execution_observation } from "./synthetic-execution-facts.js";

const approved = binding_identity.extend({ view_ref: z.uuid(), version_ref: z.uuid(), scope_ref: z.uuid(),
  decision_ref: z.uuid(), sealed_at: z.int(), payload_json: z.string(), result_json: z.string(), job_ref: z.uuid() });
const sealed = replay_route.extend({ mode: z.literal("hyperliquid_replay"), input_ref: z.uuid(), items: z.tuple([
  z.strictObject({ item_ref: z.uuid(), generation: z.int().positive(), version_ref: z.uuid(), quantities: z.array(z.string()).max(1),
    cancellation: z.strictObject({ exchange_namespace: z.literal("perp"), exchange_order_id: z.string(), quantity: z.string(),
      price: z.string(), status: z.enum(["open", "partially_filled"]), revision: z.int().positive() }).nullable(),
    account_observation: z.strictObject({ record_ref: z.uuid(), revision: z.int().positive() }).nullable() }),
]) });
const account_snapshot = z.strictObject({ positions: z.tuple([]), open_orders: z.tuple([]), frozen: z.literal(false),
  combination: z.literal("independent"), asset: z.literal("USDC"), available: nonnegative_decimal });
const observation = z.object({ id: z.uuid(), revision: z.int(), observed_at: z.int(), created_at: z.int(),
  grant_revision: z.int(), content_json: z.string() });
const invalid = { kind: "rejected", reason: "approval_invalid" } as const;
const blocked = { kind: "blocked", reason: "required_facts_missing" } as const;

function get_approval(db: DatabaseSync, item: ItemRef, account: string, now: number) {
  const row = db.prepare(`SELECT b.id binding_ref,b.account_id account_ref,b.session_id session_ref,b.binding_generation generation,
    c.id scope_ref,v.id view_ref,v.sealed_at,i.pinned_version_id version_ref,d.id decision_ref,d.result_json,e.payload_json,j.id job_ref
    FROM proposal_items i JOIN trading_sessions s ON s.id=i.session_id AND s.status='active'
    JOIN trading_systems t ON t.id=s.system_id AND t.status='active'
    JOIN conversation_scopes c ON c.session_id=s.id
    JOIN account_bindings b ON b.id=json_extract(i.intent_json,'$.binding_ref') AND b.account_id=i.account_id
      AND b.session_id=s.id AND b.status='active' AND b.closed_at IS NULL
    JOIN proposal_items bi ON bi.id=b.approval_item_id AND bi.kind='account_bind' AND bi.status='completed'
    JOIN proposal_decisions bd ON bd.id=bi.approval_decision_id AND bd.action='approve' AND bd.outcome='accepted'
    JOIN proposal_views v ON v.id=i.approved_view_id AND v.sealed_at>=b.opened_at
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.view_id=v.id AND d.selection_count=1
      AND d.first_selected_item_id=i.id AND d.action='approve' AND d.outcome='accepted' AND d.created_at BETWEEN v.sealed_at AND ?
    JOIN inbox_events e ON e.id=d.input_id AND e.scope_id=c.id AND e.kind='user_callback' AND e.semantic_status='processed'
      AND e.principal_json=d.principal_json AND e.source='hyperliquid:replay' AND e.received_at BETWEEN v.sealed_at AND d.created_at
    JOIN inbox_events draft ON draft.id=json_extract(v.calculation_basis_json,'$.input_ref') AND draft.scope_id=e.scope_id
      AND draft.seq<e.seq AND draft.source=e.source AND draft.principal_json=e.principal_json AND draft.kind='user_message'
      AND draft.semantic_status='processed'
    JOIN jobs j ON j.scope_id=c.id AND j.item_id=i.id AND j.kind='submit_order' AND j.dedupe_key='submit_order:'||i.id
      AND j.status='queued' AND j.payload_json=? AND j.available_at<=? AND j.attempts=0
    WHERE i.id=? AND i.account_id=? AND i.kind='order' AND i.status='approved' AND i.superseded_by_view_id IS NULL
      AND i.pinned_version_id=coalesce((SELECT pinned_version_id FROM trading_episodes WHERE session_id=s.id AND status='ongoing'),s.default_version_id)
      AND NOT EXISTS (SELECT 1 FROM inbox_events p WHERE p.scope_id=c.id AND p.kind='user_message'
        AND p.semantic_status IN ('pending','needs_clarification'))
      AND NOT EXISTS (SELECT 1 FROM order_attempts a WHERE a.item_id=i.id)`)
    .get(now, replay_job, now, item, account);
  return row && approved.parse(row);
}

function get_approved_action(db: DatabaseSync, route: ReplayRoute, item: ItemRef, approval: z.infer<typeof approved>, now: number) {
  const { session_ref, view_ref, binding_ref, generation, version_ref, account_ref, decision_ref } = approval;
  const view = get_proposal_view(db, session_ref, view_ref);
  const member = view?.items[0];
  if (!view?.current || view.items.length !== 1 || member?.item_ref !== item) return;
  const selection = order_confirmation.parse(parse_json_with_unique_keys(approval.payload_json));
  const receipt = order_receipt.parse(parse_json_with_unique_keys(approval.result_json));
  const order = order_intent.parse(parse_json_with_unique_keys(member.intent_json));
  const basis = sealed.parse(view.calculation_basis);
  const [original] = basis.items;
  if (selection.args.view_ref !== view_ref || selection.args.decision !== "approve" || !isDeepStrictEqual(selection.args.item_refs, [item])
    || receipt.decision_ref !== decision_ref || receipt.state !== "approved" || receipt.view_ref !== view_ref
    || receipt.proposal_ref !== view.proposal_ref || !isDeepStrictEqual(receipt.item_refs, [item])
    || !isDeepStrictEqual(view.display, { approve: selection, actionable_item_refs: [item], order })
    || !isDeepStrictEqual(route, { account: basis.account, signer_address: basis.signer_address, asset: basis.asset })
    || original.item_ref !== item || original.generation !== generation || original.version_ref !== version_ref
    || order.binding_ref !== binding_ref) return;
  const prepared = prepare_replay_action(db, route, item, order);
  const grant_revision = get_replay_grant(db, route.account);
  if (!prepared || grant_revision === undefined) return;
  if (order.action === "cancel") {
    if (!original.cancellation || original.quantities.length || original.account_observation) return;
    const target = db.prepare(`SELECT o.exchange_namespace,o.exchange_order_id,o.quantity,o.price,o.status,o.revision,r.observed_at
      FROM orders o JOIN context_records r ON r.id=o.last_observation_id AND r.account_id=o.account_id AND r.session_id=o.origin_session_id
      WHERE o.id=? AND o.account_id=? AND o.origin_session_id=? AND r.observed_at<=?
        AND NOT EXISTS (SELECT 1 FROM order_attempts a JOIN proposal_items i ON i.id=a.item_id
          WHERE a.operation_key='cancel' AND a.account_id=o.account_id AND json_extract(i.intent_json,'$.order_ref')=o.id)`)
      .get(order.order_ref, account_ref, session_ref, approval.sealed_at);
    if (!target) return;
    const { observed_at, ...snapshot } = target;
    if (!isDeepStrictEqual(snapshot, original.cancellation)) return;
    return { prepared, expires_at: z.int().parse(observed_at) + 30_001,
      calculation: { item_ref: item, view_ref, decision_ref, original, grant_revision, order_ref: order.order_ref } };
  }
  if (!original.account_observation || original.cancellation || order.system_version_ref !== version_ref
    || order.method.kind !== "limit" || order.quantity.kind !== "absolute"
    || original.quantities[0] !== `${order.quantity.quantity} ${order.quantity.unit}`) return;
  const raw = db.prepare(`SELECT id,revision,observed_at,created_at,content_json,json_extract(scope_json,'$.grant_revision') grant_revision
    FROM context_records r WHERE r.kind='observation' AND r.source='hyperliquid:replay:account' AND r.session_id=? AND r.account_id=?
      AND json_extract(scope_json,'$.binding_ref')=? AND json_extract(scope_json,'$.generation')=?
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(session_ref, account_ref, binding_ref, generation);
  const current = observation.parse(raw);
  if (current.id !== original.account_observation.record_ref || current.revision !== original.account_observation.revision
    || current.grant_revision !== grant_revision || !is_fresh_execution_observation(current, approval.sealed_at)
    || !is_fresh_execution_observation(current, now)
    || db.prepare(`SELECT 1 FROM order_attempts a LEFT JOIN jobs j ON j.attempt_id=a.id AND j.kind='reconcile_order'
      WHERE a.account_id=? AND a.sent_at IS NOT NULL AND (j.status IS NOT 'succeeded' OR j.finished_at>=?)`)
      .get(account_ref, current.observed_at)) return;
  const facts = account_snapshot.parse(parse_json_with_unique_keys(current.content_json));
  const required = new Finance(order.quantity.quantity).times(order.method.price);
  if (required.gt(facts.available)) return;
  return { prepared, expires_at: current.observed_at + 30_001, calculation: { item_ref: item, view_ref, decision_ref,
    original, grant_revision: current.grant_revision, available: facts.available, required: required.toFixed() } };
}

function start_submission(db: DatabaseSync, item: ItemRef, binding: BindingIdentity, route: ReplayRoute) {
  const now = Date.now();
  const approval = get_approval(db, item, route.account.account_ref, now);
  if (!approval || approval.binding_ref !== binding.binding_ref || approval.generation !== binding.generation) return invalid;
  let action;
  try { action = get_approved_action(db, route, item, approval, now); }
  catch (error) {
    if (error instanceof Error && "code" in error) throw error;
    return blocked;
  }
  if (!action || action.expires_at <= now + 1_000) return blocked;
  const { prepared, calculation } = action;
  const nonce = allocate_replay_nonce(db, route.signer_address, now);
  const request = build_replay_request(route, prepared, nonce, now, Math.min(now + 15_000, action.expires_at));
  const scope = { ...binding, attempt_ref: attempt_id.parse(randomUUID()), client_order_id: request.client_order_id };
  const calculation_ref = record_replay_evidence(db, scope, "calculation", "core", calculation, now);
  db.prepare(`INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,
    request_json,calculation_record_id,status,schema_version,created_at,sent_at) VALUES (?,?,?,?,?,?,?,?,?,'running',1,?,?)`)
    .run(scope.attempt_ref, item, binding.account_ref, binding.session_ref, binding.binding_ref, request.client_order_id,
      request.operation_key, JSON.stringify(request), calculation_ref, now, now);
  require_one(db.prepare("UPDATE proposal_items SET status='executing' WHERE id=? AND status='approved'").run(item));
  require_one(db.prepare(`UPDATE jobs SET status='succeeded',finished_at=?,attempts=attempts+1,claim_generation=claim_generation+1
    WHERE id=? AND status='queued'`).run(now, approval.job_ref));
  db.prepare(`INSERT INTO jobs (id,kind,scope_id,attempt_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    VALUES (?,'reconcile_order',?,?,?,?,1,'queued',?,3,?)`).run(randomUUID(), approval.scope_ref, scope.attempt_ref,
      `reconcile_order:${scope.attempt_ref}`, replay_job, now, now);
  return { kind: "dispatch", request, prepared, scope } as const;
}

type Response = Pick<Parameters<typeof parse_submission_receipt>[0], "origin" | "reply">;
export type ReplaySender = { submit_order(request: ReplayRequest, signal: AbortSignal): Promise<Response> };

type CoreOptions = ReplayRoute & { db: DatabaseSync; transport: ReplaySender;
  run_binding_work: (binding: BindingIdentity, work: (signal: AbortSignal) => Promise<void>) => Promise<boolean> };

type ReplayCore = CoreTrading & { complete_reconciled_items(): number | bigint };

export function create_hyperliquid_replay_core({ db, transport, run_binding_work, ...options }: CoreOptions): ReplayCore {
  const route = replay_route.parse(options);
  function complete_reconciled_items() {
    return run_transaction(db, "write", 1, undefined, () => db.prepare(`UPDATE proposal_items AS i SET
      status=CASE WHEN a.status='succeeded' THEN 'completed' ELSE 'failed' END,
      execution_json=json_object('attempt_ref',a.id,'state',CASE WHEN a.status='succeeded' THEN 'accepted' ELSE 'rejected' END)
      FROM order_attempts a JOIN accounts ac ON ac.id=a.account_id AND ac.exchange='hyperliquid' AND ac.network='replay'
      JOIN jobs j ON j.attempt_id=a.id AND j.kind='reconcile_order' AND j.payload_json=?
      WHERE i.id=a.item_id AND i.status='executing' AND a.account_id=? AND ac.external_account_id=?
      AND a.status IN ('succeeded','failed') AND a.reconciliation_outcome=a.status AND a.sent_at IS NOT NULL
      AND a.manual_review_requested_at IS NULL
      AND EXISTS (SELECT 1 FROM context_records r WHERE r.session_id=a.session_id AND r.account_id=a.account_id
        AND r.kind='receipt' AND r.source='hyperliquid:replay:submission' AND json_extract(r.scope_json,'$.attempt_ref')=a.id)`)
      .run(replay_job, route.account.account_ref, route.account.external_account_id).changes);
  }
  return { complete_reconciled_items, async submit_approved_item(item) {
    const prior = db.prepare(`SELECT id FROM order_attempts WHERE item_id=? AND account_id=?`).get(item, route.account.account_ref);
    if (prior) return { kind: "duplicate", attempt_ref: attempt_id.parse(prior.id) };
    const initial = get_approval(db, item, route.account.account_ref, Date.now());
    if (!initial) return invalid;
    const { binding_ref, account_ref, session_ref, generation } = initial;
    const binding = { binding_ref, account_ref, session_ref, generation };
    let outcome: SubmissionOutcome = { kind: "rejected", reason: "binding_invalid" };
    await run_binding_work(binding, async cancelled => {
      if (cancelled.aborted) return;
      const grant = run_transaction(db, "write", 1, undefined, () => start_submission(db, item, binding, route));
      if (grant.kind !== "dispatch") { outcome = grant; return; }
      const { request, prepared, scope } = grant;
      const now_ms = Date.now();
      let receipt;
      try {
        validate_signing_window({ nonce: request.nonce, expires_after: request.expiresAfter, now_ms });
        const signal = AbortSignal.any([cancelled, AbortSignal.timeout(request.expiresAfter - now_ms)]);
        signal.throwIfAborted();
        const { origin, reply } = await transport.submit_order(request, signal);
        receipt = parse_submission_receipt({ prepared, origin, reply });
      } catch {
        receipt = parse_submission_receipt({ prepared, origin: prepared.account.scope, reply: { kind: "connection_lost" } });
      }
      const report = receipt;
      run_transaction(db, "write", 1, undefined, () => {
        const now = Date.now();
        const ref = record_replay_evidence(db, scope, "receipt", "submission", report, now);
        db.prepare(`UPDATE order_attempts SET receipt_record_id=?,
          status=CASE WHEN ? THEN 'response_lost' ELSE status END,reconciliation_outcome='unknown',revision=revision+1
          WHERE id=? AND status IN ('running','response_lost') AND receipt_record_id IS NULL`)
          .run(ref, report.kind === "unresolved" ? 1 : 0, scope.attempt_ref);
        if (report.kind === "order_reports") reopen_replay_job_if_submission_conflicts(db, scope, now);
      });
      outcome = report.kind === "unresolved" ? unresolved_submission(scope.attempt_ref)
        : { kind: "unresolved", attempt_ref: scope.attempt_ref, reason: "reconciliation_pending", next_action: "reconcile_only" };
    });
    return outcome;
  } };
}
