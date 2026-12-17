export type DbValue = undefined | null | boolean | string | number | bigint | Uint8Array
  | readonly DbValue[] | { readonly [key: string]: DbValue };

export type DbFailure =
  | { kind: "sqlite"; message: string; primary_code: number; extended_code: number }
  | { kind: "configuration" | "schema" | "operation" | "cancelled" | "rollback_failed"
      | "closed" | "worker_exited" | "outcome_unknown"; message: string };

export class DatabaseError extends Error {
  constructor(readonly failure: DbFailure, options?: ErrorOptions) {
    super(failure.message, options);
    this.name = "DatabaseError";
  }
}

export type DbOptions = { busy_timeout_ms?: number; max_attempts?: number };

export type WorkerOptions = {
  path: string;
  busy_timeout_ms: number;
  max_attempts: number;
};

export type DbRequest =
  | { kind: "execute"; id: number; name: string; args: DbValue; cancel: Int32Array | undefined }
  | { kind: "close" };

export type DbReply =
  | { kind: "ready" }
  | { kind: "open_failed"; failure: DbFailure }
  | { kind: "result"; id: number; value: DbValue }
  | { kind: "request_failed"; id: number; failure: DbFailure }
  | { kind: "closed" };

export function describe_failure(error: unknown): DbFailure {
  if (error instanceof DatabaseError) return error.failure;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR"
      && "errcode" in error && typeof error.errcode === "number") {
    return { kind: "sqlite", message, primary_code: error.errcode & 0xff, extended_code: error.errcode };
  }
  return { kind: "operation", message };
}

export function is_database_busy(error: unknown): boolean {
  const failure = describe_failure(error);
  return failure.kind === "sqlite" && failure.primary_code === 5; // SQLITE_BUSY
}

export function cancelled(): DatabaseError {
  return new DatabaseError({ kind: "cancelled", message: "Database operation cancelled before commit" });
}
