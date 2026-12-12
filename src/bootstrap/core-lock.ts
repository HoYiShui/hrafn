import { lstatSync, realpathSync, statSync } from "node:fs";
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
