import { existsSync, writeFileSync } from "node:fs";
import { constants, type DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { connect_database } from "../../src/store/db-client.js";
import { database_operations, define_operation } from "../../src/store/db-operations.js";
import type { DbOptions } from "../../src/store/db.js";

const identity = z.string().min(1);
const gate = z.object({ ready: z.string(), release: z.string() });
let begin_ns = 0n;
let busy_ns = 0n;

export const drop_reply_for_tests = "drop_reply";

export function record_busy_reply_for_tests(): void {
  if (begin_ns !== 0n) busy_ns = process.hrtime.bigint();
}

export function park_for_tests(paths: z.infer<typeof gate>): void {
  const clock = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + 10_000;
  writeFileSync(paths.ready, "ready");
  while (!existsSync(paths.release)) {
    if (performance.now() >= deadline) throw new Error("Fixture gate was not released");
    Atomics.wait(clock, 0, 0, 5);
  }
}

function insert_system_for_tests(db: DatabaseSync, id: string): void {
  db.prepare("INSERT INTO trading_systems VALUES (?, 'Synthetic', 'draft', 0, 0)").run(id);
}

export const fixture_operations = {
  ...database_operations,
  start_busy_probe: define_operation("read", z.undefined(), (db) => {
    begin_ns = 0n;
    busy_ns = 0n;
    db.setAuthorizer((action, detail) => {
      if (begin_ns === 0n && action === constants.SQLITE_TRANSACTION && detail === "BEGIN") begin_ns = process.hrtime.bigint();
      return constants.SQLITE_OK;
    });
    return undefined;
  }),
  read_busy_probe: define_operation("read", z.undefined(), (db) => {
    db.setAuthorizer(null);
    return { begin_ns, busy_ns };
  }),
  ensure_system: define_operation("write", identity, (db, id) => {
    if (db.prepare("SELECT id FROM trading_systems WHERE id = ?").get(id)) return { id, created: false };
    insert_system_for_tests(db, id);
    return { id, created: true };
  }),
  write_without_reply: define_operation("write", identity, (db, id) => {
    insert_system_for_tests(db, id);
    return drop_reply_for_tests;
  }),
  get_system: define_operation("read", identity, (db, id) =>
    db.prepare("SELECT id FROM trading_systems WHERE id = ?").get(id)?.id === id),
  list_systems: define_operation("read", z.undefined(), (db) =>
    db.prepare("SELECT id FROM trading_systems ORDER BY id").all().map((row) => String(row.id))),
  pause_write: define_operation("write", z.object({ id: identity, gate }), (db, args) => {
    insert_system_for_tests(db, args.id);
    park_for_tests(args.gate);
    return args.id;
  }),
  fail_commit: define_operation("write", identity, (db, id) => {
    insert_system_for_tests(db, id);
    db.exec("PRAGMA defer_foreign_keys = ON");
    db.prepare("INSERT INTO conversation_scopes VALUES (?, 'session', 'missing-session', 0)").run(id);
    return id;
  }),
  fail_rollback: define_operation("write", identity, (db, id) => {
    insert_system_for_tests(db, id);
    db.setAuthorizer((action, detail) => action === constants.SQLITE_TRANSACTION && detail === "ROLLBACK"
      ? constants.SQLITE_DENY : constants.SQLITE_OK);
    throw new Error("Synthetic failure after insert");
  }),
  exit_during_write: define_operation("write", z.object({ id: identity, after_commit: z.boolean() }), (db, args) => {
    insert_system_for_tests(db, args.id);
    if (!args.after_commit) process.exit(23);
    return "exit_before_reply";
  }),
  pause_after_commit: define_operation("write", z.object({ id: identity, gate }), (db, args) => {
    insert_system_for_tests(db, args.id);
    return { pause_before_reply: args.gate };
  }),
};

export function open_fixture_database_for_tests(path: string, options: DbOptions = {}) {
  return connect_database<typeof fixture_operations>(new URL("./worker-fixture-entry.ts", import.meta.url), path, options);
}

export const pause_before_reply = z.object({ pause_before_reply: gate });
