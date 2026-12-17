import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { build_role_env, parse_role_config } from "../../src/bootstrap/config.js";
import { parse_bootstrap_options, type Role } from "../../src/bootstrap/options.js";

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

const runtime_env = { HRAFN_DB_PATH: "/synthetic/isolated.sqlite", TOOL_RUNTIME_PORT: "8766", TOOL_RUNTIME_TOKEN: "synthetic-tool-token" };
const agent_env = {
  ...runtime_env,
  ANTHROPIC_API_KEY: "synthetic-llm-key",
  ANTHROPIC_BASE_URL: "https://llm.example.invalid/v1",
  LLM_MODEL: "synthetic-model",
};
const shared_exchange_env = {
  HYPERLIQUID_NETWORK: "TESTNET",
  HYPERLIQUID_ACCOUNT_ADDRESS: "synthetic-account",
};
const core_env = {
  ...shared_exchange_env,
  ...runtime_env,
  API_HOST: "127.0.0.1",
  API_PORT: "8765",
  API_AUTH_TOKEN: "synthetic-api-token",
  DISPLAY_TZ: "UTC",
  TELEGRAM_BOT_TOKEN: ["42", "synthetic-bot"].join(":"),
  TELEGRAM_ALLOWED_USER_IDS: "9007199254740993, 42",
  TELEGRAM_ALLOWED_CHAT_IDS: "-9007199254740993, 42",
  TELEGRAM_PINNED_STATUS: "FALSE",
  HYPERLIQUID_AGENT_PRIVATE_KEY: "synthetic-signing-key",
  BACKPACK_API_KEY: "synthetic-core-key",
  BACKPACK_API_SECRET: "synthetic-core-secret",
};
const simulator_send_env = {
  HRAFN_SIM_SEND_PORT: "8767", HRAFN_SIM_SEND_TOKEN: randomUUID(),
  HRAFN_SIM_FAULT: "partial_fill", HRAFN_SIM_FILL_QUANTITIES: "1,2",
};
const simulator_read_env = { HRAFN_SIM_READ_PORT: "8767", HRAFN_SIM_READ_TOKEN: randomUUID() };
const reconciler_env = {
  ...shared_exchange_env,
  HRAFN_DB_PATH: runtime_env.HRAFN_DB_PATH,
  ...simulator_read_env,
  RECONCILER_BACKPACK_API_KEY: "synthetic-query-key",
  RECONCILER_BACKPACK_API_SECRET: "synthetic-query-secret",
};
const env_by_role = { core: {
  ...runtime_env, ...simulator_send_env, API_HOST: core_env.API_HOST, API_PORT: core_env.API_PORT, API_AUTH_TOKEN: core_env.API_AUTH_TOKEN,
  DISPLAY_TZ: core_env.DISPLAY_TZ, TELEGRAM_BOT_TOKEN: core_env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_ALLOWED_USER_IDS: core_env.TELEGRAM_ALLOWED_USER_IDS, TELEGRAM_ALLOWED_CHAT_IDS: core_env.TELEGRAM_ALLOWED_CHAT_IDS,
  TELEGRAM_PINNED_STATUS: core_env.TELEGRAM_PINNED_STATUS,
}, agent: agent_env, reconciler: reconciler_env };
const full_env = { ...core_env, ...agent_env, ...reconciler_env, ...simulator_send_env };

const deny_startup_io = `import sqlite from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';
import { Socket, Server } from 'node:net';
function deny() {
  process.stderr.write('unexpected startup I/O\\n');
  throw new Error('unexpected startup I/O');
}
sqlite.DatabaseSync = Socket.prototype.connect = Server.prototype.listen = globalThis.fetch = deny;
syncBuiltinESMExports();`;

test("bootstrap parser accepts all 15 ordered nonempty role selections", () => {
  for (const selection of selections) {
    assert.deepEqual(parse_bootstrap_options([`--roles=${selection}`]), {
      kind: "ok", value: { kind: "roles", roles: selection.split(",") },
    });
  }
});

test("bootstrap parser accepts standalone help", () => {
  assert.deepEqual(parse_bootstrap_options(["--help"]), { kind: "ok", value: { kind: "help" } });
});

