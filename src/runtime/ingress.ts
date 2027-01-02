import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { has_self_reported_authority } from "../contracts/ingress-authority.js";
import { define_operation } from "../store/db-operation.js";
import { get_telegram_permission } from "../store/telegram-config.js";
import { telegram_target } from "../adapters/telegram/protocol.js";
import { api_principal } from "../adapters/http/protocol.js";
import { workspace_epoch } from "../contracts/workspace-action.js";
import type { Database } from "../store/db.js";

const identifier = z.string().min(1).refine((value) => value.isWellFormed() && !value.includes("\0"));
const principal = z.strictObject({ kind: z.enum(["user", "service"]), id: identifier });
const authorization = z.strictObject({ source: identifier, scope_ref: identifier, principal });
const inbound_event = z.strictObject({
  source_event_id: identifier,
  kind: z.enum(["user_message", "user_callback", "watch", "order_update", "system"]),
  payload_json: z.string(),
});
export const event_ref = identifier.brand<"EventRef">();
const receipt_row = z.object({ event_ref, seq: z.int().positive() });
export const inbound_record_request = z.strictObject({ authorization, event: inbound_event, received_at: z.int().nonnegative(),
  workspace_epoch: workspace_epoch.optional() });
const receipt_request = z.strictObject({ authorization, source_event_id: identifier });

type IngressDatabase = Pick<Database, "execute">;
export type IngressAuthorization = Readonly<z.infer<typeof authorization>>;
export type InboundEvent = Readonly<z.infer<typeof inbound_event>>;
export type EventRef = z.infer<typeof event_ref>;
export type InboundReceipt = Readonly<{ kind: "accepted"; workspace_epoch?: string } & z.infer<typeof receipt_row>>;
type IngressRejection = { kind: "rejected"; reason: "unauthorized" | "invalid_payload" };
export type RecordInboundOutcome = InboundReceipt | IngressRejection | { kind: "conflict" };
export type GetInboundReceiptOutcome = InboundReceipt | IngressRejection | { kind: "not_found" };

export function record_inbound_event(
  db: IngressDatabase,
  grant: IngressAuthorization | null,
  event: unknown,
  { received_at = Date.now(), signal, workspace_epoch }: { received_at?: number; signal?: AbortSignal; workspace_epoch?: string } = {},
): Promise<RecordInboundOutcome> {
  if (!grant) return Promise.resolve({ kind: "rejected", reason: "unauthorized" });
  const request = inbound_record_request.safeParse({ authorization: grant, event, received_at, workspace_epoch });
  if (!request.success) return Promise.resolve({ kind: "rejected", reason: "invalid_payload" });
  return db.execute("record_inbound_event", request.data, signal);
}

export function get_inbound_receipt(
  db: IngressDatabase,
  grant: IngressAuthorization | null,
  source_event_id: unknown,
  signal?: AbortSignal,
): Promise<GetInboundReceiptOutcome> {
  if (!grant) return Promise.resolve({ kind: "rejected", reason: "unauthorized" });
  const request = receipt_request.safeParse({ authorization: grant, source_event_id });
  if (!request.success) return Promise.resolve({ kind: "rejected", reason: "invalid_payload" });
  return db.execute("get_inbound_receipt", request.data, signal);
}

class JsonNumber {
  constructor(readonly source: string) {}
}

function parse_payload_json(db: DatabaseSync, text: string): unknown {
  if (!text.isWellFormed() || text.includes("\0")) return undefined;
  const validation = db.prepare(`SELECT CASE WHEN json_valid(?) THEN NOT EXISTS (
    SELECT 1 FROM json_tree(?) WHERE typeof(key) = 'text'
    GROUP BY parent, key HAVING count(*) > 1
  ) ELSE 0 END AS valid`).get(text, text);
  if (validation?.valid !== 1) return undefined;

  try {
    return JSON.parse(text, (key: string, value: unknown, context?: { source: string }) => {
      if (!key.isWellFormed() || (typeof value === "string" && !value.isWellFormed())) {
        throw new SyntaxError("Invalid Unicode in JSON payload");
      }
      if (typeof value !== "number") return value;
      if (!context) throw new SyntaxError("Missing JSON number source");
      return new JsonNumber(context.source);
    });
  } catch {
    return undefined;
  }
}

function build_inbound_receipt(row: unknown): InboundReceipt {
  return { kind: "accepted", ...receipt_row.parse(row) };
}

function matches_principal(stored: unknown, identity: IngressAuthorization["principal"]): boolean {
  return typeof stored === "string" && isDeepStrictEqual(JSON.parse(stored), identity);
}

