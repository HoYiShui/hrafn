import { randomUUID } from "node:crypto";
import { z } from "zod";
import { get_telegram_bot_id, telegram_credential } from "../adapters/telegram/credentials.js";
import { credential_result, type CredentialCommand } from "../contracts/credentials.js";
import { telegram_api_default, telegram_credential_ref } from "../contracts/telegram-config.js";
import { exchange_credential, is_exchange_credential_id } from "./exchange.js";
import { open_private_json } from "./private-json.js";
import { provider_record } from "./providers.js";

type Purpose = CredentialCommand["purpose"];
type Change = Extract<CredentialCommand, { value: unknown }>;
const keys = {
  provider: z.strictObject({ api_key: z.string() }),
  telegram: z.strictObject({ token: z.string() }),
  backpack_read: z.strictObject({ api_key: z.string(), api_secret: z.string() }),
  hyperliquid_mainnet_signing: z.strictObject({ signing_key: z.string() }),
  hyperliquid_testnet_signing: z.strictObject({ signing_key: z.string() }),
};

function describe_credential(purpose: Purpose, id: string, raw: unknown) {
  const status = "configured" as const;
  switch (purpose) {
    case "provider": {
      const record = provider_record.parse(raw);
      if (record.name !== id) throw new Error("Provider identity mismatch");
      return { id, kind: record.protocol, version: record.version, status: record.enabled ? status : "disabled" as const };
    }
    case "exchange": {
      const credential = exchange_credential.parse(raw);
      if (!is_exchange_credential_id(id, credential)) throw new Error("Exchange identity mismatch");
      return { id, kind: credential.kind, status };
    }
    case "telegram": {
      const { token } = telegram_credential.parse(raw);
      return { id: telegram_credential_ref.parse(id), kind: "telegram" as const, bot_id: get_telegram_bot_id(token), status };
    }
  }
}

function build_record({ id, action, purpose, value }: Change, raw: unknown) {
  switch (purpose) {
    case "provider": {
      const prior = raw === undefined ? undefined : provider_record.parse(raw);
      const fields = action === "rotate" ? keys.provider.parse(value) : value;
      if ("name" in fields || "version" in fields || "credential_ref" in fields) return;
      const next = provider_record.parse({ enabled: true, ...prior, ...fields, name: id,
        version: (prior?.version ?? 0) + 1, credential_ref: prior?.credential_ref ?? randomUUID() });
      if (prior && next.base_url !== prior.base_url && !Object.hasOwn(value, "api_key")) return;
      if (prior && next.api_key !== prior.api_key && !provider_record.safeParse({ ...next, api_key: prior.api_key }).success) return;
      return next;
    }
    case "telegram": {
      const prior = raw === undefined ? undefined : telegram_credential.parse(raw);
      const fields = action === "rotate" ? keys.telegram.parse(value) : value;
      const next = telegram_credential.parse({ api_base: telegram_api_default, ...prior, ...fields });
      if (prior && (get_telegram_bot_id(prior.token) !== get_telegram_bot_id(next.token) || prior.api_base !== next.api_base)) return;
      return next;
    }
    case "exchange": {
      const prior = raw === undefined ? undefined : exchange_credential.parse(raw);
      const fields = action === "rotate" && prior ? keys[prior.kind].parse(value) : value;
      const next = exchange_credential.parse({ ...prior, ...fields });
      if (!is_exchange_credential_id(id, next) || (prior && prior.kind !== next.kind) ||
          (prior?.kind === "backpack_read" && next.kind === "backpack_read" && prior.external_account_id !== next.external_account_id)) return;
      return next;
    }
  }
}

export function apply_credential_command(directory: string, command: CredentialCommand) {
  const { purpose, action } = command;
  const files = open_private_json(directory, purpose);
  const receipt = (records: z.infer<typeof credential_result>["records"]) =>
    credential_result.parse({ kind: "credentials", purpose, records });
  try {
    if (action === "list") return receipt(files.list().map(id => describe_credential(purpose, id, files.get(id))));
    const { id } = command;
    const raw = files.get(id);
    if (action === "add" && raw !== undefined) return "conflict";
    if (action !== "add" && raw === undefined) return "not_found";
    if (action === "get") return receipt([describe_credential(purpose, id, raw)]);
    if (action === "delete") {
      const record = describe_credential(purpose, id, raw);
      files.delete(id);
      return receipt([{ ...record, status: "deleted" }]);
    }
    if (!Object.keys(command.value).length) return "invalid";
    const next = build_record(command, raw);
    if (!next) return "invalid";
    const result = receipt([describe_credential(purpose, id, next)]);
    if (action === "add") files.create(id, next);
    else files.update(id, next);
    return result;
  } catch (error) {
    return error instanceof z.ZodError ? "invalid" : "unavailable";
  }
}