test("bootstrap parser rejects empty, unknown, duplicate and unrelated arguments", () => {
  for (const args of invalid_args) {
    assert.equal(parse_bootstrap_options(args).kind, "error", JSON.stringify(args));
  }
  assert.deepEqual(parse_bootstrap_options(["--roles=agent,agent"]), {
    kind: "error", error: { path: ["roles"], reason: "duplicate roles" },
  });
});

function create_bootstrap_directory_for_tests(t: TestContext): string {
  const directory = mkdtempSync(fileURLToPath(new URL("./.bootstrap-", import.meta.url)));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function run_bootstrap_for_tests(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, entry = "main.ts") {
  return spawnSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", "--import", import.meta.resolve("tsx"),
    "--import", `data:text/javascript,${encodeURIComponent(deny_startup_io)}`,
    fileURLToPath(new URL(`../../src/bootstrap/${entry}`, import.meta.url)), ...args,
  ], { cwd, env, encoding: "utf8", timeout: 5000 });
}

test("CLI help succeeds and describes core startup without creating files", (t) => {
  const directory = create_bootstrap_directory_for_tests(t);
  const result = run_bootstrap_for_tests(["--help"], directory);
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage:/);
  assert.match(result.stdout, /Starts core/);
  assert.equal(result.stderr, "");
  assert.deepEqual(readdirSync(directory), []);
});

test("CLI rejects every selection missing reconciler read authorization before starting any role", (t) => {
  const directory = create_bootstrap_directory_for_tests(t);
  const env = { ...full_env, HRAFN_DB_PATH: join(directory, "not-created.sqlite"),
    HRAFN_SIM_READ_PORT: "", HRAFN_SIM_READ_TOKEN: "" };
  for (const selection of selections.filter(selection => selection.includes("reconciler"))) {
    const result = run_bootstrap_for_tests([`--roles=${selection}`], directory, env);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "reconciler: HRAFN_SIM_READ_PORT: missing configuration\n");
    assert.deepEqual(readdirSync(directory), []);
  }
});

test("both reconciler startup entry points reject incomplete database and read configuration", (t) => {
  const directory = create_bootstrap_directory_for_tests(t);
  const env = { ...full_env, HRAFN_DB_PATH: join(directory, "not-created.sqlite") };
  for (const entry of ["main.ts", "role-process.ts"]) {
    for (const field of ["HRAFN_DB_PATH", "HRAFN_SIM_READ_PORT", "HRAFN_SIM_READ_TOKEN"]) {
      const result = run_bootstrap_for_tests(["--roles=reconciler"], directory, { ...env, [field]: "" }, entry);
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, `reconciler: ${field}: missing configuration\n`);
      assert.deepEqual(readdirSync(directory), []);
    }
  }
});

