import { is_public_research_request, read_public_research } from "../adapters/public-research.js";
import { run_account_workers } from "./lifecycle.js";
import { run_testnet_execution, type TestnetExecution } from "./testnet-execution.js";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { create_hyperliquid_market, type PublicMarketReader } from "../adapters/exchanges/hyperliquid/public-market.js";
import type { HyperliquidLiveMarket, PublishBestBid } from "../adapters/exchanges/hyperliquid/public-live.js";
import { LivePriceCrosses } from "../watch/live-price-cross.js";
import { is_market_tool, market_tool } from "../contracts/market.js";
import { market_facts } from "../contracts/facts.js";
import type { CoreWatchCommands, ItemRef } from "../contracts/protocols.js";
import { SimulatorCapacityError, type create_simulator_sender } from "../adapters/exchanges/simulator/client.js";
import type { Submission } from "../adapters/exchanges/simulator/protocol.js";
import type { SessionOperations } from "./session-worker.js";
import type { HistoryPageRequest } from "../contracts/session-history.js";
import type { PreferenceScope } from "../contracts/preferences.js";
import { create_mark_replay_reader } from "../context/mark.js";
import { build_recap_result } from "../context/recap.js";
import type { read_grant_confirmation } from "../contracts/account-read.js";
import { demo_account } from "../contracts/session.js";
import type { z } from "zod";
import { connect_database } from "../store/db-client.js";
import { DatabaseError, ignore_shutdown_cancellation, retry_database_while_busy } from "../store/db.js";
import { create_fact_reader, list_fact_accounts, type FactSources } from "../tool_runtime/facts.js";
import type { session_operations, SessionRequest } from "../tool_runtime/session.js";
import type { BindingIdentity } from "../trading/bindings.js";
import type { MarketWatchSource } from "../contracts/market-watch.js";
import { get_market_watch_slot } from "../watch/market.js";
import { sample_with_late_closes } from "../watch/market-sampling.js";
import { acquire_core_lock, resolve_core_database } from "./core-lock.js";

type Execution = { controller: AbortController; done: Promise<void> };
type Group = { live: Set<Execution>; closing: boolean; exited: number };
export type SessionRuntime = Awaited<ReturnType<typeof start_session_runtime>>;
type RecapRequest = ReturnType<typeof build_recap_result>;
export type RecapBuilder = (claim: Parameters<typeof build_recap_result>[0], signal: AbortSignal) => RecapRequest | Promise<RecapRequest>;

type Simulation = { sender: ReturnType<typeof create_simulator_sender>; fault: Submission["fault"]; fill_quantities?: [string, string] };

