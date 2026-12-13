import { existsSync, writeSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { isMainThread, parentPort } from "node:worker_threads";

if (isMainThread) {
  const threads = createRequire(import.meta.url)("node:worker_threads");
  const Worker = threads.Worker;
  threads.Worker = class extends Worker {
    constructor(entry, options) {
      const observe = entry instanceof URL && entry.pathname.endsWith("/src/bootstrap/session-worker.ts");
      super(entry, observe ? { ...options, execArgv: ["--import", import.meta.url, ...options.execArgv] } : options);
    }
  };
  syncBuiltinESMExports();
} else {
  const { HRAFN_TEST_EXECUTION_CUT: cut, HRAFN_TEST_EXECUTION_RESUME: resume } = process.env;
  const post_message = parentPort.postMessage;
  let reached = false;
  parentPort.postMessage = function (message, ...args) {
    // The database service sends result messages only after the transaction returns from COMMIT.
    if (!reached && message.kind === "result" && message.value?.kind === cut) {
      reached = true;
      writeSync(1, `${JSON.stringify({ kind: "execution_cut", value: message.value })}\n`);
      const flag = new Int32Array(new SharedArrayBuffer(4));
      const deadline = performance.now() + 60_000;
      while (!existsSync(resume)) {
        if (performance.now() >= deadline) throw new Error(`Execution cut ${cut} was never released`);
        Atomics.wait(flag, 0, 0, 20);
      }
    }
    return post_message.call(this, message, ...args);
  };
}
