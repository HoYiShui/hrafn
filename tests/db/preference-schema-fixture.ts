export function build_pre_workspace_schema_for_tests(schema: string): string {
  return schema.replace(/-- Client workspace migration[\s\S]+?(?=PRAGMA user_version = 1;)/, "");
}

export function build_pre_steering_schema_for_tests(schema: string): string {
  return build_pre_workspace_schema_for_tests(schema).replace(/\n +-- Begin Session steering[\s\S]*?-- End Session steering/, "");
}

export function build_pre_provider_test_schema_for_tests(schema: string): string {
  return build_pre_steering_schema_for_tests(schema).replace(/CREATE TABLE provider_test_requests[\s\S]+?(?=PRAGMA user_version = 1;)/, "");
}

export function build_pre_exchange_schema_for_tests(schema: string): string {
  return schema.replace(/CREATE TABLE exchange_connections \([\s\S]+?(?=CREATE TABLE telegram_config_changes|-- Model provider resources\.|PRAGMA user_version = 1;)/, "");
}

export function build_pre_telegram_config_schema_for_tests(schema: string): string {
  return schema.replace(/CREATE TABLE telegram_config_changes \([\s\S]+?(?=-- Model provider resources\.|PRAGMA user_version = 1;)/, "");
}

export function build_pre_provider_schema_for_tests(schema: string): string {
  return build_pre_steering_schema_for_tests(schema).replace(/-- Model provider resources\.[\s\S]+?(?=PRAGMA user_version = 1;)/, "");
}

export function build_pre_session_config_schema_for_tests(schema: string): string {
  const pre_provider = build_pre_provider_schema_for_tests(schema);
  return build_pre_exchange_schema_for_tests(build_pre_telegram_config_schema_for_tests(pre_provider))
    .replace(/CREATE TABLE session_model_config_changes \([\s\S]+?(?=CREATE TABLE run_model_bindings)/, "")
    .replace(/, default_connection TEXT CHECK [^\n]+/, ",")
    .replace(/    default_connection TEXT CHECK [^\n]+\n    timeout_ms INTEGER CHECK [^\n]+\n    max_tokens INTEGER CHECK [^\n]+\n/, "")
    .replace(",'default_connection','timeout_ms','max_tokens'", "")
    .replace("previous_value TEXT CHECK (length(previous_value) BETWEEN 1 AND 128)",
      "previous_value TEXT CHECK (length(previous_value) BETWEEN 1 AND 64)")
    .replace(/WHEN 'timezone' THEN timezone\n[^\n]+\n[^\n]+ END IS NOT NULL/, "WHEN 'timezone' THEN timezone ELSE ordinary_reminders END IS NOT NULL")
    .replace("\n      AND p.default_connection IS NEW.default_connection AND p.timeout_ms IS NEW.timeout_ms AND p.max_tokens IS NEW.max_tokens", "");
}

// Reconstruct the language/timezone-only tables. Migration tests verify the
// released catalog independently by its fingerprint before opening the file.
export function build_pre_reminder_schema_for_tests(schema: string): string {
  return build_pre_session_config_schema_for_tests(schema)
    .replace(", ordinary_reminders INTEGER CHECK (ordinary_reminders IN (0,1))", "")
    .replace("    ordinary_reminders INTEGER CHECK (ordinary_reminders IN (0,1)),\n", "")
    .replace("'language','timezone','ordinary_reminders'", "'language','timezone'")
    .replace("WHEN 'timezone' THEN timezone ELSE ordinary_reminders", "ELSE timezone")
    .replace("    CHECK (key<>'ordinary_reminders' OR previous_value IN ('true','false')),\n", "")
    .replace(" AND p.ordinary_reminders IS NEW.ordinary_reminders", "");
}
