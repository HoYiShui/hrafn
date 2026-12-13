import { createHash, randomUUID } from "node:crypto";
import { chmodSync, constants, copyFileSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  check_destination, check_private_file, check_standalone_database, get_private_path,
  open_validated_snapshot, publish_private_file, RecoveryFailure,
} from "./sqlite-recovery.js";

const usage = "Usage: trace-export --backup PATH --authorization PATH --session SESSION_ID --output PATH\n";
const identifier = z.string().min(1).refine(value => value.isWellFormed() && !value.includes("\0"));
const authorization = z.strictObject({
  format_version: z.literal(1),
  purpose: z.literal("trace_export"),
  backup_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  session_ids: z.array(identifier).nonempty().refine(ids => new Set(ids).size === ids.length),
});

function read_authorization(path: string, session: string) {
  try {
    const file = get_private_path(path);
    check_private_file(file, true);
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file)));
    const grant = authorization.parse(data);
    if (grant.session_ids.includes(session)) return grant;
  } catch {
    // Use the same denial for inaccessible and malformed grants.
  }
  throw new TraceDenial();
}

class TraceDenial extends Error {
  constructor() {
    super("unauthorized");
  }
}

const session_scope = `WITH
  scopes AS (SELECT id FROM conversation_scopes WHERE kind = 'session' AND session_id = :session),
  runs AS (SELECT id FROM agent_runs WHERE scope_id IN scopes),
  scoped_jobs AS (SELECT id FROM jobs WHERE scope_id IN scopes),
  steps AS (SELECT id FROM agent_steps WHERE run_id IN runs OR background_job_id IN scoped_jobs),
  records AS (SELECT id FROM context_records WHERE session_id = :session)`;
const owned_session = "session_id = :session";
const owned_scope = "scope_id IN scopes";
const owned_run = "run_id IN runs";
const owned_step = "step_id IN steps";

const evidence_times = ["event_time", "published_time", "acquired_time"];
const evidence_expressions = Object.fromEntries(evidence_times.map(field => {
  const path = `$.content.${field}`;
  return [field, `CASE WHEN kind IN ('evidence','correction') AND schema_version = 1
    AND json_extract(content_json, '${path}.kind') = 'known'
    AND json_type(content_json, '${path}.at_ms') = 'integer'
    AND json_extract(content_json, '${path}.at_ms') BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
    THEN json_extract(content_json, '${path}.at_ms') END`];
}));

type Projection = {
  from: string;
  where: string;
  at?: string;
  id?: string;
  ordinal?: string;
  fields?: readonly string[];
  refs?: Readonly<Record<string, string>>;
  computed?: Readonly<Record<string, string>>;
};

