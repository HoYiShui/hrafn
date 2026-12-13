import { z } from "zod";

export const json_limit_bytes = 1024 * 1024;
const uuid = z.uuid();
const tool_names = ["get_health_status", "record_general_input_processing", "build_session_context", "get_proposal_view",
  "create_proposal", "replace_proposal_items", "record_order_confirmation", "record_evidence", "record_fact_attribution",
  "record_memory", "register_watch", "cancel_watch", "record_clarification_resolution", "record_input_processing",
  "get_market_snapshot", "get_candles", "list_watches", "search_context", "list_episodes", "get_episode"] as const;
export const input_kinds = ["user_message", "user_callback", "watch", "order_update", "system"] as const;
export const record_kinds = ["evidence", "correction", "memory", "recap", "summary", "observation", "receipt",
  "attribution", "sender_stopped", "binding_release", "calculation"] as const;

export type DiagnosticRow = Record<string, unknown>;

export function read_label<const Labels extends readonly string[]>(value: unknown, labels: Labels): Labels[number] | null {
  return labels.find(label => label === value) ?? null;
}

export function read_ref(value: unknown) {
  const parsed = uuid.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function read_count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function read_elapsed_ms(start: unknown, end: unknown) {
  const started = read_count(start), finished = read_count(end);
  return started !== null && finished !== null && finished >= started ? finished - started : null;
}

function is_object(value: unknown): value is DiagnosticRow {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function read_object(value: unknown): DiagnosticRow | undefined {
  return is_object(value) ? value : undefined;
}

export function read_json(value: unknown): unknown {
  if (typeof value !== "string" || Buffer.byteLength(value) > json_limit_bytes) return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}

export function select_json(column: string, alias: string) {
  return `CASE WHEN octet_length(${column}) <= ${json_limit_bytes} THEN ${column} END AS ${alias},
    octet_length(${column}) > ${json_limit_bytes} AS ${alias}_oversize`;
}

export function limit_rows<T, U>(source: Iterable<T>, limit: number, project: (row: T) => U) {
  const rows: U[] = [];
  for (const row of source) {
    if (rows.length === limit) return { rows, truncated: true };
    rows.push(project(row));
  }
  return { rows, truncated: false };
}

function count_values(object: DiagnosticRow, fields: readonly string[]) {
  return Object.fromEntries(fields.flatMap(field => {
    const value = object[field];
    return Array.isArray(value) ? [[field, value.length]] : [];
  }));
}

function project_context(value: unknown) {
  const context = read_object(value);
  if (!context) return null;
  const records = Array.isArray(context.records) ? context.records : [];
  const version = read_object(context.system);
  const episode = read_object(context.ongoing_episode_version);
  const record_counts = Object.fromEntries(record_kinds.flatMap(kind => {
    const count = records.filter(record => read_object(record)?.kind === kind).length;
    return count ? [[kind, count]] : [];
  }));
  return {
    sections: count_values(context, ["records", "watches", "pending_items", "clarifications", "history", "order_views", "episodes",
      "orders", "fills"]),
    record_counts,
    record_kind: read_label(context.kind, record_kinds),
    system_version_ref: read_ref(version?.version_ref),
    system_version_revision: read_count(version?.revision),
    ongoing_episode_version_ref: read_ref(episode?.version_ref),
    order_binding_present: read_object(context.order_binding) !== undefined,
  };
}

function project_messages(messages: unknown[], scope: unknown, active_input_ref: string | null, limit: number) {
  const first = read_object(messages[0]);
  const envelope = scope === "session" && first?.role === "user" ? read_object(read_json(first.content)) : undefined;
  const session_snapshot = Array.isArray(envelope?.inputs) && read_object(envelope.context) ? envelope : undefined;
  const inputs = Array.isArray(session_snapshot?.inputs) ? session_snapshot.inputs : [];
  const basis = read_object(session_snapshot?.basis);
  const tool_contexts: { message_index: number; block_index: number; context: NonNullable<ReturnType<typeof project_context>> }[] = [];
  let tool_context_count = 0;
  // General places the host envelope after plain-text history and before any tool exchange.
  const first_block_message = messages.findIndex(message => Array.isArray(read_object(message)?.content));
  const general_index = (first_block_message === -1 ? messages.length : first_block_message) - 1;
  const projected = messages.map((message, message_index) => {
    const row = read_object(message);
    const role = read_label(row?.role, ["user", "assistant"]);
    const content = row?.content;
    if (typeof content === "string") {
      const envelope = scope === "general" && role === "user" && message_index === general_index && active_input_ref !== null
        ? read_object(read_json(content)) : undefined;
      const is_active = envelope?.active === true && envelope.input_ref === active_input_ref;
      const kind = session_snapshot && message_index === 0 ? "session_context" : is_active ? "active_input" : "text";
      return { role, kind };
    }
    if (!Array.isArray(content)) return { role, kind: "unrecognized" };
    const block_counts = { text: 0, tool_use: 0, tool_result: 0, other: 0 };
    for (const [block_index, value] of content.entries()) {
      const block = read_object(value);
      const kind = read_label(block?.type, ["text", "tool_use", "tool_result"]) ?? "other";
      block_counts[kind]++;
      if (role !== "user" || kind !== "tool_result") continue;
      const result = read_object(read_json(block?.content));
      const context = project_context(read_json(result?.context_json));
      if (context) {
        tool_context_count++;
        if (tool_contexts.length < limit) tool_contexts.push({ message_index, block_index, context });
      }
    }
    return { role, kind: "blocks", block_counts };
  });
  return {
    messages: limit_rows(projected, limit, message => message),
    session_snapshot: session_snapshot ? {
      inputs: limit_rows(inputs, limit, value => {
        const input = read_object(value);
        return { kind: read_label(input?.kind, input_kinds), active: input?.active === true, seq: read_count(input?.seq) };
      }),
      context: project_context(session_snapshot.context),
      basis: { version_ref: read_ref(basis?.version_ref), evidence_ref: read_ref(basis?.evidence_ref) },
    } : null,
    tool_contexts: { rows: tool_contexts, truncated: tool_context_count > tool_contexts.length },
  };
}

export function project_model_request(row: DiagnosticRow, scope: unknown, active_input_ref: string | null, limit: number) {
  if (row.request_json_oversize === 1) return { state: "size_limit" };
  const request = read_object(read_json(row.request_json));
  if (!request || !Array.isArray(request.messages)) return { state: "unrecognized" };
  const tools = Array.isArray(request.tools) ? request.tools : [];
  return {
    state: "recorded",
    system_prompt_present: typeof request.system === "string" || Array.isArray(request.system),
    max_tokens: read_count(request.max_tokens),
    tools: limit_rows(tools, limit, tool => read_label(read_object(tool)?.name, tool_names)),
    ...project_messages(request.messages, scope, active_input_ref, limit),
  };
}

const diagnostic_kinds = ["reply", "no_reply", "rejected", "done", "blocking_clarification", "observation", "create",
  "clarified_without_change", "abandoned_request", "current_input", "existing", "episode", "unresolved", "new_episode"] as const;
const diagnostic_reasons = ["no_action_required", "already_addressed", "invalid_reference", "item_not_applicable",
  "input_not_eligible"] as const;

function project_tool_json(value: unknown, oversize: unknown) {
  if (oversize === 1) return { state: "size_limit" };
  if (value == null) return { state: "not_recorded" };
  const json = read_json(value);
  const data = read_object(json);
  if (!data) return { state: "recorded", shape: Array.isArray(json) ? "array" : "scalar" };
  const outcome = read_object(data.outcome);
  const source = read_object(data.source);
  return {
    state: "recorded",
    shape: "object",
    kind: read_label(data.kind, diagnostic_kinds),
    reason: read_label(outcome?.reason ?? data.reason, diagnostic_reasons),
    outcome: read_label(outcome?.kind, diagnostic_kinds),
    result_state: read_label(data.state, ["recorded", "registered", "cancelled", "presented", "refused", "rejected"]),
    source_revision: read_count(source?.revision),
    expected_revision: read_count(data.expected_revision),
    revision: read_count(data.revision),
    core: read_label(data.core, ["ready"]),
    accounts: read_label(data.accounts, ["not_connected"]),
    market_data: read_label(data.market_data, ["not_connected"]),
    fields: ["basis", "content", "question", "resolution", "draft", "fact", "target", "view_ref", "watch_ref", "record_ref",
      "input_ref", "message_ref", "desired"].filter(field => Object.hasOwn(data, field)),
    counts: count_values(data, ["items", "choices", "replacements", "sources", "clarification_refs", "closures", "message_refs",
      "targets", "pending"]),
    context: project_context(read_json(data.context_json)),
  };
}

export function project_tool_call(row: DiagnosticRow) {
  return {
    tool_call_ref: read_ref(row.id),
    model_call_ref: read_ref(row.model_call_id),
    input_ref: read_ref(row.input_id),
    step_index: read_count(row.step_index),
    name: read_label(row.tool_name, tool_names),
    status: read_label(row.status, ["running", "succeeded", "failed", "response_lost"]),
    canonical_result: row.is_alias === 1 ? (row.canonical_visible === 1 ? "linked" : "missing") : null,
    created_at_ms: read_count(row.created_at),
    finished_at_ms: read_count(row.finished_at),
    elapsed_ms: read_elapsed_ms(row.created_at, row.finished_at),
    args: project_tool_json(row.args_json, row.args_json_oversize),
    result: project_tool_json(row.result_json, row.result_json_oversize),
    error: project_tool_json(row.error_json, row.error_json_oversize),
  };
}
