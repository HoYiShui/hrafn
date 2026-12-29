import { run_role } from "./lifecycle.js";
import { DatabaseSync } from "node:sqlite";
import { route_model_invocation } from "./model-invoker.js";
import { route_credentials } from "../adapters/http/credentials.js";
import { credential_path } from "../contracts/credentials.js";
import { once } from "node:events";
import { create_today } from "../adapters/http/today.js";
import { HyperliquidLiveMarket } from "../adapters/exchanges/hyperliquid/public-live.js";
import { create_hyperliquid_market } from "../adapters/exchanges/hyperliquid/public-market.js";
import type { TestnetSignerPermissionsReader } from "../adapters/exchanges/hyperliquid/testnet-info.js";
import { create_simulator_sender } from "../adapters/exchanges/simulator/client.js";
import { simulator_fill_quantities } from "../adapters/exchanges/simulator/protocol.js";
import { route_api_request } from "../adapters/http/api.js";
import { create_exchange_route } from "../adapters/http/exchange-connections.js";
import { create_market_candles_route, market_candles_path, market_live_path, route_market_live } from "../adapters/http/market.js";
import { is_exchange_management_path, legacy_exchange_account } from "../contracts/exchange-connections.js";
import { create_model_config_route } from "../adapters/http/model-config.js";
import { create_model_provider_route } from "../adapters/http/model-provider.js";
import { is_provider_management_path } from "../contracts/model-provider.js";
import { is_model_management_path } from "../contracts/model-config.js";
import { route_preference_request } from "../adapters/http/preferences.js";
import { StudyRunner } from "../research/runner.js";
import { AnalysisRunner } from "../research/analysis.js";
import { route_study_forecast } from "../adapters/http/study-forecast.js";
import { route_studies } from "../adapters/http/studies.js";
import { route_tool_request } from "../adapters/http/tools.js";
import { loopback } from "../adapters/http/protocol.js";
import { reject_http, start_http } from "../adapters/http/server.js";
import { is_preference_management_path } from "../contracts/preferences.js";
import { route_telegram_config } from "../adapters/http/telegram-config.js";
import { is_telegram_management_path } from "../contracts/telegram-config.js";
import { create_telegram_runtime } from "./telegram-runtime.js";
import { SessionPreviews } from "../runtime/session-preview.js";
import { SessionGenerations } from "../runtime/session-stop.js";
import { open_database } from "../store/db.js";
import { create_fact_sources, get_hyperliquid_target, type FactSources } from "../tool_runtime/facts.js";
import type { RoleConfig } from "./config.js";
import { start_session_runtime, type RecapBuilder } from "./session-runtime.js";
import { start_core_instance } from "./core-lock.js";
import { release_model_claims_from_stopped_cores } from "./model-recovery.js";
import { start_mainnet_account_streams } from "./mainnet-account-stream.js";

