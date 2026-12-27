import type { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { open_schema_database_for_tests } from "../db/schema-fixture.js";

export function open_session_store_for_tests(t: TestContext) {
  const db = open_schema_database_for_tests(t);
  const operations = { ...database_operations, ...session_operations };
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  return { db, operations, execute };
}
