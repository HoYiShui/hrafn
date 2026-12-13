import {
  closeSync, constants, fchmodSync, fsyncSync, linkSync, lstatSync, mkdtempDisposableSync, openSync, readFileSync,
  readSync, realpathSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
// @ts-expect-error The standalone recovery command runs through Node's native TypeScript loader.
import { identify_schema } from "../src/store/schema-catalog.ts";

const usage = `Usage:
  backup --db PATH --output PATH
  restore --backup PATH --confirmed-ids PATH --output PATH
  export --db PATH --output PATH
`;
const sqlite_sidecars = ["-journal", "-wal", "-shm"];

type FailureCode =
  | "invalid_arguments" | "unsafe_path" | "destination_exists" | "unsupported_database"
  | "not_standalone" | "integrity_check_failed" | "foreign_key_check_failed"
  | "invalid_confirmed_ids" | "confirmed_id_missing";

export class RecoveryFailure extends Error {
  readonly code: FailureCode;

  constructor(code: FailureCode) {
    super(code);
    this.code = code;
  }
}

export function get_private_path(path: string): string {
  const absolute = resolve(path);
  const parent = realpathSync(dirname(absolute));
  const stat = lstatSync(parent);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    throw new RecoveryFailure("unsafe_path");
  }
  return join(parent, basename(absolute));
}

export function check_private_file(path: string, required: boolean): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && !required) return;
  if (!stat?.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
    throw new RecoveryFailure("unsafe_path");
  }
}

export function check_standalone_database(path: string): void {
  if (sqlite_sidecars.some((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }))) {
    throw new RecoveryFailure("not_standalone");
  }
  // Check the SQLite format bytes before opening a file that might create WAL sidecars.
  const header = Buffer.alloc(20);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
        header.toString("utf8", 0, 16) !== "SQLite format 3\0") {
      throw new RecoveryFailure("integrity_check_failed");
    }
  } finally {
    closeSync(fd);
  }
  if (header[18] !== 1 || header[19] !== 1) throw new RecoveryFailure("not_standalone");
}

export function check_destination(path: string): void {
  if (sqlite_sidecars.some((suffix) => path.endsWith(suffix))) throw new RecoveryFailure("unsafe_path");
  if ([path, ...sqlite_sidecars.map((suffix) => path + suffix)]
    .some((entry) => lstatSync(entry, { throwIfNoEntry: false }))) {
    throw new RecoveryFailure("destination_exists");
  }
}

function check_schema(db: DatabaseSync) {
  const schema = identify_schema(db);
  if (schema.kind === "current" || schema.kind === "upgradeable") return schema;
  throw new RecoveryFailure("unsupported_database");
}

function check_integrity(db: DatabaseSync): void {
  const integrity = db.prepare("PRAGMA main.integrity_check").all();
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
    throw new RecoveryFailure("integrity_check_failed");
  }
  if (db.prepare("PRAGMA main.foreign_key_check").get()) {
    throw new RecoveryFailure("foreign_key_check_failed");
  }
}

function open_database_for_read(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
  try {
    db.exec("PRAGMA trusted_schema = OFF; BEGIN");
    check_schema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function read_confirmed_ids(path: string): string[] {
  const manifest = get_private_path(path);
  check_private_file(manifest, true);
  let ids: unknown;
  try {
    ids = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(manifest)));
  } catch {
    throw new RecoveryFailure("invalid_confirmed_ids");
  }
  if (!Array.isArray(ids) || !ids.every((id): id is string =>
    typeof id === "string" && id.length > 0 && id.isWellFormed() && !id.includes("\0")) ||
    new Set(ids).size !== ids.length) {
    throw new RecoveryFailure("invalid_confirmed_ids");
  }
  return ids;
}

function verify_confirmed_ids(db: DatabaseSync, ids: readonly string[]): void {
  const find_id = db.prepare("SELECT 1 FROM main.inbox_events WHERE id = ?");
  for (const id of ids) {
    if (!find_id.get(id)) throw new RecoveryFailure("confirmed_id_missing");
  }
}

export function publish_private_file(staged: string, destination: string): void {
  const fd = openSync(staged, "r");
  try {
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  check_destination(destination);
  try {
    linkSync(staged, destination);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new RecoveryFailure("destination_exists");
    }
    throw error;
  }
}

type SnapshotSource = { kind: "live" | "standalone"; path: string };

async function stage_snapshot(source: SnapshotSource, staged: string): Promise<number> {
  check_private_file(source.path, true);
  if (source.kind === "standalone") {
    check_standalone_database(source.path);
  } else {
    for (const suffix of sqlite_sidecars) check_private_file(source.path + suffix, false);
  }
  closeSync(openSync(staged, "wx", 0o600));
  using db = open_database_for_read(source.path);
  return await backup(db, staged);
}

type SnapshotSchemaPolicy = "current_only" | "preserve" | "upgrade";

