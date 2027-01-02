import { run_role } from "./lifecycle.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { loopback } from "../adapters/http/protocol.js";
import { advance_run, is_tool_finished, model_reply, model_failure, type ModelStep, type RunStepper, type ToolBatch } from "../agent/loop.js";
import { session_access_response, session_receipt, session_replay_timeout_ms, session_request } from "../contracts/conversation.js";
import { live_account_read_timeout_ms } from "../contracts/facts.js";
import { general_access_response, general_request, tool_receipt } from "../contracts/general.js";
import { is_market_tool, market_tool, parse_market_result } from "../contracts/market.js";
import type { RunModelBinding } from "../contracts/model-config.js";
import { is_public_source_tool, public_source_read_timeout_ms } from "../contracts/research.js";
import type { RunClaim } from "../runtime/run_lifecycle.js";
import { ignore_shutdown_cancellation, open_database, retry_database_while_busy, type Database } from "../store/db.js";
import type { RoleConfig } from "./config.js";
import { is_core_instance_live } from "./core-lock.js";

type AgentConfig = Extract<RoleConfig, { kind: "agent" }>;
const tool_timeout_ms = 4000;
const session_tool_timeout_ms = tool_timeout_ms + session_replay_timeout_ms;
const busy_timeout_ms = 1000;

class CoreAccessUnavailable extends Error {}

