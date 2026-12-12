import type { IncomingMessage } from "node:http";
import { Agent, request, type AgentOptions } from "node:https";
import { setTimeout as wait } from "node:timers/promises";
import { TLSSocket } from "node:tls";

const handshake_timeout_ms = 2300;
const reconnect_delays_ms = [150, 300, 600];
const connection_budget_ms = 10_500;

type PostAttempt = { kind: "response"; response: IncomingMessage } | { kind: "reconnect" };

function post_https_once(
  agent: Agent, url: URL, body: string, signal: AbortSignal, response_timeout_ms: number,
): Promise<PostAttempt> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const req = request(url, {
      agent, signal, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (response) => resolve({ kind: "response", response }));
    const handshake_timeout = new Error("Telegram TLS handshake timed out");
    let timer = setTimeout(() => req.destroy(handshake_timeout), handshake_timeout_ms);
    let handshaking = false;

    req.once("close", () => clearTimeout(timer));
    req.once("error", (error: NodeJS.ErrnoException) => {
      if (handshaking && !signal.aborted
          && (error === handshake_timeout || error.code === "ECONNRESET" || error.code === "ETIMEDOUT")) {
        resolve({ kind: "reconnect" });
      } else {
        reject(error);
      }
    });
    req.once("socket", (socket) => {
      if (!(socket instanceof TLSSocket)) {
        req.destroy(new Error("Expected a Telegram TLS socket"));
        return;
      }
      const send = () => {
        handshaking = false;
        if (signal.aborted || req.destroyed) return;
        if (!socket.authorized) {
          req.destroy(new Error("Telegram TLS authentication failed"));
          return;
        }
        clearTimeout(timer);
        timer = setTimeout(() => req.destroy(new Error("Telegram HTTPS response timed out")), response_timeout_ms);
        req.end(body);
      };
      if (socket.authorized || req.reusedSocket) {
        send();
      } else {
        // Only send on a verified socket. Until then ClientRequest has no HTTP bytes to flush.
        handshaking = true;
        socket.once("secureConnect", send);
        req.once("close", () => socket.off("secureConnect", send));
      }
    });
  });
}

export function create_telegram_https_transport(ca?: AgentOptions["ca"]) {
  const agent = new Agent({ keepAlive: true, rejectUnauthorized: true, ca });
  return async (url: URL, body: string, signal: AbortSignal, response_timeout_ms: number) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(connection_budget_ms + response_timeout_ms)]);
    let attempt = await post_https_once(agent, url, body, deadline, response_timeout_ms);
    for (const delay of reconnect_delays_ms) {
      if (attempt.kind === "response") return attempt.response;
      await wait(delay, undefined, { signal: deadline });
      attempt = await post_https_once(agent, url, body, deadline, response_timeout_ms);
    }
    if (attempt.kind === "response") return attempt.response;
  };
}
