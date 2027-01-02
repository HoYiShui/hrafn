import type { PersonalBinding } from "../contracts/personal.js";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import type { TelegramClient, TelegramResult } from "../adapters/telegram/client.js";
import type { TelegramProposalSends } from "../adapters/telegram/proposal-send.js";
import { telegram_target, type TelegramAccess } from "../adapters/telegram/protocol.js";
import { ignore_shutdown_cancellation, retry_database_while_busy } from "../store/db.js";
import type { TestnetGrants, TestnetReadAccess } from "../contracts/hl-testnet.js";
import type { outbox_operations, OutboxClaim, OutboxOutcome } from "./outbox-store.js";
import type { DatabaseClient } from "../store/db-client.js";

const delivered_message = z.object({ message_id: z.int().positive(), chat: z.object({ id: z.int() }),
  message_thread_id: z.int().positive().optional() });
const chat_info = z.object({ id: z.int(), pinned_message: z.object({ message_id: z.int().positive(),
  from: z.object({ id: z.int().positive(), is_bot: z.boolean() }).optional() }).optional() });
const order_labels = z.array(z.string().regex(/^[1-8]$/u)).max(8);
const content_schema = z.object({ text: z.string().min(1).max(4096), session_view: z.uuid().optional(),
  order_labels: order_labels.min(1).optional(), actionable_order_labels: order_labels.optional(),
  withdrawal_order_labels: order_labels.optional(),
  individual_only: z.boolean().optional(),
  recovery: z.object({ kind: z.enum(["withdraw_text", "finish_text"]), input_ref: z.uuid() }).optional() });

function get_message_keyboard(content: z.infer<typeof content_schema>) {
  const { session_view: view, order_labels: members, actionable_order_labels: actionable = members,
    withdrawal_order_labels: withdrawals, recovery, individual_only } = content;
  if (!view) {
    if (!recovery || members) return;
    return { inline_keyboard: [[{ text: recovery.kind === "withdraw_text" ? "确认放弃这条消息" : "保留记录并结束本次处理",
      callback_data: `recover:${recovery.kind}:${recovery.input_ref}` }]] };
  }
  const row = (label: string, suffix = "") => [
    { text: `确认${label}`, callback_data: `session:approve:${view}${suffix}` },
    { text: `拒绝${label}`, callback_data: `session:reject:${view}${suffix}` },
    { text: `暂缓${label}`, callback_data: `session:defer:${view}${suffix}` },
  ];
  if (!members) return { inline_keyboard: [row("")] };
  const rows = members.flatMap(item => {
    if (withdrawals?.includes(item)) return [[{ text: `撤回第 ${item} 项`, callback_data: `session:reject:${view}:${item}` }]];
    return actionable?.includes(item) ? [row(`第 ${item} 项`, `:${item}`)] : [];
  });
  if (!individual_only && members.length > 1 && !withdrawals?.length && rows.length === members.length) rows.push(row("全部"));
  return rows.length ? { inline_keyboard: rows } : undefined;
}
const channel_methods = { send: "sendMessage", pin: "pinChatMessage", unpin: "unpinChatMessage", edit: "editMessageText" } as const;

type LocalOutcome = OutboxOutcome | { kind: "cancelled" } | { kind: "deferred" };

