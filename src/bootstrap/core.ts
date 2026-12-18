import { once } from "node:events";
import { create_hyperliquid_market } from "../adapters/exchanges/hyperliquid/public-market.js";
import type { TestnetSignerPermissionsReader } from "../adapters/exchanges/hyperliquid/testnet-info.js";
import { create_simulator_sender } from "../adapters/exchanges/simulator/client.js";
import { simulator_fill_quantities } from "../adapters/exchanges/simulator/protocol.js";
import { route_api_request } from "../adapters/http/api.js";
import { create_exchange_route } from "../adapters/http/exchange-connections.js";
import { is_exchange_management_path, legacy_exchange_account } from "../contracts/exchange-connections.js";
import { create_model_config_route } from "../adapters/http/model-config.js";
import { is_model_management_path } from "../contracts/model-config.js";
import { route_preference_request } from "../adapters/http/preferences.js";
import { route_tool_request } from "../adapters/http/tools.js";
import { loopback } from "../adapters/http/protocol.js";
import { reject_http, start_http } from "../adapters/http/server.js";
import { is_preference_management_path } from "../contracts/preferences.js";
import { create_telegram_client } from "../adapters/telegram/client.js";
import { poll_telegram, type TelegramPollStatus } from "../adapters/telegram/poll.js";
import { create_telegram_proposal_sends } from "../adapters/telegram/proposal-send.js";
import type { TelegramAccess } from "../adapters/telegram/protocol.js";
import { run_outbox } from "../delivery/outbox-worker.js";
import { open_database } from "../store/db.js";
import { create_fact_sources, get_hyperliquid_target, type FactSources } from "../tool_runtime/facts.js";
import type { RoleConfig } from "./config.js";
import { start_session_runtime, type RecapBuilder } from "./session-runtime.js";
import { resolve_core_database, start_core_instance } from "./core-lock.js";