function create_stepper(db: Database, config: AgentConfig, path: string, signal: AbortSignal,
  model: { model: string; max_tokens: number | undefined; timeout_ms: number }) {
  function post_to_core(path: "/v1/tools" | "/v1/model/invoke" | "/v1/general/access" | "/v1/session/access", request: object, timeout_ms = tool_timeout_ms) {
    return fetch(`http://${loopback}:${config.TOOL_RUNTIME_PORT}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${config.TOOL_RUNTIME_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(request), redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(timeout_ms)]),
    });
  }
  async function request_model(core_instance: string, watch: boolean, claim: RunClaim, step: ModelStep) {
    if (step.model.provider !== "anthropic") throw new Error("Incompatible pending request");
    const timeout_ms = model.timeout_ms + (watch ? session_tool_timeout_ms : tool_timeout_ms);
    if (!is_core_instance_live(path, core_instance)) {
      await db.execute("record_model_failure", { claim, model_call_ref: step.model_call_ref, status: "not_dispatched" });
      throw new CoreAccessUnavailable("Core instance expired");
    }
    const response = await post_to_core("/v1/model/invoke", { claim, core_instance, model_call_ref: step.model_call_ref },
      timeout_ms);
    if (!response.ok) {
      await response.body?.cancel();
      throw new CoreAccessUnavailable("Model access unavailable");
    }
    const outcome = z.union([z.object({ kind: z.literal("reply"), reply: model_reply }), z.object({ kind: model_failure, continuation: z.object({
        kind: z.enum(["text", "truncated_tool_input", "invalid_tool_input", "missing_results"]), request_json: z.string(), response_json: z.string(),
      }).optional() }), z.object({ kind: z.literal("retry"), retry_at_ms: z.int() }),
      z.object({ kind: z.literal("stopped") })])
      .parse(await response.json());
    if (outcome.kind === "reply") return outcome.reply;
    if (outcome.kind === "retry") return outcome;
    if (outcome.kind === "stopped") return { kind: "stopped" as const };
    if (outcome.continuation) return { kind: "feedback" as const, ...{ output: outcome.continuation } };
    const retry = await db.execute("record_model_failure", { claim, model_call_ref: step.model_call_ref, status: outcome.kind });
    if (retry) throw new Error("Model request interrupted");
    return null;
  }
  async function get_core_access({ scope, run_ref, claim_generation, bound_inputs_only }: RunClaim, timeout_ms = tool_timeout_ms) {
    const response = await post_to_core(`/v1/${scope.kind}/access`, { scope, run_ref, claim_generation, bound_inputs_only }, timeout_ms).catch((error: unknown) => {
      if (error instanceof TypeError) throw new CoreAccessUnavailable("Model access fetch failed", { cause: error });
      throw error;
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 503) throw new CoreAccessUnavailable("Model access unavailable");
      throw new Error("Model access rejected");
    }
    const schema = scope.kind === "session" ? session_access_response : general_access_response;
    const { core_instance, ...access } = schema.parse(await response.json());
    if (access.run_ref !== run_ref || access.claim_generation !== claim_generation || !isDeepStrictEqual(access.scope, scope)) {
      throw new Error("Access does not match the Run claim");
    }
    return { core_instance, access };
  }
  return async function authorize_step(claim: RunClaim, timeout_ms = tool_timeout_ms): Promise<RunStepper & {
    watch: boolean;
    model: { provider: "anthropic"; model: string; access: Awaited<ReturnType<typeof get_core_access>>["access"]; max_tokens: number | undefined };
  }> {
    const { scope, run_ref, claim_generation } = claim;
    const { core_instance, access } = await get_core_access(claim, timeout_ms);
    const can_dispatch = () => is_core_instance_live(path, core_instance);
    if (!can_dispatch()) throw new CoreAccessUnavailable("Model access expired");
    const watch = access.kind === "session_access" && access.allowed && access.input_ref !== null
      && await db.execute("is_watch_input", { scope_ref: scope.scope_ref, input_ref: access.input_ref }, signal);
    const runtime_ms = watch ? session_tool_timeout_ms : tool_timeout_ms;
    const dispatch = request_model.bind(null, core_instance, watch);
    async function invoke_tool(batch: ToolBatch, call: ToolBatch["tools"][number], timeout_ms: number) {
      const host = { scope, run_ref, claim_generation, model_call_ref: batch.model_call_ref,
        input_ref: batch.input.active_input_ref, tool_call_ref: call.tool_call_ref };
      const tool = { tool_name: call.tool_name, args: JSON.parse(call.args_json) };
      const request = scope.kind === "session"
        ? session_request.parse({ ...tool, kind: "session_tool", host: { ...host, core_instance } })
        : general_request.parse({ ...tool, kind: "general_tool", host });
      const result = await post_to_core("/v1/tools", request, timeout_ms);
      if (!result.ok) {
        await result.body?.cancel();
        if (!can_dispatch()) return "renew";
        if (result.status === 403 || result.status === 400) return "denied";
        throw new Error("Tool request unavailable");
      }
      const receipt = (scope.kind === "session" ? session_receipt : tool_receipt).parse(await result.json());
      if (receipt.tool_call_ref !== call.tool_call_ref || receipt.tool_name !== call.tool_name) {
        throw new Error("Mismatched tool receipt");
      }
      if (is_market_tool(receipt.tool_name) && receipt.outcome.kind !== "rejected") {
        const { value } = receipt.outcome.kind === "duplicate" ? receipt.outcome.result : receipt.outcome;
        parse_market_result(market_tool.parse(request), value);
      }
      if (receipt.kind === "session_tool") {
        if (receipt.input_ref !== host.input_ref) throw new Error("Mismatched Session input");
      } else if (receipt.tool_name === "record_general_input_processing") {
        const outcome = receipt.outcome.kind === "accepted" ? receipt.outcome : receipt.outcome.result;
        if (outcome.value.input_ref !== host.input_ref) throw new Error("Mismatched tool input");
      }
    }
    return {
      ...(scope.kind === "general" && { batch_size: 1 }),
      model: { provider: "anthropic", model: model.model, access, max_tokens: model.max_tokens },
      watch, request_model: dispatch, resume_model: dispatch, reauthorize: owner => authorize_step(owner, runtime_ms),
      async resume_tools(claim, batch) {
        for (let start = 0; start < batch.tools.length;) {
          const public_read = scope.kind === "session" && is_public_source_tool(batch.tools[start]!.tool_name);
          let end = start + 1;
          while (public_read && end < batch.tools.length && is_public_source_tool(batch.tools[end]!.tool_name)) end++;
          if (scope.kind === "session" && start > 0) {
            batch = await db.execute("read_tool_batch", { claim, model_call_ref: batch.model_call_ref }, signal);
          }
          const pending = batch.tools.slice(start, end).filter(call => !is_tool_finished(call));
          start = end;
          if (!pending.length) continue;
          const read_ms = public_read ? public_source_read_timeout_ms
            : pending[0]?.tool_name === "get_account_facts" ? live_account_read_timeout_ms : 0;
          const timeout_ms = runtime_ms + read_ms;
          if (!can_dispatch() || Date.now() + timeout_ms + busy_timeout_ms >= claim.lease_expires_at_ms) return "renew";
          // Drain every request before retrying or closing the batch. Core persists each receipt independently.
          const results = await Promise.allSettled(pending.map(call => invoke_tool(batch, call, timeout_ms)));
          if (results.some(result => result.status === "fulfilled" && result.value === "renew")) return "renew";
          if (results.some(result => result.status === "fulfilled" && result.value === "denied")) {
            if (scope.kind === "session") {
              // Let Core settle any revoked registrations before the Agent closes the batch.
              await authorize_step(claim, runtime_ms);
              if (!can_dispatch()) return "renew";
            }
            return "denied";
          }
          const rejected = results.find(result => result.status === "rejected");
          if (rejected) throw rejected.reason;
        }
      },
    } satisfies RunStepper & { watch: boolean };
  };
}

const access_policy = {
  initial:       { granted: false, unavailable: "retry",         other: "retry" },
  retry:         { granted: false, unavailable: null,            other: null },
  general_ready: { granted: true,  unavailable: "general_retry", other: "general_retry" },
  general_retry: { granted: true,  unavailable: "general_retry", other: null },
} as const;
type AccessState = keyof typeof access_policy;

async function run_conversations(db: Database, config: AgentConfig, path: string, signal: AbortSignal, lease_owner: string) {
  const access_lease_ms = tool_timeout_ms + busy_timeout_ms;
  const waiting = new Set<string>();
  async function consume(claim: RunClaim, binding: RunModelBinding, key: string) {
    const selection = binding.kind === "managed" || binding.kind === "reference" ? binding.selection : undefined;
    const model = { model: selection?.model ?? "unavailable", max_tokens: selection?.max_tokens ?? undefined,
      timeout_ms: selection?.timeout_ms ?? 30000 };
    const authorize_step = create_stepper(db, config, path, signal, model);
    // A fast model can still select a tool that needs a full source deadline.
    const source_timeout_ms = claim.scope.kind === "session" ? Math.max(public_source_read_timeout_ms, live_account_read_timeout_ms) : 0;
    let access_timeout_ms = claim.scope.kind === "session" ? session_tool_timeout_ms : tool_timeout_ms;
    let delay = 500;
    let access: AccessState = "initial";
    while (!signal.aborted) {
      const remaining_ms = claim.lease_expires_at_ms - Date.now();
      if (remaining_ms <= 0) break;
      const policy: (typeof access_policy)[AccessState] = access_policy[access];
      let stepper;
      try {
        // Preserve the renewal margin even while all four authorization slots are stalled.
        // A fresh Session has 5s (4s for HTTP). Watch replay claims have 11s (10s for HTTP).
        const available_ms = remaining_ms - (claim.scope.kind === "session" ? busy_timeout_ms : 0);
        if (available_ms <= 0) break;
        stepper = await authorize_step(claim, Math.min(access_timeout_ms, available_ms));
      } catch (error) {
        const retry_delay = 500;
        const unavailable = error instanceof CoreAccessUnavailable;
        const next: AccessState | null = unavailable ? policy.unavailable : policy.other;
        if (!next || signal.aborted) break;
        const required_ms = retry_delay + (policy.granted && unavailable ? 0 : tool_timeout_ms);
        if (Date.now() + required_ms >= claim.lease_expires_at_ms) break;
        access = next;
        await setTimeout(retry_delay, undefined, { signal }).catch(() => {});
        continue;
      }
      access_timeout_ms = stepper.watch ? session_tool_timeout_ms : tool_timeout_ms;
      const lease_ms = Math.max(model.timeout_ms, source_timeout_ms) + access_timeout_ms + 2 * busy_timeout_ms;
      const renewed = await db.execute("renew_run_claim", { claim, lease_ms }, signal).catch(() => null);
      if (!renewed) break;
      claim = renewed;
      access = stepper.model.access.kind === "general_access" && stepper.model.access.allowed ? "general_ready" : "initial";
      try {
        if (stepper.watch) {
          // A long Watch replay can consume the lease while preparing the request.
          // Keep the exact renewed claim in both the Step and the outer driver.
          stepper.renew_before_dispatch = async (owner, phase) => {
            const required_ms = access_timeout_ms + busy_timeout_ms + (phase === "model" ? model.timeout_ms : 0);
            if (Date.now() + required_ms < owner.lease_expires_at_ms) return owner;
            claim = await db.execute("renew_run_claim", { claim: owner, lease_ms }, signal);
            return claim;
          };
        }
        stepper.wait_for_retry = async deadline => {
          if (deadline <= Date.now()) return;
          waiting.add(key);
          try {
            await setTimeout(Math.min(500, Math.max(0, deadline - Date.now())), undefined, { signal });
          } finally { waiting.delete(key); }
        };
        const outcome = await advance_run(db, claim, stepper);
        if (outcome !== "continue") break;
        delay = 100;
      } catch {
        if (signal.aborted || Date.now() + delay >= claim.lease_expires_at_ms) break;
        await setTimeout(delay, undefined, { signal }).catch(() => {});
        delay = Math.min(delay * 2, 2000);
      }
    }
  }
  type ScopeRef = RunClaim["scope"]["scope_ref"];
  const active = new Map<string, Promise<void>>();
  let last_claimed: ScopeRef | undefined;
  try {
    while (!signal.aborted) {
      if (active.size - waiting.size >= 4) {
        await Promise.race([...active.values(), setTimeout(250, undefined, { signal })]);
        continue;
      }
      for (const lane of [undefined, "research"] as const) {
        if (active.size - waiting.size >= 4) break;
        const ready = await db.execute("scan_ready_scopes", lane, signal);
        const next = ready.findIndex(scope_ref => last_claimed !== undefined && scope_ref > last_claimed);
        const ordered = next > 0 ? [...ready.slice(next), ...ready.slice(0, next)] : ready;
        for (const scope_ref of ordered) {
          const key = `${Number(!!lane)}:${scope_ref}`;
          if (active.has(key)) continue;
          const work = await db.execute("claim_model_scope_work", { scope_ref, research: !!lane, lease_owner,
            lease_ms: access_lease_ms, replay_lease_ms: session_tool_timeout_ms + busy_timeout_ms }, signal);
          if (!work) continue;
          last_claimed = scope_ref;
          const task = consume(work.claim, work.binding, key).finally(() => active.delete(key));
          active.set(key, task);
          if (active.size - waiting.size >= 4) break;
        }
      }
      await setTimeout(50, undefined, { signal });
    }
  } finally {
    await Promise.allSettled(active.values());
  }
}

export async function start_agent(config: AgentConfig): Promise<void> {
  if (!config.HRAFN_DB_PATH || !config.TOOL_RUNTIME_PORT || !config.TOOL_RUNTIME_TOKEN) throw new Error("Missing agent configuration");
  const disconnected = new Error("Agent launcher disconnected");
  return run_role(config.HRAFN_DB_PATH, async (path, shutdown) => {
    const db = await open_database(path, { busy_timeout_ms });
    try {
      process.stdout.write(`${JSON.stringify({ kind: "agent_ready" })}\n`);
      // One owner across busy retries, including claims whose consumers have already stopped.
      const lease_owner = randomUUID();
      const { signal } = shutdown;
      await ignore_shutdown_cancellation(() => retry_database_while_busy(
        () => run_conversations(db, config, path, signal, lease_owner), signal), signal);
      // All consumers have drained. Release in a separate transaction unaffected by cancellation.
      if (signal.aborted && signal.reason !== disconnected) await db.execute("release_agent_run_claims", { lease_owner });
    } finally {
      await db.close();
    }
  }, disconnected);
}