test("CLI rejects invalid arguments without entering role startup", (t) => {
  const directory = create_bootstrap_directory_for_tests(t);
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

test("core parses opt-in API and Telegram settings with exact Telegram IDs", () => {
  const result = parse_role_config("core", full_env);
  assert.equal(result.kind, "ok");
  assert.equal(result.value.kind, "core");
  assert.deepEqual(result.value.api, {
    kind: "enabled", host: "127.0.0.1", port: 8765, auth_token: core_env.API_AUTH_TOKEN,
  });
  assert.deepEqual(result.value.TELEGRAM_ALLOWED_USER_IDS, ["9007199254740993", "42"]);
  assert.deepEqual(result.value.TELEGRAM_ALLOWED_CHAT_IDS, ["-9007199254740993", "42"]);
  assert.equal(result.value.TELEGRAM_PINNED_STATUS, false);
  assert.equal(result.value.DISPLAY_TZ, "UTC");
});

test("core can run without optional integrations and only enables authenticated API config", () => {
  const disabled = parse_role_config("core", { API_AUTH_TOKEN: "" });
  assert.deepEqual(disabled, { kind: "ok", value: {
    kind: "core", api: { kind: "disabled" }, DISPLAY_TZ: "Asia/Shanghai",
    TELEGRAM_PINNED_STATUS: true, HYPERLIQUID_NETWORK: "TESTNET",
  } });
  const enabled = parse_role_config("core", { API_AUTH_TOKEN: core_env.API_AUTH_TOKEN });
  assert.equal(enabled.kind, "ok");
  assert.equal(enabled.value.kind, "core");
  assert.deepEqual(enabled.value.api, {
    kind: "enabled", host: "127.0.0.1", port: 8000, auth_token: core_env.API_AUTH_TOKEN,
  });
});

test("the preferences credential is core-only and distinct from other loopback credentials", () => {
  const preferences = randomUUID();
  const source = { ...full_env, CONFIG_AUTH_TOKEN: preferences };
  const { API_AUTH_TOKEN, TOOL_RUNTIME_TOKEN } = source;
  assert.equal(build_role_env("core", source).CONFIG_AUTH_TOKEN, preferences);
  for (const role of ["agent", "reconciler"] as const) {
    assert.equal(Object.hasOwn(build_role_env(role, source), "CONFIG_AUTH_TOKEN"), false);
    assert.deepEqual(parse_role_config(role, source), parse_role_config(role, full_env));
  }
  for (const reused of [API_AUTH_TOKEN, TOOL_RUNTIME_TOKEN]) {
    assert.ok(reused);
    assert.deepEqual(parse_role_config("core", { ...source, CONFIG_AUTH_TOKEN: reused }), {
      kind: "error", error: { path: ["CONFIG_AUTH_TOKEN"], reason: "invalid configuration" },
    });
  }
  assert.deepEqual(parse_role_config("core", { ...source, API_AUTH_TOKEN: undefined, API_PORT: source.TOOL_RUNTIME_PORT }), {
    kind: "error", error: { path: ["TOOL_RUNTIME_PORT"], reason: "invalid configuration" },
  });
});

test("simulator config enables paired capabilities only in their assigned roles", () => {
  const send = { HRAFN_SIM_SEND_PORT: "8767", HRAFN_SIM_SEND_TOKEN: randomUUID() };
  const read = { HRAFN_SIM_READ_PORT: "8767", HRAFN_SIM_READ_TOKEN: randomUUID() };
  const env = { ...agent_env, ...send, ...read };
  for (const [role, allowed] of [["core", send], ["reconciler", read], ["agent", {}]] as const) {
    const role_env = build_role_env(role, env);
    assert.deepEqual(Object.fromEntries(Object.entries(role_env).filter(([key]) => key.startsWith("HRAFN_SIM_"))), allowed);
  }
  const core = parse_role_config("core", env);
  assert.equal(core.kind, "ok");
  assert.equal(core.value.kind, "core");
  assert.equal(core.value.HRAFN_SIM_SEND_PORT, 8767);
  assert.equal(core.value.HRAFN_SIM_FAULT, "normal");
  const reconciler = parse_role_config("reconciler", env);
  assert.equal(reconciler.kind, "ok");
  assert.equal(reconciler.value.kind, "reconciler");
  assert.equal(reconciler.value.HRAFN_SIM_READ_PORT, 8767);
  assert.equal(reconciler.value.HRAFN_DB_PATH, env.HRAFN_DB_PATH);
  const agent = parse_role_config("agent", env);
  assert.deepEqual(agent, parse_role_config("agent", agent_env));

  const partial = parse_role_config("core", {
    ...env, HRAFN_SIM_FAULT: "partial_fill", HRAFN_SIM_FILL_QUANTITIES: "0.00000000000000000001,1.25",
  });
  assert.equal(partial.kind, "ok");
  assert.equal(partial.value.kind, "core");
  assert.equal(partial.value.HRAFN_SIM_FILL_QUANTITIES, "0.00000000000000000001,1.25");
  const cases: readonly [Role, NodeJS.ProcessEnv, string, string][] = [
    ["core", { ...send, HRAFN_SIM_SEND_PORT: "" }, "HRAFN_SIM_SEND_PORT", "missing"],
    ["core", { ...send, HRAFN_SIM_SEND_TOKEN: "" }, "HRAFN_SIM_SEND_TOKEN", "missing"],
    ["reconciler", { ...read, HRAFN_SIM_READ_PORT: "" }, "HRAFN_SIM_READ_PORT", "missing"],
    ["reconciler", { ...read, HRAFN_SIM_READ_TOKEN: "" }, "HRAFN_SIM_READ_TOKEN", "missing"],
    ["reconciler", { ...read, HRAFN_SIM_READ_PORT: "65536" }, "HRAFN_SIM_READ_PORT", "invalid"],
    ["core", { ...send, HRAFN_SIM_SEND_TOKEN: "malformed" }, "HRAFN_SIM_SEND_TOKEN", "invalid"],
    ["core", { HRAFN_SIM_FAULT: "drop_reply" }, "HRAFN_SIM_SEND_PORT", "missing"],
    ["core", { ...send, HRAFN_SIM_FAULT: "fail_protection" }, "HRAFN_SIM_FILL_QUANTITIES", "missing"],
    ["core", { ...send, HRAFN_SIM_FAULT: "partial_fill", HRAFN_SIM_FILL_QUANTITIES: "1,0" },
      "HRAFN_SIM_FILL_QUANTITIES", "invalid"],
  ];
  for (const [role, value, field, reason] of cases) {
    assert.deepEqual(parse_role_config(role, value), {
      kind: "error", error: { path: [field], reason: `${reason} configuration` },
    });
  }
});

test("only agent receives the explicitly configured Anthropic max_tokens", () => {
  const source = { ...agent_env, ANTHROPIC_MAX_TOKENS: "7351" };
  assert.equal(build_role_env("agent", source).ANTHROPIC_MAX_TOKENS, "7351");
  for (const role of ["core", "reconciler"] as const) {
    assert.equal(Object.hasOwn(build_role_env(role, source), "ANTHROPIC_MAX_TOKENS"), false);
  }
  const config = parse_role_config("agent", source);
  assert.equal(config.kind, "ok");
  assert.equal(config.value.kind, "agent");
  assert.equal(config.value.ANTHROPIC_MAX_TOKENS, 7351);
  for (const invalid of ["0", "-1", "1.5", "1e4", "9007199254740992"]) {
    assert.deepEqual(parse_role_config("agent", { ...source, ANTHROPIC_MAX_TOKENS: invalid }), {
      kind: "error", error: { path: ["ANTHROPIC_MAX_TOKENS"], reason: "invalid configuration" },
    });
  }
});

test("role config rejects missing partners and malformed settings with field-only diagnostics", () => {
  const cases: readonly [Role, NodeJS.ProcessEnv, string, string][] = [
    ["agent", { ANTHROPIC_API_KEY: "" }, "ANTHROPIC_API_KEY", "missing"],
    ["agent", { ANTHROPIC_API_KEY: agent_env.ANTHROPIC_API_KEY }, "LLM_MODEL", "missing"],
    ["agent", { ...agent_env, ANTHROPIC_BASE_URL: "file:///synthetic-secret" }, "ANTHROPIC_BASE_URL", "invalid"],
    ["core", { ...full_env, TOOL_RUNTIME_TOKEN: core_env.API_AUTH_TOKEN }, "TOOL_RUNTIME_TOKEN", "invalid"],
    ["core", { ...full_env, TOOL_RUNTIME_PORT: core_env.API_PORT }, "TOOL_RUNTIME_TOKEN", "invalid"],
    ["core", { TOOL_RUNTIME_PORT: "9000" }, "TOOL_RUNTIME_TOKEN", "missing"],
    ["agent", { ...agent_env, ANTHROPIC_BASE_URL: "http://example.invalid" }, "ANTHROPIC_BASE_URL", "invalid"],
    ["agent", { ...agent_env, LLM_TIMEOUT_MS: "0" }, "LLM_TIMEOUT_MS", "invalid"],
    ["core", { API_PORT: "65536" }, "API_PORT", "invalid"],
    ["core", { API_PORT: "1e3" }, "API_PORT", "invalid"],
    ["core", { API_AUTH_TOKEN: " " }, "API_AUTH_TOKEN", "invalid"],
    ["core", { DISPLAY_TZ: "synthetic-invalid-zone" }, "DISPLAY_TZ", "invalid"],
    ["core", { TELEGRAM_BOT_TOKEN: core_env.TELEGRAM_BOT_TOKEN }, "TELEGRAM_ALLOWED_USER_IDS", "missing"],
    ["core", { ...core_env, TELEGRAM_ALLOWED_CHAT_IDS: "-1,,2" }, "TELEGRAM_ALLOWED_CHAT_IDS", "invalid"],
    ["core", { ...core_env, TELEGRAM_ALLOWED_USER_IDS: "-1" }, "TELEGRAM_ALLOWED_USER_IDS", "invalid"],
    ["core", { TELEGRAM_PINNED_STATUS: "synthetic-invalid" }, "TELEGRAM_PINNED_STATUS", "invalid"],
    ["core", { HYPERLIQUID_NETWORK: "synthetic-invalid" }, "HYPERLIQUID_NETWORK", "invalid"],
    ["core", { HYPERLIQUID_AGENT_PRIVATE_KEY: core_env.HYPERLIQUID_AGENT_PRIVATE_KEY }, "HYPERLIQUID_ACCOUNT_ADDRESS", "missing"],
    ["core", { BACKPACK_API_SECRET: core_env.BACKPACK_API_SECRET }, "BACKPACK_API_KEY", "missing"],
    ["reconciler", { ...core_env, RECONCILER_BACKPACK_API_KEY: reconciler_env.RECONCILER_BACKPACK_API_KEY },
      "RECONCILER_BACKPACK_API_SECRET", "missing"],
  ];
  for (const [role, env, field, reason] of cases) {
    assert.deepEqual(parse_role_config(role, env), {
      kind: "error", error: { path: [field], reason: `${reason} configuration` },
    });
  }
  assert.deepEqual(parse_role_config("agent", { ANTHROPIC_API_KEY: agent_env.ANTHROPIC_API_KEY, LLM_MODEL: agent_env.LLM_MODEL }), {
    kind: "ok", value: { kind: "agent", ANTHROPIC_API_KEY: agent_env.ANTHROPIC_API_KEY, LLM_MODEL: agent_env.LLM_MODEL },
  });
  assert.deepEqual(parse_role_config("reconciler", core_env), {
    kind: "ok", value: { kind: "reconciler", HRAFN_DB_PATH: runtime_env.HRAFN_DB_PATH, ...shared_exchange_env },
  });
});

test("reconciler ignores Telegram configuration unless Testnet notifications are enabled", () => {
  const unrelated = { ...core_env, TELEGRAM_ALLOWED_USER_IDS: "invalid", TELEGRAM_API_BASE_URL: "invalid" };
  for (const flag of [undefined, "false"]) {
    const source = { ...unrelated, HRAFN_HL_TESTNET_NOTIFY: flag };
    const child = build_role_env("reconciler", source);
    assert.ok(!Object.keys(child).some(key => key.startsWith("TELEGRAM_")));
    assert.deepEqual(parse_role_config("reconciler", source), { kind: "ok", value: { kind: "reconciler", ...child } });
  }
  assert.equal(parse_role_config("reconciler", { ...unrelated, HRAFN_HL_TESTNET_NOTIFY: "true" }).kind, "error");
});

test("independent role processes receive only the allowlisted environment", () => {
  const source = {
    ...full_env, NODE_OPTIONS: "--synthetic-denied-option", UNRELATED_SECRET: "synthetic-unrelated",
    __CF_USER_TEXT_ENCODING: "synthetic-parent-value",
  };
  const config_url = JSON.stringify(new URL("../../src/bootstrap/config.ts", import.meta.url).href);
  const roles: readonly Role[] = ["core", "agent", "reconciler"];
  for (const role of roles) {
    const env = build_role_env(role, source);
    assert.deepEqual(env, env_by_role[role]);
    const child = spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), "--input-type=module", "--eval",
      `import { readFileSync } from "node:fs";
       import { isDeepStrictEqual } from "node:util";
       import { parse_role_config } from ${config_url};
       const [, role] = process.argv;
       const env = { ...process.env };
       if (process.platform === "darwin" && env.__CF_USER_TEXT_ENCODING !== "synthetic-parent-value") {
         delete env.__CF_USER_TEXT_ENCODING;
       }
       const expected_env = JSON.parse(readFileSync(0, "utf8"));
       const config = parse_role_config(role, env);
       const env_matches = isDeepStrictEqual(env, expected_env);
       const config_matches = config.kind === "ok" && (role === "core"
         ? config.value.kind === role : isDeepStrictEqual(config.value, { kind: role, ...expected_env,
           ...(role === "agent" && { TOOL_RUNTIME_PORT: Number(expected_env.TOOL_RUNTIME_PORT) }),
           ...(role === "reconciler" && { HRAFN_SIM_READ_PORT: Number(expected_env.HRAFN_SIM_READ_PORT) }) }));
       process.stdout.write(JSON.stringify({ env_matches, config_matches }));`, role,
    ], {
      env: { ...env, NODE_V8_COVERAGE: undefined },
      input: JSON.stringify(env_by_role[role]),
      encoding: "utf8",
      timeout: 5000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, JSON.stringify({ env_matches: true, config_matches: true }), role);
  }
});

