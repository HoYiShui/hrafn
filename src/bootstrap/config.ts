import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  simulator_fault, simulator_fill_quantities, simulator_port, simulator_token,
} from "../adapters/exchanges/simulator/protocol.js";
import { api_port, api_token, loopback } from "../adapters/http/protocol.js";
import { agent_secret_directory, messages_base_url, model_credential_ref } from "../adapters/llm/model-credentials.js";
import { telegram_bot_token, telegram_chat_id, telegram_topic_id, telegram_user_id } from "../adapters/telegram/protocol.js";
import { testnet_grant_config, testnet_read_config } from "../contracts/hl-testnet.js";
import type { ParseError, Result } from "../contracts/protocols.js";
import type { Role } from "./options.js";

const nonblank = z.string().refine((value) => value.trim().length > 0);
const database_path = nonblank.refine(path => isAbsolute(path) && !path.includes("\0")).optional();
const simulator_env_port = z.string().regex(/^\d+$/).transform(Number).pipe(simulator_port);
const simulator_send_fields = {
  HRAFN_SIM_SEND_PORT: simulator_env_port.optional(),
  HRAFN_SIM_SEND_TOKEN: simulator_token.optional(),
  HRAFN_SIM_FAULT: simulator_fault.optional(),
  HRAFN_SIM_FILL_QUANTITIES: z.string().refine(value => simulator_fill_quantities.safeParse(value.split(",")).success).optional(),
};
const testnet_execution_fields = {
  HRAFN_HL_TESTNET_EXECUTE: z.enum(["true", "false"]).optional(),
  HRAFN_HL_TESTNET_NOTIFY: z.enum(["true", "false"]).optional(),
  HRAFN_HL_TESTNET_GRANT: testnet_grant_config.optional(),
  HRAFN_HL_TESTNET_SIGNING_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/u).optional(),
};
const shared_config = {
  HRAFN_DB_PATH: database_path,
  TOOL_RUNTIME_PORT: api_port.optional(),
  TOOL_RUNTIME_TOKEN: api_token.optional(),
};
const agent_config_port = { HRAFN_AGENT_CONFIG_PORT: api_port.optional() };
const telegram_replay_url = z.string().regex(/^http:\/\/127\.0\.0\.1:[0-9]+$/)
  .refine((url) => api_port.safeParse(url.slice(url.lastIndexOf(":") + 1)).success);
const id_list = z.string().transform((value) => value.split(",").map((id) => id.trim()));
const telegram_delivery_fields = {
  TELEGRAM_BOT_TOKEN: telegram_bot_token.optional(),
  TELEGRAM_API_BASE_URL: telegram_replay_url.optional(),
  TELEGRAM_ALLOWED_USER_IDS: id_list.pipe(z.tuple([telegram_user_id], telegram_user_id)).optional(),
  TELEGRAM_ALLOWED_CHAT_IDS: id_list.pipe(z.tuple([telegram_chat_id], telegram_chat_id)).optional(),
};

function is_display_time_zone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const hyperliquid_query_fields = {
  HYPERLIQUID_NETWORK: z.enum(["MAINNET", "TESTNET"]).default("TESTNET"),
  HYPERLIQUID_ACCOUNT_ADDRESS: nonblank.optional(),
};

export type ApiConfig = Readonly<{ kind: "disabled" }>
  | Readonly<{ kind: "enabled"; host: string; port: number; auth_token?: string; config_auth_token?: string }>;

function require_config_group(
  config: Readonly<Record<string, unknown>>,
  fields: readonly string[],
  ctx: z.RefinementCtx,
): void {
  if (fields.every((field) => config[field] === undefined)) return;
  const missing = fields.find((field) => config[field] === undefined);
  if (missing !== undefined) ctx.addIssue({ code: "custom", path: [missing], message: "missing configuration" });
}

