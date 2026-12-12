import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { create_simulator_reader, SimulatorHttpError } from "../adapters/exchanges/simulator/client.js";
import type { History } from "../adapters/exchanges/simulator/protocol.js";
import { connect_database, type DatabaseClient } from "../store/db-client.js";
import { retry_database_while_busy } from "../store/db.js";
import type { reconciliation_operations } from "../trading/reconciliation.js";
import type { RoleConfig } from "./config.js";
import { resolve_core_database } from "./core-lock.js";

type ReconcileDatabase = DatabaseClient<typeof reconciliation_operations>;
type SimulatorReader = ReturnType<typeof create_simulator_reader>;

async function run_reconciliation(db: ReconcileDatabase, reader: SimulatorReader, signal: AbortSignal): Promise<void> {
  const owner = randomUUID();
  while (!signal.aborted) {
    const claim = await retry_database_while_busy(
      () => db.execute("claim_reconciliation", { owner, now: Date.now() }, signal), signal,
    );
    if (claim === null) {
      await setTimeout(100, undefined, { signal });
      continue;
    }

    const { attempt_ref, account_id, client_order_id, generation } = claim;
    let history: History;
    let query_error: unknown;
    try {
      if (account_id !== "demo-open" && account_id !== "demo-empty") throw new Error("Unsupported simulator account");
      history = await reader.get_history({ account_id: `sim-${account_id}`, client_order_id }, signal);
    } catch (error) {
      query_error = error;
      history = { kind: "unknown", observed_at_ms: Date.now() };
    }

    await retry_database_while_busy(() => db.execute("apply_reconciliation", {
      owner, now: Date.now(), attempt_ref, generation, history,
    }), signal);
    if (query_error instanceof SimulatorHttpError && query_error.status === 403) {
      process.stderr.write("reconciler: simulator read authorization denied\n");
      throw query_error;
    }
  }
}

export async function start_reconciler(config: Extract<RoleConfig, { kind: "reconciler" }>): Promise<void> {
  const { HRAFN_DB_PATH: database, HRAFN_SIM_READ_PORT: port, HRAFN_SIM_READ_TOKEN: token } = config;
  if (!database || !port || !token) throw new Error("Missing reconciler configuration");

  const reader = create_simulator_reader({ port, token });
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("disconnect", stop);
  try {
    if (process.send && !process.connected) return;
    process.umask(0o077);
    const db = await connect_database<typeof reconciliation_operations>(
      new URL("./reconcile-worker.ts", import.meta.url), resolve_core_database(database),
      { busy_timeout_ms: 1000, max_attempts: 1 },
    );
    try {
      if (shutdown.signal.aborted) return;
      process.stdout.write(`${JSON.stringify({ kind: "reconciler_ready" })}\n`);
      await run_reconciliation(db, reader, shutdown.signal);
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
