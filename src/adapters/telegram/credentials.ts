import { z } from "zod";
import { open_private_json } from "../../config/private-json.js";
import { telegram_api_base, telegram_credential_ref } from "../../contracts/telegram-config.js";
import { telegram_bot_token } from "./protocol.js";

export const telegram_credential = z.strictObject({ token: telegram_bot_token, api_base: telegram_api_base });

export function get_telegram_bot_id(token: string) {
  return token.slice(0, token.indexOf(":"));
}

export function open_telegram_credentials(directory: string) {
  const records = open_private_json(directory, "telegram");
  return {
    get(ref: string) {
      try {
        const { data } = telegram_credential.safeParse(records.get(telegram_credential_ref.parse(ref)));
        return data;
      } catch {
        return undefined;
      }
    },
  };
}
