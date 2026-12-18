import { parseArgs } from "node:util";
import { z } from "zod";
import { api_port, api_token, loopback, max_body_bytes, request_id, scope_selector, user_message } from "../adapters/http/protocol.js";
import { telegram_target, telegram_user_id } from "../adapters/telegram/protocol.js";
import { read_grant_confirmation, read_grant_view } from "../contracts/account-read.js";
import { session_facts } from "../contracts/facts.js";
import { candidate_model_status, model_apply_change, model_apply_input, model_apply_path, model_apply_preview, model_apply_preview_path,
  model_config_receipt, model_disable_change, model_disable_path, model_disable_preview, model_disable_preview_path, model_import_change, model_import_path, model_import_preview,
  model_selection, model_status_header, model_status_path, model_status_response, session_model_path, session_model_preview,
  session_model_receipt, session_model_status, session_model_status_path, wait_for_model_runs_hint } from "../contracts/model-config.js";
import { config_status, config_status_path, preference_change, preference_edit, preference_path, preference_preview, preference_receipt,
  preference_scope, preference_state, requires_preference_preview } from "../contracts/preferences.js";
import { provider_add_change, provider_definition } from "../contracts/model-provider.js";
import { parse_provider_options, provider_usage } from "./model-provider.js";
import { execution_notifications, max_api_response_bytes, session_history_cursor, session_history_limit,
  session_episode_history, session_history_page } from "../contracts/session-history.js";

import { exchange_config_usage, exchange_usage, parse_exchange_options } from "./exchange-connections.js";

export const api_commands = z.enum(["session", "send", "receipt", "result", "health", "health-pin", "facts", "account-read", "preferences", "config",
  "exchange", "account", "channel", "provider", "model"]);
type ApiCommand = z.infer<typeof api_commands>;

export const api_usage = {
  ...provider_usage,
  session: "session <session_ref> [--limit <1-100> [--cursor <cursor>] | --view <view_ref>]\n  pnpm --silent hrafn session <new|session_ref> --request-id <id> < command.json",
  send: "send --request-id <id> [--scope <general|session:id>] < message.txt",
  receipt: "receipt --request-id <id> [--scope <general|session:id>] [--telegram-user <id>]",
  result: "result --request-id <id> [--scope <general|session:id>] [--telegram-user <id>]",
  health: "health",
  facts: "facts <session_ref> [--refresh]",
  "account-read": "account-read <account_ref> [(grant|revoke) --revision <n> --confirm]",
  "health-pin": "health-pin --request-id <id> --revision <n> --enabled <true|false> [--chat-id=<id> [--topic-id <id>]]",
  preferences: "preferences <global|session:id> [(set <language|timezone|ordinary_reminders|default_connection|timeout_ms|max_tokens> <value> | clear <language|timezone|ordinary_reminders|default_connection|timeout_ms|max_tokens>)\n      (--dry-run | --expected-version <n> --request-id <id> --confirm [--preview-id <id>])]\n      ordinary_reminders accepts true or false",
  channel: "channel status | credential [--stdin]\n  pnpm --silent hrafn channel <import|enable|disable|revoke|allow|rotate|route|unroute> [fields]\n      (--dry-run | --confirm --expected-version <n> --preview-id <id> --request-id <id>)",
  config: "config status <global|session:id|model|model:session:id|telegram>\n  pnpm --silent hrafn config import --dry-run\n  pnpm --silent hrafn config import --confirm --expected-version <n> --preview-id <id> --request-id <id>\n  pnpm --silent hrafn config apply <model|model:session:id> --dry-run < selection.json\n  pnpm --silent hrafn config apply <model|model:session:id> --confirm --expected-version <n> --preview-id <id> --request-id <id> < selection.json\n  pnpm --silent hrafn config clear model:session:id (--dry-run | --confirm --expected-version <n> --preview-id <id> --request-id <id>)\n  pnpm --silent hrafn config disable model (--dry-run | --confirm --expected-version <n> --request-id <id> [--preview-id <id>])"
    + `\n  pnpm --silent hrafn ${exchange_config_usage}`,
  exchange: exchange_usage,
  account: "account list [--scope <global|session:id>]",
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
  result.extend({ state: z.enum(["pending", "no_reply", "failed"]), notice: z.string().max(1024).optional() }),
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
  startup_target_unavailable: { code: "STARTUP_TARGET_UNAVAILABLE", exit: 10 },
  active_model_runs_without_reference: { code: "ACTIVE_MODEL_RUNS_WITHOUT_REFERENCE", exit: 10, hint: wait_for_model_runs_hint },
  session_archived: { code: "SESSION_ARCHIVED", exit: 10 },
  account_identity_conflict: { code: "ACCOUNT_IDENTITY_CONFLICT", exit: 10 },
  api_unavailable: { code: "API_UNAVAILABLE", exit: 11 },
  provider_disabled: { code: "PROVIDER_DISABLED", exit: 10 },
  unsupported_model_parameters: { code: "UNSUPPORTED_MODEL_PARAMETERS", exit: 2 },
  agent_credential_unavailable: { code: "AGENT_CREDENTIAL_UNAVAILABLE", exit: 11 },
  invalid_query: { code: "INVALID_QUERY", exit: 2 },
  invalid_cursor: { code: "INVALID_CURSOR", exit: 2, hint: "Use the cursor with its original Session reference or restart without --cursor." },
  response_too_large: { code: "RESPONSE_TOO_LARGE", exit: 12 },
  session_history_too_large: { code: "RESPONSE_TOO_LARGE", exit: 12, hint: "Run session <session_ref> --limit 50 and follow next_cursor until it is null." },
  session_history_item_too_large: { code: "SESSION_HISTORY_ITEM_TOO_LARGE", exit: 12,
    hint: "If --limit is below 100, retry with a larger --limit and the same cursor, if provided. "
      + "You can also stream the authenticated GET /v1/sessions/<session_ref> without query parameters to a file." },
};