const schemas = {
  core: z.object({
    kind: z.literal("core"),
    ...shared_config,
    ...agent_config_port,
    ...simulator_send_fields,
    ...testnet_execution_fields,
    API_HOST: z.literal(loopback).default(loopback),
    API_PORT: api_port.default(8000),
    API_AUTH_TOKEN: api_token.optional(),
    CONFIG_AUTH_TOKEN: api_token.optional(),
    DISPLAY_TZ: z.string().refine(is_display_time_zone).default("Asia/Shanghai"),
    ...telegram_delivery_fields,
    TELEGRAM_HEALTH_CHAT_ID: telegram_chat_id.optional(),
    TELEGRAM_HEALTH_TOPIC_ID: telegram_topic_id.optional(),
    TELEGRAM_PINNED_STATUS: z.stringbool({ truthy: ["true"], falsy: ["false"] }).default(true),
    HRAFN_MARKET: z.enum(["hyperliquid", "hyperliquid-testnet", "backpack"]).optional(),
    HRAFN_HL_READ_REF: z.uuid().optional(),
    HRAFN_BP_READ_REF: z.uuid().optional(),
    BACKPACK_ACCOUNT_ID: nonblank.optional(),
    ...hyperliquid_query_fields,
    HYPERLIQUID_AGENT_PRIVATE_KEY: nonblank.optional(),
    BACKPACK_API_KEY: nonblank.optional(),
    BACKPACK_API_SECRET: nonblank.optional(),
  }).superRefine((config, ctx) => {
    require_config_group(config, ["TOOL_RUNTIME_PORT", "TOOL_RUNTIME_TOKEN"], ctx);
    if (config.HRAFN_AGENT_CONFIG_PORT !== undefined) {
      require_config_group(config, ["HRAFN_AGENT_CONFIG_PORT", "TOOL_RUNTIME_PORT", "TOOL_RUNTIME_TOKEN"], ctx);
      if (config.HRAFN_AGENT_CONFIG_PORT === config.TOOL_RUNTIME_PORT || config.HRAFN_AGENT_CONFIG_PORT === config.API_PORT) {
        ctx.addIssue({ code: "custom", path: ["HRAFN_AGENT_CONFIG_PORT"], message: "separate listener required" });
      }
    }
    require_config_group(config, ["HRAFN_SIM_SEND_PORT", "HRAFN_SIM_SEND_TOKEN"], ctx);
    if (config.HRAFN_HL_TESTNET_EXECUTE === "true") {
      require_config_group(config, ["HRAFN_HL_TESTNET_EXECUTE", "HRAFN_HL_TESTNET_SIGNING_KEY", "HRAFN_HL_TESTNET_GRANT"], ctx);
      if (config.HRAFN_HL_TESTNET_NOTIFY === "true") require_config_group(config, ["HRAFN_HL_TESTNET_NOTIFY",
        "TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_CHAT_IDS"], ctx);
    }
    if (config.HRAFN_HL_TESTNET_EXECUTE === "true" && config.HRAFN_SIM_SEND_PORT) {
      ctx.addIssue({ code: "custom", path: ["HRAFN_HL_TESTNET_GRANT"], message: "Testnet grant and isolated execution required" });
    }
    if (config.HRAFN_SIM_SEND_PORT === undefined &&
        (config.HRAFN_SIM_FAULT !== undefined || config.HRAFN_SIM_FILL_QUANTITIES !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["HRAFN_SIM_SEND_PORT"], message: "missing configuration" });
    }
    const uses_fills = config.HRAFN_SIM_FAULT === "partial_fill" || config.HRAFN_SIM_FAULT === "fail_protection";
    if (uses_fills !== (config.HRAFN_SIM_FILL_QUANTITIES !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["HRAFN_SIM_FILL_QUANTITIES"], message: "invalid fill quantities configuration" });
    }
    if (config.API_AUTH_TOKEN && config.TOOL_RUNTIME_TOKEN &&
        (config.API_AUTH_TOKEN === config.TOOL_RUNTIME_TOKEN || config.API_PORT === config.TOOL_RUNTIME_PORT)) {
      ctx.addIssue({ code: "custom", path: ["TOOL_RUNTIME_TOKEN"], message: "separate listeners required" });
    }
    if (config.CONFIG_AUTH_TOKEN && (config.CONFIG_AUTH_TOKEN === config.API_AUTH_TOKEN
        || config.CONFIG_AUTH_TOKEN === config.TOOL_RUNTIME_TOKEN)) {
      ctx.addIssue({ code: "custom", path: ["CONFIG_AUTH_TOKEN"], message: "separate management credential required" });
    }
    if (config.CONFIG_AUTH_TOKEN && config.API_PORT === config.TOOL_RUNTIME_PORT) {
      ctx.addIssue({ code: "custom", path: ["TOOL_RUNTIME_PORT"], message: "separate listeners required" });
    }
    require_config_group(config, ["BACKPACK_API_KEY", "BACKPACK_API_SECRET"], ctx);
    require_config_group(config, [
      "TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_CHAT_IDS",
    ], ctx);
    if (config.TELEGRAM_API_BASE_URL && !config.TELEGRAM_BOT_TOKEN) {
      ctx.addIssue({ code: "custom", path: ["TELEGRAM_BOT_TOKEN"], message: "missing configuration" });
    }
    if (config.TELEGRAM_HEALTH_CHAT_ID && !config.TELEGRAM_ALLOWED_CHAT_IDS?.includes(config.TELEGRAM_HEALTH_CHAT_ID)) {
      ctx.addIssue({ code: "custom", path: ["TELEGRAM_HEALTH_CHAT_ID"], message: "invalid configuration" });
    }
    if (config.TELEGRAM_HEALTH_TOPIC_ID && !config.TELEGRAM_HEALTH_CHAT_ID) {
      ctx.addIssue({ code: "custom", path: ["TELEGRAM_HEALTH_CHAT_ID"], message: "missing configuration" });
    }
    if (config.HYPERLIQUID_AGENT_PRIVATE_KEY !== undefined && config.HYPERLIQUID_ACCOUNT_ADDRESS === undefined) {
      ctx.addIssue({ code: "custom", path: ["HYPERLIQUID_ACCOUNT_ADDRESS"], message: "missing configuration" });
    }
  }),
  agent: z.object({
    kind: z.literal("agent"),
    ANTHROPIC_API_KEY: nonblank.optional(),
    ANTHROPIC_BASE_URL: messages_base_url.optional(),
    HRAFN_MODEL_CREDENTIAL_REF: model_credential_ref.optional(),
    HRAFN_AGENT_SECRET_DIR: agent_secret_directory.optional(),
    ANTHROPIC_MAX_TOKENS: z.string().regex(/^[0-9]+$/).transform(Number).pipe(z.int().positive()).optional(),
    LLM_MODEL: nonblank.optional(),
    LLM_TIMEOUT_MS: z.string().regex(/^[0-9]+$/).transform(Number).pipe(z.int().positive().max(300000)).optional(),
    ...shared_config,
    ...agent_config_port,
  }).superRefine((config, ctx) => {
    const { HRAFN_AGENT_SECRET_DIR, HRAFN_MODEL_CREDENTIAL_REF, LLM_MODEL, HRAFN_AGENT_CONFIG_PORT } = config;
    if (HRAFN_AGENT_CONFIG_PORT === config.TOOL_RUNTIME_PORT && HRAFN_AGENT_CONFIG_PORT !== undefined) {
      ctx.addIssue({ code: "custom", path: ["HRAFN_AGENT_CONFIG_PORT"], message: "separate listener required" });
    }
    if (HRAFN_MODEL_CREDENTIAL_REF || LLM_MODEL || !HRAFN_AGENT_SECRET_DIR) {
      require_config_group(config, ["HRAFN_MODEL_CREDENTIAL_REF", "HRAFN_AGENT_SECRET_DIR"], ctx);
      if (!LLM_MODEL) ctx.addIssue({ code: "custom", path: ["LLM_MODEL"], message: "missing configuration" });
    } else if (config.ANTHROPIC_API_KEY || config.ANTHROPIC_BASE_URL || config.LLM_TIMEOUT_MS || config.ANTHROPIC_MAX_TOKENS) {
      ctx.addIssue({ code: "custom", path: ["LLM_MODEL"], message: "mixed model sources" });
    }
    if (config.HRAFN_MODEL_CREDENTIAL_REF && (config.ANTHROPIC_API_KEY || config.ANTHROPIC_BASE_URL)) {
      ctx.addIssue({ code: "custom", path: ["HRAFN_MODEL_CREDENTIAL_REF"], message: "mixed model credential sources" });
    }
  }),
  reconciler: z.object({
    kind: z.literal("reconciler"),
    HRAFN_DB_PATH: database_path,
    HRAFN_HL_TESTNET_READ: testnet_read_config.optional(),
    HRAFN_HL_TESTNET_NOTIFY: z.enum(["true", "false"]).optional(),
    ...telegram_delivery_fields,
    HRAFN_SIM_READ_PORT: simulator_env_port.optional(),
    HRAFN_SIM_READ_TOKEN: simulator_token.optional(),
    ...hyperliquid_query_fields,
    RECONCILER_BACKPACK_API_KEY: nonblank.optional(),
    RECONCILER_BACKPACK_API_SECRET: nonblank.optional(),
  }).superRefine((config, ctx) => {
    require_config_group(config, ["HRAFN_SIM_READ_PORT", "HRAFN_SIM_READ_TOKEN"], ctx);
    if (config.HRAFN_HL_TESTNET_NOTIFY === "true") {
      require_config_group(config, ["HRAFN_HL_TESTNET_NOTIFY", "HRAFN_HL_TESTNET_READ", "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_CHAT_IDS"], ctx);
    }
    if (config.HRAFN_HL_TESTNET_READ && config.HRAFN_SIM_READ_PORT) {
      ctx.addIssue({ code: "custom", path: ["HRAFN_HL_TESTNET_READ"], message: "Testnet reconciler requires a separate process" });
    }
    require_config_group(config, ["RECONCILER_BACKPACK_API_KEY", "RECONCILER_BACKPACK_API_SECRET"], ctx);
  }),
};

