import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const repository = resolve(import.meta.dirname, "../..");
const old_commit = "ad3ba398d0d40083cd60257a5a109bf710482274";
const new_commit = "343347fd1eb9157a729c921f9418c953924754d1";
const receipt = z.object({ kind: z.literal("accepted"), event_ref: z.uuid(), seq: z.int().positive() });
const conversation = z.object({ session_ref: z.uuid() });
const history = conversation.extend({ messages: z.array(z.object({ event_ref: z.uuid(), request_id: z.string(),
  text: z.string(), result: z.object({ state: z.literal("pending") }) })) });
const navigation = z.object({ personal: conversation, personal_archives: z.array(conversation).optional() });

type Input = { key: string; text: string; scope: string; receipt: z.infer<typeof receipt> };
type Process = ReturnType<typeof run_entry_for_tests>;

function extract_version_for_tests(commit: string, destination: string) {
  const archive = spawnSync("git", ["archive", commit, "src", "ops/sqlite-recovery.ts", "package.json", "pnpm-lock.yaml", "tsconfig.json"], {
    cwd: repository, maxBuffer: 16 * 1024 * 1024, timeout: 5000,
  });
  assert.ifError(archive.error);
  assert.equal(archive.status, 0, archive.stderr.toString());
  const unpack = spawnSync("tar", ["-x", "-f", "-", "-C", destination], { input: archive.stdout, encoding: "utf8", timeout: 5000 });
  assert.ifError(unpack.error);
  assert.equal(unpack.status, 0, unpack.stderr);
  assert.deepEqual(readFileSync(join(destination, "pnpm-lock.yaml")), readFileSync(join(repository, "pnpm-lock.yaml")));
  symlinkSync(join(repository, "node_modules"), join(destination, "node_modules"), "dir");
}

