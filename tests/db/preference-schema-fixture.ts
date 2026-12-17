// Reconstruct the language/timezone-only tables. Migration tests verify the
// released catalog independently by its fingerprint before opening the file.
export function build_pre_reminder_schema_for_tests(schema: string): string {
  return schema
    .replace(", ordinary_reminders INTEGER CHECK (ordinary_reminders IN (0,1))", "")
    .replace("    ordinary_reminders INTEGER CHECK (ordinary_reminders IN (0,1)),\n", "")
    .replace("'language','timezone','ordinary_reminders'", "'language','timezone'")
    .replace("WHEN 'timezone' THEN timezone ELSE ordinary_reminders", "ELSE timezone")
    .replace("    CHECK (key<>'ordinary_reminders' OR previous_value IN ('true','false')),\n", "")
    .replace(" AND p.ordinary_reminders IS NEW.ordinary_reminders", "");
}