function build_core_config({
  API_AUTH_TOKEN: auth_token, CONFIG_AUTH_TOKEN: config_auth_token, API_HOST: host, API_PORT: port, ...config
}: z.output<typeof schemas.core>) {
  const api: ApiConfig = auth_token === undefined && config_auth_token === undefined ? { kind: "disabled" }
    : { kind: "enabled", host, port, ...(auth_token && { auth_token }), ...(config_auth_token && { config_auth_token }) };
  return {
    ...config, api,
    ...(config.HRAFN_SIM_SEND_PORT !== undefined && { HRAFN_SIM_FAULT: config.HRAFN_SIM_FAULT ?? "normal" }),
  };
}

export type RoleConfig = Readonly<ReturnType<typeof build_core_config>
  | z.output<typeof schemas.agent> | z.output<typeof schemas.reconciler>>;

const core_process = z.object(schemas.core.shape).pick({
  HRAFN_DB_PATH: true, TOOL_RUNTIME_PORT: true, TOOL_RUNTIME_TOKEN: true, HRAFN_AGENT_CONFIG_PORT: true,
  API_HOST: true, API_PORT: true, API_AUTH_TOKEN: true, CONFIG_AUTH_TOKEN: true, DISPLAY_TZ: true,
  TELEGRAM_BOT_TOKEN: true, TELEGRAM_API_BASE_URL: true, TELEGRAM_ALLOWED_USER_IDS: true, TELEGRAM_ALLOWED_CHAT_IDS: true,
  TELEGRAM_HEALTH_CHAT_ID: true, TELEGRAM_HEALTH_TOPIC_ID: true, TELEGRAM_PINNED_STATUS: true });

