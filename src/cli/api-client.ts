import { read_utf8_bounded } from "../adapters/read-utf8.js";
import { parseArgs } from "node:util";
import { z } from "zod";
import { api_port, api_token, loopback, max_body_bytes, request_id, scope_selector, user_message } from "../adapters/http/protocol.js";
import { telegram_target, telegram_user_id } from "../adapters/telegram/protocol.js";
import { read_grant_confirmation, read_grant_view } from "../contracts/account-read.js";
import { session_facts } from "../contracts/facts.js";
import { model_config_receipt, model_disable_change, model_disable_path, model_disable_preview, model_disable_preview_path,
  model_status_path, model_status_response, session_model_status, session_model_status_path } from "../contracts/model-config.js";
import { config_status, config_status_path, preference_change, preference_edit, preference_path, preference_preview, preference_receipt,
  preference_scope, preference_state, requires_preference_preview } from "../contracts/preferences.js";
import { build_config_request, parse_config_confirmation, parse_config_flags, parse_config_scope, revision_arg } from "./config-request.js";
import { credential_usage, parse_credential_options } from "./credentials.js";
import { parse_provider_options, provider_usage } from "./model-provider.js";
import { execution_notifications, max_api_response_bytes, session_history_cursor, session_history_limit,
  session_episode_history, session_history_page } from "../contracts/session-history.js";
import { skill, skill_edit, skill_result, skill_summary } from "../contracts/research.js";

import { exchange_config_usage, exchange_usage, parse_exchange_options } from "./exchange-connections.js";

export const api_commands = z.enum(["session", "send", "receipt", "result", "health", "health-pin", "facts", "account-read", "preferences", "config",
  "exchange", "account", "channel", "credential", "provider", "model", "research-skill"]);
type ApiCommand = z.infer<typeof api_commands>;

export const api_usage = {
  ...provider_usage,
  provider: provider_usage.provider + "\n  pnpm --silent hrafn provider <list|get|add|update|rotate|delete> [name] [--stdin|--confirm]",
  credential: credential_usage,
  session: "session <session_ref> [--limit <1-100> [--cursor <cursor>] | --view <view_ref>]\n  pnpm --silent hrafn session <new|session_ref> --request-id <id> < command.json",
  send: "send --request-id <id> [--scope <general|session:id>] < message.txt",
  receipt: "receipt --request-id <id> [--scope <general|session:id>] [--telegram-user <id>]",
  result: "result --request-id <id> [--scope <general|session:id>] [--telegram-user <id>]",
  health: "health",
  facts: "facts <session_ref> [--refresh]",
  "account-read": "account-read <account_ref> [(grant|revoke) --revision <n> --confirm]",
  "health-pin": "health-pin --request-id <id> --revision <n> --enabled <true|false> [--chat-id=<id> [--topic-id <id>]]",
  preferences: "preferences <global|session:id> [(set <language|timezone|ordinary_reminders|default_connection|timeout_ms|max_tokens> <value> | clear <language|timezone|ordinary_reminders|default_connection|timeout_ms|max_tokens>)\n      (--dry-run | --expected-version <n> --request-id <id> --confirm [--preview-id <id>])]\n      ordinary_reminders accepts true or false",
  channel: "channel status\n  pnpm --silent hrafn channel <import|enable|disable|revoke|allow|rotate|route|unroute> [fields]\n      (--dry-run | --confirm --expected-version <n> --preview-id <id> --request-id <id>)",
  config: "config status <global|session:id|model|model:session:id|telegram>\n  pnpm --silent hrafn config disable model (--dry-run | --confirm --expected-version <n> --preview-id <id> --request-id <id>)"
    + `\n  pnpm --silent hrafn ${exchange_config_usage}`,
  exchange: exchange_usage,
  account: "account list [--scope <global|session:id>]",
  "research-skill": "research-skill list\n  pnpm --silent hrafn research-skill get <skill>\n  pnpm --silent hrafn research-skill apply --confirm --request-id <id> < skill.json",
} satisfies Record<ApiCommand, string>;

export const api_help = `The client uses API_AUTH_TOKEN for ordinary commands and CONFIG_AUTH_TOKEN for configuration, preferences, exchanges, account listing, channels, providers, and model selection.
It connects to 127.0.0.1 using API_PORT (default 8000). Reuse --request-id after disconnect or timeout.
Success prints JSON on stdout. Errors print a JSON code on stderr.
Exit codes: 2 invalid arguments, 7 missing or invalid client config, 8 unauthorized,
9 not found, 10 conflict, 11 unavailable or outcome unknown, 12 response exceeds CLI limit.`;

