import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

// A ToolCall is updated in place. Capture its two edges in the same transaction
// as the write, using the Run's checkpoint sequence even when the clock reverses.
export function install_session_progress_triggers(db: DatabaseSync) {
  db.function("session_progress_checkpoint_id", () => randomUUID());
  const append = (kind: "tool_started" | "tool_finished", at: string) => `
    INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
    SELECT session_progress_checkpoint_id(),e.run_id,NEW.step_id,
      (SELECT coalesce(max(sequence),0)+1 FROM checkpoints WHERE run_id=e.run_id),1,
      json_object('version',1,'kind','${kind}','model_call_ref',NEW.model_call_id,'tool_call_ref',NEW.id,
        'status',${kind === "tool_started" ? "'running'" : "NEW.status"}),${at}
    FROM inbox_events e WHERE e.id=NEW.input_id AND e.source='http' AND e.kind='user_message' AND ${at} IS NOT NULL;`;
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS session_progress_registration AFTER INSERT ON main.tool_calls
    WHEN NEW.input_id IS NOT NULL AND NEW.canonical_call_id IS NULL BEGIN
      ${append("tool_started", "NEW.created_at")}
      ${append("tool_finished", "NEW.finished_at")}
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS session_progress_completion AFTER UPDATE OF status ON main.tool_calls
    WHEN NEW.input_id IS NOT NULL AND NEW.canonical_call_id IS NULL AND OLD.status='running' AND NEW.status<>'running' BEGIN
      ${append("tool_finished", "NEW.finished_at")}
    END;`);
}

type Tool = {
  tool_call_ref: string;
  tool_name: string;
  started_at_ms: number;
  finished_at_ms: number | null;
  status: string;
  result_code?: "source_unavailable";
};
type ProgressEvent = {
  seq: number;
  kind: "tool_started" | "tool_finished" | "auto_continue" | "retry" | "steered" | "tool_skipped";
  at_ms: number;
  tool_call_ref?: string;
  tool_name?: string;
  status?: string;
  result_code?: "source_unavailable";
  reason?: string;
  next_reply_ref?: string;
};

const retry_layer = z.enum(["request", "empty_stream", "turn"]);
const continuation_reason = z.enum(["length", "truncated_tool_input", "invalid_tool_input", "promise", "tool_calls", "missing_results"]);

export function list_session_progress_events(db: DatabaseSync, run_ref: string, reply_ref: string,
  tools: readonly Tool[], visible_tools: Record<string, string>) {
  const rows = db.prepare(`SELECT p.sequence,p.created_at,p.state_json->>'$.kind' kind,m.id model_call_ref,
      p.state_json->>'$.tool_call_ref' tool_call_ref,p.state_json->>'$.tool_name' tool_name,p.state_json->>'$.status' status,
      p.state_json->>'$.reason' reason,p.state_json->>'$.layer' layer,p.state_json->>'$.retry_at_ms' retry_at_ms,
      p.state_json->>'$.input_ref' input_ref,p.state_json->>'$.reply_ref' reply_ref,n.id next_reply_ref
    FROM checkpoints p JOIN agent_steps s ON s.id=p.step_id AND s.run_id=p.run_id
    JOIN agent_runs r ON r.id=s.run_id
    JOIN model_calls m ON m.id=p.state_json->>'$.model_call_ref' AND m.step_id=s.id
    JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=r.id
    JOIN inbox_events e ON e.id=c.state_json->>'$.active_input_ref' AND e.run_id=r.id AND e.scope_id=r.scope_id
    LEFT JOIN inbox_events n ON n.id=p.state_json->>'$.next_reply_ref' AND n.scope_id=r.scope_id
      AND (n.run_id=r.id OR (n.run_id IS NULL AND e.processing_json->>'$.next_reply_ref'=n.id))
      AND n.source=e.source AND n.kind=e.kind AND n.principal_json=e.principal_json AND n.id<>e.id
    WHERE p.run_id=? AND e.id=? AND p.state_json->>'$.kind' IN
      ('tool_started','tool_finished','model_retry','auto_continue','steered','tool_skipped')
      AND NOT (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id)
    ORDER BY p.sequence`).all(run_ref, reply_ref);
  const events: ProgressEvent[] = [];
  const seen = new Set<string>();
  function add(key: string, event: Omit<ProgressEvent, "seq">) {
    if (seen.has(key)) return;
    seen.add(key);
    events.push({ seq: events.length + 1, ...event });
  }
  const calls = new Map(tools.map(tool => [tool.tool_call_ref, tool]));
  function add_tool(tool: Tool, finished: boolean) {
    const { tool_call_ref, tool_name, started_at_ms, finished_at_ms, status } = tool;
    add(`start:${tool_call_ref}`, { kind: "tool_started", tool_call_ref, tool_name, at_ms: started_at_ms, status: "running" });
    if (finished && finished_at_ms !== null) {
      add(`finish:${tool_call_ref}`, { kind: "tool_finished", tool_call_ref, tool_name, at_ms: finished_at_ms, status,
        ...(status === "succeeded" && tool.result_code && { result_code: tool.result_code }) });
    }
  }
  // Calls registered before the upgrade have no checkpoint. Keep them before
  // newly recorded edges, including when an old running call finishes later.
  const started = new Set(rows.filter(row => row.kind === "tool_started").map(row => row.tool_call_ref));
  const finished = new Set(rows.filter(row => row.kind === "tool_finished").map(row => row.tool_call_ref));
  for (const tool of tools) {
    if (!started.has(tool.tool_call_ref)) add_tool(tool, !finished.has(tool.tool_call_ref));
  }
  for (const row of rows) {
    const { kind, model_call_ref, tool_call_ref, tool_name, next_reply_ref } = row;
    const at_ms = z.int().parse(row.created_at);
    if (kind === "tool_started" || kind === "tool_finished") {
      const tool = typeof tool_call_ref === "string" && calls.get(tool_call_ref);
      if (!tool) continue;
      const status = row.status;
      if (kind === "tool_finished" && (status === "succeeded" || status === "failed" || status === "response_lost")) {
        // Recovery can resolve response_lost later. Never rewrite an observed edge.
        add_tool({ ...tool, finished_at_ms: at_ms, status }, true);
      } else add_tool(tool, kind === "tool_finished");
    } else if (kind === "model_retry" && typeof row.retry_at_ms === "number") {
      const reason = retry_layer.safeParse(row.layer).data;
      add(`retry:${row.sequence}`, { kind: "retry", at_ms, ...(reason && { reason }) });
    } else if (kind === "auto_continue" && row.input_ref === reply_ref) {
      const reason = continuation_reason.safeParse(row.reason).data;
      add(`continue:${model_call_ref}`, { kind, at_ms, ...(reason && { reason }) });
    } else if (kind === "steered" && row.reply_ref === reply_ref && typeof next_reply_ref === "string" && z.uuid().safeParse(next_reply_ref).success) {
      add("steered", { kind, at_ms, next_reply_ref });
    } else if (kind === "tool_skipped" && row.reply_ref === reply_ref && typeof tool_call_ref === "string"
      && z.uuid().safeParse(tool_call_ref).success && !calls.has(tool_call_ref)
      && typeof tool_name === "string" && Object.hasOwn(visible_tools, tool_name)) {
      add(`skip:${tool_call_ref}`, { kind, at_ms, tool_call_ref, tool_name, status: "skipped" });
    }
  }
  return events;
}
