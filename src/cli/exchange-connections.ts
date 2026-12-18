import { parseArgs } from "node:util";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { account_directory, account_directory_path, exchange_change, exchange_config_status, exchange_directory, exchange_edit,
  exchange_import_path, exchange_path, exchange_preview, exchange_receipt, exchange_status_path } from "../contracts/exchange-connections.js";
import { preference_scope } from "../contracts/preferences.js";

const confirmation = "(--dry-run | --confirm --expected-version <n> --preview-id <id> --request-id <id>)";
export const exchange_usage = `exchange list [--scope <global|session:id>]
  pnpm --silent hrafn exchange connect hyperliquid --network <MAINNET|TESTNET> --master <address> ${confirmation}
  pnpm --silent hrafn exchange sync <connection_ref> ${confirmation}
  pnpm --silent hrafn exchange disable <connection_ref> ${confirmation}`;
export const exchange_config_usage = `config status exchange [--scope <global|session:id>]
  pnpm --silent hrafn config import exchange [--master <address>] ${confirmation}`;

function parse_directory_options(args: string[], path: string, schema: typeof account_directory | typeof exchange_directory | typeof exchange_config_status) {
  if (args.length === 0) return { kind: "exchange-config" as const, path, schema };
  const [flag, selector] = args;
  if (args.length !== 2 || flag !== "--scope") return;
  const scope = preference_scope.safeParse(selector === "global" ? { kind: "global" }
    : { kind: "session", session_ref: /^session:([^:]+)$/.exec(selector ?? "")?.[1] });
  if (scope.success) return { kind: "exchange-config" as const, path, schema, scope: selector };
}

export function parse_exchange_options(command: "account" | "exchange" | "config", args: string[]) {
  const [action, target, ...flags] = args;
  if (command === "account") return action === "list"
    ? parse_directory_options(args.slice(1), account_directory_path, account_directory) : undefined;
  if (command === "exchange" && action === "list") return parse_directory_options(args.slice(1), exchange_path, exchange_directory);
  if (command === "config" && action === "status" && target === "exchange") {
    return parse_directory_options(flags, exchange_status_path, exchange_config_status);
  }
  const importing = command === "config" && action === "import" && target === "exchange";
  if (!importing && !(command === "exchange" && ["connect", "sync", "disable"].includes(action ?? ""))) return;
  const { values } = parseArgs({ args: flags, options: {
    "request-id": { type: "string", multiple: true }, "expected-version": { type: "string", multiple: true },
    "preview-id": { type: "string", multiple: true }, confirm: { type: "boolean", multiple: true },
    "dry-run": { type: "boolean", multiple: true }, master: { type: "string", multiple: true }, network: { type: "string", multiple: true },
  } });
  if (Object.values(values).some(entries => entries.length !== 1)) return;
  const master_address = values.master?.[0];
  if ((action !== "connect" && values.network) || (action !== "connect" && !importing && master_address !== undefined)) return;
  const edit = exchange_edit.safeParse(importing ? { action, master_address }
    : action === "connect" ? { action, target: { exchange: target, network: values.network?.[0], master_address } }
    : { action, connection_ref: target });
  if (!edit.success) return;
  const path = importing ? exchange_import_path : exchange_path;
  if (values["dry-run"]?.[0]) {
    if (values.confirm || values["expected-version"] || values["preview-id"] || values["request-id"]) return;
    return { kind: "exchange-config" as const, path: `${path}/preview`, schema: exchange_preview, body: JSON.stringify(edit.data) };
  }
  const id = request_id.safeParse(values["request-id"]?.[0]);
  const version = values["expected-version"]?.[0];
  if (!id.success || !version || !/^(0|[1-9][0-9]*)$/.test(version)) return;
  const change = exchange_change.safeParse({ edit: edit.data, confirmed: values.confirm?.[0], expected_version: Number(version),
    preview_id: values["preview-id"]?.[0] });
  if (!change.success) return;
  return { kind: "exchange-config" as const, path, schema: exchange_receipt, body: JSON.stringify(change.data), id: id.data };
}
