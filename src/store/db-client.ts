import { addAbortListener } from "node:events";
import { Worker } from "node:worker_threads";
import type { z } from "zod";
import type { DbOperations } from "./db-operations.js";
import { cancelled, DatabaseError, type DbOptions, type DbReply, type DbRequest, type DbValue, type WorkerOptions } from "./db-protocol.js";

type OperationName<Operations> = Extract<keyof Operations, string>;

export interface DatabaseClient<Operations extends DbOperations> {
  execute<Name extends OperationName<Operations>>(
    name: Name,
    args: z.input<Operations[NoInfer<Name>]["input"]>,
    signal?: AbortSignal,
  ): Promise<ReturnType<Operations[Name]["run"]>>;
  close(): Promise<void>;
}

type State = { kind: "opening" } | { kind: "ready" } | { kind: "closed" }
  | { kind: "closing"; done: Promise<void> }
  | { kind: "failed"; error: DatabaseError };

type Pending = { resolve: (value: DbValue) => void; reject: (error: DatabaseError) => void };

export async function connect_database<Operations extends DbOperations>(
  entry: URL,
  path: string,
  { busy_timeout_ms = 5000, max_attempts = 3 }: DbOptions,
): Promise<DatabaseClient<Operations>> {
  if (!path || path === ":memory:" || !Number.isInteger(busy_timeout_ms) || busy_timeout_ms < 0
      || busy_timeout_ms > 2_147_483_647 || !Number.isSafeInteger(max_attempts) || max_attempts < 1) {
    throw new DatabaseError({ kind: "configuration", message: "Expected a SQLite file, a valid busy timeout, and a positive attempt limit" });
  }

  const options: WorkerOptions = { path, busy_timeout_ms, max_attempts };
  const worker = new Worker(entry, { workerData: options, execArgv: ["--import", "tsx"] });
  const opened = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  const pending = new Map<number, Pending>();
  let state: State = { kind: "opening" };
  let next_id = 0;

  function reject_unacknowledged(before = Infinity, cause?: unknown): void {
    let error: DatabaseError | undefined;
    for (const [id, request] of pending) {
      if (id >= before) break;
      error ??= new DatabaseError({ kind: "outcome_unknown", message: "Database Worker did not acknowledge the operation" }, { cause });
      pending.delete(id);
      request.reject(error);
    }
  }

  function fail(error: DatabaseError): void {
    if (state.kind === "failed" || state.kind === "closed") return;
    if (state.kind === "opening") opened.reject(error);
    state = { kind: "failed", error };
    reject_unacknowledged(Infinity, error);
  }

  worker.on("error", (cause) => {
    fail(new DatabaseError({ kind: "worker_exited", message: "Database Worker failed" }, { cause }));
  });
  worker.on("messageerror", (cause: unknown) => {
    if (state.kind === "opening") {
      fail(new DatabaseError({ kind: "worker_exited", message: "Database Worker sent an unreadable opening reply" }, { cause }));
      void worker.terminate();
      return;
    }
    const oldest = pending.keys().next();
    if (!oldest.done) reject_unacknowledged(oldest.value + 1, cause);
  });
  worker.once("exit", (code) => {
    fail(new DatabaseError({ kind: "worker_exited", message: `Database Worker exited with code ${code}` }));
    exited.resolve();
  });
  worker.on("message", (message: DbReply) => {
    switch (message.kind) {
      case "ready":
        state = { kind: "ready" };
        opened.resolve();
        break;
      case "open_failed":
        fail(new DatabaseError(message.failure));
        break;
      case "closed":
        reject_unacknowledged();
        state = { kind: "closed" };
        break;
      case "result":
      case "request_failed": {
        reject_unacknowledged(message.id);
        const request = pending.get(message.id);
        pending.delete(message.id);
        if (message.kind === "result") request?.resolve(message.value);
        else request?.reject(new DatabaseError(message.failure));
        if (message.kind === "request_failed" && message.failure.kind === "rollback_failed") {
          fail(new DatabaseError(message.failure));
        }
        break;
      }
    }
  });

  function execute<Name extends OperationName<Operations>>(
    name: Name,
    args: z.input<Operations[NoInfer<Name>]["input"]>,
    signal?: AbortSignal,
  ): Promise<ReturnType<Operations[Name]["run"]>>;
  async function execute(name: string, args: DbValue, signal?: AbortSignal): Promise<DbValue> {
    if (state.kind !== "ready") {
      throw new DatabaseError({ kind: "closed", message: "Database connection is not open" });
    }
    if (signal?.aborted) throw cancelled();
    const id = ++next_id;
    const result = Promise.withResolvers<DbValue>();
    pending.set(id, result);
    const cancel = signal && new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    using listener = signal && cancel && addAbortListener(signal, () => Atomics.store(cancel, 0, 1));
    try {
      worker.postMessage({ kind: "execute", id, name, args, cancel } satisfies DbRequest);
      return await result.promise;
    } finally {
      pending.delete(id);
    }
  }

  function close(): Promise<void> {
    if (state.kind === "closing") return state.done;
    if (state.kind !== "ready") return exited.promise;
    const done = exited.promise.then(() => {
      if (state.kind === "failed") throw state.error;
    });
    state = { kind: "closing", done };
    worker.postMessage({ kind: "close" } satisfies DbRequest);
    return done;
  }

  try {
    await opened.promise;
  } catch (error) {
    await exited.promise;
    throw error;
  }
  return { execute, close };
}