// Only these columns and typed JSON paths participate in the projection.
const projections = {
  session: { from: "trading_sessions", where: "id = :session", fields: ["status", "archived_at"],
    refs: { system_id: "system", default_version_id: "version" } },
  version: { from: "system_versions", where: "approval_item_id IN (SELECT id FROM proposal_items WHERE session_id = :session)",
    fields: ["revision"], refs: { system_id: "system", approval_item_id: "item" } },
  episode: { from: "trading_episodes", where: owned_session, at: "started_at", fields: ["status", "finished_at"],
    refs: { pinned_version_id: "version", attribution_record_id: "context", closure_record_id: "context" } },
  binding: { from: "account_bindings", where: owned_session, at: "opened_at", fields: ["status", "closing_at", "closed_at"],
    refs: { account_id: "account", approval_item_id: "item", unbind_item_id: "item",
      sender_stopped_record_id: "context", release_record_id: "context" } },
  input: { from: "inbox_events", where: owned_scope, at: "received_at", ordinal: "seq",
    fields: ["kind", "semantic_status", "incorporated_at", "processed_at", "resolved_at"],
    refs: { run_id: "run", incorporated_checkpoint_id: "checkpoint", clarification_message_id: "delivery",
      resolved_by_event_id: "input", actor_id: "actor" },
    computed: { actor_id: `CASE WHEN json_extract(principal_json, '$.kind') IN ('user','service')
      AND json_type(principal_json, '$.id') = 'text'
      THEN json_array(source, json_extract(principal_json, '$.kind'), json_extract(principal_json, '$.id')) END` } },
  run: { from: "agent_runs", where: owned_scope, fields: ["status", "started_at", "finished_at"] },
  run_event: { from: "run_events", where: owned_run, ordinal: "sequence", fields: ["kind"],
    refs: { run_id: "run", checkpoint_id: "checkpoint", model_call_id: "model_call" }, computed: {
      checkpoint_id: "CASE WHEN kind = 'input_incorporated' THEN json_extract(payload_json, '$.input_checkpoint_ref') END",
      model_call_id: "CASE WHEN kind = 'step_finished' THEN json_extract(payload_json, '$.model_call_ref') END",
    } },
  job: { from: "jobs", where: owned_scope, fields: ["kind", "status", "finished_at"],
    refs: { run_id: "run", item_id: "item", attempt_id: "attempt" } },
  step: { from: "agent_steps", where: "id IN steps", ordinal: "step_index", fields: ["kind", "status", "finished_at"],
    refs: { run_id: "run", background_job_id: "job" } },
  checkpoint: { from: "checkpoints", where: owned_step, ordinal: "sequence",
    refs: { step_id: "step", active_input_id: "input" }, computed: {
      active_input_id: "CASE WHEN schema_version = 1 AND json_extract(state_json, '$.kind') = 'run_input' AND run_id IS NOT NULL" +
        " THEN json_extract(state_json, '$.active_input_ref') END",
      visible_inputs: "CASE WHEN schema_version = 1 AND json_extract(state_json, '$.kind') = 'run_input' AND run_id IS NOT NULL" +
        " AND json_type(state_json, '$.visible_input_refs') = 'array' THEN json_extract(state_json, '$.visible_input_refs') END",
    } },
  model_call: { from: "model_calls", where: owned_step, fields: ["status", "finished_at"],
    refs: { step_id: "step", input_checkpoint_id: "checkpoint" } },
  tool_call: { from: "tool_calls", where: owned_step, fields: ["status", "finished_at"],
    refs: { step_id: "step", model_call_id: "model_call", input_id: "input", canonical_call_id: "tool_call" } },
  context: { from: "context_records", where: owned_session,
    fields: ["kind", "revision", "observed_at", ...evidence_times, "verification"],
    refs: { account_id: "account", parent_id: "context", supersedes_id: "context", input_id: "input" }, computed: {
      input_id: "CASE WHEN kind IN ('evidence','correction') AND schema_version = 1 THEN json_extract(content_json, '$.input_ref') END",
      ...evidence_expressions,
      verification: "CASE WHEN kind IN ('evidence','correction') AND schema_version = 1" +
        " AND json_extract(content_json, '$.content.verification.kind') IN ('checked','unverified')" +
        " THEN json_extract(content_json, '$.content.verification.kind') END",
    } },
  evidence_link: { from: "context_links", where: "source_record_id IN records", fields: ["relation"],
    refs: { source_record_id: "context", target_record_id: "context", target_session_id: "session",
      target_version_id: "version", target_episode_id: "episode", target_item_id: "item", target_watch_id: "watch" } },
  proposal: { from: "proposals", where: owned_session, fields: ["status"] },
  item: { from: "proposal_items", where: owned_session, fields: ["kind", "status"],
    refs: { proposal_id: "proposal", episode_id: "episode", pinned_version_id: "version", account_id: "account",
      approval_decision_id: "decision", approved_view_id: "view", superseded_by_view_id: "view" } },
  view: { from: "proposal_views", where: owned_session, fields: ["revision", "sealed_at"], refs: { proposal_id: "proposal" } },
  view_item: { from: "proposal_view_items m JOIN proposal_views v ON v.id = m.view_id", where: "m.session_id = :session",
    id: "json_array(m.view_id, m.item_id)", at: "v.created_at", ordinal: "m.ordinal",
    refs: { view_id: "view", item_id: "item" } },
  decision: { from: "proposal_decisions", where: owned_session, fields: ["action", "outcome"],
    refs: { view_id: "view", input_id: "input" } },
  decision_item: { from: "proposal_decision_items m JOIN proposal_decisions d ON d.id = m.decision_id", where: "m.session_id = :session",
    id: "json_array(m.decision_id, m.item_id)", at: "d.created_at", ordinal: "m.ordinal",
    refs: { decision_id: "decision", item_id: "item" } },
  attempt: { from: "order_attempts", where: owned_session,
    fields: ["status", "reconciliation_outcome", "sent_at", "finished_at", "manual_review_requested_at"],
    refs: { item_id: "item", account_id: "account", binding_id: "binding", calculation_record_id: "context", receipt_record_id: "context" } },
  order: { from: "orders", where: "origin_session_id = :session", at: "recorded_at",
    fields: ["status", "attribution_source", "exchange_updated_at"], refs: { account_id: "account", attempt_id: "attempt",
      episode_id: "episode", attribution_record_id: "context", parent_order_id: "order", last_observation_id: "context" } },
  fill: { from: "fills", where: "origin_session_id = :session", at: "recorded_at", fields: ["attribution_source", "executed_at"],
    refs: { account_id: "account", order_id: "order", episode_id: "episode", attribution_record_id: "context", observation_id: "context" } },
  watch: { from: "watches", where: owned_session, fields: ["kind", "status", "capability_status", "finished_at"],
    refs: { pinned_version_id: "version", episode_id: "episode", proposal_id: "proposal", approval_item_id: "item" } },
  delivery: { from: "outbox_messages", where: owned_scope, fields: ["operation", "status", "finished_at"],
    refs: { view_id: "view", managed_send_id: "delivery" } },
} satisfies Record<string, Projection>;

const scalar = z.union([z.string(), z.int()]);
const visible_inputs = z.array(z.string());

