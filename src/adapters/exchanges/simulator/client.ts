import { request } from "node:http";
import {
  event_batch, has_event_order_ref, history, order_ref, simulator_account, simulator_account_id, simulator_host, simulator_port,
  simulator_token,
  submission, submission_capacity_error_body, submission_rejection, submission_reply, type SimOrderRef, type Submission,
} from "./protocol.js";

type SimulatorAccess = Readonly<{ port: number; token: string }>;

export class SimulatorHttpError extends Error {
  constructor(readonly status: number) {
    super(`Simulator HTTP ${status}`);
  }
}

export class SimulatorCapacityError extends SimulatorHttpError {
  readonly rejection = submission_rejection.parse({ kind: "rejected", reason: "insufficient_account_capacity", http_status: 422 });

  constructor() {
    super(422);
  }
}

function parse_simulator_access({ port, token }: SimulatorAccess): SimulatorAccess {
  return { port: simulator_port.parse(port), token: simulator_token.parse(token) };
}

async function request_json(access: SimulatorAccess, path: string, signal?: AbortSignal,
  submission_request?: { body: Submission; expires_at: number }) {
  const payload = submission_request && JSON.stringify(submission_request.body);
  const deadline = AbortSignal.timeout(10_000);
  const request_signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  if (submission_request) {
    if (request_signal.aborted) throw Object.assign(new Error("The operation was aborted", { cause: request_signal.reason }),
      { name: "AbortError", code: "ABORT_ERR" });
    if (Date.now() >= submission_request.expires_at) throw new Error("Submission grant expired");
  }
  const req = request({
    hostname: simulator_host, port: access.port, path, agent: false,
    method: payload === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${access.token}` },
    signal: request_signal,
  });
  const closed = new Promise<void>(resolve => req.once("close", resolve));
  try {
    return await new Promise<unknown>((resolve, reject) => {
      req.on("error", reject);
      req.once("response", res => {
        res.on("error", reject);
        const capacity_rejection = submission_request?.body.trade !== undefined && res.statusCode === 422;
        if (res.statusCode !== 200 && !capacity_rejection) {
          reject(new SimulatorHttpError(res.statusCode ?? 0));
          res.destroy();
          return;
        }
        res.setEncoding("utf8");
        let text = "";
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => {
          try {
            const body: unknown = JSON.parse(text);
            if (capacity_rejection) {
              submission_capacity_error_body.parse(body);
              reject(new SimulatorCapacityError());
              return;
            }
            resolve(body);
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

export function create_simulator_sender(access: SimulatorAccess) {
  const endpoint = parse_simulator_access(access);
  return {
    async submit_order(input: Submission, signal?: AbortSignal, expires_at = Infinity) {
      return submission_reply.parse(await request_json(endpoint, "/submit", signal, { body: submission.parse(input), expires_at }));
    },
    async get_account(account_id: string, signal?: AbortSignal) {
      const account = simulator_account_id.parse(account_id);
      const query = new URLSearchParams({ account_id: account });
      const result = simulator_account.parse(await request_json(endpoint, `/account?${query}`, signal));
      if (result.account_id !== account) throw new Error("Simulator response has an unexpected account identity");
      return result;
    },
  };
}

export function create_simulator_reader(access: SimulatorAccess) {
  const endpoint = parse_simulator_access(access);
  return {
    async get_history(ref: SimOrderRef, signal?: AbortSignal) {
      const { account_id, client_order_id } = order_ref.parse(ref);
      const query = new URLSearchParams({ account_id, client_order_id });
      const result = history.parse(await request_json(endpoint, `/history?${query}`, signal));
      if (result.kind === "found" &&
          (result.order.account_id !== account_id || result.order.client_order_id !== client_order_id)) {
        throw new Error("Simulator response has an unexpected order reference");
      }
      return result;
    },
    async list_events(ref: SimOrderRef, signal?: AbortSignal) {
      const requested = order_ref.parse(ref);
      const query = new URLSearchParams(requested);
      const result = await request_json(endpoint, `/events?${query}`, signal);
      const batch = event_batch.parse({ observed_at_ms: Date.now(), events: result });
      if (!has_event_order_ref(requested, batch.events)) {
        throw new Error("Simulator events have an unexpected order reference");
      }
      return batch;
    },
  };
}
