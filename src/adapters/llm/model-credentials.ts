import { z } from "zod";
import { loopback } from "../http/protocol.js";

export const model_credential_ref = z.uuidv4().regex(/^[0-9a-f-]+$/);
export const messages_base_url = z.url({ protocol: /^https?$/ }).refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && !/[?#]/.test(value)
    && (url.protocol === "https:" || url.hostname === loopback);
});

export function is_local_messages_client_id(base_url: string, key: string): boolean {
  return key === "model" && new URL(base_url).hostname === loopback;
}