const probe_roles: readonly Role[] = ["agent", "reconciler"];
const launcher_env = {
  ...full_env,
  UNRELATED_SECRET: "synthetic-unrelated",
  __CF_USER_TEXT_ENCODING: "synthetic-parent-value",
};

function create_assembled_project_for_tests(
  t: TestContext, roles: readonly Role[] = probe_roles, loader_env: NodeJS.ProcessEnv = {},
): string {
  const project = create_bootstrap_directory_for_tests(t);
  const bootstrap = join(project, "src/bootstrap");
  for (const adapter of ["exchanges/simulator/protocol", "http/protocol", "telegram/protocol", "llm/model-credentials"]) {
    const file = `src/adapters/${adapter}.ts`;
    cpSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)), join(project, file));
  }
  for (const contract of ["ingress-authority", "hl-testnet", "strict-json"]) {
    cpSync(fileURLToPath(new URL(`../../src/contracts/${contract}.ts`, import.meta.url)),
      join(project, `src/contracts/${contract}.ts`));
  }
  copyFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), join(project, "package.json"));
  symlinkSync(fileURLToPath(new URL("../../node_modules", import.meta.url)), join(project, "node_modules"), "dir");
  cpSync(fileURLToPath(new URL("../../src/bootstrap", import.meta.url)), bootstrap, { recursive: true });
  writeFileSync(join(bootstrap, "assembled.ts"), `export const assembled_roles = new Set(${JSON.stringify(roles)});`);
  for (const role of roles) {
    writeFileSync(join(bootstrap, `${role}.ts`), `
      import { isDeepStrictEqual } from "node:util";
      export function start_${role}() {
        const env = { ...process.env };
        if (process.platform === "darwin" && env.__CF_USER_TEXT_ENCODING !== "synthetic-parent-value") {
          delete env.__CF_USER_TEXT_ENCODING;
        }
        const expected = ${JSON.stringify({ ...env_by_role[role], ...loader_env })};
        const argv = [...process.execArgv, ...process.argv];
        const config_values = ${JSON.stringify(Object.values(launcher_env))};
        process.stdout.write("role " + JSON.stringify({
          role: ${JSON.stringify(role)}, parent: process.ppid,
          allowed_env: isDeepStrictEqual(env, expected),
          clean_argv: !config_values.some(value => argv.some(arg => arg.includes(value))),
        }) + "\\n");
      }
    `);
  }
  return project;
}