type ApiError = keyof typeof api_errors | "invalid_arguments";
const revision_arg = z.string().regex(/^(0|[1-9][0-9]*)$/).transform(Number).pipe(z.int().nonnegative());

function parse_preference_target(selector: string | undefined, prefix: string) {
  const scope = preference_scope.safeParse(selector === "global" ? { kind: "global" }
    : { kind: "session", session_ref: /^session:([^:]+)$/.exec(selector ?? "")?.[1] });
  if (!scope.success) return;
  const suffix = scope.data.kind === "session" ? `session/${scope.data.session_ref}` : "global";
  return { path: `${prefix}/${suffix}`, scope: scope.data };
}

function parse_preference_options(args: string[]) {
  const [selector, action, key, ...rest] = args;
  const target = parse_preference_target(selector, preference_path);
  if (!target) return;
  const options = { kind: "preferences" as const, ...target };
  if (args.length === 1) return { ...options, body: undefined, preview: false };
  if (action !== "set" && action !== "clear") return;
  let value: string | number | boolean | undefined = rest[0];
  if (key === "ordinary_reminders" && (value === "true" || value === "false")) value = value === "true";
  if ((key === "timeout_ms" || key === "max_tokens") && typeof value === "string" && /^[1-9][0-9]*$/.test(value)) value = Number(value);
  const edit = preference_edit.safeParse({ action, key, ...(action === "set" && { value }) });
  if (!edit.success) return;
  const flags = action === "set" ? rest.slice(1) : rest;
  if (flags.length === 1 && flags[0] === "--dry-run") {
    return { ...options, path: `${options.path}/preview`, body: JSON.stringify(edit.data), preview: true };
  }
  const { values } = parseArgs({ args: flags, options: {
    "request-id": { type: "string", multiple: true },
    "expected-version": { type: "string", multiple: true },
    "preview-id": { type: "string", multiple: true },
    confirm: { type: "boolean", multiple: true },
  } });
  if (Object.values(values).some(entries => entries.length !== 1)) return;
  const id = request_id.safeParse(values["request-id"]?.[0]);
  const version = revision_arg.safeParse(values["expected-version"]?.[0]);
  if (!id.success || !version.success) return;
  const preview_id = values["preview-id"]?.[0];
  if (!preview_id && requires_preference_preview(edit.data.key)) return;
  const change = preference_change.safeParse({ ...edit.data, expected_version: version.data, confirmed: values.confirm?.[0], preview_id });
  if (change.success) return { ...options, id: id.data, body: JSON.stringify(change.data), preview: false };
}

