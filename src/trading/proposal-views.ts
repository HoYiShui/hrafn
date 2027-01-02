import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { SessionInput } from "../contracts/session.js";
import type { OrderSelection } from "../contracts/order-proposals.js";
import { insert_outbox_message } from "../delivery/outbox-message.js";

const view_record = z.object({ view_ref: z.uuid(), proposal_ref: z.uuid(), revision: z.int().positive(), current: z.int(),
  display_json: z.string(), calculation_basis_json: z.string(), replacement_map_json: z.string(), sealed_at: z.int().nonnegative() });
const member = z.object({ item_ref: z.uuid(), kind: z.string(), status: z.string(), account_id: z.string().nullable(),
  pinned_version_id: z.string().nullable(), intent_json: z.string(), approval_decision_id: z.string().nullable(),
  testnet_execution_json: z.string().nullable() });
export type ProposalMember = z.infer<typeof member>;

export function get_proposal_view(db: DatabaseSync, session_ref: string, view_ref: string) {
  const row = view_record.safeParse(db.prepare(`SELECT v.id view_ref,v.proposal_id proposal_ref,v.revision,v.display_json,
    v.calculation_basis_json,v.replacement_map_json,v.sealed_at,NOT EXISTS (SELECT 1 FROM proposal_views n
      WHERE n.proposal_id=v.proposal_id AND n.revision>v.revision AND n.sealed_at IS NOT NULL) current
    FROM proposal_views v WHERE v.id=? AND v.session_id=? AND v.sealed_at IS NOT NULL`).get(view_ref, session_ref));
  if (!row.success) return null;
  const { display_json, calculation_basis_json, replacement_map_json, current, ...identity } = row.data;
  const items = db.prepare(`SELECT i.id item_ref,i.kind,i.status,i.account_id,i.pinned_version_id,i.intent_json,i.approval_decision_id,
    CASE WHEN i.execution_json->>'network' IN ('MAINNET','TESTNET') THEN i.execution_json END testnet_execution_json
    FROM proposal_view_items m JOIN proposal_items i ON i.id=m.item_id WHERE m.view_id=? ORDER BY m.ordinal`)
    .all(view_ref).map(row => member.parse(row));
  return { ...identity, current: current === 1, display: JSON.parse(display_json), calculation_basis: JSON.parse(calculation_basis_json),
    replacement_map: JSON.parse(replacement_map_json), items };
}

export function get_delivered_topic_proposal(db: DatabaseSync, origin: {
  scope_ref: string; source: string; target_json: string; remote_id: string;
}) {
  const matches = db.prepare(`SELECT v.id view_ref,v.display_json,m.id message_ref,
    json_extract(m.delivery_result_json,'$.replacement_text') replacement_text FROM outbox_messages m
    JOIN conversation_scopes c ON c.id=m.scope_id
    JOIN trading_sessions s ON s.id=c.session_id AND s.route_json=m.target_snapshot_json
    JOIN proposal_views v ON v.id=m.view_id AND v.session_id=s.id AND v.sealed_at IS NOT NULL
    JOIN inbox_events owner ON owner.scope_id=m.scope_id AND owner.seq=1 AND owner.source=?
      AND json_extract(owner.payload_json,'$.target')=m.target_snapshot_json
    WHERE m.scope_id=? AND m.target_snapshot_json=? AND m.result_remote_message_id=?
      AND m.operation='send' AND m.health_revision IS NULL AND m.status='sent'
      AND json_extract(m.delivery_result_json,'$.kind')='sent'
      AND json_extract(m.content_json,'$.session_view')=v.id
      AND json_extract(m.content_json,'$.text')=json_extract(v.display_json,'$.text') LIMIT 2`)
    .all(origin.source, origin.scope_ref, origin.target_json, origin.remote_id);
  if (matches.length !== 1) return null;
  const { replacement_text, ...original } = z.object({ view_ref: z.uuid(), display_json: z.string(), message_ref: z.uuid(),
    replacement_text: z.string().nullable() }).parse(matches[0]);
  return replacement_text === null ? { kind: "original" as const, ...original }
    : { kind: "replacement" as const, message_ref: original.message_ref };
}

const telegram_decision_origin = z.object({ message_id: z.int().positive(), event_ref: z.uuid().nullable() });

export function get_telegram_decision_origin(db: DatabaseSync, input_ref: string) {
  // Telegram button handlers record a decision only after matching the delivered card.
  const row = db.prepare(`SELECT callback.payload_json->>'$.operation.message_id' message_id, original.id event_ref
    FROM inbox_events callback JOIN proposal_decisions d ON d.input_id=callback.id
      AND d.id=callback.processing_json->>'$.result.decision_ref' AND d.view_id=callback.payload_json->>'$.operation.view_ref'
    JOIN proposal_views v ON v.id=d.view_id AND v.session_id=d.session_id
    LEFT JOIN inbox_events original ON original.id=v.calculation_basis_json->>'$.input_ref'
      AND original.scope_id=callback.scope_id AND original.source=callback.source
      AND original.principal_json=callback.principal_json AND original.payload_json->'target'=callback.payload_json->'target'
    WHERE callback.id=? AND callback.kind='user_callback' AND callback.source LIKE 'telegram:%'
      AND callback.payload_json->>'$.operation.kind'='button'`).get(input_ref);
  return telegram_decision_origin.safeParse(row).data;
}

