import { z } from "zod";
import { resolve_personal_binding } from "../context/personal.js";
import { create_telegram_client, type TelegramClient } from "../adapters/telegram/client.js";
import { get_telegram_bot_id, open_telegram_credentials } from "../adapters/telegram/credentials.js";
import { poll_telegram, type TelegramPollCursor, type TelegramPollStatus } from "../adapters/telegram/poll.js";
import { create_telegram_proposal_sends } from "../adapters/telegram/proposal-send.js";
import type { TestnetReadAccess } from "../contracts/hl-testnet.js";
import { telegram_api_default, type TelegramFailure, type TelegramSettings } from "../contracts/telegram-config.js";
import { run_outbox } from "../delivery/outbox-worker.js";
import { retry_database_while_busy, type Database } from "../store/db.js";
import type { RoleConfig } from "./config.js";
import type { SessionRuntime } from "./session-runtime.js";

const bot_identity = z.object({ id: z.int().positive(), is_bot: z.literal(true) });

export function build_telegram_access(settings: TelegramSettings) {
  return { source: `telegram:${settings.bot_id}`, chats: new Set(settings.chats), users: new Set(settings.users) };
}

export function create_telegram_runtime(db: Database, config: Extract<RoleConfig, { kind: "core" }>,
  sessions: SessionRuntime, shutdown: AbortSignal, testnet_accesses: readonly TestnetReadAccess[]) {
  const credentials = open_telegram_credentials(config.HRAFN_CONFIG_DIR);
  const startup_ref = config.HRAFN_TELEGRAM_CREDENTIAL_REF ?? null;
  const credential = startup_ref ? credentials.get(startup_ref) : undefined;
  const startup_settings: TelegramSettings = {
    api_base: credential?.api_base ?? telegram_api_default,
    bot_id: credential ? get_telegram_bot_id(credential.token) : null,
    credential_ref: startup_ref,
    chats: [...new Set(config.TELEGRAM_ALLOWED_CHAT_IDS)], users: [...new Set(config.TELEGRAM_ALLOWED_USER_IDS)],
    enabled: !!(credential && config.TELEGRAM_ALLOWED_CHAT_IDS?.length && config.TELEGRAM_ALLOWED_USER_IDS?.length),
  };
  const startup = { settings: startup_settings };
  const poll_status: TelegramPollStatus = { connected: false, last_poll_at: null };
  const cursor: TelegramPollCursor = { updated_at: 0 };
  const proposal_sends = create_telegram_proposal_sends();
  const ready = Promise.withResolvers<void>();
  let wake = Promise.withResolvers<void>();
  let active: ReturnType<typeof start_connection> | undefined;
  let version: number | null = null;
  let effective_settings: TelegramSettings | null = null;

  function get_credential_token(settings: TelegramSettings) {
    const record = settings.credential_ref ? credentials.get(settings.credential_ref) : undefined;
    if (record?.api_base === settings.api_base && get_telegram_bot_id(record.token) === settings.bot_id) return record.token;
  }

  function get_client(settings: TelegramSettings): TelegramClient {
    return create_telegram_client(() => get_credential_token(settings), settings.api_base);
  }

  function start_connection(settings: TelegramSettings, client: TelegramClient) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, shutdown]);
    const access = build_telegram_access(settings);
    const tasks = [poll_telegram(db, client, access, poll_status, sessions, signal, proposal_sends, {
      cursor, connection_signal: shutdown, personal: resolve_personal_binding(config.HRAFN_PERSONAL_TELEGRAM, access),
    }),
      run_outbox(db, client, access, signal, { proposal_sends, ...sessions.order_mode, settle_signal: shutdown,
        personal: resolve_personal_binding(config.HRAFN_PERSONAL_TELEGRAM, access) })];
    for (const testnet_access of testnet_accesses) {
      tasks.push(run_outbox(db, client, access, signal, { testnet_access, settle_signal: shutdown }));
    }
    const done = Promise.allSettled(tasks);
    for (const task of tasks) void task.catch(() => {
      if (!signal.aborted) {
        controller.abort();
        wake.resolve();
      }
    });
    return { controller, access, settings, done };
  }

  async function stop_connection() {
    if (!active) return;
    active.controller.abort();
    poll_status.connected = false;
    await active.done;
    active = undefined;
  }

  function get_config() {
    return retry_database_while_busy(() => db.execute("get_telegram_config", undefined, shutdown), shutdown);
  }

  async function verify_candidate(settings: TelegramSettings) {
    const result = await get_client(settings).request("getMe", {}, shutdown);
    if (result.kind === "credential_unavailable") return "CREDENTIAL_UNAVAILABLE" as const;
    const identity = bot_identity.safeParse(result.kind === "ok" ? result.value : undefined);
    if (!identity.success) return "BOT_VERIFICATION_FAILED" as const;
    return String(identity.data.id) === settings.bot_id ? null : "BOT_IDENTITY_MISMATCH" as const;
  }

  function matches_connection(settings: TelegramSettings) {
    return active && !active.controller.signal.aborted && JSON.stringify(active.settings) === JSON.stringify(settings);
  }

  async function recover_telegram_outbox() {
    await retry_database_while_busy(async () => {
      await db.execute("recover_outbox", Date.now(), shutdown);
      for (const { account_ref } of testnet_accesses) {
        await db.execute("recover_outbox", { now: Date.now(), account_ref }, shutdown);
      }
    }, shutdown);
  }

  async function run_telegram_runtime() {
    const signal = shutdown;
    let initialized = false;
    const on_shutdown = () => wake.resolve();
    signal.addEventListener("abort", on_shutdown, { once: true });
    try {
      while (!signal.aborted) {
        let state = await get_config();
        // A restarted Core can resume a persisted candidate but cannot reactivate startup credentials.
        if (initialized && state.desired?.apply_state === "pending") {
          const candidate = state.desired;
          const reason = await verify_candidate(candidate.settings);
          if (!reason && !matches_connection(candidate.settings)) await stop_connection();
          await retry_database_while_busy(() => db.execute("settle_telegram_config_if_latest", { version: candidate.version, reason }, signal), signal);
          state = await get_config();
          if (state.desired?.apply_state === "pending") continue;
        }
        const selected = state.effective?.settings ?? (!state.desired ? startup_settings : null);
        const settings = selected ?? (state.desired?.apply_state === "failed" && active?.settings === startup_settings ? startup_settings : null);
        if (!settings?.enabled || !matches_connection(settings)) {
          await stop_connection();
          const latest = await get_config();
          if (latest.desired?.version !== state.desired?.version) continue;
          if (settings?.enabled) {
            await recover_telegram_outbox();
            if ((await get_config()).desired?.version !== state.desired?.version) continue;
            signal.throwIfAborted();
            active = start_connection(settings, get_client(settings));
          }
        }
        version = settings ? state.effective?.version ?? 0 : null;
        effective_settings = settings;
        if (!initialized) {
          initialized = true;
          ready.resolve();
          if (state.desired?.apply_state === "pending") continue;
        }
        await wake.promise;
        wake = Promise.withResolvers<void>();
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      signal.removeEventListener("abort", on_shutdown);
      await stop_connection();
    }
  }

  return {
    startup,
    poll_status,
    ready: ready.promise,
    get access() { return active && !active.controller.signal.aborted ? active.access : undefined; },
    run_telegram_runtime,
    notify_telegram_config_changed() { wake.resolve(); },
    get_telegram_runtime_status() {
      const unavailable = effective_settings?.enabled && !get_credential_token(effective_settings);
      const failure_reason: TelegramFailure | null = unavailable ? "CREDENTIAL_UNAVAILABLE" : null;
      return { effective_version: version, effective: effective_settings, failure_reason,
        connected: !failure_reason && !!active && !active.controller.signal.aborted && poll_status.connected, last_poll_at: poll_status.last_poll_at };
    },
    get_credential_identity(ref: string) {
      const record = credentials.get(ref);
      return record ? { bot_id: get_telegram_bot_id(record.token), api_base: record.api_base } : null;
    },
  };
}

export type TelegramRuntime = ReturnType<typeof create_telegram_runtime>;
