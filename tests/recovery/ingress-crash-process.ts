import assert from "node:assert/strict";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { DbReply, DbRequest, WorkerOptions } from "../../src/store/db-protocol.js";
import { event, general } from "./ingress-fixtures.js";

type Cut = "before_commit" | "after_commit";
type CrashWorkerOptions = { database: WorkerOptions; cut: Cut };

function park_at_cut_for_tests(port: NonNullable<typeof parentPort>, cut: Cut): never {
  port.postMessage(cut);
  const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  Atomics.wait(signal, 0, 0, 15_000);
  throw new Error("Supervisor did not kill the parked ingress process");
}

if (isMainThread && process.send) {
  const [path, cut] = process.argv.slice(2);
  assert.ok(path && (cut === "before_commit" || cut === "after_commit"));
  const worker = new Worker(new URL(import.meta.url), {
    execArgv: ["--import", "tsx"],
    workerData: { database: { path, busy_timeout_ms: 5000, max_attempts: 3 }, cut } satisfies CrashWorkerOptions,
  });
  worker.on("message", (message: DbReply | Cut) => {
    if (message === cut) {
      process.send?.(message);
    } else if (typeof message !== "string" && message.kind === "ready") {
      worker.postMessage({
        kind: "execute", id: 1, name: "record_inbound_event", cancel: undefined,
        args: { authorization: general, event, received_at: 100 },
      } satisfies DbRequest);
    } else {
      throw new Error(`Unexpected Worker reply: ${JSON.stringify(message)}`);
    }
  });
} else if (parentPort) {
  const port = parentPort;
  const { database, cut }: CrashWorkerOptions = workerData;
  const [{ database_operations }, { serve_database }] = await Promise.all([
    import("../../src/store/db-operations.js"), import("../../src/store/db-service.js"),
  ]);
  const operation = database_operations.record_inbound_event;
  await serve_database(port, database, {
    ...database_operations,
    record_inbound_event: {
      ...operation,
      run(db, args) {
        const value = operation.run(db, args);
        if (cut === "before_commit" && value.kind === "accepted") {
          assert.ok(db.isTransaction);
          park_at_cut_for_tests(port, cut);
        }
        return value;
      },
    },
  }, (message) => {
    if (cut === "after_commit" && message.kind === "result") park_at_cut_for_tests(port, cut);
    port.postMessage(message);
  });
}