function run_assembled_project_for_tests(project: string, command: string, args: string[], env: NodeJS.ProcessEnv = launcher_env) {
  const probe = `
    import { resolve } from "node:path";
    const entry = process.argv[1] && resolve(process.argv[1]);
    if (entry === ${JSON.stringify(join(project, "src/bootstrap/main.ts"))}) {
      const keys = ${JSON.stringify(Object.keys(env))};
      process.stdout.write("dispatcher " + JSON.stringify({
        pid: process.pid,
        source_env: keys.every(key => Object.hasOwn(process.env, key)),
      }) + "\\n");
    }
    if (entry === ${JSON.stringify(join(project, "src/bootstrap/role-process.ts"))}) {
      throw new Error("role inherited the dispatcher preload");
    }
  `;
  return spawnSync(command, args, {
    cwd: project,
    env: { PATH: process.env.PATH, ...env, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(probe)}` },
    encoding: "utf8",
    timeout: 10000,
  });
}

for (const role of probe_roles) {
  test(`pnpm start:${role} gives the downstream role only its own environment`, (t) => {
    const project = create_assembled_project_for_tests(t);
    const result = run_assembled_project_for_tests(project, "pnpm", [`start:${role}`]);
    assert.ifError(result.error);
    const dispatcher = /^dispatcher {"pid":(\d+),"source_env":true}$/m.exec(result.stdout);
    assert.ok(dispatcher, "the trusted dispatcher should see the full synthetic environment");
    const expected = { role, parent: Number(dispatcher[1]), allowed_env: true, clean_argv: true };
    assert.ok(result.stdout.split("\n").includes(`role ${JSON.stringify(expected)}`),
      `expected an isolated ${role} child of the dispatcher\n${result.stdout}${result.stderr}`);
    assert.equal(result.status, 0, result.stderr);
  });
}

test("the dispatcher forwards temp and cache settings and omits ambient coverage for every role", (t) => {
  const roles: readonly Role[] = ["core", "agent", "reconciler"];
  const loader_env = { TMPDIR: create_bootstrap_directory_for_tests(t), TSX_DISABLE_CACHE: "1" };
  const project = create_assembled_project_for_tests(t, roles, loader_env);
  const coverage_dir = join(project, "coverage");
  const result = run_assembled_project_for_tests(project, process.execPath, [
    "--import", "tsx", "src/bootstrap/main.ts", `--roles=${roles.join(",")}`,
  ], { ...launcher_env, ...loader_env, NODE_V8_COVERAGE: coverage_dir });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const dispatcher = /^dispatcher {"pid":(\d+),"source_env":true}$/m.exec(result.stdout);
  assert.ok(dispatcher, "the dispatcher should see the full environment, including coverage");

  const covered_scripts = readdirSync(coverage_dir).flatMap((file) => {
    const report: { result: { url: string }[] } = JSON.parse(readFileSync(join(coverage_dir, file), "utf8"));
    return report.result.map(({ url }) => url);
  });
  assert.ok(covered_scripts.some((url) => url.endsWith("/src/bootstrap/main.ts")),
    "the dispatcher should write a coverage report");
  const role_reports = covered_scripts.filter((url) => url.endsWith("/src/bootstrap/role-process.ts"));
  assert.equal(role_reports.length, 0, "role processes should write no coverage reports");

  for (const role of roles) {
    const expected = { role, parent: Number(dispatcher[1]), allowed_env: true, clean_argv: true };
    assert.ok(result.stdout.split("\n").includes(`role ${JSON.stringify(expected)}`),
      `expected an isolated ${role} child of the dispatcher\n${result.stdout}${result.stderr}`);
  }
});

test("pnpm dev rejects the whole selection before spawning roles if a later role fails preflight", (t) => {
  const project = create_assembled_project_for_tests(t);
  const cases: readonly [string, NodeJS.ProcessEnv, string][] = [
    ["agent,core", launcher_env, "bootstrap not implemented: agent,core"],
    ["agent,reconciler", { ...launcher_env, RECONCILER_BACKPACK_API_SECRET: "" },
      "reconciler: RECONCILER_BACKPACK_API_SECRET: missing configuration"],
  ];
  for (const [selection, env, error] of cases) {
    const result = run_assembled_project_for_tests(project, "pnpm", ["dev", `--roles=${selection}`], env);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.split("\n").includes(error), result.stderr);
    assert.doesNotMatch(result.stdout, /^role /m);
  }
});

test("CLI redacts invalid arguments and rejects missing config before opening SQLite or the network", (t) => {
  const directory = create_bootstrap_directory_for_tests(t);
  const cases: readonly [string, NodeJS.ProcessEnv, string][] = [
    ["--roles=core", {}, "core: HRAFN_DB_PATH: missing configuration"],
    ["--roles=agent,synthetic-private-argument", full_env, "roles: expected a list of known roles"],
    ["--roles=agent,core", { API_AUTH_TOKEN: core_env.API_AUTH_TOKEN }, "agent: ANTHROPIC_API_KEY: missing configuration"],
    ["--roles=core,agent", { ...agent_env, TELEGRAM_BOT_TOKEN: core_env.TELEGRAM_BOT_TOKEN },
      "core: TELEGRAM_ALLOWED_USER_IDS: missing configuration"],
    ["--roles=core,agent", { ...core_env, ANTHROPIC_BASE_URL: "file:///synthetic-private-url" },
      "agent: ANTHROPIC_API_KEY: missing configuration"],
    ["--roles=agent", { ...agent_env, ANTHROPIC_BASE_URL: "file:///synthetic-private-url" },
      "agent: ANTHROPIC_BASE_URL: invalid configuration"],
    ["--roles=reconciler", { ...core_env, RECONCILER_BACKPACK_API_SECRET: reconciler_env.RECONCILER_BACKPACK_API_SECRET },
      "reconciler: RECONCILER_BACKPACK_API_KEY: missing configuration"],
  ];
  for (const [arg, env, error] of cases) {
    const child = run_bootstrap_for_tests([arg], directory, env);
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.equal(child.stdout, "");
    assert.equal(child.stderr, `${error}\n`);
    assert.deepEqual(readdirSync(directory), []);
  }
});