function select_config(source: Readonly<NodeJS.ProcessEnv>, shape: z.ZodRawShape): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(shape)) {
    if (key === "kind") continue;
    const value = source[key];
    if (value !== undefined && value !== "") env[key] = value;
  }
  return env;
}

export function build_role_env(role: Role, source: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  if (role === "reconciler" && source.HRAFN_HL_TESTNET_NOTIFY !== "true") {
    const shape = z.object(schemas.reconciler.shape).omit({ TELEGRAM_BOT_TOKEN: true, TELEGRAM_API_BASE_URL: true,
      TELEGRAM_ALLOWED_USER_IDS: true, TELEGRAM_ALLOWED_CHAT_IDS: true }).shape;
    return select_config(source, shape);
  }
  if (role !== "core") return select_config(source, schemas[role].shape);
  const shape = schemas.core.shape;
  return select_config(source, { ...core_process.shape, ...simulator_send_fields, HRAFN_HL_TESTNET_EXECUTE: shape.HRAFN_HL_TESTNET_EXECUTE,
    ...(source.HRAFN_HL_TESTNET_EXECUTE === "true" && testnet_execution_fields), HRAFN_MARKET: shape.HRAFN_MARKET,
    ...(source.HRAFN_HL_READ_REF && { HRAFN_HL_READ_REF: shape.HRAFN_HL_READ_REF, ...hyperliquid_query_fields }),
    ...(source.HRAFN_BP_READ_REF && { HRAFN_BP_READ_REF: shape.HRAFN_BP_READ_REF, BACKPACK_ACCOUNT_ID: shape.BACKPACK_ACCOUNT_ID,
      BACKPACK_API_KEY: shape.BACKPACK_API_KEY, BACKPACK_API_SECRET: shape.BACKPACK_API_SECRET }) });
}

