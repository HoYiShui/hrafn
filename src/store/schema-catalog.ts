import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

export const schema_version = 1;
const catalog_query = "SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name";
// SHA-256 of the ordered catalog produced by ce3f05d:src/store/schema.sql.
const pre_market_v1_catalog = "99f39a165e53d5a3211e12e51834d2e28917e3c148e1978e4c86e83a27d023a8";
const general_trigger = "tools_general_capabilities";
// Ordered catalog produced by ce376f0, which put candidates in the #66 table.
const combined_model_v1_catalog = "398cb293814f558172740fe34475c01bac0b1e624ce5530937f80cb7d5d7dfe9";
const model_update_objects = ["model_config_updates", "model_config_history", "model_config_changes_insert_compatible"];
// Exact catalogs with the language/timezone preference tables, newest first.
const pre_reminder_catalogs = [
  "158d0c1b302a4dad958c9d1884b7cdc99161ecd4eef2f7e9ecd94e1e32b0e7d8", // a1503e6
  "0dc1be873da8c8fc160205d353cbdfa7b58a7fa38a5f0e9f5a246e8a3c2cb830", // before model updates
  "adbfcf473a3a8f8974cfbd8c4159995df17c2266cdc8c2adae7ab510581779de", // before model config
  "fbc0c0edd91bc50ed86722bec7b2b7a77d01adde404576f415c2e12a8c7f2eab", // before preference history
];
// Catalogs with reminders and the original preference fields, newest first.
const pre_session_config_catalogs = [
  "5b5c065caff7a30f16ec2229d4ff39c54e3dee90e9572bb613b3941c9d5530b5", // fb4fbc9
  "b91aa522e4733cdddbc0c8b85bfa745868880607f54f92402fbd8bd000efe0be",
  "83cd1a9585b9c44c8aaac02d7b0688ffaa03a9586a8d36644c09c2efcad70035",
  "e96af7efbe759f92995fc4ecf3deaf6a629cbc9ff1b93881411a5d8be8c5c471",
];
const add_ordinary_reminders = "ALTER TABLE preferences ADD COLUMN ordinary_reminders INTEGER CHECK (ordinary_reminders IN (0,1))";

type CatalogObject = Record<string, SQLOutputValue>;

function build_additive_schema_sql(objects: CatalogObject[]): string[] {
  return ["table", "index", "trigger"].flatMap(type => objects.flatMap(row =>
    row.type === type && typeof row.sql === "string" ? [row.sql] : []));
}

function get_session_config_schema(expected: CatalogObject[]) {
  return expected.flatMap(row => row.tbl_name === "session_model_config_changes" && typeof row.sql === "string" ? [row.sql] : []);
}

function build_preference_upgrade(expected: CatalogObject[], previous: CatalogObject[], has_reminders: boolean): string[] {
  const add_columns = [
    ...has_reminders ? [] : [add_ordinary_reminders],
    "ALTER TABLE preferences ADD COLUMN default_connection TEXT CHECK (length(default_connection) BETWEEN 1 AND 128)",
    "ALTER TABLE preferences ADD COLUMN timeout_ms INTEGER CHECK (timeout_ms BETWEEN 1 AND 300000)",
    "ALTER TABLE preferences ADD COLUMN max_tokens INTEGER CHECK (max_tokens BETWEEN 1 AND 9007199254740991)",
  ];
  if (!previous.some(row => row.name === "preference_changes")) return add_columns;
  const history = expected.find(row => row.type === "table" && row.name === "preference_changes");
  if (typeof history?.sql !== "string") throw new Error("Missing preference history schema");
  const columns = `scope_key, version, expected_version, request_id, action, key, previous_value, language, timezone, changed_at${has_reminders ? ", ordinary_reminders" : ""}`;
  return [...add_columns,
    ...previous.filter(row => row.tbl_name === "preference_changes" && row.type === "trigger").map(row => `DROP TRIGGER ${row.name}`),
    "ALTER TABLE preference_changes RENAME TO previous_preference_changes",
    history.sql,
    `INSERT INTO preference_changes (${columns}) SELECT ${columns} FROM previous_preference_changes`,
    "DROP TABLE previous_preference_changes",
    ...expected.flatMap(row => row.tbl_name === "preference_changes" && row.type === "trigger" && typeof row.sql === "string" ? [row.sql] : []),
  ];
}

