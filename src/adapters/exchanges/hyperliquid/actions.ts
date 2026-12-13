import { createHash } from "node:crypto";
import { z } from "zod";
import type { OrderIntent } from "../../../contracts/protocols.js";
import { positive_decimal } from "./native.js";
import { account_scope, address, is_same_account, market, network, order_lookup, type AccountScope } from "./scope.js";

const role = z.enum(["parent", "take_profit", "stop_loss"]);
export type OrderRole = z.output<typeof role>;
const identity = z.strictObject({ item_ref: z.uuid(), operation_key: z.string().min(1).max(128) });
const account = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("direct"), scope: account_scope, signer_address: address }),
  z.strictObject({ kind: z.literal("vault_or_subaccount"), scope: account_scope, signer_address: address }),
]);
export type ExecutionAccount = z.output<typeof account>;

export const asset_meta = z.strictObject({ network, dex: z.literal(""),
  coin: market, index: z.int().min(0).max(9_999), szDecimals: z.int().min(0).max(6) });
const size = positive_decimal;
const protection = z.strictObject({ purpose: role.exclude(["parent"]), trigger_basis: z.literal("mark"),
  trigger_price: size, limit_price: size, quantity: size });
const place = z.strictObject({ market, side: z.enum(["buy", "sell"]),
  position_effect: z.enum(["increase", "reduce"]), quantity: size, limit_price: size,
  time_in_force: z.enum(["GTC", "IOC", "ALO"]), protections: z.array(protection).max(2) });
export type PerpPlace = z.input<typeof place> & Pick<Extract<OrderIntent, { action: "place" }>, "side" | "position_effect">;
export type PerpAsset = z.input<typeof asset_meta>;

const limit_tif = { GTC: "Gtc", IOC: "Ioc", ALO: "Alo" } as const;
type LimitTrigger = { readonly isMarket: false; readonly triggerPx: string; readonly tpsl: "tp" | "sl" };
type OrderType = { readonly limit: { readonly tif: typeof limit_tif[keyof typeof limit_tif] } }
  | { readonly trigger: LimitTrigger };
type OrderWire = Readonly<{ a: number; b: boolean; p: string; s: string; r: boolean; t: OrderType; c: string }>;
type OrderAction = Readonly<{ type: "order"; orders: readonly OrderWire[]; grouping: "na" | "normalTpsl" }>;
type CancelAction = Readonly<{ type: "cancel"; cancels: readonly [Readonly<{ a: number; o: bigint }>] }>
  | Readonly<{ type: "cancelByCloid"; cancels: readonly [Readonly<{ asset: number; cloid: string }>] }>;

export type PreparedAction = Readonly<{ account: ExecutionAccount; client_order_id: string } & (
  { kind: "place"; action: OrderAction; market: string; orders: readonly Readonly<{ role: OrderRole; wire: OrderWire }>[] } |
  { kind: "cancel"; action: CancelAction; target: z.output<typeof order_lookup>; market: string }
)>;

function encode_price(value: string, sz_decimals: number): string {
  const fraction = value.split(".")[1];
  if (fraction && (fraction.length > 6 - sz_decimals || value.replace(".", "").replace(/^0+/, "").length > 5)) {
    throw new Error("Unsupported Hyperliquid perpetual price precision");
  }
  return value;
}

function encode_size(value: string, sz_decimals: number): string {
  if ((value.split(".")[1]?.length ?? 0) > sz_decimals) throw new Error("Unsupported Hyperliquid size precision");
  return value;
}

function derive_client_order_id(scope: AccountScope, request: z.output<typeof identity>, operation: OrderRole | "cancel") {
  const fields = [scope.exchange, scope.network, scope.external_account_id, request.item_ref, request.operation_key, operation];
  const id = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
  return `0x${id.slice(0, 32)}`;
}

function build_order_wire(args: { asset: number; buy: boolean; price: string; quantity: string;
  reduce_only: boolean; type: OrderType; client_id: string }): OrderWire {
  const { asset, buy, price, quantity, reduce_only, type, client_id } = args;
  return Object.freeze({ a: asset, b: buy, p: price, s: quantity, r: reduce_only, t: type, c: client_id });
}

export function prepare_place_action(args: {
  account: ExecutionAccount; asset: PerpAsset; identity: z.input<typeof identity>; order: PerpPlace;
}): PreparedAction {
  const route = Object.freeze(account.parse(args.account));
  const request = identity.parse(args.identity);
  const asset = asset_meta.parse(args.asset);
  const order = place.parse(args.order);
  if (order.market !== asset.coin || asset.network !== route.scope.network) {
    throw new Error("Hyperliquid perpetual metadata does not match the order market and network");
  }
  const buy = order.side === "buy";
  const quantity = encode_size(order.quantity, asset.szDecimals);
  const client_order_id = derive_client_order_id(route.scope, request, "parent");
  const parent = Object.freeze({ role: role.enum.parent, wire: build_order_wire({ asset: asset.index, buy,
    price: encode_price(order.limit_price, asset.szDecimals), quantity, reduce_only: order.position_effect === "reduce",
    type: Object.freeze({ limit: Object.freeze({ tif: limit_tif[order.time_in_force] }) }), client_id: client_order_id }) });
  const children = order.protections.map(child => {
    if (order.position_effect !== "increase" || order.time_in_force !== "GTC" ||
        encode_size(child.quantity, asset.szDecimals) !== quantity ||
        order.protections.filter(entry => entry.purpose === child.purpose).length !== 1) {
      throw new Error("Unsupported Hyperliquid parent and protection arrangement");
    }
    const trigger = Object.freeze({ isMarket: false, triggerPx: encode_price(child.trigger_price, asset.szDecimals),
      tpsl: child.purpose === "take_profit" ? "tp" : "sl" } satisfies LimitTrigger);
    return Object.freeze({ role: child.purpose, wire: build_order_wire({ asset: asset.index, buy: !buy,
      price: encode_price(child.limit_price, asset.szDecimals), quantity, reduce_only: true,
      type: Object.freeze({ trigger }), client_id: derive_client_order_id(route.scope, request, child.purpose) }) });
  });
  const orders = Object.freeze([parent, ...children]);
  const action: OrderAction = Object.freeze({ type: "order", orders: Object.freeze(orders.map(entry => entry.wire)),
    grouping: children.length ? "normalTpsl" : "na" });
  return Object.freeze({ kind: "place", account: route, client_order_id, action, market: order.market, orders });
}

export function prepare_cancel_action(args: {
  account: ExecutionAccount; asset: PerpAsset; identity: z.input<typeof identity>;
  order: { scope: AccountScope; market: string; target: z.input<typeof order_lookup> };
}): PreparedAction {
  const route = Object.freeze(account.parse(args.account));
  const request = identity.parse(args.identity);
  const asset = asset_meta.parse(args.asset);
  const target = Object.freeze(order_lookup.parse(args.order.target));
  if (!is_same_account(route.scope, account_scope.parse(args.order.scope)) || asset.coin !== args.order.market ||
      asset.network !== route.scope.network) {
    throw new Error("Hyperliquid cancel target does not match the account and perpetual market");
  }
  const action: CancelAction = target.kind === "oid"
    ? Object.freeze({ type: "cancel", cancels: Object.freeze([Object.freeze({ a: asset.index, o: BigInt(target.value) })] as const) })
    : Object.freeze({ type: "cancelByCloid", cancels: Object.freeze([Object.freeze({ asset: asset.index, cloid: target.value })] as const) });
  return Object.freeze({ kind: "cancel", account: route, client_order_id: derive_client_order_id(route.scope, request, "cancel"),
    action, target, market: asset.coin });
}
