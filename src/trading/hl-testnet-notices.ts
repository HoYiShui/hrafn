import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { telegram_target } from "../adapters/telegram/protocol.js";
import { get_hl_network, type HlNetwork, type TestnetReadAccess } from "../contracts/hl-testnet.js";
import { get_testnet_read_revision } from "./hl-testnet-grant.js";
import { has_testnet_protection_conflict } from "./hl-testnet-order-evidence.js";
import { get_hl_account_network, record_testnet_evidence, type TestnetAttemptScope, type TestnetOrderIdentity } from "./hl-testnet-records.js";

export const testnet_notice_prefix = "testnet:notice:";
export const testnet_notice_content = z.object({ text: z.string().min(1).max(512), attempt_ref: z.uuid(),
  read_revision: z.int().positive(), kind: z.enum(["fill", "account_anomaly", "order_update", "protection_failed", "manual_review"]) });

type Role = TestnetOrderIdentity["role"];
type Notice = { kind: "fill"; role: Role; quantity: string; price: string }
  | { kind: "account_anomaly"; role: Role }
  | { kind: "order_update" | "protection_failed"; role: Exclude<Role, "parent"> }
  | { kind: "protection_failed"; parent_filled: string; uncovered: string }
  | { kind: "manual_review"; reason: "conflict" | "insufficient_evidence" };
export type TestnetNoticeDelivery = { read_revision: number; telegram: boolean };

const role_label = { parent: "主单", take_profit: "止盈子单", stop_loss: "止损子单" };

function build_notice_text(notice: Notice, network: HlNetwork): string {
  const label = network === "MAINNET" ? "Hyperliquid 主网" : "Hyperliquid Testnet";
  switch (notice.kind) {
    case "fill": return `${label}：${role_label[notice.role]}已核实一笔成交。数量 ${notice.quantity}，成交价 ${notice.price}。`;
    case "account_anomaly": return `${label}：交易所报告${role_label[notice.role]}因保证金原因取消。最终累计成交量未知。`;
    case "order_update": return `${label}：交易所报告拒绝${role_label[notice.role]}。成交明细未核齐，保护覆盖量未知，仍有保护不足的风险。`;
    case "protection_failed": return "uncovered" in notice
      ? `${label}：保护不足。父单累计核实成交 ${notice.parent_filled}，余单已取消。附属保护均已确认取消，组内保护覆盖为 0。按本组逐笔成交计算，仍有 ${notice.uncovered} 未由组内保护成交平掉。`
      : `${label}：交易所已确认拒绝${role_label[notice.role]}。该腿有效保护量为 0，组内其余保护以执行摘要为准。`;
    case "manual_review": return notice.reason === "conflict"
      ? `${label}：核对证据冲突，执行结果未知，需要人工核对。`
      : `${label}：核对证据不足，需要人工核对。`;
  }
}

const notice_key_prefix = `'${testnet_notice_prefix}'||a.account_id||':'||a.id||':'`;
export const testnet_notice_attempt = `a.id=m.content_json->>'attempt_ref' AND a.session_id=s.id
  AND a.sent_at<=m.created_at AND a.request_json->>'mode' IN ('hyperliquid_testnet','hyperliquid_mainnet')
  AND m.dedupe_key GLOB (${notice_key_prefix}||'*')`;
const notice_binding = `b.id=a.binding_id AND b.account_id=a.account_id AND b.session_id=a.session_id AND b.closed_at IS NULL`;
const active_owner = `owner.scope_id=c.id AND owner.seq=1 AND owner.kind='user_message'
  AND owner.principal_json->>'kind'='user' AND owner.payload_json->'target'=s.route_json`;

