import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { cancelled, DatabaseError, describe_failure } from "./db-protocol.js";

export type TransactionMode = "read" | "write";

const SCHEMA_VERSION = 1;
const SQLITE_BUSY = 5;
const CATALOG = "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name";

function is_busy(error: unknown): boolean {
  const failure = describe_failure(error);
  return failure.kind === "sqlite" && failure.primary_code === SQLITE_BUSY;
}

function throw_if_cancelled(cancel: Int32Array | undefined): void {
  if (cancel && Atomics.load(cancel, 0) !== 0) throw cancelled();
}

export function run_transaction<Result>(
  db: DatabaseSync,
  mode: TransactionMode,
  max_attempts: number,
  cancel: Int32Array | undefined,
  run: () => Result,
): Result {
  for (let attempt = 1; ; attempt++) {
    throw_if_cancelled(cancel);
    try {
      db.exec(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN");
      throw_if_cancelled(cancel);
      const result = run();
      throw_if_cancelled(cancel);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) rollback(db);
      throw_if_cancelled(cancel);
      if (attempt === max_attempts || !is_busy(error)) throw error;
    }
  }
}

function rollback(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK");
  } catch (cause) {
    throw new DatabaseError({ kind: "rollback_failed", message: "SQLite rollback failed; connection discarded" }, { cause });
  }
}

function initialize_schema(db: DatabaseSync, schema: string): void {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  const application_id = db.prepare("PRAGMA application_id").get()?.application_id;
  if (application_id !== 0 || (version !== 0 && version !== SCHEMA_VERSION)) {
    throw new DatabaseError({ kind: "schema", message: `Unsupported SQLite schema version or application (version ${version})` });
  }

  const catalog = db.prepare(CATALOG).all();
  if (version === 0 && catalog.length === 0) {
    db.exec(schema);
    if (db.prepare("PRAGMA user_version").get()?.user_version === SCHEMA_VERSION) return;
    throw new DatabaseError({ kind: "schema", message: "Initial SQLite schema did not set the expected version" });
  }

  if (version === SCHEMA_VERSION) {
    using reference = new DatabaseSync(":memory:");
    reference.exec(schema);
    const objects = catalog.filter(({ name }) => !String(name).startsWith("sqlite_stat"));
    const expected = reference.prepare(CATALOG).all();
    if (JSON.stringify(objects) === JSON.stringify(expected)) return;
    // The v1 market upgrade changes one trigger. Require the complete previous catalog before replacing it.
    const trigger = expected.find(row => row.type === "trigger" && row.name === "tools_general_capabilities");
    if (typeof trigger?.sql === "string") {
      const previous_sql = trigger.sql.replace(",\n      'get_candles','get_market_snapshot'", "");
      const previous = expected.map(row => row === trigger ? { ...row, sql: previous_sql } : row);
      if (JSON.stringify(objects) === JSON.stringify(previous)) {
        db.exec("DROP TRIGGER tools_general_capabilities");
        db.exec(trigger.sql);
        return;
      }
    }
  }
  throw new DatabaseError({ kind: "schema", message: `Unrecognized SQLite schema (version ${version})` });
}

export function get_database_info(db: DatabaseSync) {
  return {
    node_version: process.versions.node,
    sqlite_version: String(db.prepare("SELECT sqlite_version() AS version").get()?.version),
    schema_version: db.prepare("PRAGMA user_version").get()?.user_version,
    journal_mode: db.prepare("PRAGMA journal_mode").get()?.journal_mode,
    synchronous: db.prepare("PRAGMA synchronous").get()?.synchronous,
    foreign_keys: db.prepare("PRAGMA foreign_keys").get()?.foreign_keys,
    recursive_triggers: db.prepare("PRAGMA recursive_triggers").get()?.recursive_triggers,
    busy_timeout_ms: db.prepare("PRAGMA busy_timeout").get()?.timeout,
  };
}

export async function initialize_connection(db: DatabaseSync, busy_timeout_ms: number, schema_sql?: string): Promise<void> {
  try {
    const script = schema_sql ?? readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
    const schema = extract_schema_body(script);
    db.exec(`PRAGMA busy_timeout = ${busy_timeout_ms};
      PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;`);
    const info = get_database_info(db);
    if (info.synchronous !== 2 || info.foreign_keys !== 1 || info.recursive_triggers !== 1
        || info.busy_timeout_ms !== busy_timeout_ms) {
      throw new DatabaseError({ kind: "configuration", message: "SQLite connection settings did not take effect" });
    }
    run_transaction(db, "write", 1, undefined, () => initialize_schema(db, schema));
    await enable_wal(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

function extract_schema_body(script: string): string {
  const parts = script.split(/^(BEGIN IMMEDIATE;|COMMIT;)\r?$/m);
  const [, begin, body, commit, footer] = parts;
  if (parts.length !== 5 || begin !== "BEGIN IMMEDIATE;" || !body || commit !== "COMMIT;" || footer?.trim()) {
    throw new DatabaseError({ kind: "schema", message: "Expected a single BEGIN IMMEDIATE and final COMMIT in schema.sql" });
  }
  return body;
}

async function enable_wal(db: DatabaseSync): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
        throw new DatabaseError({ kind: "configuration", message: "SQLite WAL mode did not take effect" });
      }
      return;
    } catch (error) {
      if (attempt === 3 || !is_busy(error)) throw error;
      await setTimeout(10 * attempt);
    }
  }
}