export function open_validated_snapshot(staged: string, policy: SnapshotSchemaPolicy = "current_only"): DatabaseSync {
  // SQLite's read-only connection skips CHECK constraint violations during integrity_check.
  const db = new DatabaseSync(staged);
  try {
    db.exec("PRAGMA trusted_schema = OFF");
    if (db.prepare("PRAGMA main.journal_mode = DELETE").get()?.journal_mode !== "delete") {
      throw new RecoveryFailure("not_standalone");
    }
    const schema = check_schema(db);
    if (schema.kind === "upgradeable" && policy === "current_only") {
      throw new RecoveryFailure("unsupported_database");
    }
    check_integrity(db);
    if (schema.kind === "upgradeable" && policy === "upgrade") {
      db.exec("BEGIN IMMEDIATE");
      db.exec(schema.sql);
      if (identify_schema(db).kind !== "current") throw new RecoveryFailure("unsupported_database");
      check_integrity(db);
      db.exec("COMMIT");
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

type DatabaseCopy =
  | { kind: "backup"; source: string; destination: string }
  | { kind: "restore"; source: string; destination: string; confirmed_ids: readonly string[] };

async function copy_database(copy: DatabaseCopy) {
  const { source, destination } = copy;
  check_destination(destination);
  if (copy.kind === "restore" && dirname(source) === dirname(destination)) throw new RecoveryFailure("unsafe_path");
  using temporary = mkdtempDisposableSync(join(dirname(destination), ".hrafn-recovery-"));
  const staged = join(temporary.path, "snapshot.sqlite");
  const restoring = copy.kind === "restore";
  const pages = await stage_snapshot({ kind: restoring ? "standalone" : "live", path: source }, staged);
  {
    using db = open_validated_snapshot(staged, restoring ? "upgrade" : "preserve");
    if (copy.kind === "restore") verify_confirmed_ids(db, copy.confirmed_ids);
  }
  check_standalone_database(staged);
  publish_private_file(staged, destination);
  return copy.kind === "restore" ? { pages, confirmed_ids_checked: copy.confirmed_ids.length } : { pages };
}

async function export_summary(source: string, destination: string) {
  check_destination(destination);
  using temporary = mkdtempDisposableSync(join(dirname(destination), ".hrafn-recovery-"));
  const snapshot = join(temporary.path, "snapshot.sqlite");
  await stage_snapshot({ kind: "standalone", path: source }, snapshot);
  using db = open_validated_snapshot(snapshot, "preserve");
  const counts = db.prepare(`SELECT
    (SELECT COUNT(*) FROM main.inbox_events) AS inbox_events,
    (SELECT COUNT(*) FROM main.inbox_events WHERE semantic_status = 'pending') AS pending_inputs,
    (SELECT COUNT(*) FROM main.inbox_events WHERE semantic_status = 'needs_clarification') AS inputs_needing_clarification,
    (SELECT COUNT(*) FROM main.jobs WHERE status IN ('queued', 'running')) AS unfinished_jobs,
    (SELECT COUNT(*) FROM main.order_attempts WHERE status = 'response_lost' OR reconciliation_outcome = 'unknown')
      AS unknown_order_attempts,
    (SELECT COUNT(*) FROM main.proposal_items WHERE status IN ('proposed', 'deferred')) AS undecided_proposal_items,
    (SELECT COUNT(*) FROM main.watches WHERE status IN ('pending', 'active', 'interrupted')) AS unfinished_watches,
    (SELECT COUNT(*) FROM main.outbox_messages WHERE status = 'response_lost') AS unknown_outbox_messages`).get();
  const staged = join(temporary.path, "summary.json");
  writeFileSync(staged, JSON.stringify({ format_version: 1, counts }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  publish_private_file(staged, destination);
  return { format_version: 1 };
}

export async function run_recovery(args: string[]) {
  const [command, ...options] = args;
  let values;
  try {
    const parsed = parseArgs({ args: options, tokens: true, options: {
      db: { type: "string" }, backup: { type: "string" }, output: { type: "string" }, "confirmed-ids": { type: "string" },
    } });
    if (parsed.tokens.length !== Object.keys(parsed.values).length) throw new RecoveryFailure("invalid_arguments");
    values = parsed.values;
  } catch {
    throw new RecoveryFailure("invalid_arguments");
  }
  if (values.output) {
    if (command === "restore" && values.backup && values["confirmed-ids"] && values.db === undefined) {
      return copy_database({
        kind: command, source: get_private_path(values.backup), destination: get_private_path(values.output),
        confirmed_ids: read_confirmed_ids(values["confirmed-ids"]),
      });
    }
    if (values.db && values.backup === undefined && values["confirmed-ids"] === undefined) {
      if (command === "backup") {
        return copy_database({ kind: command, source: get_private_path(values.db), destination: get_private_path(values.output) });
      }
      if (command === "export") return export_summary(get_private_path(values.db), get_private_path(values.output));
    }
  }
  throw new RecoveryFailure("invalid_arguments");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(usage);
  } else {
    try {
      process.stdout.write(JSON.stringify({ ok: true, ...await run_recovery(args) }) + "\n");
    } catch (error) {
      const code = error instanceof RecoveryFailure ? error.code : "local_operation_failed";
      process.stderr.write(JSON.stringify({ ok: false, error: code }) + "\n");
      process.exitCode = code === "invalid_arguments" ? 2 : 1;
    }
  }
}
