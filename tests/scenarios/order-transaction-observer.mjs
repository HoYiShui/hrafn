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
  if (sql.startsWith("SELECT payload_json,principal_json,processing_json FROM inbox_events")) {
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

DatabaseSync.prototype.exec = function (sql) {
  if (sql === "BEGIN IMMEDIATE") transactions.set(this, { started_at: performance.now() });
  const transaction = transactions.get(this);
  const matching_cut = transaction?.request && transaction.request === cut_request;
  if (sql === "COMMIT" && matching_cut && cut === "before_commit") process.kill(process.pid, "SIGKILL");
  const result = exec.call(this, sql);
  if (sql === "COMMIT" && matching_cut && cut === "after_commit") process.kill(process.pid, "SIGKILL");
  if (sql === "COMMIT" && transaction?.request) writeSync(1, `${JSON.stringify({ kind: "order_transaction",
    channel: transaction.channel, request: transaction.request, ms: performance.now() - transaction.started_at })}\n`);
  if (sql === "COMMIT" || sql === "ROLLBACK") transactions.delete(this);
  return result;
};
