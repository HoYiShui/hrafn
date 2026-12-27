import { run_account_workers, run_role } from "./lifecycle.js";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { create_simulator_reader } from "../adapters/exchanges/simulator/client.js";
import { connect_database, type DatabaseClient } from "../store/db-client.js";
import { retry_database_while_busy } from "../store/db.js";
import { reconcile_submission, type reconciliation_operations } from "../trading/reconciliation.js";
import type { RoleConfig } from "./config.js";
import { run_testnet_reconciliation } from "./testnet-reconciliation.js";
import type { testnet_reconciliation_operations } from "../trading/hl-testnet-reconciliation.js";
import { acquire_core_lock } from "./core-lock.js";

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
  const configured_access = config.HRAFN_HL_MAINNET_READ ?? config.HRAFN_HL_TESTNET_READ;
  const accesses = configured_access ? [configured_access].flat() : [];
  const reader = port && token ? create_simulator_reader({ port, token }) : undefined;
  if (!database || (!reader && !accesses.length)) throw new Error("Missing reconciler configuration");
  return run_role(database, async (path, shutdown) => {
    using lock = accesses.length ? acquire_core_lock(path) : undefined;
    const db = await connect_database<typeof reconciliation_operations & typeof testnet_reconciliation_operations>(
      new URL("./reconcile-worker.ts", import.meta.url), path,
      { busy_timeout_ms: 1000, max_attempts: 1 },
    );
    try {
      if (shutdown.signal.aborted) return;
      process.stdout.write(`${JSON.stringify({ kind: "reconciler_ready" })}\n`);
      if (accesses.length) {
        const notify = (config.HRAFN_HL_MAINNET_READ ? config.HRAFN_HL_MAINNET_NOTIFY : config.HRAFN_HL_TESTNET_NOTIFY) === "true";
        await run_account_workers(accesses, shutdown.signal, (access, signal) => run_testnet_reconciliation(db, access, signal, notify));
      } else if (reader) await run_reconciliation(db, reader, shutdown.signal);
    } finally {
      await db.close();
    }
  });
}
