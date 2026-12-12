import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function resolve_core_database(path: string): string {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) {
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("core database path has an unresolved link");
    return join(realpathSync(dirname(path)), basename(path));
  }
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("core requires a regular database file with one link");
  return realpathSync(path);
}

export function acquire_core_lock(path: string): DatabaseSync {
  const lock = new DatabaseSync(`${path}.core-lock`, { timeout: 0 });
  try {
    // SQLite retains this separate file's OS lock after COMMIT in exclusive mode.
    lock.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

function core_instance_path(path: string, instance: string) {
  return `${path}.core-${instance}`;
}

export function start_core_instance(path: string, shutdown: AbortSignal) {
  shutdown.throwIfAborted();
  const instance = randomUUID();
  const file = core_instance_path(path, instance);
  writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  const created = lstatSync(file, { bigint: true });
  let lock: DatabaseSync | undefined;
  function stop() {
    lock?.close();
    const current = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (current?.dev === created.dev && current.ino === created.ino && current.nlink === 1n && current.size === 0n) {
      unlinkSync(file);
    }
  }
  try {
    lock = new DatabaseSync(file, { timeout: 0 });
    // Keep the OS lock without committing a header or leaving a transaction open.
    lock.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE; ROLLBACK;");
    shutdown.addEventListener("abort", stop, { once: true });
    return instance;
  } catch (error) {
    stop();
    throw error;
  }
}

export function is_core_instance_live(path: string, instance: string): boolean {
  const file = core_instance_path(path, instance);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== 0) return false;
  using probe = new DatabaseSync(file, { readOnly: true, timeout: 0 });
  try {
    probe.prepare("PRAGMA schema_version").get();
    return false;
  } catch (error) {
    // Only SQLITE_BUSY on this instance's private file proves the issuer still holds its OS lock.
    return error instanceof Error && "errcode" in error && error.errcode === 5;
  }
}
