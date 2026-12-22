import { request as http } from "node:http";
import { request as https } from "node:https";
import { createPrivateKey, sign } from "node:crypto";
import type { Exchange } from "./market.js";

type Network = "MAINNET" | "TESTNET";
export type Target = { kind: "exchange"; network: Network } | { kind: "replay"; port: number; network?: Network };
type Query = { kind: "market"; exchange: Exchange }
  | { kind: "clearinghouseState" | "openOrders" | "subAccounts" | "userRole" | "userAbstraction" | "spotClearinghouseState";
    exchange: "hyperliquid"; address: string }
  | { kind: "balanceQuery" | "positionQuery"; exchange: "backpack"; key: string; secret: string };

function get_hyperliquid_host(network: Network) {
  return network === "MAINNET" ? "api.hyperliquid.xyz" : "api.hyperliquid-testnet.xyz";
}

export function get_stream_url(target: Target, exchange: Exchange) {
  if (target.kind === "replay") return `ws://127.0.0.1:${target.port}/`;
  if (exchange === "hyperliquid") return `wss://${get_hyperliquid_host(target.network)}/ws`;
  if (target.network !== "MAINNET") throw new Error("Backpack network unavailable");
  return "wss://ws.backpack.exchange/";
}

function build_query(query: Query) {
  if (query.exchange === "hyperliquid") {
    const payload = query.kind === "market" ? { type: "l2Book", coin: "BTC" } : { type: query.kind, user: query.address };
    return { path: "/info", body: JSON.stringify(payload), headers: { "Content-Type": "application/json" } };
  }
  if (query.kind === "market") return { path: "/api/v1/depth?symbol=BTC_USDC&limit=5", body: undefined, headers: {} };
  const timestamp = String(Date.now());
  const seed = Buffer.from(query.secret, "base64");
  if (seed.length !== 32 || Buffer.from(query.key, "base64").length !== 32) throw new Error("Invalid read credential");
  const key = createPrivateKey({ type: "pkcs8", format: "der",
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]) });
  const message = `instruction=${query.kind}&timestamp=${timestamp}&window=5000`;
  const signature = sign(null, Buffer.from(message), key).toString("base64");
  return { path: query.kind === "balanceQuery" ? "/api/v1/capital" : "/api/v1/position", body: undefined,
    headers: { "X-API-Key": query.key, "X-Timestamp": timestamp, "X-Window": "5000", "X-Signature": signature } };
}

export async function read_exchange(target: Target, query: Query, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (target.kind === "exchange" && query.exchange === "backpack" && target.network !== "MAINNET") {
    throw new Error("Backpack network unavailable");
  }
  const { path, headers, body } = build_query(query);
  const endpoint = target.kind === "replay" ? { hostname: "127.0.0.1", port: target.port }
    : { hostname: query.exchange === "hyperliquid" ? get_hyperliquid_host(target.network) : "api.backpack.exchange" };
  const request = target.kind === "replay" ? http : https;
  return new Promise((resolve, reject) => {
    const req = request({ ...endpoint, method: body ? "POST" : "GET", path, headers, agent: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) }, response => {
      response.on("error", reject);
      if (response.statusCode !== 200) {
        reject(new Error("Unexpected exchange status"));
        response.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 256 * 1024) response.destroy(new Error("Exchange response too large"));
        else chunks.push(chunk);
      });
      response.on("end", () => {
        try { resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
        catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
