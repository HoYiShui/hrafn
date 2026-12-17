import { existsSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { start_agent } from "../../src/bootstrap/agent.js";
import { parse_role_config_for_startup } from "../../src/bootstrap/config.js";
import { is_database_busy } from "../../src/store/db-protocol.js";

const [target, pause_at, resume_path] = process.argv.slice(2);
if (!target || !/^http:\/\/127\.0\.0\.1:\d+\/[a-z-]+\/v1\/messages$/.test(target) || !resume_path) {
  throw new Error("Expected a synthetic loopback Messages target");
}

function pause_dispatch_for_tests() {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + 8000;
  writeSync(1, "paused\n");
  while (!existsSync(resume_path!)) {
    if (performance.now() >= deadline) throw new Error("Dispatch gate expired");
    Atomics.wait(wait, 0, 0, 10);
  }
}

const exec = DatabaseSync.prototype.exec;
let attempted = false;
let busy = false;
DatabaseSync.prototype.exec = function (sql) {
  if (sql !== "BEGIN IMMEDIATE" || this.location() !== process.env.HRAFN_DB_PATH) return exec.call(this, sql);
  if (!attempted && pause_at === "begin") pause_dispatch_for_tests();
  attempted = true;
  try {
    return exec.call(this, sql);
  } catch (error) {
    if (!busy && is_database_busy(error)) {
      busy = true;
      writeSync(1, "busy\n");
    }
    throw error;
  }
};

const native_fetch = globalThis.fetch;
let handed_off = false;
globalThis.fetch = (url, options) => {
  if (new URL(String(url)).hostname !== "127.0.0.1") throw new Error("Expected loopback traffic");
  if (String(url) === target) {
    if (!handed_off && pause_at === "fetch") pause_dispatch_for_tests();
    handed_off = true;
    writeSync(1, "native_fetch\n");
  }
  return native_fetch(url, options);
};

const parsed = parse_role_config_for_startup("agent", process.env);
if (parsed.kind === "error" || parsed.value.kind !== "agent") throw new Error("Invalid synthetic Agent configuration");
await start_agent(parsed.value);
