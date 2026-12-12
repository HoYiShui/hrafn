import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { market_facts } from "../contracts/facts.js";
import type { CoreWatchCommands } from "../contracts/protocols.js";
import type { HistoryPageRequest } from "../contracts/session-history.js";
import { create_mark_replay_reader } from "../context/mark.js";
import type { read_grant_confirmation } from "../contracts/account-read.js";
import type { z } from "zod";
import { connect_database } from "../store/db-client.js";
import { retry_database_while_busy } from "../store/db.js";
import { create_fact_reader, type FactSources } from "../tool_runtime/facts.js";
import type { session_operations, SessionRequest } from "../tool_runtime/session.js";
import type { BindingIdentity } from "../trading/bindings.js";
import { acquire_core_lock, resolve_core_database } from "./core-lock.js";

type Execution = { controller: AbortController; done: Promise<void> };
type Group = { live: Set<Execution>; closing: boolean; exited: number };
export type SessionRuntime = Awaited<ReturnType<typeof start_session_runtime>>;

export async function start_session_runtime(database: string, sources: FactSources = { accounts: [] }) {
  const path = resolve_core_database(database);
  const lock = acquire_core_lock(path);
  const instance = randomUUID();
  const db = await connect_database<typeof session_operations>(new URL("./session-worker.ts", import.meta.url), path,
    { busy_timeout_ms: 500, max_attempts: 3 }).catch(error => { lock.close(); throw error; });
  const groups = new Map<string, Group>();
  let stopping = false;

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
      if (!group.closing && !group.live.size) groups.delete(key);
      completion.resolve();
    }
  }

  async function finish_unbindings() {
    for (const binding of await db.execute("list_closing_bindings", undefined)) {
      const key = binding.binding_ref;
      let group = groups.get(key);
      if (!group?.closing) {
        group ??= { live: new Set(), closing: false, exited: 0 };
        group.closing = true;
        group.exited = group.live.size;
        groups.set(key, group);
        for (const execution of group.live) execution.controller.abort();
      }
      if (group.live.size) continue;
      await db.execute("release_binding", { binding, exited: group.exited, instance, now: Date.now() });
      groups.delete(key);
    }
  }

  function get_read_account_lookup(account_ref: string) {
    const matches = sources.accounts.filter(source => source.ref === account_ref);
    const source = matches.length === 1 ? matches[0] : undefined;
    const configured = source && { account_ref, exchange: source.access.exchange, external_account_id: source.external_id,
      network: source.target.kind === "replay" ? "replay" as const : source.target.network };
    return { account_ref, configured };
  }

  const replay = create_mark_replay_reader();
  const { get_session_facts, refresh_market } = create_fact_reader(db, sources, run_binding_work);
  const market = sources.market;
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
    get_session_access: (args: z.input<typeof session_operations.get_session_access.input>, signal: AbortSignal) =>
      db.execute("get_session_access", args, signal),
    async invoke_tool(args: z.input<typeof session_operations.register_session_tool.input>, signal: AbortSignal) {
      await db.execute("register_session_tool", args, signal);
      return db.execute("commit_session_tool", args, signal);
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
    record: (request: SessionRequest, signal?: AbortSignal) => db.execute("record_session_command", request, signal),
    get_proposal_view: (session_ref: string, view_ref: string, signal: AbortSignal) =>
      db.execute("get_proposal_view", { session_ref, view_ref }, signal),
    history: (session_ref: string, signal?: AbortSignal) => db.execute("get_session_history", session_ref, signal),
    history_page: (request: HistoryPageRequest, signal: AbortSignal) => db.execute("get_session_history_page", request, signal),
    sample_books,
    async run_watches(signal: AbortSignal) {
      await retry_database_while_busy(() => db.execute("recover_watch_work", undefined), signal);
      while (!signal.aborted) {
        await retry_database_while_busy(async () => {
          if (await db.execute("has_watch_work", Date.now())) await db.execute("advance_watches", undefined);
          if (await db.execute("has_memory_work", Date.now())) {
            const claim = await db.execute("claim_memory_work", instance);
            if (claim) await db.execute("commit_memory", claim);
          }
          for (const watch of await db.execute("list_pending_watches", undefined)) {
            await db.execute("record_registration", { ...watch, now: Date.now(),
              ...(market && { market: { exchange: market.feed.exchange, network: market.network } }) });
          }
        }, signal);
        await setTimeout(100, undefined, { signal }).catch(() => {});
      }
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
