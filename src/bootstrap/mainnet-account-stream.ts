import { setTimeout as delay } from "node:timers/promises";
import { start_account_stream } from "../adapters/exchanges/hyperliquid/account-stream.js";
import { get_stream_url } from "../adapters/exchanges/transport.js";
import type { TestnetReadAccess } from "../contracts/hl-testnet.js";
import { connect_database, type DatabaseClient } from "../store/db-client.js";
import { ignore_shutdown_cancellation, retry_database_while_busy } from "../store/db.js";
import type { testnet_reconciliation_operations } from "../trading/hl-testnet-reconciliation.js";
import { run_testnet_reconciliation } from "./testnet-reconciliation.js";

export type AccountStreamDatabase = Pick<DatabaseClient<typeof testnet_reconciliation_operations>, "execute">;
type MainnetAccess = TestnetReadAccess & { network: "MAINNET" };
const poll_ms = 250;
const max_pending_bytes = 16 * 1024 * 1024;
const max_pending_frames = 256;

async function run_mainnet_subscription(db: AccountStreamDatabase, access: MainnetAccess, url: string, binding_ref: string,
  signal: AbortSignal, notify_telegram: boolean, start_stream: typeof start_account_stream) {
  const stop = new AbortController();
  const transport_signal = AbortSignal.any([signal, stop.signal]);
  const subscription = { access, binding_ref };
  let pending_bytes = 0;
  let pending_frames = 0;
  let tail = Promise.resolve();
  let failure: { error: unknown } | undefined;

  function enqueue_stream_write(write: () => Promise<undefined>, bytes: number) {
    if (transport_signal.aborted) return;
    if (pending_bytes + bytes > max_pending_bytes || pending_frames >= max_pending_frames) {
      // Reconnect and recover the missed range when SQLite cannot keep up with the stream.
      stop.abort();
      return;
    }
    pending_bytes += bytes;
    pending_frames++;
    tail = tail.then(async () => {
      if (!signal.aborted && !failure) await ignore_shutdown_cancellation(write, signal);
    }).catch(error => { failure ??= { error }; stop.abort(); }).finally(() => { pending_bytes -= bytes; pending_frames--; });
  }

  const transport = start_stream({ url, user: access.account_address, signal: transport_signal,
    on_event(channel, raw) {
      const args = { ...subscription, channel, raw, notify_telegram, observed_at_ms: Date.now() };
      enqueue_stream_write(() => retry_database_while_busy(() => db.execute("apply_mainnet_account_event", args, signal), signal),
        Buffer.byteLength(raw));
    },
    on_ready() {
      enqueue_stream_write(() => retry_database_while_busy(() => db.execute("wake_mainnet_reconciliation_if_current", subscription, signal), signal), 0);
    },
  }).catch(error => { failure ??= { error }; }).finally(() => stop.abort());
  try {
    while (!transport_signal.aborted) {
      try { await delay(poll_ms, undefined, { signal: transport_signal }); }
      catch (error) { if (!transport_signal.aborted) throw error; }
      if (transport_signal.aborted) break;
      const current = await retry_database_while_busy(() => db.execute("get_mainnet_account_binding", access, signal), signal);
      if (current?.binding_ref !== binding_ref) break;
    }
  } finally {
    stop.abort();
    try { await transport; } finally { await tail; }
  }
  if (failure) throw failure.error;
}

export async function run_mainnet_account_stream(db: AccountStreamDatabase, access: MainnetAccess, signal: AbortSignal,
  notify_telegram: boolean, start_stream = start_account_stream) {
  const url = get_stream_url({ kind: "exchange", network: access.network }, "hyperliquid");
  while (!signal.aborted) {
    const current = await retry_database_while_busy(() => db.execute("get_mainnet_account_binding", access, signal), signal);
    if (current) await run_mainnet_subscription(db, access, url, current.binding_ref, signal, notify_telegram, start_stream);
    if (!signal.aborted) await delay(poll_ms, undefined, { signal });
  }
}

export async function start_mainnet_account_streams(path: string, accesses: readonly TestnetReadAccess[],
  execution_accesses: ReadonlySet<string>, notify_telegram: boolean, shutdown: AbortSignal) {
  const mainnet_accesses = accesses.flatMap(access => access.network === "MAINNET" ? [{ ...access, network: access.network }] : []);
  const db = await connect_database<typeof testnet_reconciliation_operations>(new URL("./reconcile-worker.ts", import.meta.url), path,
    { busy_timeout_ms: 1000, max_attempts: 1 });
  const stop = new AbortController();
  const signal = AbortSignal.any([shutdown, stop.signal]);
  const tasks = mainnet_accesses.flatMap(access => [run_mainnet_account_stream(db, access, signal, notify_telegram),
    ...(execution_accesses.has(access.account_ref) ? [] : [run_testnet_reconciliation(db, access, signal, notify_telegram)])]);
  try {
    await Promise.all(tasks.map(task => ignore_shutdown_cancellation(() => task, signal)));
  } finally {
    stop.abort();
    await Promise.allSettled(tasks);
    await db.close();
  }
}
