import { connect_database, type DatabaseClient } from "./db-client.js";
import type { database_operations } from "./db-operations.js";
import type { DbOptions } from "./db-protocol.js";

export { DatabaseError, type DbFailure, type DbOptions } from "./db-protocol.js";
export type Database = DatabaseClient<typeof database_operations>;

export function open_database(path: string, options: DbOptions = {}): Promise<Database> {
  return connect_database(new URL("./db-worker.ts", import.meta.url), path, options);
}