export function enqueue_testnet_notice_if_current(db: DatabaseSync, delivery: TestnetNoticeDelivery, attempt_ref: string,
  evidence_key: string, notice: Notice, now: number) {
  const route = db.prepare(`SELECT c.id scope_ref,a.account_id,s.route_json FROM order_attempts a
    JOIN account_bindings b ON ${notice_binding}
    JOIN trading_sessions s ON s.id=a.session_id AND s.status='active'
    JOIN trading_systems t ON t.id=s.system_id AND t.status<>'archived'
    JOIN conversation_scopes c ON c.session_id=s.id AND c.kind='session'
    WHERE a.id=? AND a.request_json->>'mode' IN ('hyperliquid_testnet','hyperliquid_mainnet') AND (s.route_json='{"channel":"http"}' OR EXISTS (
      SELECT 1 FROM inbox_events owner WHERE ${active_owner} AND owner.source GLOB 'telegram:[0-9]*'))`).get(attempt_ref);
  if (!route || typeof route.route_json !== "string") return;
  const http = route.route_json === '{"channel":"http"}';
  if (!http) {
    const target = telegram_target.safeParse(JSON.parse(route.route_json));
    if (!target.success || target.data.topic.kind !== "topic") return;
  }
  const status = http ? "sent" : delivery.telegram ? "queued" : "cancelled";
  const key_prefix = `${testnet_notice_prefix}${z.uuid().parse(route.account_id)}:${attempt_ref}:`;
  if (notice.kind === "order_update" && db.prepare("SELECT 1 FROM outbox_messages WHERE dedupe_key=?")
    .get(`${key_prefix}protection_failed:${evidence_key}`)) return;
  const network = get_hl_account_network(db, z.uuid().parse(route.account_id));
  const content = testnet_notice_content.parse({ attempt_ref, text: build_notice_text(notice, network), kind: notice.kind,
    read_revision: delivery.read_revision });
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
    status,next_attempt_at,created_at,finished_at,delivery_result_json) VALUES (?,?,?,?,?,1,?,?,?,?,?)
    ON CONFLICT(dedupe_key) DO NOTHING`).run(randomUUID(), z.uuid().parse(route.scope_ref),
      `${key_prefix}${notice.kind}:${evidence_key}`, route.route_json,
      JSON.stringify(content), status, now, now, status === "queued" ? null : now, http ? '{"kind":"api_available"}' : null);
}

export function record_testnet_manual_review_if_new(db: DatabaseSync, scope: TestnetAttemptScope, delivery: TestnetNoticeDelivery,
  evidence: { reason: Extract<Notice, { kind: "manual_review" }>["reason"]; observation_ref?: string }, now: number) {
  const { account_ref, session_ref, attempt_ref } = scope;
  const source = `hyperliquid:${get_hl_network(get_hl_account_network(db, account_ref))}:manual_review`;
  const reasons = db.prepare(`SELECT content_json->>'reason' reason FROM context_records WHERE account_id=? AND session_id=?
    AND source=? AND scope_json->>'attempt_ref'=?`).all(account_ref, session_ref, source, attempt_ref);
  if (reasons.some(row => row.reason === evidence.reason)) return;
  record_testnet_evidence(db, scope, "observation", "manual_review", evidence, now);
  if (reasons.length === 0 && db.prepare(`SELECT 1 FROM order_attempts WHERE id=? AND manual_review_requested_at IS NULL`).get(attempt_ref)) {
    enqueue_testnet_notice_if_current(db, delivery, attempt_ref, evidence.reason, { kind: "manual_review", reason: evidence.reason }, now);
  }
}

export function is_testnet_notice_current(db: DatabaseSync, claim: {
  id: string; source: string; users: readonly string[]; testnet_access?: TestnetReadAccess | undefined;
}): boolean {
  const access = claim.testnet_access;
  if (!access || get_testnet_read_revision(db, access.account_ref, access.account_address, access.network) !== access.read_revision) return false;
  const origin = db.prepare(`SELECT owner.principal_json->>'id' user_id, a.id attempt_ref, a.session_id session_ref,
    a.binding_id binding_ref, a.operation_key='place' AND json_array_length(a.request_json,'$.orders')>1
      AND m.content_json->>'kind' IN ('account_anomaly','order_update','protection_failed') protection_notice
    FROM outbox_messages m
    JOIN conversation_scopes c ON c.id=m.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active' AND s.route_json=m.target_snapshot_json
    JOIN trading_systems t ON t.id=s.system_id AND t.status<>'archived'
    JOIN inbox_events owner ON ${active_owner} AND owner.source=?
    JOIN order_attempts a ON ${testnet_notice_attempt}
    JOIN account_bindings b ON ${notice_binding}
    WHERE m.id=? AND a.account_id=? AND m.content_json->>'read_revision'=? AND m.operation='send'
      AND m.view_id IS NULL AND m.health_revision IS NULL AND m.target_snapshot_json->>'channel'='telegram'
      AND m.target_snapshot_json->>'$.topic.kind'='topic'
      AND CASE WHEN m.content_json->>'kind'='order_update' THEN
        NOT EXISTS (SELECT 1 FROM outbox_messages confirmed WHERE confirmed.dedupe_key=
          (${notice_key_prefix}||'protection_failed:'||substr(m.dedupe_key,length(${notice_key_prefix}||'order_update:')+1)))
      ELSE 1 END`).get(claim.source, claim.id, access.account_ref, access.read_revision);
  if (typeof origin?.user_id !== "string" || !claim.users.includes(origin.user_id)) return false;
  return origin.protection_notice !== 1 || !has_testnet_protection_conflict(db, {
    account_ref: access.account_ref, attempt_ref: z.uuid().parse(origin.attempt_ref),
    session_ref: z.uuid().parse(origin.session_ref), binding_ref: z.uuid().parse(origin.binding_ref),
  });
}
