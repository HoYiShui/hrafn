import { z } from "zod";
import type { AccountRef, TimestampMs } from "../../../contracts/protocols.js";
import { parse_timestamp_ms } from "../../../contracts/parsers.js";

export const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(value => value.toLowerCase());
export const cloid = z.string().regex(/^0x[0-9a-fA-F]{32}$/).transform(value => value.toLowerCase());
export const timestamp_ms = z.custom<TimestampMs>(value => parse_timestamp_ms(value).kind === "ok");
export const native_id = z.string().regex(/^(?:0|[1-9]\d{0,19})$/)
  .refine(value => value.length < 20 || value <= "18446744073709551615");
export const market = z.string().regex(/^[A-Z][A-Z0-9]{0,31}$/);

export const account_id = z.custom<AccountRef>(value => z.uuid().safeParse(value).success);
export const network = z.enum(["mainnet", "testnet", "replay"]);
export const account_scope = z.strictObject({
  exchange: z.literal("hyperliquid"),
  account_id,
  network,
  external_account_id: address,
}).readonly();
export type AccountScope = z.output<typeof account_scope>;

export function is_same_account(left: AccountScope, right: AccountScope): boolean {
  return left.account_id === right.account_id && left.network === right.network &&
    left.external_account_id === right.external_account_id;
}

// The account fixes venue and network. Only the default perpetual DEX is supported.
export const exchange_namespace = "perp";
export const order_lookup = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("oid"), value: native_id }),
  z.strictObject({ kind: z.literal("cloid"), value: cloid }),
]);
export type OrderLookup = z.output<typeof order_lookup>;
