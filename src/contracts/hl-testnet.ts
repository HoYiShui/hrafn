import { createHash } from "node:crypto";
import { z } from "zod";
import { parse_json_with_unique_keys } from "./strict-json.js";

export const hl_network = z.enum(["MAINNET", "TESTNET"]);
export type HlNetwork = z.infer<typeof hl_network>;

export function get_hl_network(network: HlNetwork = "TESTNET") {
  return network === "MAINNET" ? "mainnet" : "testnet";
}

export const testnet_address = z.string().regex(/^0x[0-9a-f]{40}$/u);
const positive_decimal = z.string().regex(/^\d{1,30}(?:\.\d{1,18})?$/u).refine(value => /[1-9]/u.test(value));
export const testnet_grant = z.strictObject({
  grant_ref: z.uuid(), account_ref: z.uuid(), account_address: testnet_address, signer_address: testnet_address,
  read_revision: z.int().positive(), starts_at_ms: z.int().nonnegative(), expires_at_ms: z.int().positive().max(8_640_000_000_000_000),
  market: z.string().regex(/^[A-Z][A-Z0-9]{0,31}$/u),
  max_order_usdc: positive_decimal, max_total_usdc: positive_decimal, max_actions: z.int().min(1).max(20),
  allow_cancel: z.boolean(), allow_protection: z.boolean().optional(),
  connection_ref: z.uuid().optional(), network: hl_network.optional(),
}).refine(grant => grant.account_address !== grant.signer_address && grant.expires_at_ms > grant.starts_at_ms
  && grant.expires_at_ms - grant.starts_at_ms <= 3_600_000
  && (grant.network !== "MAINNET" || grant.connection_ref !== undefined));
export type TestnetGrant = z.infer<typeof testnet_grant>;

const testnet_shared_grants = z.array(testnet_grant).min(1).refine(grants => {
  const [first] = grants;
  return first !== undefined && new Set(grants.map(grant => grant.account_ref)).size === grants.length
    && new Set(grants.map(grant => grant.account_address)).size === grants.length
    && grants.every(grant => get_hl_network(grant.network) === get_hl_network(first.network)
      && grant.signer_address === first.signer_address && grant.connection_ref === first.connection_ref);
});
export const testnet_grants = z.union([testnet_grant, testnet_shared_grants]);
export type TestnetGrants = z.infer<typeof testnet_grants>;

export function get_testnet_grant(grants: TestnetGrants | undefined, account_ref: string): TestnetGrant | undefined {
  if (Array.isArray(grants)) return grants.find(grant => grant.account_ref === account_ref);
  return grants?.account_ref === account_ref ? grants : undefined;
}

const grant_config = z.string().transform((text, ctx) => {
  try {
    const grants = testnet_grants.parse(parse_json_with_unique_keys(text));
    if (!Array.isArray(grants) || grants[0]?.connection_ref !== undefined) return grants;
  } catch { /* Return only the generic configuration issue below. */ }
  ctx.issues.push({ code: "custom", input: undefined, message: "invalid Testnet grant" });
  return z.NEVER;
});

export const testnet_grant_config = grant_config.refine(grants => [grants].flat().every(grant => grant.network !== "MAINNET"));
export const mainnet_grant_config = grant_config.refine(grants => [grants].flat().every(grant => grant.network === "MAINNET"));

export const testnet_read_access = z.strictObject({ network: hl_network.optional(), account_ref: z.uuid(), account_address: testnet_address, read_revision: z.int().positive() });
export type TestnetReadAccess = z.infer<typeof testnet_read_access>;
const testnet_read_accesses = z.union([testnet_read_access, z.array(testnet_read_access).min(1).refine(accesses =>
  new Set(accesses.map(access => access.account_ref)).size === accesses.length
  && new Set(accesses.map(access => access.account_address)).size === accesses.length)]);
const read_config = z.string().transform((text, ctx) => {
  try { return testnet_read_accesses.parse(parse_json_with_unique_keys(text)); }
  catch {
    ctx.issues.push({ code: "custom", input: undefined, message: "invalid Testnet read access" });
    return z.NEVER;
  }
});

export const testnet_read_config = read_config.refine(entries => [entries].flat().every(entry => entry.network !== "MAINNET"));
export const mainnet_read_config = read_config.refine(entries => [entries].flat().every(entry => entry.network === "MAINNET"));

export const testnet_basis = z.strictObject({ network: hl_network.optional(), grant_ref: z.uuid(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/u) });
export function build_testnet_basis(grant: TestnetGrant): z.infer<typeof testnet_basis> {
  const parsed = testnet_grant.parse(grant);
  // Keep historical Testnet fingerprints stable when its default is spelled out.
  if (parsed.network === "TESTNET") delete parsed.network;
  return { grant_ref: grant.grant_ref, ...(parsed.network && { network: parsed.network }),
    fingerprint: createHash("sha256").update(JSON.stringify(parsed)).digest("hex") };
}

export function get_hl_mode(network: HlNetwork = "TESTNET") {
  return `hyperliquid_${get_hl_network(network)}` as const;
}

export const testnet_job = JSON.stringify({ mode: get_hl_mode() });
export const mainnet_job = JSON.stringify({ mode: get_hl_mode("MAINNET") });
export function get_hl_job(network: HlNetwork = "TESTNET") {
  return network === "MAINNET" ? mainnet_job : testnet_job;
}