export async function start_session_runtime(database: string, sources: FactSources = { accounts: [] }, simulation?: Simulation,
  public_market: PublicMarketReader = create_hyperliquid_market(false), testnet_execution?: TestnetExecution,
  live_market?: HyperliquidLiveMarket) {
  const grants = testnet_execution?.get_send
    ? testnet_execution.grants.filter(grant => grant.network === "MAINNET" || !grant.connection_ref || testnet_execution.read_signer_permissions) : [];
  const order_mode = { simulate: !!simulation, testnet: grants.length ? grants : undefined };
  const path = resolve_core_database(database);
  const lock = acquire_core_lock(path);
  const instance = randomUUID();
  const db = await connect_database<SessionOperations>(new URL("./session-worker.ts", import.meta.url), path,
    { busy_timeout_ms: 500, max_attempts: 3 }).catch(error => { lock.close(); throw error; });
  const groups = new Map<string, Group>();
  const entries = new Map<string, Promise<void>>();
  let stopping = false;

  // A Session has at most one open binding. Hold its turn through request initiation, never through the reply.
  async function with_session_entry<T>(session_ref: string, enter: () => Promise<T>): Promise<T> {
    const prior = entries.get(session_ref);
    const next = Promise.withResolvers<void>();
    entries.set(session_ref, next.promise);
    try {
      if (prior) await prior;
      return await enter();
    } finally {
      if (entries.get(session_ref) === next.promise) entries.delete(session_ref);
      next.resolve();
    }
  }

  async function run_binding_work(binding: BindingIdentity, work: (signal: AbortSignal) => Promise<void>) {
    const key = binding.binding_ref;
    const group = groups.get(key) ?? { live: new Set<Execution>(), closing: false, exited: 0 };
    if (stopping || group.closing) return false;
    const controller = new AbortController();
    const completion = Promise.withResolvers<void>();
    const execution = { controller, done: completion.promise };
    groups.set(key, group);
    group.live.add(execution);
    try {
      if (!await db.execute("admit_binding_work", binding) || controller.signal.aborted) return false;
      await work(controller.signal);
      return true;
    } finally {
      group.live.delete(execution);
      if (group.closing) group.exited++;
      else if (!group.live.size) groups.delete(key);
      completion.resolve();
    }
  }

  function close_binding_entry(key: string) {
    const group = groups.get(key) ?? { live: new Set<Execution>(), closing: false, exited: 0 };
    if (!group.closing) {
      group.closing = true;
      groups.set(key, group);
      for (const execution of group.live) execution.controller.abort();
    }
    return group;
  }

  const refresh_simulated_account = simulation && (async (binding: BindingIdentity, signal: AbortSignal) => {
    if (signal.aborted) return false;
    const account = await simulation.sender.get_account(`sim-${binding.account_ref}`, signal).catch(() => null);
    if (!account || signal.aborted) return false;
    return db.execute("record_simulated_account", { binding, account });
  });

  async function refresh_accounts(binding_ref?: string, signal?: AbortSignal, account_ref?: z.infer<typeof demo_account>) {
    if (!refresh_simulated_account) return;
    const bindings = (await db.execute("list_due_simulated_accounts", binding_ref))
      .filter(binding => account_ref === undefined || binding.account_ref === account_ref);
    await Promise.all(bindings.map(binding => run_binding_work(binding, async cancelled => {
      const stop = signal ? AbortSignal.any([signal, cancelled]) : cancelled;
      await refresh_simulated_account(binding, stop);
    })));
  }

  async function record(request: SessionRequest, signal?: AbortSignal) {
    const { operation } = request;
    const commit = () => db.execute("record_session_command", { ...request, ...order_mode }, signal);
    if (operation.kind === "create") return commit();
    let activated: string | undefined;
    const reply = await with_session_entry(operation.session_ref, async () => {
      const saved = await commit();
      if (saved.kind === "receipt") {
        const { result } = JSON.parse(saved.json);
        if (result.state === "closing" && groups.has(result.binding_ref)) close_binding_entry(result.binding_ref);
        if (result.state === "active") activated = result.binding_ref;
      }
      return saved;
    });
    if (activated && simulation) await refresh_accounts(activated, signal);
    return reply;
  }

  async function finish_unbindings() {
    for (const binding of await db.execute("list_closing_bindings", undefined)) {
      const key = binding.binding_ref;
      const group = close_binding_entry(key);
      if (group.live.size) continue;
      await db.execute("release_binding", { binding, exited: group.exited, instance, now: Date.now() });
      groups.delete(key);
    }
  }

  async function run_submissions(core_shutdown: AbortSignal) {
    if (!simulation) throw new Error("Simulation is disabled");
    const { sender, ...settings } = simulation;
    async function submit_approved_item(item_ref: ItemRef, shutdown: AbortSignal) {
      const binding = await db.execute("get_submission_binding", item_ref);
      if (!binding) return;
      await run_binding_work(binding, async cancelled => {
        const signal = AbortSignal.any([shutdown, cancelled]);
        if (signal.aborted) return;
        const account = await sender.get_account(`sim-${binding.account_ref}`, signal).catch(() => null);
        if (signal.aborted) return;
        const prepared = await db.execute("prepare_submission", { item_ref, owner: instance, binding, account, ...settings });
        if (!prepared || prepared.kind === "blocked" || signal.aborted) return;
        const { claim } = prepared;
        const dispatch = await with_session_entry(binding.session_ref, async () => {
          if (signal.aborted) return null;
          const grant = await db.execute("start_submission", claim);
          if (grant?.kind !== "dispatch") return grant;
          const reply = sender.submit_order(grant.request, signal, grant.expires_at).catch((error: unknown) =>
            error instanceof SimulatorCapacityError ? error.rejection : { kind: "unknown" } as const);
          return { kind: "sent", reply } as const;
        });
        if (dispatch?.kind !== "sent") return;
        await db.execute("record_submission_result", { attempt_ref: claim.attempt_ref, result: await dispatch.reply });
      });
    }
    let next_completion = 0;
    await run_account_workers(demo_account.options, core_shutdown, async (account_ref, shutdown) => {
      let next_refresh = 0;
      while (!shutdown.aborted) {
        try {
          const item = await retry_database_while_busy(async () => {
            const now = Date.now();
            if (now >= next_completion) {
              next_completion = now + 1000;
              await db.execute("complete_accepted_items", undefined);
            }
            if (now >= next_refresh) {
              await refresh_accounts(undefined, shutdown, account_ref);
              next_refresh = Date.now() + 1000;
            }
            const item_ref = await db.execute("get_next_submission", account_ref);
            if (item_ref && !shutdown.aborted) await submit_approved_item(item_ref, shutdown);
            return item_ref;
          }, shutdown);
          if (item) continue;
        } catch (error) {
          if (!(error instanceof DatabaseError && error.failure.kind === "outcome_unknown")) throw error;
        }
        await setTimeout(50, undefined, { signal: shutdown }).catch(() => {});
      }
    });
  }

  function get_read_account_lookup(account_ref: string) {
    const matches = list_fact_accounts(sources, account_ref);
    const source = matches.length === 1 ? matches[0] : undefined;
    const configured = source && { account_ref, exchange: source.access.exchange, external_account_id: source.external_id,
      network: source.target.kind === "replay" ? "replay" as const : source.target.network };
    return { account_ref, configured };
  }

  const replay = create_mark_replay_reader();
  const { get_session_facts, refresh_market } = create_fact_reader(db, sources, run_binding_work, refresh_simulated_account);
  const market = sources.market;
  const market_watch: MarketWatchSource | undefined = public_market.enabled ? {
    get_candles: public_market.get_watch_candles,
    get_market_snapshot: (args, signal) => public_market.read_market({ tool_name: "get_market_snapshot", args }, signal),
  } : undefined;
  const live_crosses = live_market && new LivePriceCrosses();
  async function sample_books(signal: AbortSignal) {
    while (!signal.aborted) {
      await retry_database_while_busy(async () => {
        const tickets = await db.execute("list_book_watches", undefined);
        if (!tickets.length) return;
        if (market) await refresh_market(signal);
        if (signal.aborted) return;
        const sample = market ? { ...market_facts.parse(market.feed.get()), network: market.network } : null;
        await db.execute("record_book_sample", { tickets, sample });
      }, signal);
      await setTimeout(1000, undefined, { signal }).catch(() => {});
    }
  }
  const invalidate_watch_if_inapplicable: CoreWatchCommands["invalidate_watch_if_inapplicable"] =
    command => db.execute("invalidate_watch_if_inapplicable", command);
  return {
    get_preferences: (scope: PreferenceScope, signal: AbortSignal) => db.execute("get_preferences", scope, signal),
    get_config_status: (scope: PreferenceScope, signal: AbortSignal) => db.execute("get_config_status", scope, signal),
    get_preference_preview: (input: z.input<SessionOperations["get_preference_preview"]["input"]>, signal: AbortSignal) =>
      db.execute("get_preference_preview", input, signal),
    update_preference: (input: z.input<SessionOperations["update_preference"]["input"]>, signal: AbortSignal) =>
      db.execute("update_preference", input, signal),
    get_session_access: (args: z.input<typeof session_operations.get_session_access.input>, signal: AbortSignal) =>
      db.execute("get_session_access", args, signal),
    async invoke_tool(args: z.input<typeof session_operations.register_session_tool.input>, signal: AbortSignal) {
      const registration = await db.execute("register_session_tool", args, signal);
      if (registration?.kind === "session_tool") return registration;
      const market_request = registration?.market_request
        ?? (is_market_tool(args.request.tool_name) ? market_tool.parse(args.request) : undefined);
      const market_result = market_request && await public_market.read_market(market_request, signal);
      const research_result = is_public_research_request(args.request)
        ? await read_public_research(args.request, signal) : undefined;
      const facts = args.request.tool_name === "get_account_facts"
        ? await get_session_facts(args.request.host.scope.session_ref, true, signal, { account_only: true }) : null;
      const account_result = facts ? { kind: "account_facts" as const, account: facts.account } : undefined;
      return with_session_entry(args.request.host.scope.session_ref,
        () => db.execute("commit_session_tool", { ...args, ...order_mode, market_result, research_result, account_result }, signal));
    },
    run_binding_work,
    invalidate_watch_if_inapplicable,
    get_read_authorization: (account_ref: string, signal: AbortSignal) =>
      db.execute("get_read_authorization", get_read_account_lookup(account_ref), signal),
    confirm_read_authorization: (account_ref: string, confirmation: z.infer<typeof read_grant_confirmation>, signal: AbortSignal) =>
      db.execute("confirm_read_authorization", { ...get_read_account_lookup(account_ref), confirmation, now: Date.now() }, signal),
    async get_mark_replay(session_ref: string, as_of_ms: number, input: Parameters<typeof replay>[2], signal: AbortSignal) {
      if (!await db.execute("is_active_session", session_ref, signal)) return null;
      return replay(session_ref, as_of_ms, input);
    },
    get_session_facts,
    record,
    order_mode,
    run_submissions,
    get_proposal_view: (session_ref: string, view_ref: string, signal: AbortSignal) =>
      db.execute("get_proposal_view", { session_ref, view_ref, ...order_mode }, signal),
    history: (session_ref: string, signal?: AbortSignal) => db.execute("get_session_history", session_ref, signal),
    history_page: (request: HistoryPageRequest, signal: AbortSignal) => db.execute("get_session_history_page", request, signal),
    sample_books,
    sample_market_watches(signal: AbortSignal) {
      return ignore_shutdown_cancellation(async () => {
        while (!signal.aborted) {
          const slot = get_market_watch_slot(Date.now());
          const tickets = await retry_database_while_busy(() => db.execute("list_due_market_watches", {
            slot, live_price_cross: !!live_crosses,
          }, signal), signal);
          if (tickets.length) {
            const readings = await sample_with_late_closes(market_watch, tickets, slot, signal);
            if (signal.aborted) return;
            await retry_database_while_busy(() => db.execute("record_market_watch_samples", {
              slot, tickets, readings, checked_at_ms: Date.now(), live_bids: live_crosses?.list_best_bids(),
            }), signal);
          }
          await setTimeout(1000, undefined, { signal });
        }
      }, signal);
    },
    async run_live_price_watches(shutdown: AbortSignal) {
      if (!live_market || !live_crosses) return;
      const failed = new AbortController();
      const signal = AbortSignal.any([shutdown, failed.signal]);
      let writes = Promise.resolve();
      const publish: PublishBestBid = (instrument, bid) => {
        if (signal.aborted) return;
        const crossings = live_crosses.record_best_bid(instrument, bid);
        if (!crossings.length) return;
        writes = writes.then(async () => {
          if (signal.aborted) return;
          await retry_database_while_busy(() => db.execute("record_live_price_crosses", {
            crossings, checked_at_ms: Date.now(),
          }), signal);
        }).catch(error => failed.abort(error));
      };
      try {
        await ignore_shutdown_cancellation(async () => {
          while (!signal.aborted) {
            const watches = await retry_database_while_busy(() => db.execute("list_live_price_watches", undefined, signal), signal);
            live_market.update_best_bid_subscriptions(live_crosses.update_watches(watches), publish);
            const checked_at_ms = Date.now();
            const health = live_crosses.list_changed_health(checked_at_ms);
            if (health.length) await retry_database_while_busy(() => db.execute("record_live_price_health", { health, checked_at_ms }), signal);
            await setTimeout(250, undefined, { signal });
          }
        }, signal);
      } finally {
        live_market.update_best_bid_subscriptions(new Set(), publish);
        await writes;
      }
      if (!shutdown.aborted) failed.signal.throwIfAborted();
    },
    run_episodes(signal: AbortSignal) {
      return ignore_shutdown_cancellation(async () => {
        while (!signal.aborted) {
          await retry_database_while_busy(async () => {
            if (await db.execute("has_episode_work", Date.now(), signal)) {
              await db.execute("advance_episodes", undefined, signal);
            }
          }, signal);
          await setTimeout(100, undefined, { signal });
        }
      }, signal);
    },
    async run_recaps(signal: AbortSignal, build: RecapBuilder = build_recap_result) {
      while (!signal.aborted) {
        const request = await ignore_shutdown_cancellation(async () => {
          const claim = await retry_database_while_busy(async () => {
            if (await db.execute("has_recap_work", Date.now(), signal)) {
              return db.execute("claim_recap_work", instance, signal);
            }
          }, signal);
          if (claim) return build(claim, signal);
          await setTimeout(100, undefined, { signal });
        }, signal);
        if (request === undefined) continue;
        await retry_database_while_busy(() => db.execute("submit_background_result", { owner: instance, request }), signal);
      }
    },
    async run_watches(signal: AbortSignal) {
      await retry_database_while_busy(() => db.execute("recover_watch_work", undefined), signal);
      while (!signal.aborted) {
        await retry_database_while_busy(async () => {
          const watch_time = Date.now();
          if (await db.execute("has_watch_work", watch_time)) await db.execute("advance_watches", watch_time);
          if (await db.execute("has_memory_work", Date.now())) {
            const claim = await db.execute("claim_memory_work", instance);
            if (claim) await db.execute("commit_memory", claim);
          }
          for (const watch of await db.execute("list_pending_watches", undefined)) {
            await db.execute("record_registration", { ...watch, now: Date.now(), market_watch: !!market_watch,
              ...(market && { market: { exchange: market.feed.exchange, network: market.network } }) });
          }
        }, signal);
        await setTimeout(100, undefined, { signal }).catch(() => {});
      }
    },
    async run_testnet(signal: AbortSignal) {
      if (testnet_execution) await run_testnet_execution(db, testnet_execution, with_session_entry, signal);
    },
    async run_unbindings(signal: AbortSignal) {
      while (!signal.aborted) {
        await retry_database_while_busy(finish_unbindings, signal);
        await setTimeout(100, undefined, { signal }).catch(() => {});
      }
    },
    async [Symbol.asyncDispose]() {
      stopping = true;
      sources.market?.feed.stop();
      const executions = Array.from(groups.values()).flatMap(group => Array.from(group.live));
      for (const execution of executions) execution.controller.abort();
      await Promise.all(executions.map(execution => execution.done));
      try { await db.close(); } finally { lock.close(); }
    },
  };
}