export function parse_role_config(role: Role, source: Readonly<NodeJS.ProcessEnv>): Result<RoleConfig, ParseError> {
  const env = role === "reconciler" ? build_role_env(role, source) : select_config(source, schemas[role].shape);
  if (role === "agent") {
    if (env.HRAFN_MODEL_CREDENTIAL_REF === undefined && env.HRAFN_AGENT_SECRET_DIR === undefined && env.ANTHROPIC_API_KEY === undefined) {
      return { kind: "error", error: { path: ["ANTHROPIC_API_KEY"], reason: "missing configuration" } };
    }
    if (env.HRAFN_MODEL_CREDENTIAL_REF !== undefined && source.ANTHROPIC_AUTH_TOKEN) {
      return { kind: "error", error: { path: ["HRAFN_MODEL_CREDENTIAL_REF"], reason: "invalid configuration" } };
    }
  }
  const parsed = schemas[role].safeParse({ ...env, kind: role });
  if (parsed.success) {
    const config = parsed.data;
    return { kind: "ok", value: config.kind === "core" ? build_core_config(config) : config };
  }

  const field = parsed.error.issues[0]?.path[0];
  const path = typeof field === "string" ? [field] : [];
  const reason = typeof field === "string" && !(field in env) ? "missing configuration" : "invalid configuration";
  return { kind: "error", error: { path, reason } };
}

const required_startup_fields = {
  core: ["HRAFN_DB_PATH"],
  agent: ["HRAFN_DB_PATH", "TOOL_RUNTIME_PORT", "TOOL_RUNTIME_TOKEN"],
  reconciler: ["HRAFN_DB_PATH", "HRAFN_SIM_READ_PORT", "HRAFN_SIM_READ_TOKEN"],
} satisfies Record<Role, readonly string[]>;

export function parse_role_config_for_startup(role: Role, source: Readonly<NodeJS.ProcessEnv>): Result<RoleConfig, ParseError> {
  const parsed = parse_role_config(role, source);
  if (parsed.kind === "error") return parsed;
  const required = parsed.value.kind === "reconciler" && parsed.value.HRAFN_HL_TESTNET_READ
    ? ["HRAFN_DB_PATH"] : required_startup_fields[role];
  const missing = required.find(field => !Object.hasOwn(parsed.value, field));
  return missing === undefined ? parsed : { kind: "error", error: { path: [missing], reason: "missing configuration" } };
}
