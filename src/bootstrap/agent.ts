import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { create_agent_model_probe } from "../adapters/http/model-config.js";
import { create_agent_provider_route } from "../adapters/http/model-provider.js";
import { is_provider_management_path } from "../contracts/model-provider.js";
import { loopback } from "../adapters/http/protocol.js";
import { start_http } from "../adapters/http/server.js";
import type { ModelDispatch } from "../adapters/llm/messages.js";
import { advance_run, type ModelStep, type RunStepper } from "../agent/loop.js";
import { session_access_response, session_receipt, session_request } from "../contracts/conversation.js";
import { general_access_response, general_request, tool_receipt } from "../contracts/general.js";
import { is_market_tool, market_tool, parse_market_result } from "../contracts/market.js";
import type { RunModelBinding } from "../contracts/model-config.js";
import type { RunClaim } from "../runtime/run_lifecycle.js";
import { open_database, retry_database_while_busy, type Database } from "../store/db.js";
import { is_database_busy } from "../store/db-protocol.js";
import { dispatch_run_model, has_model_config } from "../store/model-config.js";
import { apply_model_candidates_if_pending, create_run_model, get_startup_model, get_startup_model_target,
  has_model_credential, has_provider_credential, test_provider_model } from "./agent-model.js";
import type { RoleConfig } from "./config.js";
import { is_core_instance_live, resolve_core_database } from "./core-lock.js";

type AgentConfig = Extract<RoleConfig, { kind: "agent" }>;
const tool_timeout_ms = 4000;
const busy_timeout_ms = 1000;

class CoreAccessUnavailable extends Error {}