const status = z.enum(["queued", "sending", "response_lost", "sent", "dead_letter", "cancelled"]);
const receipt = z.object({ schema_version: z.literal(1), kind: z.literal("accepted"),
  event_ref: z.uuid(), seq: z.int().positive(), scope_ref: z.string().min(1).max(256), notice: z.string().max(512).optional(),
  delivery: z.object({ status, attempts: z.int().nonnegative(), finished_at: z.int().nonnegative().nullable() }).optional() });
const result = z.object({ schema_version: z.literal(1), kind: z.literal("result"), event_ref: z.uuid() });
const general_result = z.discriminatedUnion("state", [
  result.extend({ state: z.enum(["pending", "no_reply", "failed", "stopped"]), notice: z.string().max(1024).optional() }),
  result.extend({ state: z.literal("reply"), text: user_message.shape.text,
    delivery: z.object({ status: z.union([status, z.literal("available")]), attempts: z.int().nonnegative(),
      finished_at: z.int().nonnegative().nullable() }) }),
]);
const applied_pin = receipt.extend({ kind: z.literal("applied"), revision: z.int().positive(), enabled: z.boolean() });
const operation = z.object({ operation: z.enum(["send", "pin", "edit", "unpin"]), status, revision: z.int().positive(),
  reason: z.string().nullable().optional() });
const health = z.object({ schema_version: z.literal(1), kind: z.literal("health"), core: z.literal("ready"),
  telegram: z.object({ enabled: z.boolean(), connected: z.boolean(), last_poll_at: z.int().nonnegative().nullable() }),
  outbox: z.array(z.object({ status, count: z.int().nonnegative() })),
  pin: z.object({ enabled: z.boolean(), revision: z.int().positive(), pending: z.array(operation), failures: z.array(operation),
    actual: z.array(z.object({ revision: z.int().positive(), state: z.enum(["sent", "pinned", "unpinned", "unknown"]) })) }).nullable(),
});

export const api_errors = {
  api_config: { code: "API_CONFIG", exit: 7 },
  unauthorized: { code: "UNAUTHORIZED", exit: 8 },
  not_found: { code: "NOT_FOUND", exit: 9 },
  conflict: { code: "IDEMPOTENCY_CONFLICT", exit: 10 },
  revision_conflict: { code: "REVISION_CONFLICT", exit: 10 },
  preview_conflict: { code: "PREVIEW_CONFLICT", exit: 10 },
  credential_exists: { code: "CREDENTIAL_EXISTS", exit: 10 },
  session_archived: { code: "SESSION_ARCHIVED", exit: 10 },
  account_identity_conflict: { code: "ACCOUNT_IDENTITY_CONFLICT", exit: 10 },
  api_unavailable: { code: "API_UNAVAILABLE", exit: 11 },
  provider_disabled: { code: "PROVIDER_DISABLED", exit: 10 },
  unsupported_model_parameters: { code: "UNSUPPORTED_MODEL_PARAMETERS", exit: 2 },
  invalid_query: { code: "INVALID_QUERY", exit: 2 },
  invalid_cursor: { code: "INVALID_CURSOR", exit: 2, hint: "Use the cursor with its original Session reference or restart without --cursor." },
  response_too_large: { code: "RESPONSE_TOO_LARGE", exit: 12 },
  session_history_too_large: { code: "RESPONSE_TOO_LARGE", exit: 12, hint: "Run session <session_ref> --limit 50 and follow next_cursor until it is null." },
  session_history_item_too_large: { code: "SESSION_HISTORY_ITEM_TOO_LARGE", exit: 12,
    hint: "If --limit is below 100, retry with a larger --limit and the same cursor, if provided. "
      + "You can also stream the authenticated GET /v1/sessions/<session_ref> without query parameters to a file." },
};

type ApiError = keyof typeof api_errors | "invalid_arguments";

function parse_preference_target(selector: string | undefined, prefix: string) {
  const scope = parse_config_scope(selector);
  if (!scope.success) return;
  const suffix = scope.data.kind === "session" ? `session/${scope.data.session_ref}` : "global";
  return { path: `${prefix}/${suffix}`, scope: scope.data };
}