export const ingress_operations = {
  record_inbound_event: define_operation("write", inbound_record_request, (db, request): RecordInboundOutcome => {
    const { authorization: grant, event, received_at, workspace_epoch } = request;
    const scope = db.prepare("SELECT kind FROM conversation_scopes WHERE id=?").get(grant.scope_ref);
    const is_user_event = event.kind === "user_message" || event.kind === "user_callback";
    const is_http_session = scope?.kind === "session" && grant.source === "http" && event.kind === "user_message"
      && isDeepStrictEqual(grant.principal, api_principal);
    if ((grant.principal.kind === "user") !== is_user_event || !scope || (workspace_epoch && !is_http_session)) {
      return { kind: "rejected", reason: "unauthorized" };
    }
    const payload = parse_payload_json(db, event.payload_json);
    if (payload === undefined || has_self_reported_authority(payload)
      || (is_http_session && payload && typeof payload === "object" && Object.hasOwn(payload, "workspace_epoch"))) {
      return { kind: "rejected", reason: "invalid_payload" };
    }

    if (grant.source.startsWith("telegram:")) {
      const settings = get_telegram_permission(db);
      if (settings) {
        const target = z.object({ target: telegram_target }).safeParse(payload);
        if (!target.success || !settings.enabled || grant.source !== `telegram:${settings.bot_id}`
          || !settings.users.includes(grant.principal.id) || !settings.chats.includes(target.data.target.chat_id)) {
          return { kind: "rejected", reason: "unauthorized" };
        }
        const route = target.data.target;
        const scope = route.topic.kind === "general"
          ? db.prepare("SELECT 1 FROM conversation_scopes WHERE id=? AND kind='general'").get(grant.scope_ref)
          : db.prepare(`SELECT 1 FROM conversation_scopes c JOIN trading_sessions s ON s.id=c.session_id
              WHERE c.id=? AND c.kind='session' AND s.status='active' AND s.route_json=?`).get(grant.scope_ref, JSON.stringify(route));
        if (!scope) return { kind: "rejected", reason: "unauthorized" };
      }
    }

    // Core-owned receipt metadata is excluded from the caller's idempotency comparison.
    const existing = db.prepare(`SELECT id AS event_ref, seq, scope_id, principal_json, kind,
      CASE WHEN ? AND json_type(payload_json,'$.workspace_epoch')='text'
        THEN json_remove(payload_json,'$.workspace_epoch') ELSE payload_json END AS payload_json
      FROM inbox_events WHERE source = ? AND source_event_id = ?`).get(Number(is_http_session), grant.source, event.source_event_id);
    if (existing) {
      if (existing.scope_id !== grant.scope_ref || !matches_principal(existing.principal_json, grant.principal)
          || existing.kind !== event.kind || typeof existing.payload_json !== "string"
          || (existing.payload_json !== event.payload_json
            && !isDeepStrictEqual(parse_payload_json(db, existing.payload_json), payload))) {
        return { kind: "conflict" };
      }
      return build_inbound_receipt(existing);
    }

    const row = db.prepare(`INSERT INTO inbox_events
      (id, scope_id, source, source_event_id, kind, seq, payload_json, principal_json,
       schema_version, received_at, semantic_status)
      VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM inbox_events WHERE scope_id = ?),
        CASE WHEN ? IS NULL THEN ? ELSE json_set(?,'$.workspace_epoch',?) END, ?, 1, ?, 'pending') RETURNING id AS event_ref, seq`).get(
      randomUUID(), grant.scope_ref, grant.source, event.source_event_id, event.kind, grant.scope_ref,
      workspace_epoch ?? null, event.payload_json, event.payload_json, workspace_epoch ?? null, JSON.stringify(grant.principal), received_at,
    );
    const receipt = build_inbound_receipt(row);
    ensure_live_session_driver(db, grant.scope_ref, receipt.event_ref, received_at);
    return workspace_epoch ? { ...receipt, workspace_epoch } : receipt;
  }),

  get_inbound_receipt: define_operation("read", receipt_request, (db, request): GetInboundReceiptOutcome => {
    const { authorization: grant, source_event_id } = request;
    const row = db.prepare(`SELECT id AS event_ref, seq, principal_json FROM inbox_events
      WHERE source = ? AND source_event_id = ? AND scope_id = ?`).get(grant.source, source_event_id, grant.scope_ref);
    return row && matches_principal(row.principal_json, grant.principal)
      ? build_inbound_receipt(row) : { kind: "not_found" };
  }),
};

export function finish_idle_session_driver(db: DatabaseSync, scope_ref: string, now: number) {
  db.prepare(`UPDATE jobs SET status='succeeded',finished_at=max(?,created_at)
    WHERE scope_id=? AND kind='session_driver' AND status='queued' AND run_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM inbox_events WHERE scope_id=jobs.scope_id AND semantic_status='pending')
      AND NOT EXISTS (SELECT 1 FROM agent_runs WHERE scope_id=jobs.scope_id AND status IN ('queued','running'))`)
    .run(now, scope_ref);
}

export function ensure_live_session_driver(db: DatabaseSync, scope_ref: string, event: EventRef, received_at: number): void {
  // The analysis receipt binds event_ref later in this transaction. Its private
  // request_id already exists, so route the wakeup without trusting message text.
  db.prepare(`INSERT INTO jobs (id, kind, scope_id, dedupe_key, payload_json, schema_version,
      status, available_at, max_attempts, created_at, research)
    VALUES (?, 'session_driver', ?, ?, '{}', 1, 'queued', ?, 1, ?, EXISTS (
      SELECT 1 FROM inbox_events e JOIN study_analyses a ON a.request_id=e.source_event_id
      WHERE e.id=? AND e.source='http' AND a.status='queued'))
    ON CONFLICT(scope_id,research) WHERE kind = 'session_driver' AND status IN ('queued', 'running')
    DO UPDATE SET available_at = excluded.available_at
    WHERE jobs.status = 'queued' AND jobs.available_at > excluded.available_at`).run(
    randomUUID(), scope_ref, `session_driver:${event}`, received_at, received_at, event,
  );
}
