import { parentPort, workerData } from "node:worker_threads";
import type { WorkerOptions } from "../../src/store/db-protocol.js";
import { serve_database } from "../../src/store/db-service.js";
import { drop_reply_for_tests, fixture_operations, park_for_tests, pause_before_reply, record_busy_reply_for_tests } from "./worker-fixture.js";

if (!parentPort) throw new Error("Test Worker requires a parent port");
const port = parentPort;
const options: WorkerOptions = workerData;
await serve_database(port, options, fixture_operations, (message) => {
  if (message.kind === "result") {
    if (message.value === "exit_before_reply") process.exit(24);
    if (message.value === drop_reply_for_tests) return;
    const paused = pause_before_reply.safeParse(message.value);
    if (paused.success) park_for_tests(paused.data.pause_before_reply);
  }
  if (message.kind === "request_failed" && message.failure.kind === "sqlite" && message.failure.primary_code === 5) {
    record_busy_reply_for_tests();
  }
  port.postMessage(message);
});
