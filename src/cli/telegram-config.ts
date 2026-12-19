import { parseArgs } from "node:util";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { telegram_change, telegram_config_path, telegram_config_preview, telegram_config_receipt, telegram_config_status,
  telegram_confirmation } from "../contracts/telegram-config.js";

const version_arg = z.string().regex(/^(0|[1-9][0-9]*)$/u).transform(Number);

export function parse_telegram_config_options(args: string[]) {
  const [action, ...flags] = args;
  const base = { kind: "telegram-config" as const, path: telegram_config_path };
  if (action === "status" && flags.length === 0) return { ...base, schema: telegram_config_status };
  const { values } = parseArgs({ args: flags, options: {
    "dry-run": { type: "boolean", multiple: true }, confirm: { type: "boolean", multiple: true },
    "expected-version": { type: "string", multiple: true }, "preview-id": { type: "string", multiple: true },
    "request-id": { type: "string", multiple: true }, "credential-ref": { type: "string", multiple: true },
    "chat-id": { type: "string", multiple: true }, "topic-id": { type: "string", multiple: true },
    "session": { type: "string", multiple: true }, chats: { type: "string", multiple: true }, users: { type: "string", multiple: true },
  } });
  if (Object.values(values).some(value => value.length !== 1)) return;
  const operation = telegram_change.safeParse({ action,
    ...(values["credential-ref"] && { credential_ref: values["credential-ref"][0] }),
    ...(values["chat-id"] && { chat_id: values["chat-id"][0] }),
    ...(values["topic-id"] && { topic_id: values["topic-id"][0] }),
    ...(values.session && { session_ref: values.session[0] }),
    ...(values.chats && { chats: values.chats[0] ? values.chats[0].split(",") : [] }),
    ...(values.users && { users: values.users[0] ? values.users[0].split(",") : [] }),
  });
  if (!operation.success) return;
  if (values["dry-run"]) {
    if (values.confirm || values["expected-version"] || values["preview-id"] || values["request-id"]) return;
    return { ...base, path: `${telegram_config_path}/preview`, body: JSON.stringify(operation.data), schema: telegram_config_preview };
  }
  const version = version_arg.safeParse(values["expected-version"]?.[0]);
  const id = request_id.safeParse(values["request-id"]?.[0]);
  if (!values.confirm || !version.success || !id.success) return;
  const confirmation = telegram_confirmation.safeParse({ operation: operation.data, expected_version: version.data,
    preview_id: values["preview-id"]?.[0] });
  if (!confirmation.success) return;
  return { ...base, id: id.data, body: JSON.stringify(confirmation.data), schema: telegram_config_receipt };
}
