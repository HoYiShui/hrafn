import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import type { TelegramClient, TelegramResult } from "../adapters/telegram/client.js";
import { telegram_target, type TelegramAccess } from "../adapters/telegram/protocol.js";
import { retry_database_while_busy, type Database } from "../store/db.js";
import type { OutboxClaim, OutboxOutcome } from "./outbox-store.js";

const delivered_message = z.object({ message_id: z.int().positive(), chat: z.object({ id: z.int() }),
  message_thread_id: z.int().positive().optional() });
const chat_info = z.object({ id: z.int(), pinned_message: z.object({ message_id: z.int().positive(),
  from: z.object({ id: z.int().positive(), is_bot: z.boolean() }).optional() }).optional() });
const content_schema = z.object({ text: z.string().min(1).max(4096) });
const channel_methods = { send: "sendMessage", pin: "pinChatMessage", unpin: "unpinChatMessage", edit: "editMessageText" } as const;

type LocalOutcome = OutboxOutcome | { kind: "cancelled" } | { kind: "deferred" };

function parse_delivery_json(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function reject_delivery(claim: OutboxClaim, reason: Extract<OutboxOutcome, { kind: "rejected" }>["reason"], retry_after_ms: number | null = null): OutboxOutcome {
  return { kind: "rejected", reason, retry_at: retry_after_ms !== null && claim.attempts < 3
    ? Date.now() + Math.min(retry_after_ms, 86_400_000) : null };
}

async function deliver_message(
  claim: OutboxClaim, client: TelegramClient, access: TelegramAccess, signal: AbortSignal,
  is_current: () => Promise<boolean>,
): Promise<LocalOutcome> {
  const target = telegram_target.safeParse(parse_delivery_json(claim.target_snapshot_json));
  if (!target.success) return reject_delivery(claim, "invalid_delivery");
  const { chat_id, topic } = target.data;
  if (!access.chats.has(chat_id)) return reject_delivery(claim, "target_not_allowed");
  const message_id = Number(claim.remote_message_id);
  const content = content_schema.safeParse(parse_delivery_json(claim.content_json));
  if ((claim.operation === "send" || claim.operation === "edit") && !content.success) return reject_delivery(claim, "invalid_delivery");
  if (claim.operation !== "send" && (!Number.isSafeInteger(message_id) || message_id < 1)) return reject_delivery(claim, "invalid_delivery");
  const thread = topic.kind === "topic" ? Number(topic.topic_id) : undefined;
  if (thread !== undefined && !Number.isSafeInteger(thread)) return reject_delivery(claim, "invalid_delivery");
  if (signal.aborted) return { kind: "deferred" };

  if (claim.operation === "pin" || claim.verify_unpin === 1) {
    const lookup = await client.request("getChat", { chat_id }, signal);
    if (signal.aborted) return { kind: "deferred" };
    const chat = chat_info.safeParse(lookup.kind === "ok" ? lookup.value : undefined);
    if (!chat.success || String(chat.data.id) !== chat_id) {
      const retry_after = lookup.kind === "rejected" ? lookup.retry_after_ms ?? 1000 : 1000;
      return reject_delivery(claim, "pin_state_unavailable", retry_after);
    }
    const pinned_id = chat.data.pinned_message?.message_id;
    if (claim.operation === "unpin" && pinned_id === undefined) {
      return { kind: "sent", remote_id: null, observed_unpinned: true };
    }
    if (pinned_id !== undefined && pinned_id !== message_id) {
      return reject_delivery(claim, claim.operation === "pin" ? "pin_conflict" : "unpin_state_unverified");
    }
    if (claim.verify_unpin === 1) {
      const author = chat.data.pinned_message?.from;
      if (!author?.is_bot || access.source !== `telegram:${author.id}`) {
        return reject_delivery(claim, "unpin_state_unverified");
      }
    }
  }
  if (!await is_current()) return { kind: "cancelled" };
  if (signal.aborted) return { kind: "deferred" };
  const params = { chat_id,
    ...(claim.operation !== "send" && { message_id }),
    ...(claim.operation === "send" && thread !== undefined && { message_thread_id: thread }),
    ...(content.success && { text: content.data.text }),
    ...(claim.operation === "pin" && { disable_notification: true }),
  };
  const remote = await client.request(channel_methods[claim.operation], params, signal);
  return read_delivery_receipt(claim, remote, chat_id, thread);
}

function read_delivery_receipt(claim: OutboxClaim, remote: TelegramResult, chat_id: string, thread: number | undefined): OutboxOutcome {
  if (remote.kind === "rejected") return reject_delivery(claim, "remote_rejected", remote.retry_after_ms);
  if (remote.kind === "ok") {
    if ((claim.operation === "pin" || claim.operation === "unpin") && remote.value === true) return { kind: "sent", remote_id: null };
    if (claim.operation === "send" || claim.operation === "edit") {
      const parsed = delivered_message.safeParse(remote.value);
      if (parsed.success && String(parsed.data.chat.id) === chat_id
          && (parsed.data.message_thread_id ?? 1) === (thread ?? 1)
          && (claim.operation === "send" || String(parsed.data.message_id) === claim.remote_message_id)) {
        return { kind: "sent", remote_id: String(parsed.data.message_id) };
      }
    }
  }
  return { kind: "response_lost" };
}

export async function run_outbox(db: Database, client: TelegramClient, access: TelegramAccess, signal: AbortSignal): Promise<void> {
  const owner = randomUUID();
  while (!signal.aborted) {
    const claim = await retry_database_while_busy(async () => {
      const now = Date.now();
      if (!await db.execute("has_due_outbox_message", now, signal)) return null;
      return db.execute("claim_outbox_message", { owner, now }, signal);
    }, signal);
    if (!claim) {
      await setTimeout(200, undefined, { signal }).catch(() => {});
      continue;
    }
    const identity = { id: claim.id, owner, claim_generation: claim.claim_generation };
    const outcome = await deliver_message(claim, client, access, signal,
      () => retry_database_while_busy(() => db.execute("is_outbox_claim_current", identity), signal));
    await retry_database_while_busy(() => db.execute("record_outbox_outcome", { ...identity, now: Date.now(), outcome }), signal);
  }
}
