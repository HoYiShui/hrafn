import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { simulator_account_id } from "../../../src/adapters/exchanges/simulator/protocol.js";
import { open_ledger_for_tests } from "./ledger.js";
import { control_command, credentials, is_open_order_for_tests, list_order_events_for_tests, loopback, order_ref, submission,
  type ControlReply, type SimOrderRef,
} from "./protocol.js";

function reply(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function read_submission(req: IncomingMessage) {
  req.setEncoding("utf8");
  let text = "";
  for await (const chunk of req) {
    if (typeof chunk !== "string" || text.length > 2_048) continue;
    text += chunk.slice(0, 2_049 - text.length);
  }
  if (text.length > 2_048) return;
  try {
    const value: unknown = JSON.parse(text);
    const parsed = submission.safeParse(value);
    if (parsed.success) return parsed.data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

function ref_key(ref: SimOrderRef): string {
  return `${ref.account_id}/${ref.client_order_id}`;
}

if (!process.send) throw new Error("Launch the simulator through its test fixture");
process.once("message", (message: unknown) => {
  const { send_token, read_token } = credentials.parse(message);
  const ledger = open_ledger_for_tests();
  const deferred_replies = new Map<string, ServerResponse>();

  async function serve(req: IncomingMessage, res: ServerResponse) {
    const target = req.url ?? "";
    if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\")) return reply(res, 400, {});
    const url = new URL(target, `http://${loopback}`);
    if (req.method === "POST" && url.pathname === "/submit") {
      if (req.headers.authorization !== `Bearer ${send_token}`) return reply(res, 403, {});
      const request = await read_submission(req);
      if (request === undefined) return reply(res, 400, {});
      const result = ledger.record_submission(request);
      switch (result.kind) {
        case "conflict": return reply(res, 409, {});
        case "insufficient_account_capacity": return reply(res, 422, {});
        case "drop_reply": return res.destroy();
        case "deferred": {
          const key = ref_key(request);
          const { receipt_id } = result;
          function record_peer_close() {
            if (process.connected && !res.writableFinished) ledger.record_peer_close(receipt_id);
          }
          if (res.destroyed) {
            record_peer_close();
          } else {
            deferred_replies.set(key, res);
            res.once("close", () => {
              deferred_replies.delete(key);
              record_peer_close();
            });
          }
          return;
        }
        default: return reply(res, 200, result);
      }
    }
    if (req.method === "GET" && url.pathname === "/account") {
      if (req.headers.authorization !== `Bearer ${send_token}`) return reply(res, 403, {});
      const account = simulator_account_id.safeParse(url.searchParams.get("account_id"));
      if (!account.success || url.searchParams.size !== 1) return reply(res, 400, {});
      return reply(res, 200, ledger.get_account(account.data));
    }
    if (req.method === "GET" && ["/history", "/open", "/events"].includes(url.pathname)) {
      if (req.headers.authorization !== `Bearer ${read_token}`) return reply(res, 403, {});
      const parsed = order_ref.safeParse(Object.fromEntries(url.searchParams));
      if (!parsed.success || [...url.searchParams].length !== 2) return reply(res, 400, {});
      const visible = ledger.get_visible_order(parsed.data);
      if (url.pathname === "/open") {
        return reply(res, 200, visible && is_open_order_for_tests(visible.order) ? visible.order : null);
      }
      if (url.pathname === "/events") {
        return reply(res, 200, visible
          ? list_order_events_for_tests(visible.initial, ledger.list_fills(visible.order.order_id), visible.updates)
          : []);
      }
      const observed_at_ms = Date.now();
      return reply(res, 200, visible
        ? { kind: "found", observed_at_ms, visible_at_ms: visible.visible_at_ms, order: visible.order,
          fills: ledger.list_fills(visible.order.order_id) }
        : { kind: "unknown", observed_at_ms });
    }
    return reply(res, 404, {});
  }

  const server = createServer((req, res) => {
    void serve(req, res).catch((error: unknown) => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else reply(res, 500, {});
      process.stderr.write(`Simulator request failed: ${error instanceof Error ? error.name : "unknown error"}\n`);
    });
  });
  server.listen(0, loopback, () => {
    const address = server.address();
    if (!address || typeof address === "string" || address.address !== loopback) {
      throw new Error("Simulator must listen on the IPv4 loopback address");
    }
    process.send?.({ kind: "ready", port: address.port });
  });
  process.on("message", (raw: unknown) => {
    const command = control_command.parse(raw);
    const { request_id } = command;
    if (command.kind === "inspect") {
      process.send?.({ kind: "inspected", request_id, snapshot: ledger.inspect_ledger() } satisfies ControlReply);
      return;
    }
    if (command.kind === "fill_next") {
      process.send?.({ ...ledger.fill_next_for_tests(command.ref, command.next), request_id } satisfies ControlReply);
      return;
    }
    if (command.kind === "cancel_remaining") {
      process.send?.({ ...ledger.cancel_remaining_for_tests(command.ref), request_id } satisfies ControlReply);
      return;
    }
    const released = ledger.release_order(command.ref);
    if (released.kind !== "released") {
      process.send?.({ ...released, request_id } satisfies ControlReply);
      return;
    }
    const response = deferred_replies.get(ref_key(command.ref));
    if (response && !response.destroyed && !response.writableEnded) {
      reply(response, 200, { kind: "accepted", order_id: released.order_id, duplicate: false });
    }
    process.send?.({ kind: "released", request_id } satisfies ControlReply);
  });
  process.once("disconnect", () => {
    server.close(() => ledger.close());
    server.closeAllConnections();
  });
});
