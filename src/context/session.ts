import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { list_session_context } from "./evidence.js";
import { list_follow_up } from "../watch/events.js";
import { list_watches } from "../watch/lifecycle.js";
import { system_content } from "../contracts/session.js";
import { define_operation } from "../store/db-operation.js";

const version = z.object({ version_ref: z.uuid(), revision: z.int(), definition_json: z.string(), item_ref: z.uuid() });
const binding = z.object({ binding_ref: z.uuid(), account_ref: z.string(), generation: z.int(),
  status: z.enum(["active", "closing", "closed"]), opened_at_ms: z.int(), closed_at_ms: z.int().nullable(),
  item_ref: z.uuid(), unbind_item_ref: z.uuid().nullable() });
const history = z.object({ input_ref: z.uuid(), seq: z.int(), received_at_ms: z.int(), text: z.string() });

export const get_session_history = define_operation("read", z.uuid(), (db: DatabaseSync, session_ref) => {
  const session = db.prepare(`SELECT s.system_id system_ref,s.default_version_id version_ref,t.name FROM trading_sessions s
    JOIN trading_systems t ON s.system_id=t.id WHERE s.id=?`).get(session_ref);
  if (!session) return null;
  const system = z.object({ system_ref: z.uuid(), version_ref: z.uuid().nullable(), name: z.string() }).parse(session);
  const versions = db.prepare(`SELECT id version_ref,revision,definition_json,approval_item_id item_ref FROM system_versions
    WHERE system_id=? ORDER BY revision`).all(system.system_ref).map(row => {
    const { definition_json, ...fields } = version.parse(row);
    return { ...fields, content: system_content.parse(JSON.parse(definition_json)) };
  });
  const bindings = db.prepare(`SELECT id binding_ref,account_id account_ref,binding_generation generation,status,
    opened_at opened_at_ms,closed_at closed_at_ms,approval_item_id item_ref,unbind_item_id unbind_item_ref
    FROM account_bindings WHERE session_id=? ORDER BY rowid`).all(session_ref).map(row => binding.parse(row));
  const events = db.prepare(`SELECT e.id input_ref,e.seq,e.received_at received_at_ms,json_extract(e.processing_json,'$.result.text') text
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
    WHERE c.session_id=? AND json_extract(e.processing_json,'$.kind')='session_command' ORDER BY e.seq`)
    .all(session_ref).map(row => history.parse(row));
  return { session_ref, ...system, versions, bindings, events, watches: list_watches(db, session_ref),
    context: list_session_context(db, session_ref), follow_up: list_follow_up(db, session_ref) };
});
