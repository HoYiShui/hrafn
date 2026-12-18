import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { create_simulator_reader } from "../adapters/exchanges/simulator/client.js";
import { create_telegram_client } from "../adapters/telegram/client.js";
import type { outbox_operations } from "../delivery/outbox-store.js";
import { run_outbox } from "../delivery/outbox-worker.js";
import { connect_database, type DatabaseClient } from "../store/db-client.js";
import { retry_database_while_busy } from "../store/db.js";
import { reconcile_submission, type reconciliation_operations } from "../trading/reconciliation.js";
import type { RoleConfig } from "./config.js";
import { run_testnet_reconciliation } from "./testnet-reconciliation.js";
import type { testnet_reconciliation_operations } from "../trading/hl-testnet-reconciliation.js";
import { acquire_core_lock, resolve_core_database } from "./core-lock.js";

type ReconcileDatabase = DatabaseClient<typeof reconciliation_operations>;

async function run_reconciliation(db: ReconcileDatabase, reader: ReturnType<typeof create_simulator_reader>, signal: AbortSignal): Promise<void> {
  const owner = randomUUID();
  while (!signal.aborted) {
    const claim = await retry_database_while_busy(
      () => db.execute("claim_reconciliation", { owner, now: Date.now() }, signal), signal,
    );
    if (claim === null) {
      await setTimeout(100, undefined, { signal });
      continue;
    }

    const reason = await reconcile_submission({ attempt: claim, owner, reader, db, signal });
    if (reason === "read_authorization_unavailable") {
      process.stderr.write("reconciler: simulator read authorization denied\n");
      throw new Error(reason);
    }
  }
}

export async function start_reconciler(config: Extract<RoleConfig, { kind: "reconciler" }>): Promise<void> {
  const { HRAFN_DB_PATH: database, HRAFN_SIM_READ_PORT: port, HRAFN_SIM_READ_TOKEN: token } = config;
  const configured_access = config.HRAFN_HL_TESTNET_READ;
  const accesses = configured_access ? [configured_access].flat() : [];
  const reader = port && token ? create_simulator_reader({ port, token }) : undefined;
  if (!database || (!reader && !accesses.length)) throw new Error("Missing reconciler configuration");
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("disconnect", stop);
  try {
    if (process.send && !process.connected) return;
    process.umask(0o077);
    const path = resolve_core_database(database);
    using lock = accesses.length ? acquire_core_lock(path) : undefined;
    const db = await connect_database<typeof reconciliation_operations & typeof testnet_reconciliation_operations & typeof outbox_operations>(
      new URL("./reconcile-worker.ts", import.meta.url), path,
      { busy_timeout_ms: 1000, max_attempts: 1 },
    );
    try {
      if (shutdown.signal.aborted) return;
      for (const { account_ref } of accesses) await db.execute("recover_outbox", { now: Date.now(), account_ref }, shutdown.signal);
      process.stdout.write(`${JSON.stringify({ kind: "reconciler_ready" })}\n`);
      if (accesses.length) {
        const { TELEGRAM_BOT_TOKEN: bot, TELEGRAM_ALLOWED_CHAT_IDS: chats, TELEGRAM_ALLOWED_USER_IDS: users } = config;
        const notify = config.HRAFN_HL_TESTNET_NOTIFY === "true" && bot && chats && users
          ? { source: `telegram:${bot.slice(0, bot.indexOf(":"))}`, chats: new Set(chats), users: new Set(users) } : undefined;
        const stop_tasks = new AbortController();
        const signal = AbortSignal.any([shutdown.signal, stop_tasks.signal]);
        const tasks = accesses.map(access => run_testnet_reconciliation(db, access, signal, !!notify));
        if (notify && bot) {
          const client = create_telegram_client(bot, config.TELEGRAM_API_BASE_URL);
          for (const testnet_access of accesses) tasks.push(run_outbox(db, client, notify, signal, { testnet_access }));
        }
        try {
          await Promise.all(tasks);
        } finally {
          stop_tasks.abort();
          await Promise.allSettled(tasks);
        }
      } else if (reader) await run_reconciliation(db, reader, shutdown.signal);
    } finally {
      await db.close();
    }
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.off("disconnect", stop);
  }
}