export function read_schema_sql(): string {
  return readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
}

export function identify_schema(db: DatabaseSync, schema_sql = read_schema_sql()): ReturnType<typeof identify_catalog> {
  const workspace = schema_sql.match(/-- Client workspace migration[\s\S]+?(?=PRAGMA user_version = 1;)/)?.[0];
  if (workspace && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workspace_operations'").get()) {
    const previous = identify_schema(db, schema_sql.replace(workspace, ""));
    if (previous.kind !== "current" && previous.kind !== "upgradeable") return previous;
    return { kind: "upgradeable", sql: (previous.kind === "current" ? "" : previous.sql + ";\n") + workspace } as const;
  }
  const steering = schema_sql.match(/\n +-- Begin Session steering[\s\S]*?-- End Session steering/)?.[0];
  const trigger = schema_sql.match(/CREATE TRIGGER models_bind_input_checkpoint [\s\S]*?\nEND;/)?.[0];
  if (steering && trigger && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='models_bind_input_checkpoint' AND sql=?")
    .get(trigger.replace(steering, "").slice(0, -1))) {
    // Validate the entire prior catalog, including any older supported upgrades.
    const previous = identify_schema(db, schema_sql.replace(steering, ""));
    if (previous.kind !== "current" && previous.kind !== "upgradeable") return previous;
    return { kind: "upgradeable", sql: (previous.kind === "current" ? "" : previous.sql + ";\n")
      + `DROP TRIGGER models_bind_input_checkpoint;\n${trigger}` } as const;
  }
  const side_chat = schema_sql.match(/-- Side chat migration[\s\S]+?(?=-- Client workspace migration|PRAGMA user_version = 1;)/)?.[0];
  if (side_chat && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='side_chats'").get()) {
    const previous = identify_schema(db, schema_sql.replace(side_chat, ""));
    if (previous.kind !== "current" && previous.kind !== "upgradeable") return previous;
    return { kind: "upgradeable", sql: (previous.kind === "current" ? "" : previous.sql + ";\n") + side_chat } as const;
  }
  const personal = schema_sql.match(/-- Personal conversation migration[\s\S]+?(?=-- Side chat migration|-- Client workspace migration|PRAGMA user_version = 1;)/)?.[0];
  if (personal && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='personal_main_conversation'").get()) {
    const previous = identify_schema(db, schema_sql.replace(personal, ""));
    if (previous.kind !== "current" && previous.kind !== "upgradeable") return previous;
    return { kind: "upgradeable", sql: (previous.kind === "current" ? "" : previous.sql + ";\n") + personal } as const;
  }
  // Older fingerprint-based upgrades must also install the new Run and driver indexes.
  const research = schema_sql.match(/-- Research runtime migration[\s\S]+?(?=-- Personal conversation migration|-- Client workspace migration|PRAGMA user_version = 1;)/)?.[0];
  if (!research || db.prepare("SELECT 1 FROM pragma_table_info('agent_runs') WHERE name='research'").get()) {
    return identify_catalog(db, schema_sql);
  }
  const previous = identify_catalog(db, schema_sql.replace(research, ""));
  if (previous.kind !== "current" && previous.kind !== "upgradeable") return previous;
  return { kind: "upgradeable", sql: (previous.kind === "current" ? "" : previous.sql + ";\n") + research } as const;
}

