import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { binding_account, demo_account, refuse_session_command, type SessionInput, type SessionResult } from "../contracts/session.js";
import { get_exchange_account_ownership } from "../store/exchange-ownership.js";
import { account_read_operations } from "./account-read.js";

const open_binding = z.object({ binding_ref: z.string(), account_ref: z.string(), session_ref: z.string(),
  status: z.enum(["active", "closing"]), generation: z.int().positive() });
const snapshot = z.object({ account_generation: z.int().nonnegative(), session_count: z.int().nonnegative(),
  account_owner: open_binding.nullable(), session_owner: open_binding.nullable() });
export const binding_intent = z.discriminatedUnion("action", [
  z.object({ action: z.literal("bind"), account_ref: binding_account, snapshot }),
  z.object({ action: z.literal("unbind"), binding_ref: z.uuid(), snapshot }),
]);
export type BindingIntent = z.infer<typeof binding_intent>;

export function get_binding_account_label(db: DatabaseSync, account: string) {
  if (demo_account.safeParse(account).success) return account;
  const row = db.prepare(`SELECT a.exchange,a.network,m.alias,m.role FROM accounts a
    LEFT JOIN exchange_connection_accounts m ON m.account_id=a.id WHERE a.id=?`).get(account);
  const alias = typeof row?.alias === "string" ? row.alias.replace(/[\p{Cc}\p{Cf}]/gu, " ") : "";
  const role = row?.role === "main" ? "主账户" : row?.role === "sub" ? "子账户" : "账户";
  return `${row?.exchange} ${row?.network} ${role} ${alias}（${account.slice(0, 8)}）`;
}

export function get_topic_binding_status(db: DatabaseSync, session_ref: string) {
  const row = db.prepare(`SELECT id binding_ref,account_id account_ref,session_id session_ref,status,
    binding_generation generation FROM account_bindings WHERE session_id=? AND closed_at IS NULL`).get(session_ref);
  const pending = db.prepare(`SELECT 1 FROM trading_episodes e
    JOIN context_records r ON r.id=e.attribution_record_id AND r.session_id=e.session_id
    JOIN account_bindings b ON b.id=r.scope_json->>'binding_ref' AND b.session_id=e.session_id
      AND b.binding_generation=r.scope_json->>'generation' AND b.status='closed'
    WHERE e.session_id=? AND e.status='ongoing'`).get(session_ref)
    ? "\n原绑定的交易轮次仍在进行，是否全平待核对。读取授权有效时，可核对旧单成交和解绑前留存的持仓观测。原绑定不能下单或撤单，新绑定不继承批准。" : "";
  if (!row) return { state: "unbound", text: `本话题当前未绑定账户。可以问我有哪些账户可选。${pending}` } as const;
  const { binding_ref, account_ref, generation, status } = open_binding.parse(row);
  const label = get_binding_account_label(db, account_ref);
  const text = status === "active"
    ? `本话题当前绑定 ${label} 第 ${generation} 代。需要解绑时直接说“解除绑定”，点确认后才生效。`
    : `解绑处理中，${label} 第 ${generation} 代仍占用。稍后可以问我解绑进度。`;
  return { state: status, binding_ref, account_ref, generation, text: text + pending };
}

export function get_binding_snapshot(db: DatabaseSync, account: string, session: string) {
  const counts = db.prepare(`SELECT
    (SELECT coalesce(max(binding_generation),0) FROM account_bindings WHERE account_id=?) account_generation,
    (SELECT count(*) FROM account_bindings WHERE session_id=?) session_count`).get(account, session);
  const open = db.prepare(`SELECT id binding_ref, account_id account_ref, session_id session_ref, status,
    binding_generation generation FROM account_bindings WHERE closed_at IS NULL AND (account_id=? OR session_id=?)`)
    .all(account, session).map(row => open_binding.parse(row));
  return snapshot.parse({ ...counts, account_owner: open.find(row => row.account_ref === account) ?? null,
    session_owner: open.find(row => row.session_ref === session) ?? null });
}

export function has_demo_account(db: DatabaseSync, account: string) {
  return demo_account.safeParse(account).success && !!db.prepare(`SELECT 1 FROM accounts WHERE id=? AND exchange='backpack'
    AND network='synthetic' AND external_account_id=id AND credential_config_ref='disabled'
    AND capabilities_json='{}' AND read_authorization_json='{}'`).get(account);
}

export function has_binding_account(db: DatabaseSync, account: string) {
  if (!z.uuid().safeParse(account).success) return has_demo_account(db, account);
  return !!db.prepare(`SELECT 1 FROM accounts WHERE id=? AND network IN ('MAINNET','TESTNET','replay')
    AND credential_config_ref='core:'||exchange||':read' AND json_extract(capabilities_json,'$.read_only')=1`).get(account);
}

export function can_bind_account(db: DatabaseSync, account_ref: string): boolean {
  if (!has_binding_account(db, account_ref)) return false;
  const owner = get_exchange_account_ownership(db, account_ref);
  if (!owner) return true;
  return owner.available && account_read_operations.get_read_authorization.run(db, { account_ref })?.account_facts === true;
}

