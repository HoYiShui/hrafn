import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const schema_version = 1;
const catalog_query = "SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name";
// SHA-256 of the ordered catalog produced by ce3f05d:src/store/schema.sql.
const pre_market_v1_catalog = "99f39a165e53d5a3211e12e51834d2e28917e3c148e1978e4c86e83a27d023a8";
const general_trigger = "tools_general_capabilities";
// Ordered catalog produced by 9e06b0a before candidate application.
const pre_candidate_v1_catalog = "0dc1be873da8c8fc160205d353cbdfa7b58a7fa38a5f0e9f5a246e8a3c2cb830";

export function read_schema_sql(): string {
  return readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
}

export function identify_schema(db: DatabaseSync, schema_sql?: string) {
  const version = db.prepare("PRAGMA main.user_version").get()?.user_version;
  if (db.prepare("PRAGMA main.application_id").get()?.application_id !== 0 || (version !== 0 && version !== schema_version)) {
    return { kind: "unsupported", version } as const;
  }

  const rows = db.prepare(catalog_query).all();
  if (version === 0 && rows.length === 0) return { kind: "empty" } as const;
  if (version === 0) return { kind: "unrecognized", version } as const;
  const objects = rows.filter(({ type, name, tbl_name, sql }) =>
    !(type === "table" && name === tbl_name && (
      (name === "sqlite_stat1" && sql === "CREATE TABLE sqlite_stat1(tbl,idx,stat)") ||
      (name === "sqlite_stat4" && sql === "CREATE TABLE sqlite_stat4(tbl,idx,neq,nlt,ndlt,sample)")
    )));
  const catalog = JSON.stringify(objects);
  using reference = new DatabaseSync(":memory:");
  reference.exec(schema_sql ?? read_schema_sql());
  const expected = reference.prepare(catalog_query).all();
  const current_catalog = JSON.stringify(expected);
  if (catalog === current_catalog) return { kind: "current" } as const;
  const fingerprint = createHash("sha256").update(catalog).digest("hex");
  if (fingerprint === pre_candidate_v1_catalog) {
    const model_objects = expected.filter(row => row.tbl_name === "model_config_changes");
    const table = model_objects.find(row => row.type === "table")?.sql;
    if (typeof table === "string") return { kind: "upgradeable", sql: [
      "DROP TRIGGER model_config_changes_no_update",
      "DROP TRIGGER model_config_changes_no_delete",
      "ALTER TABLE model_config_changes RENAME TO previous_model_config_changes",
      table,
      `INSERT INTO model_config_changes (version, expected_version, request_id, fingerprint, action, selection_json, changed_at, apply_state)
        SELECT version, expected_version, request_id, fingerprint, action, selection_json, changed_at, 'applied'
        FROM previous_model_config_changes ORDER BY version`,
      "DROP TABLE previous_model_config_changes",
      ...model_objects.filter(row => row.type === "trigger").map(row => String(row.sql)),
    ].join(";\n") } as const;
  }
  // Recognize only the exact catalog from each earlier release. An older
  // preference receipt cannot identify its scope or field, so add no rows.
  let preceding = expected;
  const upgrade_sql: string[] = [];
  for (const tables of [["model_config_changes", "run_model_bindings"], ["preference_changes"],
    ["preferences", "preference_requests"], ["market_watch_state"]]) {
    const added = preceding.filter(({ tbl_name }) => tables.some(table => table === tbl_name));
    if (!added.length) continue;
    preceding = preceding.filter(row => !added.includes(row));
    upgrade_sql.unshift(...added.flatMap(({ sql }) => typeof sql === "string" ? [sql] : []));
    if (catalog === JSON.stringify(preceding)) {
      return { kind: "upgradeable", sql: upgrade_sql.join(";\n") } as const;
    }
  }
  if (upgrade_sql.length && fingerprint === pre_market_v1_catalog) {
    const trigger = preceding.find(({ type, name }) => type === "trigger" && name === general_trigger);
    if (typeof trigger?.sql === "string") {
      const upgraded = objects.map(row => row.type === "trigger" && row.name === general_trigger ? trigger : row);
      if (JSON.stringify(upgraded) === JSON.stringify(preceding)) {
        return { kind: "upgradeable", sql: [`DROP TRIGGER ${general_trigger}`, trigger.sql, ...upgrade_sql].join(";\n") } as const;
      }
    }
  }
  return { kind: "unrecognized", version } as const;
}