function identify_catalog(db: DatabaseSync, schema_sql: string) {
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
  reference.exec(schema_sql);
  const expected = reference.prepare(catalog_query).all();
  const current_catalog = JSON.stringify(expected);
  if (catalog === current_catalog) return { kind: "current" } as const;
  const exchange_objects = expected.filter(row => row.tbl_name === "exchange_connections"
    || row.tbl_name === "exchange_connection_accounts" || row.tbl_name === "exchange_connection_changes");
  const telegram_objects = expected.filter(row => row.tbl_name === "telegram_config_changes");
  const provider_objects = expected.filter(row => row.tbl_name === "model_providers" || row.tbl_name === "model_provider_requests");
  const exchange_and_telegram_objects = [...exchange_objects, ...telegram_objects];
  const skills = expected.filter(row => row.tbl_name === "research_skill_versions");
  const analyses = expected.filter(row => row.tbl_name === "study_analyses");
  const study_objects = expected.filter(row => row.tbl_name === "market_studies" || analyses.includes(row));
  const provider_test_objects = expected.filter(row => row.tbl_name === "provider_test_requests" || study_objects.includes(row));
  const config_objects = [...exchange_and_telegram_objects, ...provider_objects, ...provider_test_objects, ...skills];
  // The integrated base and the separate exchange, Telegram, and provider catalogs differ by these groups.
  const study_page = study_objects.filter(row => row.name === "market_studies_page");
  // A current database can need just the pagination index. Keep existing method versions intact.
  if (study_page.length === 1 && catalog === JSON.stringify(expected.filter(row => !study_page.includes(row)))) {
    return { kind: "upgradeable", sql: build_additive_schema_sql(study_page).join(";\n") } as const;
  }
  for (const group of [[], analyses, study_page, [...study_page, ...analyses],
    study_objects, provider_test_objects, [...provider_objects, ...provider_test_objects],
    [...telegram_objects, ...provider_objects, ...provider_test_objects], [...exchange_objects, ...provider_objects, ...provider_test_objects],
    [...exchange_and_telegram_objects, ...provider_test_objects], config_objects]) {
    const added = group === config_objects ? group : [...group, ...skills];
    if (added.length && catalog === JSON.stringify(expected.filter(row => !added.includes(row)))) {
      return { kind: "upgradeable", sql: build_additive_schema_sql(added).join(";\n") } as const;
    }
  }
  const config_sql = build_additive_schema_sql(config_objects);
  const fingerprint = createHash("sha256").update(catalog).digest("hex");
  if (fingerprint === combined_model_v1_catalog) {
    const model_objects = expected.filter(({ tbl_name }) =>
      tbl_name === "model_config_changes" || model_update_objects.some(name => name === tbl_name));
    return { kind: "upgradeable", sql: [
      ...objects.filter(row => row.tbl_name === "model_config_changes" && row.type === "trigger")
        .map(row => `DROP TRIGGER ${row.name}`),
      "ALTER TABLE model_config_changes RENAME TO previous_model_config_changes",
      ...model_objects.flatMap(({ sql }) => typeof sql === "string" ? [sql] : []),
      `INSERT INTO model_config_updates (version, expected_version, request_id, fingerprint, action, selection_json, changed_at, apply_state)
        SELECT version, expected_version, request_id, fingerprint, action, selection_json, changed_at, apply_state
        FROM previous_model_config_changes ORDER BY version`,
      "DROP TABLE previous_model_config_changes",
      ...build_preference_upgrade(expected, objects, false),
      ...get_session_config_schema(expected),
      ...config_sql,
    ].join(";\n") } as const;
  }
  // Recognize only the exact catalog from each earlier release. An older
  // preference receipt cannot identify its scope or field, so add no rows.
  let preceding = expected.filter(row => !config_objects.includes(row) && row.tbl_name !== "session_model_config_changes");
  const upgrade_sql = [...get_session_config_schema(expected), ...config_sql];
  const additions = [model_update_objects, ["model_config_changes", "run_model_bindings"], ["preference_changes"],
    ["preferences", "preference_requests"], ["market_watch_state"]];
  for (const [index, names] of additions.entries()) {
    const has_reminders = fingerprint === pre_session_config_catalogs[index];
    if (has_reminders || fingerprint === pre_reminder_catalogs[index]) {
      const preference_sql = build_preference_upgrade(expected, objects, has_reminders);
      return { kind: "upgradeable", sql: [...preference_sql, ...upgrade_sql].join(";\n") } as const;
    }
    const added = preceding.filter(({ tbl_name, name }) => names.some(entry => entry === tbl_name || entry === name));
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
