import { once } from "node:events";
import { route_api_request } from "../adapters/http/api.js";
import { start_http } from "../adapters/http/server.js";
import { open_database } from "../store/db.js";
import type { RoleConfig } from "./config.js";
import { acquire_core_lock, resolve_core_database } from "./core-lock.js";

export async function start_core(config: Extract<RoleConfig, { kind: "core" }>): Promise<void> {
  if (!config.HRAFN_DB_PATH) throw new Error("HRAFN_DB_PATH required");
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("disconnect", stop);
  try {
    if (process.send && !process.connected) return;
    process.umask(0o077);
    const path = resolve_core_database(config.HRAFN_DB_PATH);
    using lock = acquire_core_lock(path);
    const db = await open_database(path, { busy_timeout_ms: 1000, max_attempts: 1 });
    try {
      if (shutdown.signal.aborted) return;
      await db.execute("ensure_general_scope", Date.now(), shutdown.signal);
      const stop_http = config.api.kind === "enabled"
        ? await start_http(config.api, (request) => route_api_request(db, request), shutdown.signal)
        : undefined;
      try {
        if (!shutdown.signal.aborted) {
          process.stdout.write(`${JSON.stringify({ kind: "core_ready", api_enabled: !!stop_http })}\n`);
          await once(shutdown.signal, "abort");
        }
      } finally {
        await stop_http?.();
      }
    } finally {
      await db.close();
    }
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    process.off("disconnect", stop);
  }
}
