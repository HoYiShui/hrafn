import { setTimeout } from "node:timers/promises";
import { connect_database, type DatabaseClient } from "./db-client.js";
import type { database_operations } from "./db-operations.js";
import { DatabaseError, type DbOptions } from "./db-protocol.js";

export { DatabaseError, type DbFailure, type DbOptions } from "./db-protocol.js";
export type Database = DatabaseClient<typeof database_operations>;

export function open_database(path: string, options: DbOptions = {}): Promise<Database> {
  return connect_database(new URL("./db-worker.ts", import.meta.url), path, options);
}

export async function ignore_shutdown_cancellation<Result>(operation: () => Promise<Result>, signal: AbortSignal): Promise<Result | undefined> {
  try {
    return await operation();
  } catch (error) {
    if (!signal.aborted) throw error;
    const cancelled = error instanceof DatabaseError ? error.failure.kind === "cancelled"
      : Object.is(error, signal.reason) || (error instanceof Error && error.name === "AbortError"
        && "code" in error && error.code === "ABORT_ERR" && Object.is(error.cause, signal.reason));
    if (!cancelled) throw error;
  }
}

export async function retry_database_while_busy<Result>(operation: () => Promise<Result>, signal: AbortSignal): Promise<Result> {
  for (let delay = 50; ; delay = Math.min(delay * 2, 1000)) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof DatabaseError) || error.failure.kind !== "sqlite" || error.failure.primary_code !== 5) throw error;
      await setTimeout(delay, undefined, { signal });
    }
  }
}
