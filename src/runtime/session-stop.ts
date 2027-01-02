import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal, request_id } from "../adapters/http/protocol.js";
import { define_operation } from "../store/db-operation.js";
import { failed_session_input } from "./session-queue.js";

export const http_session_input_owner = `FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
  JOIN trading_sessions s ON s.id=c.session_id AND s.status='active'
  JOIN trading_systems system ON system.id=s.system_id AND system.status<>'archived'
  WHERE e.source='http' AND e.kind='user_message' AND e.principal_json=?`;
const principal = JSON.stringify(api_principal);

export function get_stoppable_session_input(db: DatabaseSync, run_ref: string) {
  const latest = db.prepare(`SELECT m.id model_call_ref, step.id step_ref, step.status,
      e.id event_ref, ${failed_session_input} AS input_failed
    FROM agent_steps step JOIN model_calls m ON m.step_id=step.id
    JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=step.run_id
    JOIN agent_runs r ON r.id=step.run_id
    LEFT JOIN inbox_events e ON e.id=c.state_json->>'$.active_input_ref' AND e.run_id=r.id
    WHERE r.id=? AND r.status IN ('running','queued') ORDER BY step.step_index DESC LIMIT 1`).get(run_ref);
  if (!latest || latest.status === "failed" || latest.input_failed === 1) return null;
  return z.object({ model_call_ref: z.uuid(), step_ref: z.uuid(), event_ref: z.uuid().nullable() }).parse(latest);
}

export const session_stop_operations = {
  stop_session_input_if_current: define_operation("write", z.object({ session_ref: z.uuid(), request_id, event_ref: z.uuid() }),
    (db, { session_ref, request_id, event_ref }) => {
      const input = db.prepare(`SELECT e.run_id, e.semantic_status, e.processing_json->>'$.kind' disposition
        ${http_session_input_owner} AND s.id=? AND e.source_event_id=? AND e.id=?`)
        .get(principal, session_ref, request_id, event_ref);
      if (!input) return null;
      if (input.disposition === "generation_stopped") return "stopped" as const;
      if (input.semantic_status !== "pending" || typeof input.run_id !== "string") return "inactive" as const;
      const current = get_stoppable_session_input(db, input.run_id);
      if (current?.event_ref !== event_ref) return "inactive" as const;

      const { model_call_ref, step_ref } = current;
      const now = Date.now();
      const stopped = JSON.stringify({ kind: "generation_stopped" });
      db.prepare(`UPDATE inbox_events SET semantic_status='processed', processed_at=max(received_at,?), processing_json=? WHERE id=?`)
        .run(now, JSON.stringify({ kind: "generation_stopped", model_call_ref }), event_ref);
      db.prepare(`UPDATE model_calls SET status='failed', error_json=?, finished_at=max(created_at,?)
        WHERE id=? AND status IN ('running','response_lost')`).run(stopped, now, model_call_ref);
      db.prepare(`UPDATE agent_steps SET status='failed', finished_at=max(created_at,?) WHERE id=? AND status='running'`)
        .run(now, step_ref);
      // Session effects commit with their receipts. An unfinished alias still refers to a successful canonical call.
      db.prepare(`UPDATE tool_calls SET status=CASE WHEN canonical_call_id IS NULL THEN 'failed' ELSE 'succeeded' END,
        finished_at=coalesce(finished_at,max(created_at,?)),
        error_json=CASE WHEN canonical_call_id IS NULL THEN coalesce(error_json,?) END
        WHERE model_call_id=? AND input_id=? AND status IN ('running','response_lost')`)
        .run(now, stopped, model_call_ref, event_ref);
      // Other inputs may already be bound to this Run. Keep them and fence every late model/tool write from the old claim.
      db.prepare(`UPDATE agent_runs SET status='queued', lease_owner=NULL, lease_expires_at=NULL WHERE id=?`).run(input.run_id);
      return "stopped" as const;
    }),
};

export class SessionGenerations {
  private readonly active = new Map<string, Set<AbortController>>();

  async run<T>(event_ref: string, invoke: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    const attempts = this.active.get(event_ref) ?? new Set<AbortController>();
    this.active.set(event_ref, attempts);
    attempts.add(controller);
    try {
      const result = await invoke(controller.signal);
      return controller.signal.aborted ? { kind: "stopped" } as const : result;
    } finally {
      attempts.delete(controller);
      if (!attempts.size) this.active.delete(event_ref);
    }
  }

  abort(event_ref: string) {
    for (const attempt of this.active.get(event_ref) ?? []) attempt.abort();
  }
}
