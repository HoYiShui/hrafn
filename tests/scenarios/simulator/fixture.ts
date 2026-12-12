import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control_reply, order_ref, ready, type Access, type ControlCommand, type ControlReply, type SimOrderRef } from "./protocol.js";

export { create_reader_for_tests, create_sender_for_tests, SimulatorHttpError } from "./client.js";
export type { Access, Event, Fill, History, Order, SimOrderRef, Submission } from "./protocol.js";

const deadline_ms = 10_000;

function launch_simulator(cwd: string) {
  const child = fork(new URL("./server.ts", import.meta.url), [], {
    cwd, env: {}, execArgv: ["--import", import.meta.resolve("tsx")],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const send_token = randomUUID();
  const read_token = randomUUID();
  const ready_port = Promise.withResolvers<number>();
  const exited = Promise.withResolvers<void>();
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<ControlReply>>>();
  let request_id = 0;

  const ready_timer = setTimeout(() => ready_port.reject(new Error("Simulator startup timed out")), deadline_ms);
  void ready_port.promise.then(() => clearTimeout(ready_timer), () => clearTimeout(ready_timer));

  function reject_pending(error: Error) {
    ready_port.reject(error);
    for (const completion of pending.values()) completion.reject(error);
  }

  child.on("error", error => {
    reject_pending(error);
    if (child.pid === undefined) exited.resolve();
  });
  child.once("disconnect", () => reject_pending(new Error("Simulator IPC disconnected")));
  child.once("exit", () => {
    reject_pending(new Error("Simulator process exited"));
    exited.resolve();
  });
  child.on("message", (message: unknown) => {
    const started = ready.safeParse(message);
    if (started.success) {
      ready_port.resolve(started.data.port);
      return;
    }
    const reply = control_reply.safeParse(message);
    if (reply.success) pending.get(reply.data.request_id)?.resolve(reply.data);
    else reject_pending(new Error("Invalid simulator IPC reply"));
  });
  child.send({ send_token, read_token }, error => {
    if (error) ready_port.reject(error);
  });

  async function get_access() {
    const port = await ready_port.promise;
    return {
      send_access: { scope: "send", port, token: send_token },
      read_access: { scope: "read", port, token: read_token },
    } satisfies { send_access: Access<"send">; read_access: Access<"read"> };
  }

  async function command(input: { kind: "inspect" } | { kind: "release"; ref: SimOrderRef }) {
    const message = { ...input, request_id: ++request_id } satisfies ControlCommand;
    const completion = Promise.withResolvers<ControlReply>();
    pending.set(message.request_id, completion);
    const timer = setTimeout(() => completion.reject(new Error("Simulator control command timed out")), deadline_ms);
    try {
      child.send(message, error => { if (error) completion.reject(error); });
      return await completion.promise;
    } finally {
      clearTimeout(timer);
      pending.delete(message.request_id);
    }
  }

  async function stop(signal?: "SIGKILL") {
    const timer = setTimeout(() => child.kill("SIGKILL"), deadline_ms);
    try {
      if (signal) child.kill(signal);
      else if (child.connected) child.disconnect();
      await exited.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  return { get_access, command, stop };
}

export async function create_simulator_for_tests() {
  const cwd = await mkdtemp(join(tmpdir(), "hrafn-simulator-"));
  let running: ReturnType<typeof launch_simulator> | undefined;
  let disposal: Promise<void> | undefined;

  function get_running() {
    if (!running) throw new Error("Simulator is stopped");
    return running;
  }

  async function stop(signal?: "SIGKILL") {
    const current = running;
    if (!current) return;
    await current.stop(signal);
    if (running === current) running = undefined;
  }

  return {
    async start() {
      if (disposal) throw new Error("Simulator is disposed");
      if (running) throw new Error("Simulator is already running");
      running = launch_simulator(cwd);
      try {
        return await running.get_access();
      } catch (error) {
        await stop("SIGKILL");
        throw error;
      }
    },
    stop,
    async inspect() {
      const result = await get_running().command({ kind: "inspect" });
      if (result.kind !== "inspected") throw new Error("Expected simulator ledger snapshot");
      return result.snapshot;
    },
    async release(ref: SimOrderRef) {
      const result = await get_running().command({ kind: "release", ref: order_ref.parse(ref) });
      if (result.kind === "missing") throw new Error("No simulator submission for the order reference");
      if (result.kind !== "released") throw new Error("Expected simulator release result");
    },
    dispose() {
      disposal ??= stop().then(() => rm(cwd, { recursive: true, force: true }));
      return disposal;
    },
  };
}
