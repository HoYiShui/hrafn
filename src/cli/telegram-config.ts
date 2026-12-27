import { telegram_change, telegram_config_path, telegram_config_preview, telegram_config_receipt, telegram_config_status,
  telegram_confirmation } from "../contracts/telegram-config.js";
import { build_config_request, parse_config_confirmation, parse_config_flags } from "./config-request.js";

export function parse_telegram_config_options(args: string[]) {
  const [action, ...flags] = args;
  const kind = "telegram-config";
  if (action === "status" && flags.length === 0) return build_config_request(kind, telegram_config_path, telegram_config_status);
  const values = parse_config_flags(flags, {
    "credential-ref": { type: "string", multiple: true }, "chat-id": { type: "string", multiple: true },
    "topic-id": { type: "string", multiple: true }, "session": { type: "string", multiple: true },
    chats: { type: "string", multiple: true }, users: { type: "string", multiple: true },
  });
  if (!values) return;
  const operation = telegram_change.safeParse({ action,
    ...(values["credential-ref"] && { credential_ref: values["credential-ref"][0] }),
    ...(values["chat-id"] && { chat_id: values["chat-id"][0] }),
    ...(values["topic-id"] && { topic_id: values["topic-id"][0] }),
    ...(values.session && { session_ref: values.session[0] }),
    ...(values.chats && { chats: values.chats[0] ? values.chats[0].split(",") : [] }),
    ...(values.users && { users: values.users[0] ? values.users[0].split(",") : [] }),
  });
  if (!operation.success) return;
  const state = parse_config_confirmation(values);
  if (!state) return;
  if (state.kind === "preview") {
    return build_config_request(kind, `${telegram_config_path}/preview`, telegram_config_preview, { input: operation.data });
  }
  const { expected_version, preview_id } = state.fields;
  const change = telegram_confirmation.safeParse({ operation: operation.data, expected_version, preview_id });
  if (change.success) return build_config_request(kind, telegram_config_path, telegram_config_receipt, { input: change.data, id: state.id });
}
