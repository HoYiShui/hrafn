import { writeSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";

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
}

const { exec, prepare } = DatabaseSync.prototype;
const transactions = new WeakMap();
const cut = process.env.HRAFN_TEST_ORDER_CUT;
const cut_request = process.env.HRAFN_TEST_ORDER_CUT_REQUEST;

DatabaseSync.prototype.prepare = function (sql) {
  const statement = prepare.call(this, sql);
  if (/^SELECT\s+[^;]+?\s+FROM inbox_events\s+WHERE source=\? AND source_event_id=\?$/u.test(sql)) {
    const get = statement.get;
    const db = this;
    statement.get = function (source, request) {
      const transaction = transactions.get(db);
      if (transaction && (request === cut_request || (typeof request === "string"
        && (request.startsWith("order-race-") || (source.startsWith("telegram:") && /^\d{4,}$/u.test(request)))))) {
        transaction.request = request;
        transaction.channel = source === "http" ? "http" : "telegram";
      }
      return get.call(this, source, request);
    };
  }
  return statement;
};

function interrupt_commit_for_tests() {
  writeSync(1, `order_cut ${cut} ${cut_request}\n`);
  process.kill(process.pid, "SIGKILL");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  throw new Error("Process survived order commit interruption");
}

DatabaseSync.prototype.exec = function (sql) {
  if (sql === "BEGIN IMMEDIATE") transactions.set(this, { started_at: performance.now() });
  const transaction = transactions.get(this);
  const matching_cut = transaction?.request && transaction.request === cut_request;
  if (sql === "COMMIT" && matching_cut && cut === "before_commit") interrupt_commit_for_tests();
  const result = exec.call(this, sql);
  if (sql === "COMMIT" && matching_cut && cut === "after_commit") interrupt_commit_for_tests();
  if (sql === "COMMIT" && transaction?.request) writeSync(1, `${JSON.stringify({ kind: "order_transaction",
    channel: transaction.channel, request: transaction.request, ms: performance.now() - transaction.started_at })}\n`);
  if (sql === "COMMIT" || sql === "ROLLBACK") transactions.delete(this);
  return result;
};
