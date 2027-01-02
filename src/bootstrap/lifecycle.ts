import { resolve_core_database } from "./core-lock.js";

const stop_events = ["SIGINT", "SIGTERM", "disconnect"] as const;

export async function run_role(database: string, run: (path: string, shutdown: AbortController) => Promise<void>, disconnect_reason?: Error) {
  const shutdown = new AbortController();
  let externally_stopped = false;
  const stop = (reason?: Error) => { externally_stopped = true; shutdown.abort(reason); };
  const handlers = { SIGINT: () => stop(), SIGTERM: () => stop(), disconnect: () => stop(disconnect_reason) };
  for (const event of stop_events) process.on(event, handlers[event]);
  try {
    if (process.send && !process.connected) return;
    process.umask(0o077);
    await run(resolve_core_database(database), shutdown);
  } catch (error) {
    if (!externally_stopped) throw error;
  } finally {
    for (const event of stop_events) process.off(event, handlers[event]);
  }
}

export async function run_account_workers<T>(accounts: readonly T[], shutdown: AbortSignal,
  run: (account: T, signal: AbortSignal) => Promise<void>) {
  const stop = new AbortController();
  const signal = AbortSignal.any([shutdown, stop.signal]);
  const workers = accounts.map(account => run(account, signal));
  try {
    await Promise.all(workers);
  } finally {
    stop.abort();
    await Promise.allSettled(workers);
  }
}