function parse_preference_options(args: string[]) {
  const [selector, action, key, ...rest] = args;
  const target = parse_preference_target(selector, preference_path);
  if (!target) return;
  const kind = "preferences";
  const { path, scope } = target;
  if (args.length === 1) return { ...build_config_request(kind, path, preference_state), scope };
  if (action !== "set" && action !== "clear") return;
  let value: string | number | boolean | undefined = rest[0];
  if (key === "ordinary_reminders" && (value === "true" || value === "false")) value = value === "true";
  if ((key === "timeout_ms" || key === "max_tokens") && typeof value === "string" && /^[1-9][0-9]*$/.test(value)) value = Number(value);
  const edit = preference_edit.safeParse({ action, key, ...(action === "set" && { value }) });
  if (!edit.success) return;
  const flags = action === "set" ? rest.slice(1) : rest;
  const values = parse_config_flags(flags, {});
  const state = values && parse_config_confirmation(values);
  if (!state) return;
  if (state.kind === "preview") {
    if (flags.length !== 1) return;
    return { ...build_config_request(kind, `${path}/preview`, preference_preview, { input: edit.data }), scope };
  }
  if (!state.fields.preview_id && requires_preference_preview(edit.data.key)) return;
  const change = preference_change.safeParse({ ...edit.data, ...state.fields });
  if (change.success) return { ...build_config_request(kind, path, preference_receipt, { input: change.data, id: state.id }), scope };
}

function parse_config_options(args: string[]) {
  const [action, target] = args;
  const session = /^model:session:([^:]+)$/.exec(target ?? "")?.[1];
  const session_ref = z.uuid().safeParse(session);
  const kind = "model-config";
  if (action === "status" && args.length === 2) {
    if (target === "model") return build_config_request("model-status", model_status_path, model_status_response);
    if (session_ref.success) return build_config_request(kind, `${session_model_status_path}/${session_ref.data}`, session_model_status);
    const scoped = parse_preference_target(target, config_status_path);
    if (scoped) return { ...build_config_request("config", scoped.path, config_status), scope: scoped.scope };
    return;
  }
  if (action !== "disable" || target !== "model") return;
  const values = parse_config_flags(args.slice(2), {});
  const state = values && parse_config_confirmation(values);
  if (!state) return;
  if (state.kind === "preview") {
    if (args.length === 3) return build_config_request(kind, model_disable_preview_path, model_disable_preview);
    return;
  }
  const change = model_disable_change.safeParse(state.fields);
  const schema = model_config_receipt.extend({ action: z.literal(action) });
  if (change.success) return build_config_request(kind, model_disable_path, schema, { input: change.data, id: state.id });
}

function parse_research_skill_options(args: string[]) {
  const [action, ref] = args;
  const kind = "research-skill" as const;
  const path = "/v1/research-skills";
  if (action === "list" && args.length === 1) return { kind, path, schema: z.object({ skills: z.array(skill_summary) }) };
  const selected = skill.safeParse(ref);
  if (action === "get" && args.length === 2 && selected.success) return { kind, path, skill: selected.data, schema: skill_result };
  if (action !== "apply") return;
  const values = parseArgs({ args: args.slice(1), options: { confirm: { type: "boolean", multiple: true },
    "request-id": { type: "string", multiple: true } } }).values;
  const id = request_id.safeParse(values["request-id"]?.[0]);
  if (values.confirm?.length !== 1 || values["request-id"]?.length !== 1 || !id.success) return;
  return { kind, path, id: id.data, schema: z.object({ kind: z.literal("saved"), skill, version: z.int().positive(),
    enabled: z.boolean(), request_id: z.literal(id.data) }) };
}