export function get_binding_refusal(db: DatabaseSync, session: string, account: string, intent: BindingIntent) {
  if (!(intent.action === "bind" ? can_bind_account(db, account) : has_binding_account(db, account))) {
    return refuse_session_command("invalid_account", "账户不可用。");
  }
  const before = intent.snapshot;
  const current = get_binding_snapshot(db, account, session);
  if (intent.action === "bind") {
    if (current.account_owner) {
      const owner_session_ref = current.account_owner.session_ref;
      return { ...refuse_session_command("account_occupied",
        `账户已由 Session ${owner_session_ref} 占用（${current.account_owner.status}）。请先显式解绑。`), owner_session_ref };
    }
    if (current.session_owner) return refuse_session_command("session_occupied", "本会话已有账户。请先显式解绑。");
    if (account !== intent.account_ref || before.account_owner || current.account_generation !== before.account_generation) {
      return refuse_session_command("account_changed", "账户绑定历史已变化，请重新选择。");
    }
    if (before.session_owner || current.session_count !== before.session_count) {
      return refuse_session_command("session_changed", "会话绑定历史已变化，请重新选择。");
    }
  } else if (current.account_owner?.binding_ref !== intent.binding_ref || current.account_owner.status !== "active"
      || current.session_owner?.binding_ref !== intent.binding_ref || before.session_owner?.binding_ref !== intent.binding_ref
      || before.account_owner?.binding_ref !== intent.binding_ref || before.account_generation !== current.account_generation
      || before.session_count !== current.session_count) {
    return refuse_session_command("binding_changed", "原绑定已变化，未解绑。");
  }
}

export function apply_binding_decision(db: DatabaseSync, input: SessionInput, item: string,
  intent: BindingIntent, result: Extract<SessionResult, { state: "active" | "closing" }>) {
  const { now, scope_ref, session_ref } = input;
  const bind = intent.action === "bind";
  db.prepare(`INSERT INTO jobs (id,kind,scope_id,item_id,dedupe_key,payload_json,schema_version,status,
    available_at,max_attempts,created_at,finished_at) VALUES (?,?,?,?,?,'{}',1,?,?,1,?,?)`)
    .run(randomUUID(), bind ? "bind_account" : "unbind_account", scope_ref, item, `binding:${item}`,
      bind ? "succeeded" : "queued", now, now, bind ? now : null);
  if (intent.action === "bind") {
    db.prepare(`INSERT INTO account_bindings (id,account_id,session_id,approval_item_id,binding_generation,status,opened_at)
      VALUES (?,?,?,?,?,'active',?)`).run(result.binding_ref, intent.account_ref, session_ref, item, result.generation, now);
  } else {
    const update = db.prepare(`UPDATE account_bindings SET status='closing',closing_at=max(?,opened_at),unbind_item_id=?
      WHERE id=? AND session_id=? AND binding_generation=? AND status='active'`)
      .run(now, item, intent.binding_ref, session_ref, result.generation);
    if (update.changes !== 1) throw new Error("Lost active binding");
  }
}

export const binding_identity = z.strictObject({ binding_ref: z.uuid(), session_ref: z.uuid(),
  account_ref: binding_account, generation: z.int().positive() });
export type BindingIdentity = z.infer<typeof binding_identity>;

export function list_closing_bindings(db: DatabaseSync) {
  return db.prepare(`SELECT b.id binding_ref,b.account_id account_ref,b.session_id session_ref,b.binding_generation generation
    FROM account_bindings b JOIN jobs j ON j.item_id=b.unbind_item_id AND j.dedupe_key='binding:'||b.unbind_item_id
    WHERE b.status='closing' AND j.kind='unbind_account' AND j.status='queued'`)
    .all().map(row => binding_identity.parse(row));
}

export function release_binding(db: DatabaseSync, binding: BindingIdentity, exited: number, instance: string, now: number) {
  const { binding_ref, session_ref, account_ref, generation } = binding;
  const row = db.prepare(`SELECT b.unbind_item_id, b.closing_at, i.intent_json, j.scope_id, e.payload_json, e.source
    FROM account_bindings b JOIN proposal_items i ON i.id=b.unbind_item_id AND i.status='executing'
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.action='approve' AND d.outcome='accepted'
    JOIN inbox_events e ON e.id=d.input_id JOIN jobs j ON j.item_id=i.id AND j.scope_id=e.scope_id
    WHERE b.id=? AND b.session_id=? AND b.account_id=? AND b.binding_generation=? AND b.status='closing'
      AND j.kind='unbind_account' AND j.dedupe_key='binding:'||i.id AND j.status='queued'`)
    .get(binding_ref, session_ref, account_ref, generation);
  if (!row) return null;
  const item = z.uuid().parse(row.unbind_item_id);
  const intent = binding_intent.parse(JSON.parse(z.string().parse(row.intent_json)));
  if (intent.action !== "unbind" || intent.binding_ref !== binding_ref || intent.snapshot.account_generation !== generation) {
    throw new Error("Unbinding identity mismatch");
  }
  const stopped = randomUUID();
  const release = randomUUID();
  const at = Math.max(now, z.int().parse(row.closing_at));
  const record = db.prepare(`INSERT INTO context_records
    (id,kind,session_id,account_id,parent_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
    VALUES (?,?,?,?,?,?,'core',1,?,1,?,?)`);
  const scope = JSON.stringify(binding);
  record.run(stopped, "sender_stopped", session_ref, account_ref, null, scope,
    JSON.stringify({ instance, basis: "exclusive_core_lock", exited, remaining: 0 }), at, at);
  record.run(release, "binding_release", session_ref, account_ref, stopped, scope, JSON.stringify({ item_ref: item }), at, at);
  db.prepare(`UPDATE account_bindings SET status='closed',closed_at=?,sender_stopped_record_id=?,release_record_id=?
    WHERE id=? AND status='closing'`).run(at, stopped, release, binding_ref);
  db.prepare("UPDATE proposal_items SET status='completed',execution_json=? WHERE id=?")
    .run(JSON.stringify({ state: "closed", ...binding, release }), item);
  db.prepare("UPDATE jobs SET status='succeeded',finished_at=? WHERE dedupe_key=?").run(at, `binding:${item}`);
  return { scope_ref: z.string().parse(row.scope_id), payload_json: z.string().parse(row.payload_json), item, at };
}
