import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal, restore_user_message } from "../adapters/http/protocol.js";
import type { DialogueMemory, DialogueSource } from "../contracts/session-dialogue.js";
import { get_readable_record } from "./conversation.js";

export const client_principal = JSON.stringify(api_principal);
export const client_dialogue_input = `e.kind='user_message' AND e.source='http' AND e.principal_json=:principal
  AND json_type(e.payload_json,'$.text')='text'`;
const source = z.object({ event_ref: z.uuid(), seq: z.int().positive(), input_text: z.string() });
const saved_memory = z.object({ content: z.string().optional(), quote: z.string().min(1).optional() });
const receipt = z.object({ record_ref: z.uuid(), revision: z.int().positive(), args_json: z.string() });
const target_kind = z.object({ target: z.object({ kind: z.string() }).optional() });
type Origin = z.infer<typeof source>;

export function get_client_dialogue_source(db: DatabaseSync, session_ref: string, event_ref: string): Origin | undefined {
  const row = db.prepare(`SELECT e.id event_ref,e.seq,e.payload_json->>'$.text' input_text
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    WHERE c.session_id=:session_ref AND e.id=:event_ref AND ${client_dialogue_input}`)
    .get({ session_ref, event_ref, principal: client_principal });
  return source.safeParse(row).data;
}

function dialogue_link({ event_ref, seq }: Origin): DialogueSource {
  return { event_ref, seq };
}

export function create_dialogue_memory_reader(db: DatabaseSync, session_ref: string) {
  const get_receipts = db.prepare(`SELECT saved.result_json->>'$.record_ref' record_ref,
      saved.result_json->>'$.revision' revision,saved.args_json
    FROM inbox_events e JOIN agent_runs run ON run.id=e.run_id AND run.scope_id=e.scope_id
    JOIN tool_calls saved ON saved.input_id=e.id AND saved.status='succeeded'
      AND saved.tool_name='record_memory' AND saved.canonical_call_id IS NULL
    JOIN agent_steps step ON step.id=saved.step_id AND step.run_id=run.id
    JOIN model_calls model ON model.id=saved.model_call_id AND model.step_id=step.id AND model.status='succeeded'
    JOIN context_records r ON r.id=saved.result_json->>'$.record_ref' AND r.revision=saved.result_json->>'$.revision'
      AND r.kind='memory' AND r.source='agent' AND r.session_id=:session_ref AND r.account_id IS NULL
      AND r.content_json->>'$.input_ref'=e.id
    WHERE e.id=:input_ref AND saved.claim_generation<=run.claim_generation
      AND NOT (run.error_json->>'$.kind' IS 'access_denied' AND run.error_json->>'$.model_call_ref' IS model.id)
    GROUP BY r.id ORDER BY saved.rowid`);
  const get_record = db.prepare(`SELECT r.content_json,r.supersedes_id,r.content_json->>'$.input_ref' input_ref,r.revision
    FROM context_records r WHERE r.id=? AND r.session_id=? AND r.kind='memory' AND r.account_id IS NULL`);
  const get_sources = db.prepare(`SELECT DISTINCT p.content_json->>'$.input_ref' input_ref
    FROM context_links l JOIN context_records p ON p.id=l.target_record_id
    WHERE l.source_record_id=? AND l.relation='derived_from' AND p.session_id=? AND p.account_id IS NULL
      AND typeof(p.content_json->>'$.input_ref')='text'`);
  const get_successors = db.prepare(`SELECT id FROM context_records WHERE supersedes_id=? AND session_id=? AND kind='memory' AND account_id IS NULL`);
  const cache = new Map<string, DialogueMemory[]>();

  function get_memory_link(record_ref: string): DialogueSource | undefined {
    const record = get_record.get(record_ref, session_ref);
    if (typeof record?.input_ref !== "string") return;
    const origin = get_client_dialogue_source(db, session_ref, record.input_ref);
    if (!origin || !get_receipts.all({ session_ref, input_ref: origin.event_ref }).some(row => row.record_ref === record_ref)
      || !get_readable_record(db, session_ref, { record_ref, revision: Number(record.revision) }, origin.event_ref)) return;
    return dialogue_link(origin);
  }

  return (input_ref: string): DialogueMemory[] => {
    const cached = cache.get(input_ref);
    if (cached) return cached;
    const origin = get_client_dialogue_source(db, session_ref, input_ref);
    if (!origin) return [];
    const original = restore_user_message(origin.input_text).text;
    const memories: DialogueMemory[] = [];
    // Following a previous/next link reuses this statement. Finish its cursor first.
    for (const row of get_receipts.all({ session_ref, input_ref })) {
      const saved = receipt.safeParse(row).data;
      if (!saved) continue;
      const { record_ref, revision, args_json } = saved;
      const readable = get_readable_record(db, session_ref, { record_ref, revision }, input_ref);
      if (!readable) continue;
      const record = get_record.get(record_ref, session_ref);
      if (typeof record?.content_json !== "string") continue;
      const body = saved_memory.safeParse(JSON.parse(record.content_json)).data;
      if (!body) continue;
      const quote = body.quote && original?.includes(body.quote) ? body.quote : undefined;
      const sources = new Map<string, DialogueSource>();
      for (const { input_ref: ref } of get_sources.iterate(record_ref, session_ref)) {
        if (typeof ref !== "string") continue;
        const linked = get_client_dialogue_source(db, session_ref, ref);
        if (linked) sources.set(ref, dialogue_link(linked));
      }
      if (quote) sources.set(input_ref, dialogue_link(origin));
      const previous = typeof record.supersedes_id === "string" ? get_memory_link(record.supersedes_id) : undefined;
      const successors = get_successors.all(record_ref, session_ref);
      const next = successors.length === 1 ? successors[0]?.id : undefined;
      const successor = typeof next === "string" ? get_memory_link(next) : undefined;
      const closed = target_kind.safeParse(JSON.parse(args_json)).data?.target?.kind === "close";
      if (!body.content && (!closed || !quote)) continue;
      memories.push({ record_ref, revision, state: successor ? "revised" : closed ? "closed" : "saved",
        content: body.content ?? "这条记忆已关闭，后续判断不再沿用。", ...(quote && { quote }), sources: [...sources.values()], ...(previous && { previous }),
        ...(successor && { successor }) });
    }
    cache.set(input_ref, memories);
    return memories;
  };
}
