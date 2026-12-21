import { computeAddress } from "ethers";
import { z } from "zod";
import { testnet_address } from "../contracts/hl-testnet.js";
import { open_private_json } from "./private-json.js";

export const exchange_credential_purpose = "exchange";
const backpack_key = z.string().regex(/^[A-Za-z0-9+/_-]{43}=?$/u);

export const exchange_credential = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("backpack_read"),
    external_account_id: z.string().refine(id => id.trim().length > 0),
    api_key: backpack_key,
    api_secret: backpack_key,
  }).refine(record => !record.external_account_id.includes(record.api_key.replace(/=$/u, ""))
    && !record.external_account_id.includes(record.api_secret.replace(/=$/u, ""))),
  z.strictObject({
    kind: z.literal(["hyperliquid_testnet_signing", "hyperliquid_mainnet_signing"]),
    signing_key: z.string().regex(/^0x[0-9a-fA-F]{64}$/u),
  }),
]);
export type ExchangeCredential = z.infer<typeof exchange_credential>;

export function is_exchange_credential_id(id: string, credential: ExchangeCredential): boolean {
  if (credential.kind === "backpack_read") return z.uuid().safeParse(id).success && id === id.toLowerCase();
  if (!testnet_address.safeParse(id).success) return false;
  try { return computeAddress(credential.signing_key).toLowerCase() === id; }
  catch { return false; }
}

export function get_exchange_credential(directory: string, id: string): ExchangeCredential | undefined {
  try {
    const credential = exchange_credential.safeParse(open_private_json(directory, exchange_credential_purpose).get(id));
    if (credential.success) return credential.data;
  } catch { return undefined; }
}
