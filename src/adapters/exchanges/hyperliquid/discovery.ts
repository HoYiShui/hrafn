import { z } from "zod";
import { discovered_account, exchange_account_alias, wallet_address } from "../../../contracts/exchange-connections.js";
import { read_exchange, type Target } from "../transport.js";
import { parse_exchange_json } from "../wire.js";

const sub_accounts = z.array(z.object({ name: exchange_account_alias, subAccountUser: wallet_address, master: wallet_address })).max(1000).nullable();
const user_role = z.object({ role: z.string() });

export async function is_hyperliquid_master(target: Target, address: string, signal: AbortSignal): Promise<boolean> {
  const response = await read_exchange(target, { kind: "userRole", exchange: "hyperliquid", address }, signal);
  return user_role.parse(parse_exchange_json(response)).role === "user";
}

export async function list_hyperliquid_sub_accounts(target: Target, address: string, signal: AbortSignal) {
  const response = await read_exchange(target, { kind: "subAccounts", exchange: "hyperliquid", address }, signal);
  const rows = sub_accounts.parse(parse_exchange_json(response)) ?? [];
  const accounts = new Map<string, z.infer<typeof discovered_account>>();
  for (const { master, subAccountUser, name } of rows) {
    const prior = accounts.get(subAccountUser);
    if (master !== address || subAccountUser === address || (prior && prior.alias !== name)) throw new Error("Invalid sub-account ownership");
    accounts.set(subAccountUser, { address: subAccountUser, alias: name });
  }
  return [...accounts.values()];
}