export async function start_core(config: Extract<RoleConfig, { kind: "core" }>, sources: FactSources = create_fact_sources(config),
  build_recap?: RecapBuilder, read_signer_permissions?: TestnetSignerPermissionsReader): Promise<void> {
  if (!config.HRAFN_DB_PATH) throw new Error("HRAFN_DB_PATH required");
  const shutdown = new AbortController();
  let externally_stopped = false;
  const stop = () => { externally_stopped = true; shutdown.abort(); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("disconnect", stop);
  try {
    if (process.send && !process.connected) return;
    process.umask(0o077);
    const path = resolve_core_database(config.HRAFN_DB_PATH);
    const { HRAFN_SIM_SEND_PORT: port, HRAFN_SIM_SEND_TOKEN: send_token, HRAFN_SIM_FILL_QUANTITIES: fills } = config;
    const simulation = port && send_token ? { sender: create_simulator_sender({ port, token: send_token }),
      fault: config.HRAFN_SIM_FAULT ?? "normal", ...(fills && { fill_quantities: simulator_fill_quantities.parse(fills.split(",")) }) } : undefined;
    const market = create_hyperliquid_market(config.HRAFN_MARKET === "hyperliquid");
    const configured_grants = config.HRAFN_HL_TESTNET_GRANT;
    const grants = config.HRAFN_HL_TESTNET_EXECUTE === "true" && configured_grants ? [configured_grants].flat() : [];
    const signing_key = config.HRAFN_HL_TESTNET_SIGNING_KEY;
    const notify_testnet = config.HRAFN_HL_TESTNET_NOTIFY === "true";
    const signing_grant = grants.find(grant => !grant.connection_ref || read_signer_permissions);
    const send = signing_grant && signing_key ? (await import("../adapters/exchanges/hyperliquid/testnet-sender.js"))
      .create_testnet_sender(signing_key, signing_grant.signer_address) : undefined;
    const testnet = grants.length ? { grants, notify_telegram: notify_testnet, ...(send && { send }),
      ...(read_signer_permissions && { read_signer_permissions }) } : undefined;
    await using sessions = await start_session_runtime(path, sources, simulation, market, testnet);
    const db = await open_database(path, { busy_timeout_ms: 1000, max_attempts: 1 });
    try {
      if (shutdown.signal.aborted) return;
      await db.execute("ensure_general_scope", Date.now(), shutdown.signal);
      const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_ALLOWED_CHAT_IDS: chats, TELEGRAM_ALLOWED_USER_IDS: users } = config;
      const telegram: TelegramAccess | undefined = token && chats && users ? {
        source: `telegram:${token.slice(0, token.indexOf(":"))}`, chats: new Set(chats), users: new Set(users),
      } : undefined;
      const client = token && telegram ? create_telegram_client(token, config.TELEGRAM_API_BASE_URL) : undefined;
      const { TELEGRAM_HEALTH_CHAT_ID: health_chat, TELEGRAM_HEALTH_TOPIC_ID: health_topic } = config;
      if (telegram && health_chat) {
        await db.execute("initialize_health_setting", { enabled: config.TELEGRAM_PINNED_STATUS, now: Date.now(), target: {
          channel: "telegram", chat_id: health_chat, topic: health_topic ? { kind: "topic", topic_id: health_topic } : { kind: "general" },
        } }, shutdown.signal);
      }
      await db.execute("recover_outbox", Date.now(), shutdown.signal);
      const testnet_accesses = grants.map(({ account_ref, account_address, read_revision }) => ({ account_ref, account_address, read_revision }));
      for (const { account_ref } of testnet_accesses) await db.execute("recover_outbox", { now: Date.now(), account_ref }, shutdown.signal);
      const poll_status: TelegramPollStatus = { connected: false, last_poll_at: null };
      const api = config.api;
      const api_auth = api.kind === "enabled" ? api.auth_token : undefined;
      await db.execute("recover_exchange_changes", Date.now(), shutdown.signal);
      const legacy = legacy_exchange_account.safeParse({ account_ref: config.HRAFN_HL_READ_REF, network: config.HYPERLIQUID_NETWORK,
        address: config.HYPERLIQUID_ACCOUNT_ADDRESS });
      const route_exchanges = create_exchange_route(db, legacy.success ? legacy.data : null, network => get_hyperliquid_target(sources, network));
      const route_model_config = create_model_config_route(db, path, config.HRAFN_AGENT_CONFIG_PORT, config.TOOL_RUNTIME_TOKEN);
      const stop_http = api.kind === "enabled" ? await start_http(api, async request => {
        if (is_exchange_management_path(request.pathname)) return route_exchanges(request);
        if (is_model_management_path(request.pathname)) return route_model_config(request);
        if (is_preference_management_path(request.pathname)) return route_preference_request(sessions, request);
        if (!api_auth) reject_http(401, "UNAUTHORIZED");
        return route_api_request(db, request, poll_status, sessions, api_auth, telegram);
      }, shutdown.signal) : undefined;
      const tasks: Promise<void>[] = [];
      let stop_tools;
      try {
        if (config.TOOL_RUNTIME_PORT && config.TOOL_RUNTIME_TOKEN) {
          const instance = start_core_instance(path, shutdown.signal);
          stop_tools = await start_http({ kind: "enabled", host: loopback,
            port: config.TOOL_RUNTIME_PORT, auth_token: config.TOOL_RUNTIME_TOKEN },
            request => route_tool_request(db, sessions, request, instance, !!api_auth, market, telegram), shutdown.signal);
        }
        if (!shutdown.signal.aborted) {
          tasks.push(sessions.run_unbindings(shutdown.signal), sessions.run_watches(shutdown.signal),
            sessions.sample_books(shutdown.signal), sessions.sample_market_watches(shutdown.signal), sessions.run_episodes(shutdown.signal),
            sessions.run_recaps(shutdown.signal, build_recap));
          if (simulation) tasks.push(sessions.run_submissions(shutdown.signal));
          if (testnet) tasks.push(sessions.run_testnet(shutdown.signal));
          if (client && telegram) {
            const proposal_sends = create_telegram_proposal_sends();
            tasks.push(poll_telegram(db, client, telegram, poll_status, sessions, shutdown.signal, proposal_sends),
              run_outbox(db, client, telegram, shutdown.signal, { proposal_sends, ...sessions.order_mode }));
            if (notify_testnet) {
              for (const testnet_access of testnet_accesses) tasks.push(run_outbox(db, client, telegram, shutdown.signal, { testnet_access }));
            }
          }
          process.stdout.write(`${JSON.stringify({ kind: "core_ready", api_enabled: !!api_auth })}\n`);
          await Promise.race([once(shutdown.signal, "abort"), ...tasks]);
        }
      } finally {
        shutdown.abort();
        await Promise.allSettled([stop_tools?.(), stop_http?.(), ...tasks]);
      }
    } finally {
      await db.close();
    }
  } catch (error) {
    if (!externally_stopped) throw error;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    process.off("disconnect", stop);
  }
}