function hash_database_for_tests(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("Day recovery preserves confirmed writes and Personal archives on a separate current copy", { timeout: 90_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "hrafn-day-recovery-"));
  const umask = process.umask(0o077);
  const children = new Set<Process>();
  t.after(async () => {
    for (const proc of children) proc.child.kill("SIGKILL");
    await Promise.allSettled([...children].map(proc => proc.finished));
    process.umask(umask);
    rmSync(root, { recursive: true, force: true });
  });
  const old = directory("old-version");
  const current = directory("new-version");
  extract_version_for_tests(old_commit, old);
  extract_version_for_tests(new_commit, current);
  const port = await reserve_port_for_tests();
  const token = randomUUID();
  const env = { TMPDIR: root, TSX_DISABLE_CACHE: "1" };

  function directory(name: string) {
    const path = join(root, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  }
  function database(name: string) {
    return join(directory(name), "db.sqlite");
  }
  function launch(version: string, db: string) {
    const config = join(dirname(db), "config");
    mkdirSync(config, { recursive: true, mode: 0o700 });
    const proc = run_entry_for_tests("src/bootstrap/role-process.ts", ["--roles=core"], {
      ...env, HRAFN_DB_PATH: db, HRAFN_CONFIG_DIR: config, API_HOST: "127.0.0.1", API_PORT: String(port), API_AUTH_TOKEN: token,
    }, "", version);
    children.add(proc);
    void proc.finished.then(() => children.delete(proc), () => children.delete(proc));
    return proc;
  }
  async function start(version: string, db: string) {
    const proc = launch(version, db);
    await wait_for_for_tests(() => proc.stdout.includes('"kind":"core_ready"') || proc.child.exitCode !== null, 10_000);
    assert.match(proc.stdout, /"kind":"core_ready"/, proc.stderr);
    const health = z.object({ core: z.literal("ready"),
      telegram: z.object({ enabled: z.literal(false), connected: z.literal(false) }) });
    await api("/v1/health", health);
    return proc;
  }
  async function stop(proc: Process) {
    assert.ok(proc.child.kill("SIGTERM"));
    const result = await proc.finished;
    assert.equal(result.status, 0, result.stderr);
  }
  async function api<T>(path: string, schema: z.ZodType<T>, options: { body?: object; key?: string; status?: number } = {}) {
    const { body, key, status = 200 } = options;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, ...(key && { "Idempotency-Key": key }),
        ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
    });
    const payload: unknown = await response.json();
    assert.equal(response.status, status, `${path}: ${JSON.stringify(payload)}`);
    return schema.parse(payload);
  }
  async function send(key: string, text: string, scope = "general"): Promise<Input> {
    return { key, text, scope, receipt: await api(`/v1/messages?scope=${scope}`, receipt, { key, body: { text }, status: 201 }) };
  }
  async function verify_receipts(inputs: readonly Input[]) {
    for (const input of inputs) {
      assert.deepEqual(await api(`/v1/receipts/${input.key}?scope=${input.scope}`, receipt), input.receipt);
    }
  }
  const nav = () => api("/v1/sessions?navigation=1", navigation);
  const page = (ref?: string) => api(`/v1/personal/messages?limit=50${ref ? `&conversation=${ref}` : ""}`, history);
  async function verify_history(ref: string, inputs: readonly Input[], explicit = false) {
    assert.deepEqual(await page(explicit ? ref : undefined), { session_ref: ref, messages: inputs.map(input => ({
      text: input.text, request_id: input.key, event_ref: input.receipt.event_ref, result: { state: "pending" },
    })) });
  }
  function recovery(version: string, ...args: string[]) {
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "ops/sqlite-recovery.ts", ...args], {
      cwd: version, env: { ...env, NODE_V8_COVERAGE: undefined }, encoding: "utf8", timeout: 8000,
    });
    assert.ifError(result.error);
    return result;
  }
  function backup(source: string, label: string) {
    const path = database(label);
    const result = recovery(current, "backup", "--db", source, "--output", path);
    assert.equal(result.status, 0, result.stderr);
    z.object({ ok: z.literal(true), pages: z.int().positive() }).parse(JSON.parse(result.stdout));
    return path;
  }
  function manifest(label: string, inputs: readonly Input[]) {
    const path = join(root, `${label}.json`);
    writeFileSync(path, JSON.stringify(inputs.map(input => input.receipt.event_ref)), { flag: "wx", mode: 0o600 });
    return path;
  }
  function restore(version: string, source: string, ids: string, output: string, count: number) {
    const result = recovery(version, "restore", "--backup", source, "--confirmed-ids", ids, "--output", output);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).confirmed_ids_checked, count);
  }
  function reject_restore(version: string, source: string, ids: string, label: string, error: string) {
    const output = database(label);
    const result = recovery(version, "restore", "--backup", source, "--confirmed-ids", ids, "--output", output);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stderr), { ok: false, error });
    assert.equal(existsSync(output), false);
  }
  async function verify_old_rejection(snapshot: string, ids: string, label: string) {
    reject_restore(old, snapshot, ids, `${label}-old-restore`, "unsupported_database");
    const candidate = database(`${label}-old-start`);
    copyFileSync(snapshot, candidate);
    const result = await launch(old, candidate).finished;
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /core: service unavailable/);
    assert.doesNotMatch(result.stdout, /core_ready/);
    assert.equal(hash_database_for_tests(candidate), hash_database_for_tests(snapshot));
  }

  const source = database("day-source");
  const day = await start(old, source);
  const a = (await nav()).personal.session_ref;
  const original = await send("day-input", "before Day upgrade");
  await verify_receipts([original]);
  await verify_history(a, [original]);
  await stop(day);
  const source_hash = hash_database_for_tests(source);
  const day_backup = backup(source, "day-backup");
  const day_hash = hash_database_for_tests(day_backup);
  const day_ids = manifest("day-ids", [original]);

  // First prove the known-compatible historical snapshot on an independent old-schema copy.
  const historical = database("day-restored-with-day");
  restore(old, day_backup, day_ids, historical, 1);
  const day_restored = await start(old, historical);
  await verify_receipts([original]);
  await verify_history(a, [original]);
  await api(`/v1/personal/messages?limit=50&conversation=${a}`, z.unknown(), { status: 400 });
  await stop(day_restored);
  t.diagnostic("Day snapshot: old restore checked 1 ID; old Core returned the original receipt and body (200); explicit archive history query returned 400");

  const upgraded = database("upgraded");
  restore(current, day_backup, day_ids, upgraded, 1);
  const new_core = await start(current, upgraded);
  assert.equal((await nav()).personal.session_ref, a);
  await verify_receipts([original]);
  const followup = await send("upgraded-input", "after upgrade in original General");
  const first_inputs = [original, followup];
  await verify_history(a, first_inputs);
  await verify_receipts(first_inputs);
  const single_backup = backup(upgraded, "single-general-backup");
  const single_hash = hash_database_for_tests(single_backup);
  await stop(new_core);
  const single_ids = manifest("single-general-ids", first_inputs);
  await verify_old_rejection(single_backup, single_ids, "single-general");
  reject_restore(old, day_backup, single_ids, "stale-day-restore", "confirmed_id_missing");
  const single_restored = database("single-general-restored");
  restore(current, single_backup, single_ids, single_restored, 2);
  const resumed_single = await start(current, single_restored);
  await verify_history(a, first_inputs);
  await verify_receipts(first_inputs);
  assert.deepEqual((await nav()).personal_archives, []);
  await stop(resumed_single);
  t.diagnostic("One General: old Core exited 1; old restore refused the new schema; the Day backup lacked the new ID; new restore checked 2 IDs and returned both original receipts and bodies");

  const before_archive = await start(current, upgraded);
  const b = (await api("/v1/personal/main", conversation, { body: { archive: a } })).session_ref;
  assert.notEqual(a, b);
  const replacement = await send("replacement-input", "after archive in replacement General", `personal:${b}`);
  const all_inputs = [...first_inputs, replacement];
  const switched = { personal: { session_ref: b }, personal_archives: [{ session_ref: a }] };
  assert.deepEqual(await nav(), switched);
  await verify_history(a, first_inputs, true);
  await verify_history(b, [replacement]);
  await verify_receipts(all_inputs);
  const switched_backup = backup(upgraded, "switched-backup");
  const switched_hash = hash_database_for_tests(switched_backup);
  await stop(before_archive);
  const upgraded_hash = hash_database_for_tests(upgraded);
  const all_ids = manifest("switched-ids", all_inputs);
  await verify_old_rejection(switched_backup, all_ids, "switched");
  reject_restore(current, single_backup, all_ids, "stale-new-restore", "confirmed_id_missing");

  const restored = database("switched-restored");
  restore(current, switched_backup, all_ids, restored, 3);
  const resumed = await start(current, restored);
  assert.deepEqual(await nav(), switched);
  await verify_history(a, first_inputs, true);
  await verify_history(b, [replacement]);
  await verify_receipts(all_inputs);
  const continued = await send("restored-input", "after recovery on the new copy", `personal:${b}`);
  await verify_history(b, [replacement, continued]);
  await verify_history(a, first_inputs, true);
  await verify_receipts([...all_inputs, continued]);
  await stop(resumed);
  assert.deepEqual([source, day_backup, single_backup, switched_backup, upgraded].map(hash_database_for_tests),
    [source_hash, day_hash, single_hash, switched_hash, upgraded_hash]);
  t.diagnostic("Two Generals: old Core exited 1 and old restore refused the new schema; new restore checked 3 IDs, recovered both histories and all 3 original receipts, then accepted another input on the recovered copy; SHA-256 unchanged for both sources and all 3 backups");
});
