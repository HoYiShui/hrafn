import { request } from "node:http";
import { events, history, loopback, order, submission_reply,
  type Access, type SimOrderRef, type Submission,
} from "./protocol.js";

export class SimulatorHttpError extends Error {
  constructor(readonly status: number) {
    super(`Simulator HTTP ${status}`);
  }
}

async function request_json(access: Access<"send" | "read">, path: string, body?: Submission, signal?: AbortSignal) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const deadline = AbortSignal.timeout(10_000);
  const req = request({
    hostname: loopback, port: access.port, path, agent: false,
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${access.token}` },
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  const closed = new Promise<void>(resolve => { req.once("close", resolve); });
  try {
    return await new Promise<unknown>((resolve, reject) => {
      req.on("error", reject);
      req.once("response", res => {
        res.setEncoding("utf8");
        let text = "";
        res.on("data", chunk => { text += chunk; });
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new SimulatorHttpError(res.statusCode ?? 0));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch (error) {
            reject(error);
          }
        });
      });
      req.end(payload);
    });
  } finally {
    await closed;
  }
}

function assert_order_ref(actual: SimOrderRef, expected: SimOrderRef) {
  if (actual.account_id !== expected.account_id || actual.client_order_id !== expected.client_order_id) {
    throw new Error("Simulator response has an unexpected order reference");
  }
}

export function create_sender_for_tests(access: Access<"send">) {
  return {
    async submit_order(submission: Submission, signal?: AbortSignal) {
      return submission_reply.parse(await request_json(access, "/submit", submission, signal));
    },
  };
}

export function create_reader_for_tests(access: Access<"read">) {
  function get(path: string, { account_id, client_order_id }: SimOrderRef) {
    return request_json(access, `${path}?${new URLSearchParams({ account_id, client_order_id })}`);
  }
  return {
    async get_history(ref: SimOrderRef) {
      const response = history.parse(await get("/history", ref));
      if (response.kind === "found") assert_order_ref(response.order, ref);
      return response;
    },
    async get_open_order(ref: SimOrderRef) {
      const response = order.nullable().parse(await get("/open", ref));
      if (response) assert_order_ref(response, ref);
      return response;
    },
    async list_events(ref: SimOrderRef) {
      const response = events.parse(await get("/events", ref));
      for (const event of response) assert_order_ref(event, ref);
      return response;
    },
  };
}
