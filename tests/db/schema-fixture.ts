import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { read_schema_sql } from "../../src/store/schema-catalog.js";

const schema = read_schema_sql();

export function open_schema_database_for_tests(t: TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(schema);
  return db;
}
