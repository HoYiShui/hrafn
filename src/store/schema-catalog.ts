import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const schema_version = 1;
const catalog_query = "SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name";
// SHA-256 of the ordered catalog produced by ce3f05d:src/store/schema.sql.
const pre_market_v1_catalog = "99f39a165e53d5a3211e12e51834d2e28917e3c148e1978e4c86e83a27d023a8";
const general_trigger = "tools_general_capabilities";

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
  const without_preferences = expected.filter(({ tbl_name }) => tbl_name !== "preferences" && tbl_name !== "preference_requests");
  const preferences_sql = expected.filter(row => !without_preferences.includes(row))
    .flatMap(({ sql }) => typeof sql === "string" ? [sql] : []).join(";\n");
  if (preferences_sql && catalog === JSON.stringify(without_preferences)) {
    return { kind: "upgradeable", sql: preferences_sql } as const;
  }
  const without_sampling = without_preferences.filter(({ tbl_name }) => tbl_name !== "market_watch_state");
  const sampling_sql = without_preferences.filter(({ tbl_name }) => tbl_name === "market_watch_state")
    .flatMap(({ sql }) => typeof sql === "string" ? [sql] : []).join(";\n");
  if (sampling_sql) {
    const preceding_catalog = JSON.stringify(without_sampling);
    const upgrade_sql = [sampling_sql, preferences_sql].filter(Boolean).join(";\n");
    if (catalog === preceding_catalog) return { kind: "upgradeable", sql: upgrade_sql } as const;
    if (createHash("sha256").update(catalog).digest("hex") === pre_market_v1_catalog) {
      const trigger = without_sampling.find(({ type, name }) => type === "trigger" && name === general_trigger);
      if (typeof trigger?.sql === "string") {
        const upgraded = objects.map(row => row.type === "trigger" && row.name === general_trigger ? trigger : row);
        if (JSON.stringify(upgraded) === preceding_catalog) {
          return { kind: "upgradeable", sql: `DROP TRIGGER ${general_trigger};\n${trigger.sql};\n${upgrade_sql}` } as const;
        }
      }
    }
  }
  return { kind: "unrecognized", version } as const;
}
