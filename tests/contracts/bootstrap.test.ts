import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ZodError } from "zod";
import { parse_bootstrap_options } from "../../src/bootstrap/options.js";

const selections = [
  "core", "agent", "reconciler",
  "core,agent", "agent,core", "core,reconciler", "reconciler,core",
  "agent,reconciler", "reconciler,agent",
  "core,agent,reconciler", "core,reconciler,agent", "agent,core,reconciler",
  "agent,reconciler,core", "reconciler,core,agent", "reconciler,agent,core",
];
const invalid_args = [
  [], ["--roles="], ["--roles=unknown"], ["--roles=core,unknown"],
  ["--roles=core,core"], ["--roles=core,agent,core"],
  ["--roles=,core"], ["--roles=core,"], ["--roles=core,,agent"],
  ["--roles= core"], ["--roles=Core"], ["--roles=core, agent"],
  ["--roles", "core"], ["--roles=core", "--roles=agent"],
  ["--help", "--roles=core"], ["--help", "--unknown"],
  ["--unknown"], ["--roles=core", "extra"],
];

test("bootstrap parser accepts all 15 ordered nonempty role selections", () => {
  for (const selection of selections) {
    assert.deepEqual(parse_bootstrap_options([`--roles=${selection}`]), {
      kind: "roles", roles: selection.split(","),
    });
  }
});

test("bootstrap parser accepts standalone help", () => {
  assert.deepEqual(parse_bootstrap_options(["--help"]), { kind: "help" });
});

test("bootstrap parser rejects empty, unknown, duplicate and unrelated arguments", () => {
  for (const args of invalid_args) {
    assert.throws(() => parse_bootstrap_options(args), ZodError, JSON.stringify(args));
  }
});

function run_bootstrap_for_tests(args: string[], cwd: string) {
  return spawnSync(process.execPath, [
    "--import", import.meta.resolve("tsx"),
    fileURLToPath(new URL("../../src/bootstrap/main.ts", import.meta.url)), ...args,
  ], { cwd, encoding: "utf8", timeout: 5000 });
}

test("CLI help succeeds and describes the skeleton without creating files", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hrafn-bootstrap-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = run_bootstrap_for_tests(["--help"], directory);
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage:/);
  assert.match(result.stdout, /skeleton: services are not implemented/);
  assert.equal(result.stderr, "");
  assert.deepEqual(readdirSync(directory), []);
});

test("CLI rejects every valid selection before starting any role or creating a database", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hrafn-bootstrap-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const selection of selections) {
    const result = run_bootstrap_for_tests([`--roles=${selection}`], directory);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `bootstrap not implemented: ${selection}\n`);
    assert.deepEqual(readdirSync(directory), []);
  }
});

test("CLI rejects invalid arguments without entering role startup", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hrafn-bootstrap-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const args of invalid_args) {
    const result = run_bootstrap_for_tests(args, directory);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /bootstrap not implemented/);
    assert.notEqual(result.stderr, "");
    assert.deepEqual(readdirSync(directory), []);
  }
});