function create_stepper(db: Database, config: AgentConfig, path: string, signal: AbortSignal,
  model: ReturnType<typeof create_run_model>, dispatch_model: ModelDispatch) {
  function post_to_core(path: "/v1/tools" | "/v1/general/access" | "/v1/session/access", request: object, timeout_ms = tool_timeout_ms) {
    return fetch(`http://${loopback}:${config.TOOL_RUNTIME_PORT}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${config.TOOL_RUNTIME_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(request), redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(timeout_ms)]),
    });
  }
  async function request_model(can_dispatch: () => boolean, claim: RunClaim, step: ModelStep) {
    if (step.model.provider !== "anthropic") throw new Error("Incompatible pending request");
    if (claim.scope.kind === "session") {
      const { access } = await get_core_access(claim);
      if (!access.allowed || access.kind !== "session_access" || access.input_ref !== step.input.active_input_ref) {
        throw new CoreAccessUnavailable("Session model input changed before dispatch");
      }
    }
    const outcome = model.send && (model.legacy || step.model.model === model.model)
      ? await model.send(step.model.request_json, signal, can_dispatch, claim.scope.kind, dispatch_model)
      : { kind: "unavailable" as const };
    if (outcome.kind === "reply") return outcome.reply;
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
  return async function authorize_step(claim: RunClaim, timeout_ms = tool_timeout_ms) {
    const { scope, run_ref, claim_generation } = claim;
    const { core_instance, access } = await get_core_access(claim, timeout_ms);
    const can_dispatch = () => is_core_instance_live(path, core_instance);
    if (!can_dispatch()) throw new CoreAccessUnavailable("Model access expired");
    const dispatch = request_model.bind(null, can_dispatch);
    return {
      ...(scope.kind === "general" && { batch_size: 1 }),
      model: { provider: "anthropic", model: model.model, access, max_tokens: model.max_tokens },
      request_model: dispatch, resume_model: dispatch,
      async resume_tools(claim, batch) {
        for (const call of batch.tools) {
          if (call.status === "succeeded" || call.status === "failed") continue;
          if (!can_dispatch() || Date.now() + tool_timeout_ms + busy_timeout_ms >= claim.lease_expires_at_ms) return "renew";
          const host = { scope, run_ref, claim_generation, model_call_ref: batch.model_call_ref,
            input_ref: batch.input.active_input_ref, tool_call_ref: call.tool_call_ref };
          const tool = { tool_name: call.tool_name, args: JSON.parse(call.args_json) };
          const request = scope.kind === "session"
            ? session_request.parse({ ...tool, kind: "session_tool", host: { ...host, core_instance } })
            : general_request.parse({ ...tool, kind: "general_tool", host });
          const result = await post_to_core("/v1/tools", request);
          if (!result.ok) {
            await result.body?.cancel();
            if (!can_dispatch()) return "renew";
            if (result.status === 403 || result.status === 400) {
              if (scope.kind === "session") {
                // Let core settle any revoked registrations before the agent closes the batch.
                await authorize_step(claim);
                if (!can_dispatch()) return "renew";
              }
              return "denied";
            }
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
      },
    } satisfies RunStepper;
  };
}

async function run_conversations(db: Database, config: AgentConfig, path: string, signal: AbortSignal,
  startup: ReturnType<typeof get_startup_model>, model_access: DatabaseSync) {
  const access_lease_ms = tool_timeout_ms + busy_timeout_ms;
  const lease_owner = randomUUID();
  async function consume(claim: RunClaim, binding: RunModelBinding) {
    const model = create_run_model(config, startup, binding);
    const authorize_step = create_stepper(db, config, path, signal, model,
      handoff => dispatch_run_model(model_access, model.legacy, handoff, "provider" in model ? model.provider : undefined));
    const lease_ms = model.timeout_ms + access_lease_ms + busy_timeout_ms;
    let delay = 500;
    let retried_access = false;
    let general_access_granted = false;
    while (!signal.aborted) {
      const remaining_ms = claim.lease_expires_at_ms - Date.now();
      if (remaining_ms <= 0) break;
      let stepper;
      try {
        const timeout_ms = general_access_granted ? Math.min(tool_timeout_ms, remaining_ms) : tool_timeout_ms;
        stepper = await authorize_step(claim, timeout_ms);
      } catch (error) {
        const retry_delay = 500;
        const recovering = general_access_granted && error instanceof CoreAccessUnavailable;
        const required_ms = retry_delay + (recovering ? 0 : tool_timeout_ms);
        if ((!recovering && retried_access) || signal.aborted || Date.now() + required_ms >= claim.lease_expires_at_ms) break;
        retried_access = true;
        await setTimeout(retry_delay, undefined, { signal }).catch(() => {});
        continue;
      }
      const renewed = await db.execute("renew_run_claim", { claim, lease_ms }, signal).catch(() => null);
      if (!renewed) break;
      claim = renewed;
      general_access_granted = stepper.model.access.kind === "general_access" && stepper.model.access.allowed;
      retried_access = false;
      try {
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
  const active = new Map<ScopeRef, Promise<void>>();
  let last_claimed: ScopeRef | undefined;
  const config_poll_ms = 250;
  let next_config_poll = 0;
  try {
    while (!signal.aborted) {
      if (performance.now() >= next_config_poll) {
        next_config_poll = performance.now() + config_poll_ms;
        try { apply_model_candidates_if_pending(model_access, config); }
        catch (error) { if (!is_database_busy(error)) throw error; }
      }
      if (active.size >= 4) {
        await Promise.race([...active.values(), setTimeout(config_poll_ms, undefined, { signal })]);
        continue;
      }
      const ready = await db.execute("scan_ready_scopes", undefined, signal);
      const next = ready.findIndex(scope_ref => last_claimed !== undefined && scope_ref > last_claimed);
      const ordered = next > 0 ? [...ready.slice(next), ...ready.slice(0, next)] : ready;
      for (const scope_ref of ordered) {
        if (active.has(scope_ref)) continue;
        const work = await db.execute("claim_model_scope_work", { scope_ref, lease_owner, lease_ms: access_lease_ms, startup }, signal);
        if (!work) continue;
        last_claimed = scope_ref;
        const task = consume(work.claim, work.binding).finally(() => active.delete(scope_ref));
        active.set(scope_ref, task);
        if (active.size >= 4) break;
      }
      await setTimeout(50, undefined, { signal });
    }
  } finally {
    await Promise.allSettled(active.values());
  }
}

function get_agent_startup_model(config: AgentConfig, path: string): ReturnType<typeof get_startup_model> {
  try {
    return get_startup_model(config);
  } catch (error) {
    // A revoked startup reference cannot prevent recovery of a managed database.
    // Read-only open preserves the startup failure for a new or unmigrated database.
    try {
      using db = new DatabaseSync(path, { readOnly: true, timeout: busy_timeout_ms });
      if (has_model_config(db) || db.prepare("SELECT 1 FROM session_model_config_changes LIMIT 1").get()) return { kind: "unavailable" };
    } catch { /* Preserve the credential startup error. */ }
    throw error;
  }
}

export async function start_agent(config: AgentConfig): Promise<void> {
  if (!config.HRAFN_DB_PATH || !config.TOOL_RUNTIME_PORT || !config.TOOL_RUNTIME_TOKEN) throw new Error("Missing agent configuration");
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("disconnect", stop);
  try {
    if (process.send && !process.connected) return;
    process.umask(0o077);
    const path = resolve_core_database(config.HRAFN_DB_PATH);
    const startup = get_agent_startup_model(config, path);
    const db = await open_database(path, { busy_timeout_ms });
    let stop_probe;
    try {
      using model_access = new DatabaseSync(path, { timeout: 0 });
      if (config.HRAFN_AGENT_CONFIG_PORT) {
        const probe = create_agent_model_probe(db, path, () => get_startup_model(config),
          selection => has_model_credential(config, selection), () => get_startup_model_target(config, startup));
        const route_provider = create_agent_provider_route(db, path, provider => has_provider_credential(config, provider),
          (selection, signal) => test_provider_model(config, selection, signal,
            handoff => dispatch_run_model(model_access, false, handoff, selection.provider?.name)));
        stop_probe = await start_http({ kind: "enabled", host: loopback, port: config.HRAFN_AGENT_CONFIG_PORT,
          config_auth_token: config.TOOL_RUNTIME_TOKEN }, request => is_provider_management_path(request.pathname)
            ? route_provider(request) : probe(request), shutdown.signal);
      }
      process.stdout.write(`${JSON.stringify({ kind: "agent_ready" })}\n`);
      await retry_database_while_busy(() => run_conversations(db, config, path, shutdown.signal, startup, model_access), shutdown.signal);
    } finally {
      try { await stop_probe?.(); } finally { await db.close(); }
    }
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.off("disconnect", stop);
  }
}
