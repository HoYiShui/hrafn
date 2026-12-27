import { z } from "zod";
import { provider_name } from "./model-provider.js";

export const credential_path = "/v1/config/credentials";
export const credential_purpose = z.enum(["provider", "exchange", "telegram"]);
const resource = z.strictObject({ purpose: credential_purpose, id: provider_name });
export const credential_command = z.discriminatedUnion("action", [
  resource.omit({ id: true }).extend({ action: z.literal("list") }),
  resource.extend({ action: z.literal("get") }),
  resource.extend({ action: z.literal("delete"), confirmed: z.literal(true) }),
  resource.extend({ action: z.enum(["add", "update", "rotate"]), value: z.record(z.string(), z.unknown()) }),
]);
export type CredentialCommand = z.infer<typeof credential_command>;
export const credential_result = z.strictObject({
  kind: z.literal("credentials"), purpose: credential_purpose,
  records: z.array(z.strictObject({ id: provider_name, status: z.enum(["configured", "disabled", "deleted"]),
    kind: z.enum(["messages", "backpack_read", "hyperliquid_testnet_signing", "hyperliquid_mainnet_signing", "telegram"]),
    version: z.int().positive().optional(), bot_id: z.string().regex(/^\d+$/).optional() })),
});
