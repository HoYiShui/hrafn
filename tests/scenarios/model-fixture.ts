import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { open_private_json } from "../../src/config/private-json.js";
import { read_schema_sql } from "../../src/store/schema-catalog.js";

export function seed_model_for_tests(database: string, env: NodeJS.ProcessEnv) {
  const { TEST_MODEL: model, TEST_MODEL_URL: base_url, TEST_MODEL_KEY: api_key } = env;
  assert.ok(model && base_url && api_key);
  assert.equal(new URL(base_url).hostname, "127.0.0.1");
  const directory = env.HRAFN_CONFIG_DIR ?? `${database}.config`;
  const files = open_private_json(directory, "provider");
  const name = "fixture";
  const previous = files.get(name);
  const credential_ref = previous && typeof previous === "object" && "credential_ref" in previous ? previous.credential_ref : randomUUID();
  const target = { protocol: "messages", base_url: new URL(base_url).href, timeout_ms: Number(env.TEST_MODEL_TIMEOUT ?? 30000), credential_ref };
  const record = { ...target, name, api_key, version: 1, enabled: true, models: [{ model, max_tokens: 1000000 }] };
  if (previous) files.update(name, record);
  else files.create(name, record);
  using db = new DatabaseSync(database, { timeout: 2000 });
  if (!db.prepare("PRAGMA user_version").get()?.user_version) db.exec(read_schema_sql());
  const selection = JSON.stringify({ ...target, model, max_tokens: env.TEST_MODEL_MAX ? Number(env.TEST_MODEL_MAX) : null });
  const prior = db.prepare("SELECT version,selection_json FROM model_config_history ORDER BY version DESC LIMIT 1").get();
  if (prior?.selection_json === selection) return;
  const version = Number(prior?.version ?? 0);
  db.prepare(`INSERT INTO model_config_updates(version,expected_version,request_id,fingerprint,action,selection_json,changed_at,apply_state)
    VALUES(?,?,?,?,?,?,?,'applied')`).run(version + 1, version, randomUUID(), "0".repeat(64), version ? "apply" : "import", selection, Date.now());
}
