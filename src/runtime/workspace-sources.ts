import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { restore_user_message } from "../adapters/http/protocol.js";
import { get_owned_chart_drawing, get_verified_adjustments, has_original_chart_reply } from "../context/chart-drawings.js";
import { create_session_reply_reader } from "../context/conversation.js";
import { project_desktop_watch } from "../context/desktop-history.js";
import { client_dialogue_input, client_principal, get_client_dialogue_source } from "../context/dialogue-evidence.js";
import type { WorkspaceValue } from "../contracts/client-sync.js";
import { is_same_chart_identity, is_same_chart_market } from "../contracts/session-dialogue.js";
import { note, price_cross_trigger } from "../contracts/watch.js";
import { can_access_analysis_input } from "../research/tasks.js";

type Submission = NonNullable<WorkspaceValue["submitted"]>;

function get_workspace_submission(db: DatabaseSync, session_ref: string, { event_ref, annotation_index }: Submission) {
  const origin = get_client_dialogue_source(db, session_ref, event_ref);
  if (!origin || !can_access_analysis_input(db, event_ref, session_ref) || !Number.isSafeInteger(annotation_index) || annotation_index < 0) return;
  const { discussion } = restore_user_message(origin.input_text);
  const annotation = discussion?.annotations[annotation_index];
  if (!discussion || !annotation) return;
  const adjustment = discussion.adjustments?.find(item => item.annotation_index === annotation_index);
  if (adjustment) {
    const is_reply_current = create_session_reply_reader(db, session_ref);
    // The history callback makes the existing adjustment reader resolve the submitted revision.
    const [verified] = get_verified_adjustments(db, event_ref, { ...discussion, adjustments: [adjustment] },
      ref => can_access_analysis_input(db, ref, session_ref) && is_reply_current(ref), () => {});
    if (!verified) return;
  }
  return { discussion, annotation, adjustment };
}

function get_workspace_value_submission(db: DatabaseSync, session_ref: string, value: WorkspaceValue) {
  if (!value.submitted) return;
  const submission = get_workspace_submission(db, session_ref, value.submitted);
  if (!submission || !is_same_chart_identity(submission.discussion, value)) return;
  const { adjustment } = submission;
  if (value.source && adjustment && (value.source.drawing_ref !== adjustment.drawing_ref || value.source.revision !== adjustment.revision)) return;
  return submission;
}

export function is_workspace_source_readable(db: DatabaseSync, session_ref: string, value: WorkspaceValue, mode: "write" | "read"): boolean {
  if (value.submitted && !get_workspace_value_submission(db, session_ref, value)) return false;
  if (!value.source) return true;
  // Use an HTTP dialogue input to apply the same Session, principal and target fence as Agent drawings.
  const anchor = db.prepare(`SELECT e.id FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    WHERE c.session_id=:session_ref AND ${client_dialogue_input} ORDER BY e.seq DESC LIMIT 1`)
    .get({ session_ref, principal: client_principal });
  if (typeof anchor?.id !== "string") return false;
  const { drawing_ref, revision } = value.source;
  const is_reply_current = create_session_reply_reader(db, session_ref);
  const drawing = get_owned_chart_drawing(db, anchor.id, drawing_ref, ref => can_access_analysis_input(db, ref, session_ref)
    && has_original_chart_reply(db, ref) && is_reply_current(ref), mode === "read" ? revision : undefined);
  return !!drawing && !drawing.removed && drawing.revision === revision && drawing.as_of_ms <= value.as_of_ms
    && is_same_chart_market(drawing, value);
}

export function matches_workspace_submission(db: DatabaseSync, session_ref: string, value: WorkspaceValue): boolean {
  if (!value.submitted) return true;
  const submission = get_workspace_value_submission(db, session_ref, value);
  return !!submission && isDeepStrictEqual(submission.annotation, value.annotation);
}

const workspace_watch = z.object({ watch_ref: z.uuid(), revision: z.int().positive(), name: note,
  status: z.enum(["active", "interrupted", "cancelled", "completed", "superseded"]) });

export function list_workspace_watches(db: DatabaseSync, session_ref: string, event_ref: string, annotation_index: number) {
  const submission = get_workspace_submission(db, session_ref, { event_ref, annotation_index });
  if (!submission) return;
  const rows = db.prepare(`SELECT w.id watch_ref,w.revision,w.status,w.intent_json->>'$.purpose' name,
      w.intent_json->'$.trigger' trigger_json
    FROM watches w WHERE w.session_id=? AND w.kind='observation' AND w.registration_json->>'$.registration'='registered'
      AND w.intent_json->>'$.trigger.kind'='price_cross' AND w.intent_json->>'$.trigger.line.event_ref'=?
      AND w.intent_json->>'$.trigger.line.annotation_index'=? ORDER BY w.created_at,w.id`).all(session_ref, event_ref, annotation_index);
  return rows.flatMap(row => {
    if (typeof row.trigger_json !== "string") return [];
    const trigger = price_cross_trigger.safeParse(JSON.parse(row.trigger_json)).data;
    if (trigger?.line?.event_ref !== event_ref || trigger.line.annotation_index !== annotation_index) return [];
    // The Desktop projection also checks the registration origin, basis and submitted line.
    const watch = project_desktop_watch(db, session_ref, row);
    if (watch?.chart_line?.annotation_index !== annotation_index || watch.chart_line.start_ms > watch.chart_line.as_of_ms) return [];
    const saved = workspace_watch.safeParse({ ...row, status: watch.status ?? row.status }).data;
    return saved ? [{ ...saved, price: trigger.price, direction: trigger.direction }] : [];
  });
}
