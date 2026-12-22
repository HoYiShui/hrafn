import type { SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { execution_notification } from "../contracts/session-history.js";
import { testnet_notice_attempt, testnet_notice_content } from "../trading/hl-testnet-notices.js";

const attempt_prefix = "reconcile_order:";
const item_prefix = "submit_order:";
const attempt_ref = `substr(m.dedupe_key,${attempt_prefix.length + 1},36)`;
const item_ref = `substr(m.dedupe_key,${item_prefix.length + 1},36)`;
const suffix = `substr(m.dedupe_key,${attempt_prefix.length + 38})`;
const known_order = (key: string) => execution_notification.shape.order_status.unwrap().options
  .map(status => `${key} GLOB '${status}:[0-9]*'`).join(" OR ");
const prior_suffix = `substr(prior.dedupe_key,${attempt_prefix.length + 38})`;
const prior_notice = `FROM outbox_messages prior WHERE prior.scope_id=m.scope_id AND prior.rowid<=m.rowid
  AND prior.target_snapshot_json=m.target_snapshot_json AND prior.operation='send' AND prior.status='sent'
  AND json_extract(prior.delivery_result_json,'$.kind')='api_available'`;

const notice_row = execution_notification.pick({ message_ref: true, item_ref: true, attempt_ref: true, created_at_ms: true })
  .extend({ notice: z.string(), accepted: z.int().min(0).max(1), protection_failed: z.int().min(0).max(1), text: z.string() });
const simulator_notice_kind = execution_notification.shape.kind.exclude(["fill", "account_anomaly"]);
const order_preview = /(open|partially_filled|filled|cancelled)，累计成交 (\d{1,80}(?:\.\d{1,80})?)，余量 (\d{1,80}(?:\.\d{1,80})?)。$/u;
const blocked_detail = new Map([
  ["insufficient_collateral", "账户可用保证金不足。请核实资金并重新确认。"],
  ["insufficient_reducible", "账户可减数量不足。请核实持仓并重新确认。"],
  ["unresolved_combination", "请明确各项执行顺序和资金安排后重新确认。"],
  ["quantity_step_mismatch", "数量不符合交易步长。请调整数量并重新确认。"],
]);

// Read immutable Outbox notices so a later fill or account rebinding cannot rewrite a historical message.
export const execution_notification_query = {
  account_scoped: true,
  columns: `m.id message_ref,i.id item_ref,a.id attempt_ref,m.created_at created_at_ms,
    CASE WHEN a.id IS NOT NULL THEN ${suffix} ELSE substr(m.dedupe_key,${item_prefix.length + 38}) END notice,
    CASE WHEN ac.exchange='hyperliquid' AND ac.network IN ('MAINNET','TESTNET') THEN m.content_json END testnet_notice,
    ac.network,
    CASE WHEN m.delivery_result_json->>'kind'='api_available' THEN 'available' ELSE m.status END delivery,
    CASE WHEN typeof(m.content_json->>'text')='text' AND length(m.content_json->>'text')<=512
      THEN m.content_json->>'text' ELSE '' END text,
    EXISTS (SELECT 1 ${prior_notice} AND prior.dedupe_key='reconcile_order:'||a.id||':protection_failed') protection_failed,
    CASE WHEN ${suffix}='rejected' THEN 0
      WHEN ${suffix}='manual_review' THEN EXISTS (SELECT 1 ${prior_notice}
        AND prior.dedupe_key GLOB ('reconcile_order:'||a.id||':*')
        AND (${prior_suffix} IN ('accepted','protection_failed') OR ${known_order(prior_suffix)})) ELSE 1 END accepted`,
  scope: `FROM conversation_scopes c JOIN trading_sessions s ON s.id=c.session_id
    JOIN outbox_messages m ON m.scope_id=c.id
    LEFT JOIN order_attempts a ON (${testnet_notice_attempt}) OR (a.id=${attempt_ref} AND a.session_id=s.id AND a.operation_key='place'
      AND a.client_order_id='synthetic-'||a.id AND a.sent_at<=m.created_at AND m.dedupe_key GLOB 'reconcile_order:*')
    JOIN proposal_items i ON i.id=COALESCE(a.item_id,${item_ref}) AND i.session_id=s.id AND i.kind='order'
      AND i.approval_decision_id IS NOT NULL
    JOIN accounts ac ON ac.id=i.account_id
    WHERE c.session_id=?1 AND c.kind='session' AND m.operation='send' AND m.view_id IS NULL AND m.health_revision IS NULL
      AND s.route_json=m.target_snapshot_json AND (
        (ac.exchange='hyperliquid' AND ac.network IN ('MAINNET','TESTNET') AND ac.id=a.account_id AND (${testnet_notice_attempt})
          AND s.status='active' AND EXISTS (SELECT 1 FROM trading_systems t WHERE t.id=s.system_id AND t.status<>'archived')
          AND EXISTS (SELECT 1 FROM account_bindings b JOIN json_each(?2) grant ON grant.key=b.account_id
            WHERE b.id=a.binding_id AND b.account_id=a.account_id AND b.session_id=s.id AND b.closed_at IS NULL
              AND grant.value=m.content_json->>'read_revision'))
        OR (ac.id IN ('demo-open','demo-empty') AND ac.exchange='backpack' AND ac.network='synthetic'
          AND ac.external_account_id=ac.id AND ac.credential_config_ref='disabled'
          AND ac.capabilities_json='{}' AND ac.read_authorization_json='{}'
          AND m.target_snapshot_json='{"channel":"http"}' AND m.status='sent' AND m.delivery_result_json->>'kind'='api_available'
          AND ((a.id IS NOT NULL AND m.dedupe_key='reconcile_order:'||a.id||':'||${suffix}
            AND (${suffix} IN ('accepted','rejected','manual_review','protection_failed') OR ${known_order(suffix)}))
            OR (a.id IS NULL AND m.dedupe_key IN ('submit_order:'||i.id||':waiting','submit_order:'||i.id||':blocked')))))`,
  key: "m.rowid",
  parse(row: Record<string, SQLOutputValue>) {
    const { notice, accepted, protection_failed, text, ...refs } = notice_row.parse(row);
    if (typeof row.testnet_notice === "string") {
      const notice = testnet_notice_content.parse(JSON.parse(row.testnet_notice));
      return execution_notification.parse({ ...refs, kind: notice.kind, network: row.network, delivery: row.delivery,
        acceptance: "unknown", order_status: notice.kind === "account_anomaly" ? "cancelled" : null,
        filled_quantity: null, remaining_quantity: null, protection: notice.kind === "protection_failed" ? "failed" : null,
        text: notice.text });
    }
    const [ , status, filled, remaining ] = order_preview.exec(text) ?? [];
    const kind = simulator_notice_kind.safeParse(notice);
    const notice_kind = kind.success ? kind.data : "order_update";
    const unsent = notice_kind === "waiting" || notice_kind === "blocked";
    const has_order = notice_kind === "order_update" || notice_kind === "protection_failed";
    const reason = /未发送（([a-z_]+)）。/u.exec(text)?.[1] ?? "";
    const preview = status ? `${status}，累计成交 ${filled}，余量 ${remaining}。` : "";
    const descriptions = {
      waiting: "订单项尚未发送。等待前项结果和最新账户事实，核实后再检查。",
      blocked: `订单项未发送。${blocked_detail.get(reason) ?? "请核实账户、交易条件和原批准范围，重新生成展示后确认。"}`,
      accepted: "交易所已受理。成交与余量待核对。",
      rejected: "交易所拒绝，订单未受理。账户可用保证金或可减数量不足。",
      manual_review: "核对证据不足，需要人工复核。",
      order_update: `核对结果：${preview}`,
      protection_failed: `保护不足。${preview}`,
    };
    const acceptance = unsent ? "not_submitted" : notice_kind === "rejected" ? "not_accepted"
      : accepted ? "accepted" : "unknown";
    return execution_notification.parse({ ...refs, kind: notice_kind, acceptance,
      order_status: has_order ? status ?? null : null,
      filled_quantity: has_order ? filled ?? null : null, remaining_quantity: has_order ? remaining ?? null : null,
      protection: has_order ? protection_failed ? "failed" : "not_requested" : null, text: descriptions[notice_kind] });
  },
} as const;
