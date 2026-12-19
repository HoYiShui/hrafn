import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { run_drill } from "../../ops/drill.js";
import { run_entry_for_tests } from "../scenarios/core-fixture.js";

const drill = "ops/drill.ts";
const recovery = "ops/sqlite-recovery.ts";
const subprocess_env = { TMPDIR: process.env.TMPDIR, TSX_DISABLE_CACHE: "1" };
const report = z.object({ ok: z.literal(true), backup_bytes: z.int().positive(), backup_sha256: z.hash("sha256"),
  confirmed_inputs: z.literal(9), replayed_inputs: z.literal(9),
  startup_to_query_ms: z.int().positive(), startup_to_drain_ms: z.int().positive() });

function restore_for_tests(backup: string, ids: string, output: string) {
  return run_entry_for_tests(recovery, ["restore", "--backup", backup, "--confirmed-ids", ids, "--output", output], subprocess_env).finished;
}

test("the drill publishes a restorable synthetic backup and rejects damaged or incomplete copies", { timeout: 45_000 }, async t => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "hrafn-drill-test-"));
  const output = join(temp.path, "bundle");
  const inherited = {
    HRAFN_DB_PATH: join(temp.path, "ignored.sqlite"),
    ANTHROPIC_API_KEY: randomUUID(), API_AUTH_TOKEN: randomUUID(), TOOL_RUNTIME_TOKEN: randomUUID(),
    HRAFN_SIM_SEND_TOKEN: randomUUID(), HRAFN_TELEGRAM_CREDENTIAL_REF: randomUUID(),
  };
  const generated = await run_entry_for_tests(drill, ["--output", output], { ...subprocess_env, ...inherited, HRAFN_SIM_SEND_PORT: "1" }).finished;
  assert.equal(generated.status, 0, generated.stderr);
  const measured = report.parse(JSON.parse(generated.stdout));
  assert.ok(measured.startup_to_query_ms <= measured.startup_to_drain_ms);
  t.diagnostic(JSON.stringify(measured));
  assert.deepEqual(readdirSync(temp.path), ["bundle"]);
  assert.deepEqual(readdirSync(output).sort(), ["backup.sqlite", "confirmed-ids.json"]);
  assert.equal(statSync(output).mode & 0o777, 0o700);
  const backup = join(output, "backup.sqlite");
  const manifest = join(output, "confirmed-ids.json");
  for (const path of [backup, manifest]) assert.equal(statSync(path).mode & 0o777, 0o600);
  const bytes = readFileSync(backup);
  assert.equal(bytes.length, measured.backup_bytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), measured.backup_sha256);
  const manifest_text = readFileSync(manifest, "utf8");
  for (const marker of Object.values(inherited)) {
    assert.ok(!bytes.includes(marker));
    assert.ok(!manifest_text.includes(marker));
    assert.ok(!(generated.stdout + generated.stderr).includes(marker));
  }
  const ids = z.array(z.uuid()).length(9).parse(JSON.parse(manifest_text));
  assert.equal(new Set(ids).size, 9);

  const restore_dir = join(temp.path, "restore");
  mkdirSync(restore_dir, { mode: 0o700 });
  const restored = join(restore_dir, "checked.sqlite");
  const restored_result = await restore_for_tests(backup, manifest, restored);
  assert.equal(restored_result.status, 0, restored_result.stderr);
  assert.equal(z.object({ confirmed_ids_checked: z.literal(9) }).parse(JSON.parse(restored_result.stdout)).confirmed_ids_checked, ids.length);
  using db = new DatabaseSync(restored, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT id FROM inbox_events ORDER BY seq").all().map(row => row.id), ids);
  assert.deepEqual(db.prepare("SELECT semantic_status FROM inbox_events ORDER BY seq").all().map(row => row.semantic_status),
    ["processed", ...Array.from({ length: 8 }, () => "pending")]);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  const corrupt = join(output, "corrupt.sqlite");
  writeFileSync(corrupt, bytes.subarray(0, 4096), { mode: 0o600, flag: "wx" });
  const refused = join(restore_dir, "refused.sqlite");
  const damaged = await restore_for_tests(corrupt, manifest, refused);
  assert.equal(damaged.status, 1, damaged.stderr);
  assert.equal(existsSync(refused), false);
  const mismatched = join(output, "mismatched.json");
  writeFileSync(mismatched, JSON.stringify([...ids.slice(0, -1), randomUUID()]), { mode: 0o600, flag: "wx" });
  const missing = await restore_for_tests(backup, mismatched, refused);
  assert.equal(missing.status, 1);
  assert.deepEqual(JSON.parse(missing.stderr), { ok: false, error: "confirmed_id_missing" });
  assert.equal(existsSync(refused), false);
});

test("the drill accepts only a new private output directory", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "hrafn-drill-args-"));
  const output = join(temp.path, "bundle");
  const result = await run_entry_for_tests(drill, ["--output", output, "--sql", "SELECT 1"], subprocess_env).finished;
  assert.equal(result.status, 2);
  assert.deepEqual(JSON.parse(result.stderr), { ok: false, error: "invalid_arguments" });
  await assert.rejects(run_drill(["--output", "--backup"]));
  assert.deepEqual(readdirSync(temp.path), []);
  mkdirSync(output, { mode: 0o700 });
  await assert.rejects(run_drill(["--output", output]), /destination already exists/);
  chmodSync(output, 0o755);
  await assert.rejects(run_drill(["--output", join(output, "child")]), /unsafe_path/);
  assert.deepEqual(readdirSync(output), []);
});