function parse_config_options(args: string[]) {
  const [action, target] = args;
  const session = /^model:session:([^:]+)$/.exec(target ?? "")?.[1];
  const session_ref = z.uuid().safeParse(session);
  const session_path = session_ref.success ? `${session_model_path}/${session_ref.data}` : null;
  if (action === "status" && args.length === 2) {
    if (target === "model") return { kind: "model-status" as const };
    if (session_ref.success) return { kind: "model-config" as const, path: `${session_model_status_path}/${session_ref.data}`, schema: session_model_status };
    const scope = parse_preference_target(target, config_status_path);
    if (scope) return { kind: "config" as const, ...scope };
    return;
  }
  if (action === "import" && target === "--dry-run" && args.length === 2) {
    return { kind: "model-config" as const, path: model_import_path, schema: model_import_preview };
  }
  if (args[2] === "--dry-run" && args.length === 3) {
    if (action === "disable" && target === "model") return { kind: "model-config" as const,
      path: model_disable_preview_path, schema: model_disable_preview };
    if (action === "apply" && target === "model") return { kind: "model-config" as const, path: model_apply_preview_path,
      schema: model_apply_preview, selection_from_stdin: true };
    if (session_path && (action === "apply" || action === "clear")) {
      const options = { kind: "model-config" as const, path: `${session_path}/preview`, schema: session_model_preview };
      return action === "apply" ? { ...options, selection_from_stdin: true } : { ...options, body: JSON.stringify({ selection: null }) };
    }
  }
  if (action !== "import" && !(target === "model" && (action === "disable" || action === "apply"))
      && !(session_path && (action === "apply" || action === "clear"))) return;
  const { values } = parseArgs({ args: args.slice(action === "import" ? 1 : 2), options: {
    "request-id": { type: "string", multiple: true },
    "expected-version": { type: "string", multiple: true },
    "preview-id": { type: "string", multiple: true },
    confirm: { type: "boolean", multiple: true },
  } });
  if (Object.values(values).some(entries => entries.length !== 1)) return;
  const id = request_id.safeParse(values["request-id"]?.[0]);
  const version = revision_arg.safeParse(values["expected-version"]?.[0]);
  if (!id.success || !version.success) return;
  const change = { expected_version: version.data, confirmed: values.confirm?.[0], preview_id: values["preview-id"]?.[0] };
  const parsed = action === "disable" ? model_disable_change.safeParse(change) : model_import_change.safeParse(change);
  if (!parsed.success) return;
  if (session_path) {
    const options = { kind: "model-config" as const, path: session_path, schema: session_model_receipt, id: id.data };
    return action === "apply" ? { ...options, selection_from_stdin: true, change: parsed.data }
      : { ...options, body: JSON.stringify({ ...parsed.data, selection: null }) };
  }
  const schema = model_config_receipt.extend({ action: z.literal(action) });
  if (action === "apply") return { kind: "model-config" as const, path: model_apply_path,
    selection_from_stdin: true, change: parsed.data, schema, id: id.data };
  return { kind: "model-config" as const, path: action === "import" ? model_import_path : model_disable_path,
    schema, body: JSON.stringify(parsed.data), id: id.data };
}

function parse_client_options(command: ApiCommand, args: string[]) {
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
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > max_body_bytes) return;
    chunks.push(data);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
  if (json) return text;
  if (user_message.safeParse({ text }).success) return JSON.stringify({ text });
}

class ResponseTooLarge extends Error {}

