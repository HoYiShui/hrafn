import { z } from "zod";

export const read_account_identity = z.strictObject({ account_ref: z.uuid(), exchange: z.enum(["hyperliquid", "backpack"]),
  network: z.enum(["MAINNET", "TESTNET", "replay"]), external_account_id: z.string().min(1) });

export const read_grant_revision = z.int().nonnegative();
export const read_grant_action = z.enum(["grant", "revoke"]);
export const read_grant_confirmation = z.strictObject({ action: read_grant_action,
  expected_revision: read_grant_revision, confirmed: z.literal(true) });

export const read_grant_view = read_account_identity.omit({ external_account_id: true }).extend({
  kind: z.literal("account_read_authorization"), account_facts: z.boolean(), revision: read_grant_revision,
  can_grant: z.boolean(),
});
