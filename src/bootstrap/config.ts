import { isAbsolute } from "node:path";
import { z } from "zod";
import { api_port, api_token, loopback } from "../adapters/http/protocol.js";
import type { ParseError, Result } from "../contracts/protocols.js";
import type { Role } from "./options.js";

const nonblank = z.string().refine((value) => value.trim().length > 0);
const http_url = z.url({ protocol: /^https?$/ });
const user_id = z.string().regex(/^[1-9][0-9]*$/);
const chat_id = z.string().regex(/^-?[1-9][0-9]*$/);
const id_list = z.string().transform((value) => value.split(",").map((id) => id.trim()));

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
  | Readonly<{ kind: "enabled"; host: string; port: number; auth_token: string }>;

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
    HRAFN_DB_PATH: nonblank.refine((path) => isAbsolute(path) && !path.includes("\0")).optional(),
    API_HOST: z.literal(loopback).default(loopback),
    API_PORT: api_port.default(8000),
    API_AUTH_TOKEN: api_token.optional(),
    DISPLAY_TZ: z.string().refine(is_display_time_zone).default("Asia/Shanghai"),
    TELEGRAM_BOT_TOKEN: nonblank.optional(),
    TELEGRAM_ALLOWED_USER_IDS: id_list.pipe(z.tuple([user_id], user_id)).optional(),
    TELEGRAM_ALLOWED_CHAT_IDS: id_list.pipe(z.tuple([chat_id], chat_id)).optional(),
    TELEGRAM_PINNED_STATUS: z.stringbool({ truthy: ["true"], falsy: ["false"] }).default(true),
    ...hyperliquid_query_fields,
    HYPERLIQUID_AGENT_PRIVATE_KEY: nonblank.optional(),
    BACKPACK_API_KEY: nonblank.optional(),
    BACKPACK_API_SECRET: nonblank.optional(),
  }).superRefine((config, ctx) => {
    require_config_group(config, ["BACKPACK_API_KEY", "BACKPACK_API_SECRET"], ctx);
    require_config_group(config, [
      "TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_CHAT_IDS",
    ], ctx);
    if (config.HYPERLIQUID_AGENT_PRIVATE_KEY !== undefined && config.HYPERLIQUID_ACCOUNT_ADDRESS === undefined) {
      ctx.addIssue({ code: "custom", path: ["HYPERLIQUID_ACCOUNT_ADDRESS"], message: "missing configuration" });
    }
  }),
  agent: z.object({
    kind: z.literal("agent"),
    ANTHROPIC_API_KEY: nonblank,
    ANTHROPIC_BASE_URL: http_url.optional(),
    LLM_MODEL: nonblank,
  }),
  reconciler: z.object({
    kind: z.literal("reconciler"),
    ...hyperliquid_query_fields,
    RECONCILER_BACKPACK_API_KEY: nonblank.optional(),
    RECONCILER_BACKPACK_API_SECRET: nonblank.optional(),
  }).superRefine((config, ctx) => require_config_group(config, [
    "RECONCILER_BACKPACK_API_KEY", "RECONCILER_BACKPACK_API_SECRET",
  ], ctx)),
};

function build_core_config({
  API_AUTH_TOKEN: auth_token, API_HOST: host, API_PORT: port, ...config
}: z.output<typeof schemas.core>) {
  const api: ApiConfig = auth_token === undefined ? { kind: "disabled" } : { kind: "enabled", host, port, auth_token };
  return { ...config, api };
}

export type RoleConfig = Readonly<ReturnType<typeof build_core_config>
  | z.output<typeof schemas.agent> | z.output<typeof schemas.reconciler>>;

export function build_role_env(role: Role, source: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(schemas[role].shape)) {
    if (key === "kind") continue;
    const value = source[key];
    if (value !== undefined && value !== "") env[key] = value;
  }
  return env;
}

export function parse_role_config(role: Role, source: Readonly<NodeJS.ProcessEnv>): Result<RoleConfig, ParseError> {
  const env = build_role_env(role, source);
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