async function read_response(response: Response): Promise<unknown> {
  if (!response.body) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > max_api_response_bytes) throw new ResponseTooLarge();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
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
  const management = options.kind === "preferences" || options.kind === "config" ||
    options.kind === "model-config" || options.kind === "model-status" || options.kind === "exchange-config" || options.kind === "telegram-config";
  const token = api_token.safeParse(management ? process.env.CONFIG_AUTH_TOKEN : process.env.API_AUTH_TOKEN);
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
  } else if (options.kind === "model-status") {
    url.pathname = model_status_path;
    headers.set(model_status_header, candidate_model_status);
  } else if (options.kind === "config" || options.kind === "model-config") {
    url.pathname = options.path;
    if ("provider_from_stdin" in options && options.provider_from_stdin) {
      try {
        const input = await read_message(true);
        if (!input) return write_error("invalid_arguments");
        const provider = provider_definition.parse(JSON.parse(input));
        const { confirmation } = options.provider_from_stdin;
        body = JSON.stringify(confirmation ? provider_add_change.parse({ ...provider, ...confirmation }) : provider);
      } catch { return write_error("invalid_arguments"); }
    } else if ("selection_from_stdin" in options) {
      try {
        const input = await read_message(true);
        if (!input) return write_error("invalid_arguments");
        const selection = model_selection.parse(JSON.parse(input));
        body = JSON.stringify(options.change ? model_apply_change.parse({ ...options.change, selection })
          : model_apply_input.parse({ selection }));
      } catch { return write_error("invalid_arguments"); }
    } else if ("body" in options) body = options.body;
  } else if (options.kind === "exchange-config") {
    url.pathname = options.path;
    if ("scope" in options && options.scope) url.searchParams.set("scope", options.scope);
    body = "body" in options ? options.body : undefined;
  } else if (options.kind === "telegram-config") {
    url.pathname = options.path;
    if ("credential_input" in options) {
      try { body = await (await import("./telegram-config.js")).read_telegram_credential(options.credential_input); }
      catch { return write_error("invalid_arguments"); }
    } else if ("body" in options) body = options.body;
  } else if (options.kind === "preferences") {
    url.pathname = options.path;
    body = options.body;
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
        "STARTUP_TARGET_UNAVAILABLE", "ACTIVE_MODEL_RUNS_WITHOUT_REFERENCE", "ACCOUNT_IDENTITY_CONFLICT", "SESSION_ARCHIVED", "PROVIDER_DISABLED"]) }) });
      const parsed = schema.safeParse(await read_response(response));
      if (!parsed.success) return write_error("conflict");
      switch (parsed.data.error.code) {
        case "REVISION_CONFLICT": return write_error("revision_conflict");
        case "PREVIEW_CONFLICT": return write_error("preview_conflict");
        case "STARTUP_TARGET_UNAVAILABLE": return write_error("startup_target_unavailable");
        case "ACTIVE_MODEL_RUNS_WITHOUT_REFERENCE": return write_error("active_model_runs_without_reference");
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
        if (error.success && error.data.error.code === "AGENT_CREDENTIAL_UNAVAILABLE") return write_error("agent_credential_unavailable");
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
      : options.kind === "model-status" ? model_status_response
      : options.kind === "model-config" || options.kind === "exchange-config" || options.kind === "telegram-config"
        ? options.schema.extend({ schema_version: z.literal(1) })
      : options.kind === "preferences" || options.kind === "config" ? z.discriminatedUnion("kind", [
        preference_receipt.extend({ schema_version: z.literal(1) }), preference_state.extend({ schema_version: z.literal(1) }),
        preference_preview.extend({ schema_version: z.literal(1) }),
        config_status.extend({ schema_version: z.literal(1) }),
      ]).refine(({ kind, scope }) => kind === (options.kind === "config" ? "config_status" : options.preview ? "preference_preview" : options.body ? "applied" : "preferences")
        && scope.kind === options.scope.kind
        && (options.scope.kind === "global" || (scope.kind === "session" && scope.session_ref === options.scope.session_ref)))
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