function list_trace_records(db: DatabaseSync, session: string) {
  const aliases = new Map<string, string>();
  function get_ref(kind: string, id: string) {
    return aliases.get(JSON.stringify([kind, id]));
  }
  function assign_ref(kind: string, id: string) {
    const existing = get_ref(kind, id);
    if (existing) return existing;
    const ref = randomUUID();
    aliases.set(JSON.stringify([kind, id]), ref);
    return ref;
  }

  const rows = Object.entries<Projection>(projections).flatMap(([type, projection]) => {
    const { from, where, at = "created_at", id = "id", ordinal = "NULL", fields = [], refs = {}, computed = {} } = projection;
    const keys = new Set([...fields, ...Object.keys(refs), ...Object.keys(computed)]);
    const columns = [`${id} AS identity`, `${at} AS at`, `${ordinal} AS ordinal`];
    for (const key of keys) columns.push(computed[key] ? `${computed[key]} AS ${key}` : key);
    return db.prepare(`${session_scope}
      SELECT ${columns.join(", ")} FROM ${from} WHERE ${where} ORDER BY at, ordinal, identity`).all({ session }).map(row => ({
      type, row, ref: assign_ref(type, z.string().parse(row.identity)), at: z.int().parse(row.at),
      ordinal: z.int().nullable().parse(row.ordinal), fields, refs,
    }));
  });
  rows.sort((a, b) => a.at - b.at);
  return rows.flatMap(({ type, row, ref, at, ordinal, fields, refs }) => {
    const links: Record<string, string | string[]> = {};
    for (const [key, target] of Object.entries(refs)) {
      const id = row[key];
      if (typeof id !== "string") continue;
      const alias = ["account", "actor", "system"].includes(target) ? assign_ref(target, id) : get_ref(target, id);
      if (alias) links[key.replace(/_id$/, "_ref")] = alias;
    }
    if (type === "evidence_link" && Object.keys(links).length !== 2) return [];
    if (typeof row.visible_inputs === "string") {
      const ids = visible_inputs.parse(JSON.parse(row.visible_inputs));
      links.visible_input_refs = ids.flatMap(id => get_ref("input", id) ?? []);
    }
    const details = Object.fromEntries(fields.flatMap(key => {
      const value = row[key];
      return value === null || value === undefined ? [] : [[key, scalar.parse(value)]];
    }));
    return [{ type, ref, at, ...(ordinal === null ? {} : { ordinal }), details, links }];
  });
}

function parse_export_args(args: string[]) {
  try {
    const { values, tokens } = parseArgs({ args, tokens: true, options: {
      backup: { type: "string" }, authorization: { type: "string" }, session: { type: "string" }, output: { type: "string" },
    } });
    const { backup, authorization: grant_path, session, output } = values;
    if (tokens.length === 4 && backup && output && grant_path && session && identifier.safeParse(session).success) {
      return { backup, grant_path, session, output };
    }
  } catch {
    throw new RecoveryFailure("invalid_arguments");
  }
  throw new RecoveryFailure("invalid_arguments");
}

async function verify_backup_digest(path: string, expected: string): Promise<void> {
  const digest = createHash("sha256");
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  await using file = await open(path, flags);
  for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk);
  if (digest.digest("hex") !== expected) throw new TraceDenial();
}

export async function export_trace(args: string[]) {
  const { backup, grant_path, session, output } = parse_export_args(args);
  const grant = read_authorization(grant_path, session);
  const source = get_private_path(backup);
  check_private_file(source, true);
  await verify_backup_digest(source, grant.backup_sha256);
  check_standalone_database(source);
  const destination = get_private_path(output);
  check_destination(destination);

  using temporary = mkdtempDisposableSync(join(dirname(destination), ".hrafn-trace-"));
  const snapshot = join(temporary.path, "snapshot.sqlite");
  copyFileSync(source, snapshot, constants.COPYFILE_EXCL);
  chmodSync(snapshot, 0o600);
  // Check the exact bytes that SQLite will read even if the source changed after authorization.
  await verify_backup_digest(snapshot, grant.backup_sha256);
  check_standalone_database(snapshot);

  const staged = join(temporary.path, "trace.json");
  {
    using db = open_validated_snapshot(snapshot, "preserve");
    db.exec("PRAGMA query_only = ON; BEGIN");
    if (!db.prepare("SELECT 1 FROM trading_sessions WHERE id = ?").get(session)) throw new TraceDenial();
    const records = list_trace_records(db, session);
    writeFileSync(staged, JSON.stringify({ format_version: 1, records }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  }
  publish_private_file(staged, destination);
  return { format_version: 1 };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(usage);
  } else {
    try {
      process.stdout.write(JSON.stringify({ ok: true, ...await export_trace(args) }) + "\n");
    } catch (error) {
      const code = error instanceof TraceDenial ? "unauthorized"
        : error instanceof RecoveryFailure ? error.code : "local_operation_failed";
      process.stderr.write(JSON.stringify({ ok: false, error: code }) + "\n");
      process.exitCode = code === "invalid_arguments" ? 2 : 1;
    }
  }
}
