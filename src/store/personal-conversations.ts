import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { telegram_target } from "../adapters/telegram/protocol.js";
import { personal_binding } from "../contracts/personal.js";
import { enqueue_message } from "../delivery/outbox-store.js";
import { define_operation } from "./db-operation.js";
import { can_accept_telegram } from "./telegram-config.js";

import { regular_conversation } from "./side-chat-access.js";
export const general_root_query = `SELECT c.id FROM conversation_scopes c WHERE c.kind='general' AND ${regular_conversation} ORDER BY c.rowid LIMIT 1`;

export function get_general_root(db: DatabaseSync) {
  return db.prepare(general_root_query).get()?.id as string | undefined;
}

export function get_personal_main(db: DatabaseSync) {
  const active = db.prepare("SELECT scope_id FROM personal_main_conversation WHERE singleton=1").get()?.scope_id;
  return typeof active === "string" ? active : get_general_root(db);
}

const change = z.strictObject({ archive: z.uuid(), restore: z.uuid().optional() });
export const personal_main_change = change;

function change_personal_main(db: DatabaseSync, { archive, restore }: z.infer<typeof change>, now: number) {
  if (get_personal_main(db) !== archive) return { kind: "changed" } as const;
  if (restore === archive) return { kind: "selected", session_ref: archive } as const;
  const next = restore ?? randomUUID();
  if (restore) {
    if (!db.prepare(`SELECT 1 FROM conversation_scopes c WHERE c.kind='general' AND c.id=? AND ${regular_conversation}`).get(next)) {
      return { kind: "not_found" } as const;
    }
  } else {
    db.prepare("INSERT INTO conversation_scopes (id,kind,created_at) VALUES (?,'general',?)").run(next, now);
  }
  db.prepare(`INSERT INTO personal_main_conversation (singleton,scope_id) VALUES (1,?)
    ON CONFLICT(singleton) DO UPDATE SET scope_id=excluded.scope_id`).run(next);
  return { kind: "selected", session_ref: next } as const;
}

export const personal_conversation_operations = {
  change_personal_main: define_operation("write", change.extend({ now: z.int().nonnegative() }),
    (db, { now, ...input }) => change_personal_main(db, input, now)),
  change_telegram_personal_main: define_operation("write", z.object({ binding: personal_binding, target: telegram_target,
    update_id: z.string(), restore: z.uuid().optional(), now: z.int().nonnegative() }), (db, args) => {
    const { binding, target, update_id, restore, now } = args;
    if (target.chat_id !== binding.chat_id || target.topic.kind !== "general" ||
      !can_accept_telegram(db, binding.source, binding.chat_id, binding.user_id)) return null;
    const key = `telegram:personal-main:${binding.source}:${update_id}`;
    if (db.prepare("SELECT 1 FROM outbox_messages WHERE dedupe_key=?").get(key)) return null;
    const archive = get_personal_main(db);
    if (!archive) return null;
    const result = change_personal_main(db, { archive, restore }, now);
    const text = result.kind === "selected"
      ? (archive === result.session_ref ? `当前主会话：${archive}`
        : `当前主会话：${result.session_ref}\n已归档：${archive}\n切回：/switch ${archive}`)
      : "找不到要恢复的个人会话。";
    enqueue_message(db, { scope_id: archive, target, key, text, now });
    return null;
  }),
};