export function read_proposal_view(db: DatabaseSync, session_ref: string, view_ref: string) {
  const view = get_proposal_view(db, session_ref, view_ref);
  if (!view || !db.prepare(`SELECT 1 FROM trading_sessions s JOIN trading_systems t ON t.id=s.system_id
    WHERE s.id=? AND s.status='active' AND t.status<>'archived'`).get(session_ref)) return null;
  return { ...view.display, proposal_ref: view.proposal_ref, view_ref, revision: view.revision, current: view.current,
    calculation_basis: view.calculation_basis, replacement_map: view.replacement_map,
    items: view.items.map(item => ({ item_ref: item.item_ref, kind: item.kind, intent: JSON.parse(item.intent_json), status: item.status,
      ...(item.testnet_execution_json && { execution: JSON.parse(item.testnet_execution_json) }) })) };
}

export function seal_proposal_view(db: DatabaseSync, input: SessionInput, proposal_ref: string, view_ref: string,
  revision: number, display: object, item_refs: readonly string[], calculation_basis: object, replacement_map: readonly object[]) {
  const { session_ref, now } = input;
  db.prepare(`INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,
    replacement_map_json,schema_version,created_at) VALUES (?,?,?,?,?,?,?,1,?)`)
    .run(view_ref, proposal_ref, session_ref, revision, JSON.stringify(display), JSON.stringify(calculation_basis),
      JSON.stringify(replacement_map), now);
  const add = db.prepare(`INSERT INTO proposal_view_items (view_id,item_id,proposal_id,session_id,ordinal) VALUES (?,?,?,?,?)`);
  item_refs.forEach((item_ref, ordinal) => add.run(view_ref, item_ref, proposal_ref, session_ref, ordinal));
  db.prepare("UPDATE proposal_views SET sealed_at=? WHERE id=?").run(now, view_ref);
}

export function record_proposal_decision(db: DatabaseSync, input: SessionInput, selection: OrderSelection,
  proposal_ref: string, item_refs: readonly string[], result: { decision_ref: string; state: string }, request_id?: string) {
  const [first] = item_refs;
  if (!first) throw new Error("Decision requires a complete selection");
  const { view_ref, decision } = selection;
  const { decision_ref } = result;
  const { session_ref, input_ref, now } = input;
  db.prepare(`INSERT INTO proposal_decisions (id,request_id,view_id,proposal_id,session_id,input_id,action,outcome,
    selection_count,first_selected_item_id,principal_json,result_json,schema_version,created_at)
    SELECT ?,coalesce(?,json_array(source,source_event_id)),?,?,?,id,?,?,?,?,principal_json,?,1,?
    FROM inbox_events WHERE id=? AND scope_id=?`)
    .run(decision_ref, request_id ?? null, view_ref, proposal_ref, session_ref, decision, result.state === "refused" ? "rejected" : "accepted",
      item_refs.length, first, JSON.stringify(result), now, input_ref, input.scope_ref);
  const add = db.prepare(`INSERT INTO proposal_decision_items (decision_id,view_id,item_id,proposal_id,session_id,ordinal,selection_count)
    VALUES (?,?,?,?,?,?,?)`);
  item_refs.forEach((item_ref, ordinal) => add.run(decision_ref, view_ref, item_ref, proposal_ref, session_ref, ordinal, item_refs.length));
}

const order_view_choices = z.object({ actionable_item_refs: z.array(z.uuid()).optional() });

export function get_actionable_order_item_refs(display: unknown) {
  return order_view_choices.parse(display).actionable_item_refs;
}

function get_order_labels(db: DatabaseSync, session_ref: string, view_ref: string) {
  const view = get_proposal_view(db, session_ref, view_ref);
  if (!view) return { actionable_order_labels: [] };
  const refs = get_actionable_order_item_refs(view.display);
  const withdrawals = z.object({ withdrawal_item_refs: z.array(z.uuid()).optional() }).parse(view.display).withdrawal_item_refs;
  const labels = (ids?: string[]) => ids && view.items.flatMap(({ item_ref }, index) => ids.includes(item_ref) ? [String(index + 1)] : []);
  return { actionable_order_labels: labels(refs), withdrawal_order_labels: labels(withdrawals) };
}

export function enqueue_proposal_message(db: DatabaseSync, input: SessionInput, destination: object, key: string,
  text: string, view_ref?: string, order_labels?: readonly string[],
  recovery?: { input_ref: string; kind: "withdraw_text" | "finish_text" }) {
  const { scope_ref, now } = input;
  const labels = view_ref && order_labels ? get_order_labels(db, input.session_ref, view_ref) : undefined;
  const individual_only = view_ref && order_labels && order_labels.length > 1 && db.prepare(`SELECT 1 FROM proposal_views v,
    json_each(v.calculation_basis_json,'$.items') b WHERE v.id=? AND v.session_id=? AND b.value->>'$.testnet.network'='MAINNET'`)
    .get(view_ref, input.session_ref) ? true : undefined;
  const content = { text, session_view: view_ref, order_labels, ...labels, individual_only, recovery };
  return insert_outbox_message(db, { scope_id: scope_ref, view_id: view_ref, key, target_json: JSON.stringify(destination),
    content_json: JSON.stringify(content), delivery: "channel" in destination && destination.channel === "http" ? "http" : "telegram", now });
}
