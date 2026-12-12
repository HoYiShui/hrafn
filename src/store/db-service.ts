import { DatabaseSync } from "node:sqlite";
import type { MessagePort } from "node:worker_threads";
import { initialize_connection, run_transaction } from "./db-connection.js";
import type { DbOperations } from "./db-operations.js";
import { DatabaseError, describe_failure, type DbReply, type DbRequest, type WorkerOptions } from "./db-protocol.js";

export async function serve_database(
  port: Pick<MessagePort, "on" | "off" | "close">,
  options: WorkerOptions,
  operations: DbOperations,
  reply: (message: DbReply) => void,
): Promise<void> {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(options.path, { timeout: options.busy_timeout_ms });
    await initialize_connection(db, options.busy_timeout_ms);
  } catch (error) {
    reply({ kind: "open_failed", failure: describe_failure(error) });
    port.close();
    return;
  }

  function close_database(): void {
    port.off("message", receive);
    db.close();
  }

  function receive(request: DbRequest): void {
    if (request.kind === "close") {
      close_database();
      reply({ kind: "closed" });
      port.close();
      return;
    }

    const { id, name, args, cancel } = request;
    let value;
    try {
      const operation = Object.hasOwn(operations, name) ? operations[name] : undefined;
      if (!operation) throw new DatabaseError({ kind: "operation", message: "Unknown database operation" });
      value = run_transaction(db, operation.mode, options.max_attempts, cancel, () => operation.run(db, args));
    } catch (error) {
      const failure = describe_failure(error);
      if (failure.kind === "rollback_failed") close_database();
      reply({ kind: "request_failed", id, failure });
      if (failure.kind === "rollback_failed") port.close();
      return;
    }
    reply({ kind: "result", id, value });
  }

  port.on("message", receive);
  reply({ kind: "ready" });
}