export async function start_core(config: Extract<RoleConfig, { kind: "core" }>, sources: FactSources = create_fact_sources(config),
  build_recap?: RecapBuilder, read_signer_permissions?: TestnetSignerPermissionsReader,
  // The minute mode is used by historical test replays. Core startup always uses the live default.
  watch_bid_mode: "live" | "minute" = "live"): Promise<void> {
  if (!config.HRAFN_DB_PATH) throw new Error("HRAFN_DB_PATH required");
  return run_role(config.HRAFN_DB_PATH, async (path, shutdown) => {
    const { HRAFN_SIM_SEND_PORT: port, HRAFN_SIM_SEND_TOKEN: send_token, HRAFN_SIM_FILL_QUANTITIES: fills } = config;
    const simulation = port && send_token ? { sender: create_simulator_sender({ port, token: send_token }),
      fault: config.HRAFN_SIM_FAULT ?? "normal", ...(fills && { fill_quantities: simulator_fill_quantities.parse(fills.split(",")) }) } : undefined;
    const market = create_hyperliquid_market(config.HRAFN_MARKET === "hyperliquid");
    using live_market = new HyperliquidLiveMarket(market.enabled);
    const mainnet = config.HRAFN_HL_MAINNET_EXECUTE === "true";
    const configured_grants = mainnet ? config.HRAFN_HL_MAINNET_GRANT
      : config.HRAFN_HL_TESTNET_EXECUTE === "true" ? config.HRAFN_HL_TESTNET_GRANT : undefined;
    const grants = configured_grants ? [configured_grants].flat() : [];
    if (grants.some(grant => (grant.network === "MAINNET") !== mainnet)) throw new Error("Hyperliquid network mismatch");
    const notify = (mainnet ? config.HRAFN_HL_MAINNET_NOTIFY : config.HRAFN_HL_TESTNET_NOTIFY) === "true";
    const signing_grant = grants.find(grant => mainnet || !grant.connection_ref || read_signer_permissions);
    const get_send = signing_grant ? (await import("../adapters/exchanges/hyperliquid/testnet-sender.js"))
      .create_testnet_sender_from_config(config.HRAFN_CONFIG_DIR, signing_grant.signer_address, mainnet ? grants : undefined) : undefined;
    const testnet = grants.length ? { grants, notify_telegram: notify, ...(get_send && { get_send }),
      ...(read_signer_permissions && { read_signer_permissions }) } : undefined;
    await using sessions = await start_session_runtime(path, sources, simulation, market, testnet,
      market.enabled && watch_bid_mode === "live" ? live_market : undefined);
    const db = await open_database(path, { busy_timeout_ms: 1000, max_attempts: 1 });
    try {
      if (shutdown.signal.aborted) return;
      await db.execute("ensure_general_scope", Date.now(), shutdown.signal);
      const testnet_accesses = grants.map(({ account_ref, account_address, read_revision, network = "TESTNET" }) =>
        ({ account_ref, account_address, read_revision, network }));
      for (const access of [config.HRAFN_HL_TESTNET_READ ?? [], config.HRAFN_HL_MAINNET_READ ?? []].flat()) {
        if (!testnet_accesses.some(item => item.account_ref === access.account_ref)) {
          testnet_accesses.push({ ...access, network: access.network ?? "TESTNET" });
        }
      }
      const telegram = create_telegram_runtime(db, config, sessions, shutdown.signal, testnet_accesses.filter(access =>
        (access.network === "MAINNET" ? config.HRAFN_HL_MAINNET_NOTIFY : config.HRAFN_HL_TESTNET_NOTIFY) === "true"));
      const { TELEGRAM_HEALTH_CHAT_ID: health_chat, TELEGRAM_HEALTH_TOPIC_ID: health_topic } = config;
      if (telegram.startup.settings.enabled && health_chat && !(await db.execute("get_telegram_config", undefined, shutdown.signal)).desired) {
        await db.execute("initialize_health_setting", { enabled: config.TELEGRAM_PINNED_STATUS, now: Date.now(), target: {
          channel: "telegram", chat_id: health_chat, topic: health_topic ? { kind: "topic", topic_id: health_topic } : { kind: "general" },
        } }, shutdown.signal);
      }
      await db.execute("recover_outbox", Date.now(), shutdown.signal);
      for (const { account_ref } of testnet_accesses) await db.execute("recover_outbox", { now: Date.now(), account_ref }, shutdown.signal);
      const api = config.api;
      const today = create_today(path, db, sessions.order_mode);
      const api_auth = api.kind === "enabled" ? api.auth_token : undefined;
      await db.execute("recover_exchange_changes", Date.now(), shutdown.signal);
      const legacy = legacy_exchange_account.safeParse({ account_ref: config.HRAFN_HL_READ_REF, network: config.HYPERLIQUID_NETWORK,
        address: config.HYPERLIQUID_ACCOUNT_ADDRESS });
      const route_exchanges = create_exchange_route(db, legacy.success ? legacy.data : null, network => get_hyperliquid_target(sources, network));
      const route_model_config = create_model_config_route(db, config.HRAFN_CONFIG_DIR);
      const route_model_provider = create_model_provider_route(db, config.HRAFN_CONFIG_DIR, route_model_config);
      const studies = new StudyRunner(db, market.enabled);
      const generations = new SessionGenerations();
      const analyses = new AnalysisRunner(db, generations, config.HRAFN_STUDY_PYTHON);
      const previews = config.HRAFN_SESSION_MESSAGES_STREAM ? new SessionPreviews() : undefined;
      const route_market_candles = create_market_candles_route(market, shutdown.signal);
      const instance = config.TOOL_RUNTIME_PORT && config.TOOL_RUNTIME_TOKEN ? start_core_instance(path, shutdown.signal) : undefined;
      const stop_http = api.kind === "enabled" ? await start_http(api, async request => {
        if (request.pathname === credential_path) return route_credentials(config.HRAFN_CONFIG_DIR, request);
        if (is_exchange_management_path(request.pathname)) return route_exchanges(request);
        if (is_provider_management_path(request.pathname)) return route_model_provider(request);
        if (is_model_management_path(request.pathname)) return route_model_config(request);
        if (is_telegram_management_path(request.pathname)) return route_telegram_config(db, telegram, request);
        if (is_preference_management_path(request.pathname)) return route_preference_request(sessions, request);
        if (!api_auth) reject_http(401, "UNAUTHORIZED");
        if (request.pathname === "/v1/personal/today") return today.route(request);
        if (request.pathname.startsWith("/v1/sessions/") && request.pathname.endsWith("/forecast")) return route_study_forecast(db, config.HRAFN_CONFIG_DIR, request);
        if (request.pathname.startsWith("/v1/sessions/") && request.pathname.includes("/studies")) return route_studies(db, request, studies, analyses);
        if (request.pathname === market_live_path) return route_market_live(live_market, request);
        if (request.pathname === market_candles_path) return route_market_candles(request);
        return route_api_request(db, request, telegram.poll_status, sessions, api_auth, telegram.access, previews, generations,
          config.HRAFN_PERSONAL_TELEGRAM, config.HRAFN_PERSONAL_EMBEDDING_SOCKET, instance?.id);
      }, shutdown.signal) : undefined;
      const tasks: Promise<void>[] = [];
      using model_db = config.TOOL_RUNTIME_PORT ? new DatabaseSync(path, { timeout: 100 }) : undefined;
      model_db?.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;");
      let stop_tools;
      try {
        if (instance && model_db && config.TOOL_RUNTIME_PORT && config.TOOL_RUNTIME_TOKEN) {
          release_model_claims_from_stopped_cores(model_db, instance);
          stop_tools = await start_http({ kind: "enabled", host: loopback,
            port: config.TOOL_RUNTIME_PORT, auth_token: config.TOOL_RUNTIME_TOKEN },
            request => request.pathname === "/v1/model/invoke"
              ? route_model_invocation(model_db, config.HRAFN_CONFIG_DIR, request, instance, !!api_auth, generations, telegram.access, previews,
                config.HRAFN_PERSONAL_TELEGRAM)
              : route_tool_request(db, sessions, request, instance.id, !!api_auth, market, telegram.access, config.HRAFN_PERSONAL_TELEGRAM,
                studies.wake, config.HRAFN_PERSONAL_EMBEDDING_SOCKET), shutdown.signal);
        }
        if (!shutdown.signal.aborted) {
          tasks.push(sessions.run_unbindings(shutdown.signal), sessions.run_watches(shutdown.signal),
            sessions.sample_books(shutdown.signal), sessions.sample_market_watches(shutdown.signal), sessions.run_episodes(shutdown.signal),
            sessions.run_recaps(shutdown.signal, build_recap));
          if (market.enabled && watch_bid_mode === "live") tasks.push(sessions.run_live_price_watches(shutdown.signal));
          if (simulation) tasks.push(sessions.run_submissions(shutdown.signal));
          if (testnet) tasks.push(sessions.run_testnet(shutdown.signal));
          if (api_auth) tasks.push(studies.run(shutdown.signal), analyses.run(shutdown.signal));
          if (api_auth) tasks.push(today.heartbeat(shutdown.signal));
          if (testnet_accesses.some(access => access.network === "MAINNET")) {
            tasks.push(start_mainnet_account_streams(path, testnet_accesses, new Set(grants.map(grant => grant.account_ref)),
              config.HRAFN_HL_MAINNET_NOTIFY === "true", shutdown.signal));
          }
          tasks.push(telegram.run_telegram_runtime());
          const stopped = Promise.race([once(shutdown.signal, "abort"), ...tasks]);
          await Promise.race([telegram.ready, stopped]);
          if (!shutdown.signal.aborted) {
            process.stdout.write(`${JSON.stringify({ kind: "core_ready", api_enabled: !!api_auth })}\n`);
            await stopped;
          }
        }
      } finally {
        shutdown.abort();
        await Promise.allSettled([stop_tools?.(), stop_http?.(), ...tasks]);
      }
    } finally {
      await db.close();
    }
  });
}
