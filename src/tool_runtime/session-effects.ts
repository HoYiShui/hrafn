import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SessionTool } from "../contracts/conversation.js";
import { source_version } from "../contracts/facts.js";
import type { SessionInput } from "../contracts/session.js";
import type { TelegramTarget } from "../contracts/protocols.js";
import { market_watch_reply } from "../contracts/watch.js";
import { build_session_context, get_readable_record, read_session_history } from "../context/conversation.js";
import { record_evidence } from "../context/evidence.js";
import { record_fact_attribution } from "../trading/fact-attribution.js";
import { apply_watch_command } from "../watch/lifecycle.js";

export type SessionOrigin = { input: SessionInput; target: TelegramTarget | { channel: "http" };
  kind: "user" | "fixed_watch" | "market_watch" };
type Processing = Extract<SessionTool, { tool_name: "record_input_processing" }>;
type Resolution = Extract<SessionTool, { tool_name: "record_clarification_resolution" }>;

function record_input_processing(db: DatabaseSync, { input, target, kind }: SessionOrigin, { args, host }: Processing) {
  const { scope_ref, input_ref, now, session_ref } = input;
  if (args.kind === "blocking_clarification") {
    if (kind !== "user") return null;
    for (const ref of args.targets) {
      if (!db.prepare(`SELECT 1 FROM proposal_items i WHERE i.session_id=?
        AND i.${ref.kind === "item" ? "id" : "proposal_id"}=?
        AND (i.status IN ('proposed','deferred') OR (i.kind='order' AND i.status='approved'
          AND EXISTS (SELECT 1 FROM jobs j WHERE j.item_id=i.id AND j.kind='submit_order' AND j.status IN ('queued','running'))
          AND NOT EXISTS (SELECT 1 FROM order_attempts a WHERE a.item_id=i.id AND a.status<>'prepared')))`)
        .get(session_ref, ref.kind === "item" ? ref.item_ref : ref.proposal_ref)) return null;
    }
  }
  const blocking = args.kind === "blocking_clarification";
  const outcome = kind === "fixed_watch" ? { kind: "no_reply" as const, reason: "already_addressed", explanation: "Fixed reminder recorded by core" }
    : blocking ? { kind: "reply" as const, reply: args.question } : args.outcome;
  const message_ref = outcome.kind === "reply" ? randomUUID() : null;
  if (outcome.kind === "reply") {
    const http = target.channel === "http";
    db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
      status,next_attempt_at,created_at,finished_at,delivery_result_json) VALUES (?,?,?,?,?,1,?,?,?,?,?)`)
      .run(message_ref, scope_ref, `${kind === "market_watch" ? market_watch_reply : `${target.channel}:reply:`}${input_ref}`, JSON.stringify(target),
        JSON.stringify({ text: outcome.reply.content }), http ? "sent" : "queued", now, now, http ? now : null,
        http ? '{"kind":"api_available"}' : null);
  }
  const processing = JSON.stringify({ kind: "session", result: { session_ref }, message_ref, tool_call_ref: host.tool_call_ref,
    basis: blocking ? "blocking_clarification" : args.basis, outcome: outcome.kind === "reply" ? { kind: "reply" } : outcome });
  const changed = db.prepare(`UPDATE inbox_events SET semantic_status=?,needs_clarification=?,clarification_json=?,
      clarification_message_id=?,processed_at=CASE WHEN ?=0 THEN max(received_at,?) END,processing_json=?
    WHERE id=? AND scope_id=? AND run_id=? AND semantic_status='pending' AND processing_json IS NULL`)
    .run(blocking ? "needs_clarification" : "processed", Number(blocking), blocking ? JSON.stringify(args) : null,
      blocking ? message_ref : null, Number(blocking), now, processing, input_ref, scope_ref, host.run_ref);
  if (changed.changes !== 1) throw new Error("Input processing conflict");
  return blocking ? { kind: args.kind, clarification_ref: input_ref, question_message_ref: message_ref, targets: args.targets }
    : { kind: args.kind, input_ref, message_refs: message_ref ? [message_ref] : [] };
}

function record_clarification_resolution(db: DatabaseSync, input: SessionInput, { args, host }: Resolution) {
  const refs = new Set(args.clarification_refs);
  if (refs.size !== args.clarification_refs.length) return null;
  const get_clarification = db.prepare(`SELECT q.resolved_by_event_id FROM inbox_events q
    JOIN inbox_events a ON a.id=? AND q.scope_id=a.scope_id
    WHERE q.id=? AND q.seq<a.seq AND q.source=a.source AND q.principal_json=a.principal_json
      AND a.kind='user_message' AND a.semantic_status='pending'
      AND json_extract(q.payload_json,'$.target') IS json_extract(a.payload_json,'$.target')
      AND json_extract(q.clarification_json,'$.kind')='blocking_clarification'
      AND ((q.semantic_status='needs_clarification' AND q.needs_clarification=1)
        OR (q.semantic_status='resolved' AND q.needs_clarification=0
          AND json_extract(q.resolution_json,'$.kind')=? AND json_extract(q.resolution_json,'$.explanation')=?))`);
  // Validate the whole request before updating any open clarification.
  const open_refs = [];
  const closures = [];
  for (const ref of refs) {
    const row = get_clarification.get(input.input_ref, ref, args.resolution.kind, args.resolution.explanation);
    if (!row) return null;
    const original_input = row.resolved_by_event_id;
    if (original_input === null) open_refs.push(ref);
    else if (typeof original_input !== "string") return null;
    closures.push({ clarification_ref: ref, resolved_by_input_ref: original_input ?? input.input_ref });
  }
  for (const ref of open_refs) {
    const changed = db.prepare(`UPDATE inbox_events SET semantic_status='resolved',needs_clarification=0,
      resolved_by_event_id=?,resolution_json=?,resolved_at=?,processed_at=max(received_at,?)
      WHERE id=? AND scope_id=? AND semantic_status='needs_clarification'`)
      .run(input.input_ref, JSON.stringify({ ...args.resolution, tool_call_ref: host.tool_call_ref }),
        input.now, input.now, ref, input.scope_ref);
    if (changed.changes !== 1) throw new Error("Clarification changed");
  }
  return { closures };
}

export function apply_session_tool(db: DatabaseSync, origin: SessionOrigin, request: SessionTool) {
  const { input, kind } = origin;
  const { session_ref, version_ref, scope_ref, input_ref, now } = input;
  switch (request.tool_name) {
    case "build_session_context": {
      const value = request.args.source ? get_readable_record(db, session_ref, request.args.source, input_ref)
        : build_session_context(db, session_ref, scope_ref, input_ref);
      return value ? { context_json: JSON.stringify(value) } : null;
    }
    case "search_context":
    case "list_episodes":
    case "get_episode":
    case "list_watches": {
      const value = read_session_history(db, session_ref, input_ref, request);
      return value ? { context_json: JSON.stringify(value) } : null;
    }
    case "record_input_processing": return record_input_processing(db, origin, request);
    case "record_clarification_resolution": return kind !== "user" ? null : record_clarification_resolution(db, input, request);
    case "record_fact_attribution": return kind !== "user" ? null : record_fact_attribution(db, input, request);
    case "record_evidence": {
      const saved = record_evidence(db, input, request.args);
      return saved.state === "recorded" ? { record_ref: saved.record_ref, revision: saved.revision, affected_sessions: [] } : null;
    }
    case "record_memory": {
      const sources = new Set<string>();
      for (const ref of request.args.sources) {
        const record = get_readable_record(db, session_ref, ref, input_ref);
        if (!record || record.successor_ref) return null;
        sources.add(ref.record_ref);
      }
      const record_ref = randomUUID();
      db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
        VALUES (?,'memory',?,?,'agent',1,?,1,?)`).run(record_ref, session_ref,
          JSON.stringify({ system_version_ref: version_ref }), JSON.stringify({ ...request.args, input_ref }), now);
      for (const ref of sources) db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
        VALUES (?,?,'derived_from',?,?)`).run(randomUUID(), record_ref, ref, now);
      return { record_ref, revision: 1 };
    }
    case "register_watch": {
      const { trigger } = request.args.draft;
      if (kind !== "user" || !version_ref || (trigger.kind === "review" && trigger.due_at_ms <= now)) return null;
      const saved = apply_watch_command(db, input, { kind: "register_watch", args: { kind: "create", draft: {
        ...request.args.draft, basis: request.args.draft.basis?.map(ref => source_version.parse(ref)),
        system_version_ref: version_ref, scope: { kind: "session", session_ref } } } });
      return saved.state === "registered" ? { registration: saved.registration, watch_ref: saved.watch_ref, revision: saved.revision } : null;
    }
    case "cancel_watch": {
      if (kind !== "user") return null;
      const saved = apply_watch_command(db, input, { kind: "cancel_watch", args: request.args });
      return saved.state === "cancelled" ? { status: saved.state, watch_ref: saved.watch_ref, revision: saved.revision } : null;
    }
  }
}
