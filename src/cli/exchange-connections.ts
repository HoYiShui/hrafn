import { account_directory, account_directory_path, exchange_change, exchange_config_status, exchange_directory, exchange_edit,
  exchange_import_path, exchange_path, exchange_preview, exchange_receipt, exchange_status_path } from "../contracts/exchange-connections.js";
import { build_config_request, parse_config_confirmation, parse_config_flags, parse_config_scope } from "./config-request.js";

const confirmation = "(--dry-run | --confirm --expected-version <n> --preview-id <id> --request-id <id>)";
export const exchange_usage = `exchange list [--scope <global|session:id>]
  pnpm --silent hrafn exchange connect hyperliquid --network <MAINNET|TESTNET> --master <address> ${confirmation}
  pnpm --silent hrafn exchange sync <connection_ref> ${confirmation}
  pnpm --silent hrafn exchange disable <connection_ref> ${confirmation}`;
export const exchange_config_usage = `config status exchange [--scope <global|session:id>]
  pnpm --silent hrafn config import exchange [--master <address>] ${confirmation}`;
const kind = "exchange-config";

function parse_directory_options(args: string[], path: string, schema: typeof account_directory | typeof exchange_directory | typeof exchange_config_status) {
  const options = build_config_request(kind, path, schema);
  if (args.length === 0) return options;
  const [flag, selector] = args;
  if (args.length === 2 && flag === "--scope" && parse_config_scope(selector).success) return { ...options, scope: selector };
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
  const values = parse_config_flags(flags, { master: { type: "string", multiple: true }, network: { type: "string", multiple: true } });
  if (!values) return;
  const master_address = values.master?.[0];
  if ((action !== "connect" && values.network) || (action !== "connect" && !importing && master_address !== undefined)) return;
  const edit = exchange_edit.safeParse(importing ? { action, master_address }
    : action === "connect" ? { action, target: { exchange: target, network: values.network?.[0], master_address } }
    : { action, connection_ref: target });
  if (!edit.success) return;
  const state = parse_config_confirmation(values);
  if (!state) return;
  const path = importing ? exchange_import_path : exchange_path;
  if (state.kind === "preview") return build_config_request(kind, `${path}/preview`, exchange_preview, { input: edit.data });
  const change = exchange_change.safeParse({ edit: edit.data, ...state.fields });
  if (change.success) return build_config_request(kind, path, exchange_receipt, { input: change.data, id: state.id });
}
