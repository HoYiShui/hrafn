import { credential_path } from "../../contracts/credentials.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { on } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ApiConfig } from "../../bootstrap/config.js";
import { is_exchange_management_path } from "../../contracts/exchange-connections.js";
import { is_model_management_path } from "../../contracts/model-config.js";
import { is_provider_management_path } from "../../contracts/model-provider.js";
import { is_preference_management_path } from "../../contracts/preferences.js";
import { is_telegram_management_path } from "../../contracts/telegram-config.js";
import { parse_json_with_unique_keys } from "../../contracts/strict-json.js";
import { max_body_bytes } from "./protocol.js";

const request_deadline_ms = 3000;

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export type ApiRequest = Readonly<{
  method: string | undefined;
  pathname: string;
  has_query: boolean;
  search_params: URLSearchParams;
  signal: AbortSignal;
  get_header(name: string): string | undefined;
  read_json(): Promise<unknown>;
  read_json_text(): Promise<string>;
}>;

export type HttpRouteRequest = ApiRequest & Readonly<{
  extend_response_deadline_by(additional_ms: number): void;
}>;

export type ApiResponse = Readonly<{ status: number; body: object }>;

export function reject_http(status: number, code: string): never {
  throw new HttpError(status, code);
}

function hash_header(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function write_response(res: ServerResponse, status: number, body: object, close = false): void {
  if (res.destroyed || res.writableEnded) return;
  const json = JSON.stringify({ schema_version: 1, ...body });
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(json),
    "Cache-Control": "no-store",
    ...(close && { Connection: "close" }),
    ...(status === 401 && { "WWW-Authenticate": "Bearer" }),
  });
  res.end(json);
}

async function read_json_text(req: IncomingMessage, res: ServerResponse, signal: AbortSignal): Promise<string> {
  const length = req.headers["content-length"];
  if (length !== undefined && Number(length) > max_body_bytes) reject_http(413, "BODY_TOO_LARGE");
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    reject_http(415, "UNSUPPORTED_MEDIA_TYPE");
  }
  signal.throwIfAborted();
  if (req.headers.expect?.toLowerCase() === "100-continue") res.writeContinue();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const [chunk] of on(req, "data", { close: ["end"], signal, highWaterMark: 4, lowWaterMark: 1 })) {
    signal.throwIfAborted();
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > max_body_bytes) reject_http(413, "BODY_TOO_LARGE");
    chunks.push(data);
  }
  signal.throwIfAborted();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
  } catch {
    return reject_http(400, "INVALID_JSON");
  }
}

export async function start_http(
  config: Extract<ApiConfig, { kind: "enabled" }>,
  route: (request: HttpRouteRequest) => Promise<ApiResponse>,
  shutdown: AbortSignal,
) {
  const api_auth = config.auth_token && hash_header(`Bearer ${config.auth_token}`);
  const preference_auth = config.config_auth_token && hash_header(`Bearer ${config.config_auth_token}`);
  const active = new Set<Promise<void>>();

  async function respond(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = req.url;
    const query_start = target?.indexOf("?") ?? -1;
    const pathname = query_start === -1 ? target : target?.slice(0, query_start);
    const is_management = pathname && (pathname === credential_path || is_preference_management_path(pathname) || is_model_management_path(pathname)
      || is_exchange_management_path(pathname) || is_telegram_management_path(pathname) || is_provider_management_path(pathname));
    const expected = is_management ? preference_auth : api_auth;
    const auth = req.headersDistinct.authorization;
    if (!expected || auth?.length !== 1 || auth[0] === undefined || !timingSafeEqual(hash_header(auth[0]), expected)) {
      write_response(res, 401, { error: { code: "UNAUTHORIZED" } }, true);
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, shutdown]);
    const model_call = pathname === "/v1/model/invoke" || (req.method === "POST" &&
      /^\/v1\/sessions\/[^/]+\/studies\/[^/]+\/forecast$/.test(pathname ?? ""));
    const started_at = performance.now();
    let response_timeout_ms = model_call ? 304000 : request_deadline_ms;
    if (model_call) res.setTimeout(response_timeout_ms + 1000);
    function expire_request() {
      controller.abort();
      write_response(res, 408, { error: { code: "REQUEST_TIMEOUT" } }, true);
    }
    let deadline = setTimeout(expire_request, response_timeout_ms);
    res.once("close", () => controller.abort());
    try {
      if (req.headers.expect && req.headers.expect.toLowerCase() !== "100-continue") {
        reject_http(417, "EXPECTATION_FAILED");
      }
      if (!pathname || !target?.startsWith("/") || target.startsWith("//") || target.includes("\\") || target.includes("#")) {
        reject_http(400, "INVALID_REQUEST");
      }
      signal.throwIfAborted();
      const search = query_start === -1 ? "" : target.slice(query_start);
      try {
        decodeURIComponent(search);
      } catch {
        reject_http(400, "INVALID_REQUEST");
      }
      const response = await route({
        method: req.method,
        pathname,
        has_query: search.length > 1,
        search_params: new URLSearchParams(search),
        signal,
        extend_response_deadline_by(additional_ms) {
          response_timeout_ms += additional_ms;
          const remaining_ms = response_timeout_ms - (performance.now() - started_at);
          clearTimeout(deadline);
          deadline = setTimeout(expire_request, remaining_ms);
          res.setTimeout(remaining_ms + 1000);
        },
        get_header: (name) => req.headersDistinct[name]?.length === 1 ? req.headersDistinct[name][0] : undefined,
        read_json_text: () => read_json_text(req, res, signal),
        read_json: async () => {
          const text = await read_json_text(req, res, signal);
          try { return parse_json_with_unique_keys(text); }
          catch { reject_http(400, "INVALID_JSON"); }
        },
      });
      signal.throwIfAborted();
      write_response(res, response.status, response.body, !req.complete);
    } catch (error) {
      if (signal.aborted) return;
      const failure = error instanceof HttpError ? error : new HttpError(503, "CORE_UNAVAILABLE");
      write_response(res, failure.status, { error: { code: failure.code } }, true);
    } finally {
      clearTimeout(deadline);
    }
  }

  function dispatch(req: IncomingMessage, res: ServerResponse): void {
    const task = respond(req, res);
    active.add(task);
    void task.then(() => active.delete(task), () => {
      active.delete(task);
      res.destroy();
    });
  }

  const server = createServer({
    headersTimeout: 2000, requestTimeout: 5000, connectionsCheckingInterval: 250,
    maxHeaderSize: 8192, keepAliveTimeout: 1000,
  }, dispatch);
  server.setTimeout(5500, (socket) => socket.destroy());
  server.on("checkContinue", dispatch);
  server.on("checkExpectation", dispatch);
  server.on("clientError", (error, socket) => {
    if (!socket.writable) return socket.destroy();
    const code = "code" in error ? error.code : undefined;
    const status = code === "HPE_HEADER_OVERFLOW" ? "431 Request Header Fields Too Large"
      : code === "ERR_HTTP_REQUEST_TIMEOUT" ? "408 Request Timeout" : "400 Bad Request";
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return async function stop_http(): Promise<void> {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await Promise.allSettled(active);
  };
}