function parse_client_options(command: ApiCommand, args: string[]) {
  if (command === "research-skill") return parse_research_skill_options(args);
  if (command === "credential" || (command === "provider" && args[0] !== "test")) {
    const options = parse_credential_options(command === "credential" ? args : ["provider", ...args]);
    if (options) return { ...options, management: true as const };
    return;
  }
  if (command === "provider" || command === "model") return parse_provider_options(command, args);
  if (command === "preferences") return parse_preference_options(args);
  if (command === "exchange" || command === "account" || (command === "config" && args[1] === "exchange")) {
    return parse_exchange_options(command, args);
  }
  if (command === "config") return parse_config_options(args);
  if (command === "session") {
    const [ref, flag, value, cursor_flag, cursor] = args;
    if (ref !== "new" && !z.uuid().safeParse(ref).success) return;
    const path = ref === "new" ? "/v1/sessions" : `/v1/sessions/${ref}`;
    if (ref !== "new" && args.length === 1) return { kind: "session-history" as const, path, ref, limit: undefined };
    if (ref !== "new" && flag === "--limit" && (args.length === 3 || (args.length === 5 && cursor_flag === "--cursor"))) {
      const limit = session_history_limit.safeParse(value);
      if (!limit.success) return;
      return { kind: "session-history" as const, path, ref, limit: limit.data, cursor };
    }
    if (ref !== "new" && args.length === 3 && flag === "--view") {
      const view = z.uuid().safeParse(value);
      if (view.success) return { kind: "session-view" as const, path: `${path}/views/${view.data}`, view_ref: view.data };
      return;
    }
    const id = request_id.safeParse(value);
    if (args.length === 3 && flag === "--request-id" && id.success) return { kind: command, path, id: id.data };
    return;
  }
  if (command === "facts") {
    const id = z.uuid().safeParse(args[0]);
    if (!id.success || args.length > 2 || (args.length === 2 && args[1] !== "--refresh")) return;
    return { kind: command, id: id.data, refresh: args.length === 2 };
  }
  if (command === "account-read") {
    const [ref, action, flag, value, confirm] = args;
    const id = z.uuid().safeParse(ref);
    if (!id.success) return;
    if (args.length === 1) return { kind: command, id: id.data, body: undefined };
    if (args.length !== 5 || flag !== "--revision" || confirm !== "--confirm") return;
    const revision = revision_arg.safeParse(value);
    if (!revision.success) return;
    const confirmation = read_grant_confirmation.safeParse({ action, expected_revision: revision.data, confirmed: true });
    if (confirmation.success) return { kind: command, id: id.data, body: JSON.stringify(confirmation.data) };
    return;
  }
  if (command === "health") return args.length ? undefined : { kind: "health" as const };
  const { values } = parseArgs({ args, options: {
    "request-id": { type: "string", multiple: true },
    scope: { type: "string", multiple: true },
    "telegram-user": { type: "string", multiple: true },
    revision: { type: "string", multiple: true },
    enabled: { type: "string", multiple: true },
    "chat-id": { type: "string", multiple: true },
    "topic-id": { type: "string", multiple: true },
  } });
  const id = request_id.safeParse(values["request-id"]?.[0]);
  if (!id.success || Object.values(values).some((value) => value.length !== 1)) return;
  const chat_id = values["chat-id"]?.[0];
  const topic_id = values["topic-id"]?.[0];
  if (command === "health-pin") {
    if (values.scope || values["telegram-user"] || (topic_id && !chat_id)) return;
    const revision = revision_arg.safeParse(values.revision?.[0]);
    const enabled = z.enum(["true", "false"]).safeParse(values.enabled?.[0]);
    if (!revision.success || !enabled.success) return;
    const target = telegram_target.optional().safeParse(chat_id === undefined ? undefined : {
      channel: "telegram", chat_id, topic: topic_id === undefined ? { kind: "general" } : { kind: "topic", topic_id },
    });
    if (!target.success || (revision.data === 0 && !target.data)) return;
    return { kind: command, id: id.data, body: JSON.stringify({ expected_revision: revision.data, enabled: enabled.data === "true", target: target.data }) };
  }
  if (values.revision || values.enabled || values["chat-id"] || values["topic-id"]) return;
  const scope = scope_selector.safeParse(values.scope?.[0] ?? "general");
  const telegram_user = telegram_user_id.optional().safeParse(values["telegram-user"]?.[0]);
  if (!scope.success || !telegram_user.success || (telegram_user.data && command === "send")) return;
  return { kind: command, id: id.data, scope: scope.data, telegram_user: telegram_user.data };
}

async function read_message(json = false): Promise<string | undefined> {
  if (process.stdin.isTTY) return;
  const text = await read_utf8_bounded(process.stdin, max_body_bytes);
  if (text === undefined) return;
  if (json) return text;
  if (user_message.safeParse({ text }).success) return JSON.stringify({ text });
}

class ResponseTooLarge extends Error {}

async function read_response(response: Response): Promise<unknown> {
  if (!response.body) return;
  const text = await read_utf8_bounded(response.body, max_api_response_bytes);
  if (text === undefined) throw new ResponseTooLarge();
  return JSON.parse(text);
}

