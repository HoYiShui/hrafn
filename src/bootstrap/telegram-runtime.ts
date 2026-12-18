import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { create_telegram_client, type TelegramClient } from "../adapters/telegram/client.js";
import { get_telegram_bot_id, open_telegram_secret_store } from "../adapters/telegram/credentials.js";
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

export function create_telegram_runtime(db: Database, database: string, config: Extract<RoleConfig, { kind: "core" }>,
  sessions: SessionRuntime, shutdown: AbortSignal, testnet_accesses: readonly TestnetReadAccess[]) {
  const token = config.TELEGRAM_BOT_TOKEN;
  const secrets = open_telegram_secret_store(database);
  const startup_settings: TelegramSettings = {
    api_base: config.TELEGRAM_API_BASE_URL ?? telegram_api_default,
    bot_id: token ? get_telegram_bot_id(token) : null, credential_ref: null,
    chats: [...new Set(config.TELEGRAM_ALLOWED_CHAT_IDS)], users: [...new Set(config.TELEGRAM_ALLOWED_USER_IDS)],
    enabled: !!(token && config.TELEGRAM_ALLOWED_CHAT_IDS?.length && config.TELEGRAM_ALLOWED_USER_IDS?.length),
  };
  const startup = { settings: startup_settings,
    fingerprint: token ? createHash("sha256").update(token).digest("hex") : null };
  const poll_status: TelegramPollStatus = { connected: false, last_poll_at: null };
  const cursor: TelegramPollCursor = { updated_at: 0 };
  const proposal_sends = create_telegram_proposal_sends();
  const ready = Promise.withResolvers<void>();
  let wake = Promise.withResolvers<void>();
  let active: ReturnType<typeof start_connection> | undefined;
  let runtime_failure: TelegramFailure | null = null;
  let version: number | null = null;
  let effective_settings: TelegramSettings | null = null;

  function get_client(settings: TelegramSettings, legacy = false): TelegramClient {
    const value = legacy ? token : settings.credential_ref && secrets.get_credential(settings.credential_ref, settings.api_base);
    if (!value || get_telegram_bot_id(value) !== settings.bot_id) throw new Error("Telegram credential unavailable");
    return create_telegram_client(value, settings.api_base);
  }

  function start_connection(settings: TelegramSettings, client: TelegramClient) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, shutdown]);
    const access = build_telegram_access(settings);
    const tasks = [poll_telegram(db, client, access, poll_status, sessions, signal, proposal_sends, { cursor, connection_signal: shutdown }),
      run_outbox(db, client, access, signal, { proposal_sends, ...sessions.order_mode, settle_signal: shutdown })];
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
    let client: TelegramClient;
    try { client = get_client(settings); }
    catch { return "CREDENTIAL_UNAVAILABLE" as const; }
    const result = await client.request("getMe", {}, shutdown);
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
        // A rejected first import leaves a previously running legacy connection usable until it is explicitly stopped.
        const settings = selected ?? (state.desired?.apply_state === "failed" && !active?.settings.credential_ref ? active?.settings : undefined);
        if (!settings?.enabled || !matches_connection(settings)) {
          await stop_connection();
          const latest = await get_config();
          if (latest.desired?.version !== state.desired?.version) continue;
          runtime_failure = null;
          if (settings?.enabled) {
            let client: TelegramClient | undefined;
            try { client = get_client(settings, !settings.credential_ref); }
            catch { runtime_failure = "CREDENTIAL_UNAVAILABLE"; }
            if (client) {
              await recover_telegram_outbox();
              if ((await get_config()).desired?.version !== state.desired?.version) continue;
              signal.throwIfAborted();
              active = start_connection(settings, client);
            }
          }
        }
        version = runtime_failure || !settings ? null : state.effective?.version ?? 0;
        effective_settings = runtime_failure ? null : settings ?? null;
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
      return { effective_version: version, effective: effective_settings, failure_reason: runtime_failure,
        connected: !!active && !active.controller.signal.aborted && poll_status.connected, last_poll_at: poll_status.last_poll_at };
    },
    register_credential(value: string, api_base: string) { return secrets.register_credential(value, api_base); },
    import_credential() { return token && secrets.register_credential(token, startup_settings.api_base); },
    get_credential_bot_id(ref: string, api_base: string) {
      try { return get_telegram_bot_id(secrets.get_credential(ref, api_base)); }
      catch { return null; }
    },
    delete_unused_credential(ref: string) { secrets.delete_credential(ref); },
  };
}

export type TelegramRuntime = ReturnType<typeof create_telegram_runtime>;