function parse_delivery_json(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function reject_delivery(claim: OutboxClaim, reason: Extract<OutboxOutcome, { kind: "rejected" }>["reason"], retry_after_ms: number | null = null): OutboxOutcome {
  return { kind: "rejected", reason, retry_at: retry_after_ms !== null && claim.attempts < 3
    ? Date.now() + Math.min(retry_after_ms, 86_400_000) : null };
}

function defer_pin_verification(claim: OutboxClaim,
  reason: Extract<OutboxOutcome, { kind: "pin_unverified" }>["reason"], retry_after_ms = 0,
): OutboxOutcome {
  const delay = Math.min(60_000, 1000 * 2 ** Math.min(6, claim.attempts - 2));
  return { kind: "pin_unverified", reason, retry_at: Date.now() + Math.max(delay, Math.min(retry_after_ms, 86_400_000)) };
}

async function deliver_message(
  claim: OutboxClaim, client: TelegramClient, access: TelegramAccess, signal: AbortSignal,
  is_current: () => Promise<boolean>,
  start_proposal_send: (send: Parameters<TelegramProposalSends["start_proposal_send"]>[0]) => void,
): Promise<LocalOutcome> {
  const verify_pin = claim.mode === "verify_pin";
  const target = telegram_target.safeParse(parse_delivery_json(claim.target_snapshot_json));
  if (!target.success) return verify_pin ? defer_pin_verification(claim, "invalid_delivery") : reject_delivery(claim, "invalid_delivery");
  const { chat_id, topic } = target.data;
  if (!access.chats.has(chat_id)) {
    return verify_pin ? defer_pin_verification(claim, "target_not_allowed") : reject_delivery(claim, "target_not_allowed");
  }
  const message_id = Number(claim.remote_message_id);
  const content = content_schema.safeParse(parse_delivery_json(claim.content_json));
  if ((claim.operation === "send" || claim.operation === "edit") && !content.success) return reject_delivery(claim, "invalid_delivery");
  const thread = topic.kind === "topic" ? Number(topic.topic_id) : undefined;
  if ((claim.operation !== "send" && (!Number.isSafeInteger(message_id) || message_id < 1))
      || (thread !== undefined && !Number.isSafeInteger(thread))) {
    return verify_pin ? defer_pin_verification(claim, "invalid_delivery") : reject_delivery(claim, "invalid_delivery");
  }
  if (signal.aborted) return verify_pin ? defer_pin_verification(claim, "pin_state_unavailable") : { kind: "deferred" };

  if (claim.operation === "pin" || claim.operation === "unpin") {
    const lookup = await client.request("getChat", { chat_id }, signal);
    if (signal.aborted && !verify_pin) return { kind: "deferred" };
    const chat = chat_info.safeParse(lookup.kind === "ok" ? lookup.value : undefined);
    if (!chat.success || String(chat.data.id) !== chat_id) {
      const retry_after = lookup.kind === "rejected" ? lookup.retry_after_ms ?? 1000 : 1000;
      return verify_pin ? defer_pin_verification(claim, "pin_state_unavailable", retry_after)
        : reject_delivery(claim, "pin_state_unavailable", retry_after);
    }
    const pinned = chat.data.pinned_message;
    const from_current_bot = pinned?.from?.is_bot === true && access.source === `telegram:${pinned.from.id}`;
    const is_owned = pinned?.message_id === message_id && from_current_bot;
    if (verify_pin) {
      if (is_owned) return { kind: "observed_pinned" };
      return defer_pin_verification(claim, pinned ? "unpin_state_unverified" : "pin_not_observed");
    }
    if (claim.operation === "unpin") {
      if (!pinned) return { kind: "observed_unpinned" };
      if (!is_owned) return reject_delivery(claim, "unpin_state_unverified");
    } else if (pinned && !is_owned) {
      return { kind: "pin_conflict", bot_message_id: from_current_bot ? String(pinned.message_id) : null };
    }
  }
  if (!await is_current()) return { kind: "cancelled" };
  if (signal.aborted) return { kind: "deferred" };
  const keyboard = claim.operation === "send" && content.success && (!claim.view_id || content.data.session_view)
    ? get_message_keyboard(content.data) : undefined;
  const params = { chat_id,
    ...(claim.operation !== "send" && { message_id }),
    ...(claim.operation === "send" && thread !== undefined && { message_thread_id: thread }),
    ...(claim.operation === "send" && claim.reply_to_message_id !== undefined && {
      reply_parameters: { message_id: claim.reply_to_message_id, allow_sending_without_reply: true },
    }),
    ...(content.success && { text: content.data.text }),
    ...(keyboard && { reply_markup: keyboard }),
    ...(claim.operation === "pin" && { disable_notification: true }),
  };
  if (keyboard && topic.kind === "topic" && content.success && claim.view_id === content.data.session_view) {
    start_proposal_send({ scope_ref: claim.scope_id, source: access.source, target_json: claim.target_snapshot_json,
      buttons: keyboard.inline_keyboard.flat().map(button => button.callback_data) });
  }
  const remote = await client.request(channel_methods[claim.operation], params, signal);
  return read_delivery_receipt(claim, remote, chat_id, thread);
}

function read_delivery_receipt(claim: OutboxClaim, remote: TelegramResult, chat_id: string, thread: number | undefined): OutboxOutcome {
  if (remote.kind === "credential_unavailable") return reject_delivery(claim, "credential_unavailable");
  if (remote.kind === "rejected") return reject_delivery(claim, "remote_rejected", remote.retry_after_ms);
  if (remote.kind === "ok") {
    if ((claim.operation === "pin" || claim.operation === "unpin") && remote.value === true) return { kind: "sent", remote_id: null };
    if (claim.operation === "send" || claim.operation === "edit") {
      const parsed = delivered_message.safeParse(remote.value);
      if (parsed.success && String(parsed.data.chat.id) === chat_id
          && (parsed.data.message_thread_id ?? 1) === (thread ?? 1)
          && (claim.operation === "send" || String(parsed.data.message_id) === claim.remote_message_id)) {
        return { kind: "sent", remote_id: String(parsed.data.message_id), replacement_text: claim.replacement_text };
      }
    }
  }
  return { kind: "response_lost" };
}

export async function run_outbox(db: Pick<DatabaseClient<typeof outbox_operations>, "execute">,
  client: TelegramClient, access: TelegramAccess, signal: AbortSignal,
  options?: { proposal_sends?: TelegramProposalSends; testnet_access?: TestnetReadAccess; personal?: PersonalBinding | undefined;
    simulate?: boolean; testnet?: TestnetGrants | undefined; settle_signal?: AbortSignal },
): Promise<void> {
  const owner = randomUUID();
  const { testnet_access, simulate, testnet } = options ?? {};
  const order_mode = { simulate, testnet };
  const authorization = { source: access.source, users: [...access.users], personal: options?.personal, testnet_access, ...order_mode };
  const account_ref = testnet_access?.account_ref;
  while (!signal.aborted) {
    const claim = await ignore_shutdown_cancellation(async () => {
      const next = await retry_database_while_busy(async () => {
        const now = Date.now();
        if (!await db.execute("has_due_outbox_message", account_ref ? { now, account_ref } : now, signal)) return null;
        return db.execute("claim_outbox_message", { owner, now, account_ref, ...order_mode }, signal);
      }, signal);
      if (!next) await setTimeout(200, undefined, { signal });
      return next;
    }, signal);
    if (!claim) continue;
    const identity = { id: claim.id, owner, claim_generation: claim.claim_generation };
    let finish_proposal_send: (() => void) | undefined;
    try {
      const outcome = await ignore_shutdown_cancellation(() => deliver_message(claim, client, access, signal,
        () => retry_database_while_busy(() => db.execute("is_outbox_claim_current", { ...identity, ...authorization, content_json: claim.content_json }), signal),
        send => { finish_proposal_send = options?.proposal_sends?.start_proposal_send(send); }), signal);
      if (outcome === undefined) return;
      await retry_database_while_busy(() => db.execute("record_outbox_outcome", { ...identity, now: Date.now(), outcome }),
        options?.settle_signal ?? signal);
    } finally {
      finish_proposal_send?.();
    }
  }
}