export async function run_api_command(command: ApiCommand, args: string[], write_error: (kind: ApiError) => number): Promise<number> {
  let options;
  const telegram_command = command === "channel" || (command === "config" && args[1] === "telegram"
    && (args[0] === "status" || args[0] === "import"));
  try {
    options = telegram_command ? (await import("./telegram-config.js")).parse_telegram_config_options(
      command === "channel" ? args : [args[0]!, ...args.slice(2)]) : parse_client_options(command, args);
  } catch {
    return write_error("invalid_arguments");
  }
  if (!options) return write_error("invalid_arguments");
  const token = api_token.safeParse("management" in options ? process.env.CONFIG_AUTH_TOKEN : process.env.API_AUTH_TOKEN);
  const port = api_port.safeParse(process.env.API_PORT ?? "8000");
  if (!token.success || !port.success) return write_error("api_config");
  const url = new URL(`http://${loopback}:${port.data}/v1/health`);
  const headers = new Headers({ Authorization: `Bearer ${token.data}` });
  let body: string | undefined;
  if (options.kind === "session-history") {
    url.pathname = options.path;
    if (options.limit !== undefined) url.searchParams.set("limit", String(options.limit));
    if (options.cursor !== undefined) {
      if (!session_history_cursor.safeParse(options.cursor).success) return write_error("invalid_cursor");
      url.searchParams.set("cursor", options.cursor);
    }
  } else if (options.kind === "session-view") {
    url.pathname = options.path;
  } else if (options.kind === "session") {
    url.pathname = options.path;
    try { body = await read_message(true); } catch { return write_error("invalid_arguments"); }
    if (!body) return write_error("invalid_arguments");
  } else if (options.kind === "facts") {
    url.pathname = `/v1/sessions/${options.id}/facts`;
    if (options.refresh) url.searchParams.set("refresh", "1");
  } else if (options.kind === "account-read") {
    url.pathname = `/v1/accounts/${options.id}/read-authorization`;
    body = options.body;
  } else if (options.kind === "health-pin") {
    url.pathname = "/v1/health/pin";
    body = options.body;
  } else if (options.kind === "research-skill") {
    url.pathname = options.path;
    if (options.skill !== undefined) url.searchParams.set("skill", options.skill);
    if (options.id !== undefined) {
      try {
        const text = await read_message(true);
        if (text === undefined) return write_error("invalid_arguments");
        body = JSON.stringify(skill_edit.parse(JSON.parse(text)));
      } catch { return write_error("invalid_arguments"); }
    }
  } else if ("management" in options) {
    url.pathname = options.path;
    if (options.kind === "exchange-config" && "scope" in options && typeof options.scope === "string") url.searchParams.set("scope", options.scope);
    try { body = "read_input" in options ? await options.read_input(() => read_message(true)) : options.body; }
    catch { return write_error("invalid_arguments"); }
  } else if (options.kind !== "health") {
    url.searchParams.set("scope", options.scope);
    if (options.telegram_user) url.searchParams.set("telegram_user_id", options.telegram_user);
    url.pathname = options.kind === "send" ? "/v1/messages"
      : options.kind === "result" ? `/v1/results/${options.id}` : `/v1/receipts/${options.id}`;
    if (options.kind === "send") {
      try { body = await read_message(); } catch { return write_error("invalid_arguments"); }
      if (!body || Buffer.byteLength(body) > max_body_bytes) return write_error("invalid_arguments");
    }
  }
  if (body !== undefined && options.kind !== "health") {
    headers.set("Content-Type", "application/json");
    if ("id" in options && options.id !== undefined && options.kind !== "account-read") headers.set("Idempotency-Key", options.id);
  }
  try {
    const response = await fetch(url, {
      headers, method: body === undefined ? "GET" : "POST", ...(body !== undefined && { body }),
      signal: AbortSignal.timeout(4500), redirect: "error",
    });
    if (options.kind === "telegram-config" && !response.ok && [404, 409, 503].includes(response.status)) {
      const known = z.object({ error: z.object({ code: z.enum(["REVISION_CONFLICT", "PREVIEW_CONFLICT", "IDEMPOTENCY_CONFLICT",
        "SESSION_ARCHIVED", "SESSION_NOT_FOUND", "TOPIC_ALREADY_ROUTED", "CHAT_NOT_ALLOWED", "ALLOWLIST_REQUIRED",
        "ALREADY_MANAGED", "CHANGE_PENDING", "IMPORT_STARTUP_FIRST", "CREDENTIAL_UNAVAILABLE", "CREDENTIAL_REVOKED",
        "BOT_IDENTITY_MISMATCH"]) }) }).safeParse(await read_response(response));
      if (!known.success) return write_error(response.status === 409 ? "conflict" : response.status === 404 ? "not_found" : "api_unavailable");
      process.stderr.write(`${JSON.stringify({ schema_version: 1, error: known.data.error })}\n`);
      return response.status === 409 ? 10 : response.status === 404 ? 9 : 11;
    }
    if (response.status === 409) {
      const schema = z.object({ error: z.object({ code: z.enum(["REVISION_CONFLICT", "PREVIEW_CONFLICT",
        "CREDENTIAL_EXISTS", "ACCOUNT_IDENTITY_CONFLICT", "SESSION_ARCHIVED", "PROVIDER_DISABLED"]) }) });
      const parsed = schema.safeParse(await read_response(response));
      if (!parsed.success) return write_error("conflict");
      switch (parsed.data.error.code) {
        case "REVISION_CONFLICT": return write_error("revision_conflict");
        case "PREVIEW_CONFLICT": return write_error("preview_conflict");
        case "CREDENTIAL_EXISTS": return write_error("credential_exists");
        case "ACCOUNT_IDENTITY_CONFLICT": return write_error("account_identity_conflict");
        case "SESSION_ARCHIVED": return write_error("session_archived");
        case "PROVIDER_DISABLED": return write_error("provider_disabled");
      }
    }
    if (!response.ok) {
      if (options.kind === "session-history" && options.limit !== undefined && [400, 413].includes(response.status)) {
        const error = z.object({ error: z.object({ code: z.string() }) }).safeParse(await read_response(response));
        if (error.success) {
          if (error.data.error.code === "SESSION_HISTORY_ITEM_TOO_LARGE") return write_error("session_history_item_too_large");
          if (error.data.error.code === "INVALID_CURSOR") return write_error("invalid_cursor");
          if (error.data.error.code === "INVALID_QUERY") return write_error("invalid_query");
        }
        return write_error("invalid_arguments");
      }
      if (options.kind === "model-config" && (response.status === 400 || response.status === 503)) {
        const error = z.object({ error: z.object({ code: z.string() }) }).safeParse(await read_response(response));
        if (error.success && error.data.error.code === "UNSUPPORTED_MODEL_PARAMETERS") return write_error("unsupported_model_parameters");
        return write_error(response.status === 400 ? "invalid_arguments" : "api_unavailable");
      }
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return write_error("unauthorized");
      if (response.status === 404) return write_error("not_found");
      if ([400, 413, 415].includes(response.status)) return write_error("invalid_arguments");
      return write_error("api_unavailable");
    }
    const schema = options.kind === "session-view" ? z.looseObject({ view_ref: z.literal(options.view_ref),
      proposal_ref: z.uuid(), revision: z.int().positive(), current: z.boolean(), text: z.string() })
      : options.kind === "session" ? z.looseObject({ session_ref: z.uuid() })
      : options.kind === "session-history" ? (options.limit === undefined
        ? z.looseObject({ session_ref: z.literal(options.ref), execution_notifications, ...session_episode_history })
        : session_history_page.extend({ session_ref: z.literal(options.ref) }))
      : options.kind === "facts" ? session_facts.extend({ schema_version: z.literal(1), session_ref: z.literal(options.id) })
      : options.kind === "account-read" ? read_grant_view.extend({ schema_version: z.literal(1), account_ref: z.literal(options.id) })
      : options.kind === "research-skill" ? options.schema.safeExtend({ schema_version: z.literal(1) })
      : options.kind === "preferences" || options.kind === "config" ? options.schema.extend({ schema_version: z.literal(1),
        scope: preference_scope.refine(scope => scope.kind === options.scope.kind
          && (options.scope.kind === "global" || (scope.kind === "session" && scope.session_ref === options.scope.session_ref))) })
      : "management" in options ? options.schema.extend({ schema_version: z.literal(1) })
      : options.kind === "health" ? health : options.kind === "health-pin" ? applied_pin
      : options.kind === "result" ? general_result : receipt;
    const parsed = schema.safeParse(await read_response(response));
    if (!parsed.success) return write_error("api_unavailable");
    process.stdout.write(`${JSON.stringify(parsed.data)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof ResponseTooLarge) {
      return write_error(options.kind === "session-history" && options.limit === undefined
        ? "session_history_too_large" : "response_too_large");
    }
    return write_error("api_unavailable");
  }
}
