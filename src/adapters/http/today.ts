import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import type { SessionRuntime } from "../../bootstrap/session-runtime.js";
import { briefing_change, briefing_state, create_briefing_state, get_briefing_inbox, is_briefing_active, list_briefing_studies,
  list_briefing_watch_sources, record_briefing_check, record_briefing_feedback, undo_briefing_feedback } from "../../runtime/briefings.js";
import type { Database } from "../../store/db.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

function load(path: string) {
  try { return briefing_state.parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return create_briefing_state();
    return null;
  }
}

// Core owns the schedule beside its database. The active Core lock serializes
// writers, and each replacement commits the cursor and notices together.
export function create_today(path: string, db: Database, mode: SessionRuntime["order_mode"]) {
  const file = `${path}.briefings.json`;
  let state = load(file);
  function commit(next: NonNullable<typeof state>) {
    const temp = `${file}.${randomUUID()}`;
    try {
      writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: "wx", flush: true });
      renameSync(temp, file);
      state = next;
    } finally { rmSync(temp, { force: true }); }
  }
  async function heartbeat(signal: AbortSignal) {
    while (!signal.aborted) {
      if (state && is_briefing_active(state.settings)) {
        const current = state;
        try {
          const { updates, ...view } = await db.execute("get_today", mode, signal);
          if (!signal.aborted && state === current) {
            const next = structuredClone(current);
            record_briefing_check(next, Date.now(), updates, view);
            commit(next);
          }
        } catch {
          // Leave the last successful cursor intact. A failed schedule must not
          // take down execution or masquerade as a completed market check.
          if (!signal.aborted) process.stderr.write("today: briefing check failed\n");
        }
      }
      await setTimeout(30000, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  }
  async function route(request: ApiRequest): Promise<ApiResponse> {
    if (request.has_query) reject_http(400, "INVALID_QUERY");
    if (request.method !== "GET" && request.method !== "POST") reject_http(404, "NOT_FOUND");
    const change = request.method === "POST" ? briefing_change.safeParse(await request.read_json()) : undefined;
    if (change && !change.success) reject_http(400, "INVALID_BRIEFING_CHANGE");
    if (!state) reject_http(503, "BRIEFING_UNAVAILABLE");
    const { updates, readable_studies, watch_conclusions, watch_samples, historical_watches, resolved_review_events, ...view } = await db.execute("get_today_with_study_sources", {
      mode, sources: list_briefing_studies(state), watch_sources: list_briefing_watch_sources(state),
    }, request.signal);
    request.signal.throwIfAborted();
    const snapshot = { ...view, watch_conclusions, watch_samples, resolved_review_events };
    if (change) {
      const next = structuredClone(state);
      const input = change.data;
      if (input.action === "configure") {
        if (state.revision !== input.revision) reject_http(409, "BRIEFING_CHANGED");
        const now = Date.now();
        if (state.settings.enabled && input.settings.enabled) {
          next.settings.updates = input.settings.updates;
          next.settings.proactive = input.settings.proactive;
          if (input.settings.quiet_important !== true) next.settings.quiet_important = input.settings.quiet_important;
          record_briefing_check(next, now, updates, snapshot);
        }
        next.revision++;
        next.settings = input.settings;
        if (!is_briefing_active(input.settings)) {
          next.checked_at_ms = null;
          next.known = [];
          next.deferred = [];
          next.pending = [];
          delete next.backlog;
          delete next.watch_conclusions;
        } else record_briefing_check(next, now, updates, snapshot, !state.settings.enabled && input.settings.enabled);
      } else if (input.action === "feedback") {
        if (!record_briefing_feedback(next, input.id, input.feedback, Date.now(), snapshot, updates)) {
          reject_http(409, "BRIEFING_CHANGED");
        }
      } else if (input.action === "undo_feedback") {
        if (!undo_briefing_feedback(next, input.id, input.feedback_revision)) reject_http(409, "BRIEFING_CHANGED");
      } else {
        if (input.through > next.latest) reject_http(409, "BRIEFING_CHANGED");
        next.through = Math.max(input.through, next.through);
      }
      commit(next);
    }
    const { historical_items, ...inbox } = get_briefing_inbox(state, snapshot, updates, readable_studies, historical_watches);
    return { status: 200, body: { ...inbox, ...view, items: [...view.items, ...historical_items], proactive_supported: true, now_ms: Date.now(),
      more: view.more || (state.notices[0]?.id ?? 0) > state.through + 1 } };
  }
  return { heartbeat, route };
}
