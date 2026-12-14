import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempDisposableSync, readFileSync,
  rmdirSync, statSync, writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  check_destination, check_private_file, check_standalone_database, get_private_path,
  open_validated_snapshot, publish_private_file, RecoveryFailure,
} from "./sqlite-recovery.js";

const usage = "Usage: trace-export --backup PATH --authorization PATH --session SESSION_ID --output PATH [--receipt PATH]\n";
const trace_purpose = "trace_export";
const identifier = z.string().min(1).refine(value => value.isWellFormed() && !value.includes("\0"));
const authorization = z.strictObject({
  format_version: z.literal(1),
  purpose: z.literal(trace_purpose),
  backup_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  session_ids: z.array(identifier).nonempty().refine(ids => new Set(ids).size === ids.length),
});

type TraceErrorCode = RecoveryFailure["code"] | "unauthorized" | "local_operation_failed"
  | "session_unavailable" | "invalid_projection" | "destination_reserved" | "receipt_publication_failed";

class TraceFailure extends Error {
  constructor(readonly code: TraceErrorCode) {
    super(code === "session_unavailable" ? "unauthorized" : code);
  }
}

function get_trace_failure(error: unknown): TraceFailure {
  if (error instanceof TraceFailure) return error;
  return new TraceFailure(error instanceof RecoveryFailure ? error.code : "local_operation_failed");
}

function read_authorization({ grant_path, session, receipt }: ExportRequest) {
  try {
    const file = get_private_path(grant_path);
    check_private_file(file, true);
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file)));
    const grant = authorization.parse(data);
    if (grant.session_ids.includes(session) && (!receipt || grant.session_ids.length === 1)) return grant;
  } catch {
    // Inaccessible and malformed manifests share the same denial.
  }
  throw new TraceFailure("unauthorized");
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
const market_watch = "kind = 'observation' AND schema_version = 1 AND json_extract(intent_json, '$.trigger.kind') IN ('candle_close','price_cross')";
const call_status = z.enum(["running", "succeeded", "failed", "response_lost"]);
const attribution_source = z.enum(["submission", "user", "exchange", "unresolved"]);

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
  enums?: Readonly<Record<string, z.ZodType<string>>>;
  refs?: Readonly<Record<string, string>>;
  computed?: Readonly<Record<string, string>>;
};

// Only these columns and typed JSON paths participate in the projection.
const projections = {
  session: { from: "trading_sessions", where: "id = :session", fields: ["archived_at"],
    enums: { status: z.enum(["active", "archived"]) }, refs: { system_id: "system", default_version_id: "version" } },
  version: { from: "system_versions", where: "approval_item_id IN (SELECT id FROM proposal_items WHERE session_id = :session)",
    fields: ["revision"], refs: { system_id: "system", approval_item_id: "item" } },
  episode: { from: "trading_episodes", where: owned_session, at: "started_at", fields: ["finished_at"],
    enums: { status: z.enum(["ongoing", "ended"]) },
    refs: { pinned_version_id: "version", attribution_record_id: "context", closure_record_id: "context" } },
  binding: { from: "account_bindings", where: owned_session, at: "opened_at", fields: ["closing_at", "closed_at"],
    enums: { status: z.enum(["active", "closing", "closed"]) },
    refs: { account_id: "account", approval_item_id: "item", unbind_item_id: "item",
      sender_stopped_record_id: "context", release_record_id: "context" } },
  input: { from: "inbox_events", where: owned_scope, at: "received_at", ordinal: "seq",
    fields: ["incorporated_at", "processed_at", "resolved_at"], enums: {
      kind: z.enum(["user_message", "user_callback", "watch", "order_update", "system"]),
      semantic_status: z.enum(["pending", "processed", "needs_clarification", "resolved"]),
    },
    refs: { run_id: "run", incorporated_checkpoint_id: "checkpoint", clarification_message_id: "delivery",
      resolved_by_event_id: "input", actor_id: "actor" },
    computed: { actor_id: `CASE WHEN json_extract(principal_json, '$.kind') IN ('user','service')
      AND json_type(principal_json, '$.id') = 'text'
      THEN json_array(source, json_extract(principal_json, '$.kind'), json_extract(principal_json, '$.id')) END` } },
  run: { from: "agent_runs", where: owned_scope, fields: ["started_at", "finished_at"],
    enums: { status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]) } },
  run_event: { from: "run_events", where: owned_run, ordinal: "sequence",
    enums: { kind: z.enum(["run_started", "input_incorporated", "step_started", "step_finished", "tool_started",
      "tool_finished", "proposal_presented", "final_reply", "run_finished"]) },
    refs: { run_id: "run", checkpoint_id: "checkpoint", model_call_id: "model_call" }, computed: {
      checkpoint_id: "CASE WHEN kind = 'input_incorporated' THEN json_extract(payload_json, '$.input_checkpoint_ref') END",
      model_call_id: "CASE WHEN kind = 'step_finished' THEN json_extract(payload_json, '$.model_call_ref') END",
    } },
  job: { from: "jobs", where: owned_scope, fields: ["finished_at"], enums: {
    kind: z.enum(["session_driver", "context_compaction", "recap", "submit_order", "reconcile_order", "bind_account", "unbind_account"]),
    status: z.enum(["queued", "running", "succeeded", "cancelled", "dead_letter"]),
  }, refs: { run_id: "run", item_id: "item", attempt_id: "attempt" } },
  step: { from: "agent_steps", where: "id IN steps", ordinal: "step_index", fields: ["finished_at"], enums: {
    kind: z.enum(["model", "tool", "final_reply", "input_boundary", "context"]),
    status: z.enum(["running", "succeeded", "failed"]),
  }, refs: { run_id: "run", background_job_id: "job" } },
  checkpoint: { from: "checkpoints", where: owned_step, ordinal: "sequence",
    refs: { step_id: "step", active_input_id: "input" }, computed: {
      active_input_id: "CASE WHEN schema_version = 1 AND json_extract(state_json, '$.kind') = 'run_input' AND run_id IS NOT NULL" +
        " THEN json_extract(state_json, '$.active_input_ref') END",
      visible_inputs: "CASE WHEN schema_version = 1 AND json_extract(state_json, '$.kind') = 'run_input' AND run_id IS NOT NULL" +
        " AND json_type(state_json, '$.visible_input_refs') = 'array' THEN json_extract(state_json, '$.visible_input_refs') END",
    } },
  model_call: { from: "model_calls", where: owned_step, fields: ["finished_at"], enums: { status: call_status },
    refs: { step_id: "step", input_checkpoint_id: "checkpoint" } },
  tool_call: { from: "tool_calls", where: owned_step, fields: ["finished_at"], enums: { status: call_status },
    refs: { step_id: "step", model_call_id: "model_call", input_id: "input", canonical_call_id: "tool_call" } },
  context: { from: "context_records", where: owned_session, fields: ["revision", "observed_at", ...evidence_times], enums: {
    kind: z.enum(["evidence", "correction", "memory", "recap", "summary", "observation", "receipt", "attribution",
      "sender_stopped", "binding_release", "calculation"]),
    verification: z.enum(["checked", "unverified"]),
  }, refs: { account_id: "account", parent_id: "context", supersedes_id: "context", input_id: "input", watch_id: "watch" }, computed: {
      input_id: "CASE WHEN kind IN ('evidence','correction') AND schema_version = 1 THEN json_extract(content_json, '$.input_ref') END",
      watch_id: "CASE WHEN kind = 'receipt' AND schema_version = 1 AND source = 'core:market-watch'" +
        " AND json_type(scope_json, '$.watch_ref') = 'text' THEN json_extract(scope_json, '$.watch_ref') END",
      ...evidence_expressions,
      verification: "CASE WHEN kind IN ('evidence','correction') AND schema_version = 1" +
        " AND json_extract(content_json, '$.content.verification.kind') IN ('checked','unverified')" +
        " THEN json_extract(content_json, '$.content.verification.kind') END",
    } },
  evidence_link: { from: "context_links", where: "source_record_id IN records",
    enums: { relation: z.enum(["supports", "contradicts", "derived_from", "shared_with", "depends_on"]) },
    refs: { source_record_id: "context", target_record_id: "context", target_session_id: "session",
      target_version_id: "version", target_episode_id: "episode", target_item_id: "item", target_watch_id: "watch" } },
  proposal: { from: "proposals", where: owned_session,
    enums: { status: z.enum(["draft", "presented", "decided", "deferred", "superseded", "closed"]) } },
  item: { from: "proposal_items", where: owned_session, enums: {
    kind: z.enum(["order", "system_version", "account_bind", "account_unbind", "discussion_timer", "arrangement"]),
    status: z.enum(["proposed", "approved", "rejected", "deferred", "superseded", "executing", "completed", "failed"]),
  },
    refs: { proposal_id: "proposal", episode_id: "episode", pinned_version_id: "version", account_id: "account",
      approval_decision_id: "decision", approved_view_id: "view", superseded_by_view_id: "view" } },
  view: { from: "proposal_views", where: owned_session, fields: ["revision", "sealed_at"], refs: { proposal_id: "proposal" } },
  view_item: { from: "proposal_view_items m JOIN proposal_views v ON v.id = m.view_id", where: "m.session_id = :session",
    id: "json_array(m.view_id, m.item_id)", at: "v.created_at", ordinal: "m.ordinal",
    refs: { view_id: "view", item_id: "item" } },
  decision: { from: "proposal_decisions", where: owned_session,
    enums: { action: z.enum(["approve", "reject", "defer"]), outcome: z.enum(["accepted", "rejected"]) },
    refs: { view_id: "view", input_id: "input" } },
  decision_item: { from: "proposal_decision_items m JOIN proposal_decisions d ON d.id = m.decision_id", where: "m.session_id = :session",
    id: "json_array(m.decision_id, m.item_id)", at: "d.created_at", ordinal: "m.ordinal",
    refs: { decision_id: "decision", item_id: "item" } },
  attempt: { from: "order_attempts", where: owned_session,
    fields: ["sent_at", "finished_at", "manual_review_requested_at"], enums: {
      status: z.enum(["prepared", "running", "succeeded", "failed", "response_lost"]),
      reconciliation_outcome: z.enum(["succeeded", "failed", "not_applied", "unknown"]),
    }, refs: { item_id: "item", account_id: "account", binding_id: "binding", calculation_record_id: "context", receipt_record_id: "context" } },
  order: { from: "orders", where: "origin_session_id = :session", at: "recorded_at",
    fields: ["exchange_updated_at"], enums: {
      attribution_source, status: z.enum(["unknown", "open", "partially_filled", "filled", "cancelled", "rejected", "expired"]),
    }, refs: { account_id: "account", attempt_id: "attempt", episode_id: "episode", attribution_record_id: "context",
      parent_order_id: "order", last_observation_id: "context" } },
  fill: { from: "fills", where: "origin_session_id = :session", at: "recorded_at", fields: ["executed_at"],
    enums: { attribution_source }, refs: { account_id: "account", order_id: "order", episode_id: "episode",
      attribution_record_id: "context", observation_id: "context" } },
  watch: { from: "watches", where: owned_session, fields: ["next_due_at", "revision", "trigger_generation", "finished_at"], enums: {
    kind: z.enum(["observation", "discussion_timer"]),
    status: z.enum(["pending", "active", "interrupted", "cancelled", "completed", "superseded"]),
    capability_status: z.enum(["unverified", "available", "degraded", "unavailable"]),
  }, refs: { pinned_version_id: "version", episode_id: "episode", proposal_id: "proposal", approval_item_id: "item" } },
  market_watch_state: { from: "market_watch_state", id: "watch_id", at: "checked_slot_ms",
    where: "watch_id IN (SELECT id FROM watches WHERE session_id = :session)",
    fields: ["checked_slot_ms", "last_trigger_source_time_ms"], refs: { watch_id: "watch" },
    enums: { baseline: z.enum(["stored", "absent"]) },
    computed: { baseline: "CASE WHEN baseline_json IS NULL THEN 'absent' ELSE 'stored' END" } },
  delivery: { from: "outbox_messages", where: owned_scope, fields: ["finished_at"], enums: {
    operation: z.enum(["send", "pin", "edit", "unpin"]),
    status: z.enum(["queued", "sending", "response_lost", "sent", "dead_letter", "cancelled"]),
  }, refs: { view_id: "view", managed_send_id: "delivery" } },
} satisfies Record<string, Projection>;

const integer = z.int();
const visible_inputs = z.array(z.string());

function list_trace_records(db: DatabaseSync, session: string, has_market_state: boolean) {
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
    if (type === "market_watch_state" && !has_market_state) return [];
    const { from, where, at = "created_at", id = "id", ordinal = "NULL", fields = [], enums = {}, refs = {}, computed = {} } = projection;
    const details: [string, z.ZodType<string | number>][] = [
      ...fields.map((key): [string, typeof integer] => [key, integer]), ...Object.entries(enums),
    ];
    const keys = new Set([...details.map(([key]) => key), ...Object.keys(refs), ...Object.keys(computed)]);
    const columns = [`${id} AS identity`, `${at} AS at`, `${ordinal} AS ordinal`];
    for (const key of keys) columns.push(computed[key] ? `${computed[key]} AS ${key}` : key);
    return db.prepare(`${session_scope}
      SELECT ${columns.join(", ")} FROM ${from} WHERE ${where} ORDER BY at, ordinal, identity`).all({ session }).map(row => ({
      type, row, ref: assign_ref(type, z.string().parse(row.identity)), at: integer.parse(row.at),
      ordinal: integer.nullable().parse(row.ordinal), details, refs,
    }));
  });
  rows.sort((a, b) => a.at - b.at);
  return rows.flatMap(({ type, row, ref, at, ordinal, details, refs }) => {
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
    const projected_details = Object.fromEntries(details.flatMap(([key, schema]) => {
      const value = row[key];
      return value === null ? [] : [[key, schema.parse(value)]];
    }));
    return [{ type, ref, at, ...(ordinal === null ? {} : { ordinal }), details: projected_details, links }];
  });
}

function parse_export_args(args: string[]) {
  try {
    const { values, tokens } = parseArgs({ args, tokens: true, options: {
      backup: { type: "string" }, authorization: { type: "string" }, session: { type: "string" },
      output: { type: "string" }, receipt: { type: "string" },
    } });
    const { backup, authorization: grant_path, session, output, receipt } = values;
    if (tokens.length === Object.keys(values).length && backup && output && grant_path && session
      && receipt !== "" && identifier.safeParse(session).success) {
      return { backup, grant_path, session, output, receipt };
    }
  } catch {
    throw new TraceFailure("invalid_arguments");
  }
  throw new TraceFailure("invalid_arguments");
}

type ExportRequest = ReturnType<typeof parse_export_args>;

const reservation_dir = ".hrafn-trace-reservations";
const sqlite_sidecar_suffixes = ["-journal", "-wal", "-shm"];

function check_trace_destination_name(path: string): void {
  const name = basename(resolve(path)).toLowerCase();
  if (name === reservation_dir || sqlite_sidecar_suffixes.some(suffix => name.endsWith(suffix))) {
    throw new TraceFailure("unsafe_path");
  }
}

function check_trace_path_aliases(destination: string, other_paths: string[]): void {
  const parent = dirname(destination);
  const { dev, ino } = statSync(parent);
  const names = other_paths.flatMap(path => {
    try {
      const candidate = get_private_path(path);
      const stat = statSync(dirname(candidate));
      return stat.dev === dev && stat.ino === ino ? [basename(candidate)] : [];
    } catch {
      // The export checks unsafe or missing parents when it accesses those paths.
      return [];
    }
  });
  const reserved_names = [reservation_dir, ...names, ...names.flatMap(name => sqlite_sidecar_suffixes.map(suffix => name + suffix))];
  // Ask the filesystem which spellings name the same entry, including paths that do not exist yet.
  using probe = mkdtempDisposableSync(join(parent, ".hrafn-trace-names-"));
  writeFileSync(join(probe.path, basename(destination)), "", { flag: "wx", mode: 0o600 });
  if (reserved_names.some(name => existsSync(join(probe.path, name)))) throw new TraceFailure("unsafe_path");
}

function has_errno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function reserve_trace_destination(destination: string): Disposable {
  check_destination(destination);
  const directory = join(dirname(destination), reservation_dir);
  const reservation = join(directory, basename(destination));
  while (true) {
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (!has_errno(error, "EEXIST")) throw error;
      const stat = lstatSync(directory, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
        throw new TraceFailure("unsafe_path");
      }
    }
    try {
      mkdirSync(reservation, { mode: 0o700 });
      break;
    } catch (error) {
      if (has_errno(error, "ENOENT")) continue; // Another publisher removed the empty directory.
      if (!has_errno(error, "EEXIST")) throw error;
      check_destination(destination);
      throw new TraceFailure("destination_reserved");
    }
  }
  const lease = { [Symbol.dispose]() {
    rmdirSync(reservation);
    try {
      rmdirSync(directory);
    } catch (error) {
      if (!has_errno(error, "ENOENT") && !has_errno(error, "ENOTEMPTY") && !has_errno(error, "EEXIST")) throw error;
    }
  } };
  try {
    check_destination(destination);
    return lease;
  } catch (error) {
    lease[Symbol.dispose]();
    throw error;
  }
}

async function verify_backup_digest(path: string, expected: string): Promise<void> {
  const digest = createHash("sha256");
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  await using file = await open(path, flags);
  for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk);
  if (digest.digest("hex") !== expected) throw new TraceFailure("unauthorized");
}

type TraceRecords = ReturnType<typeof list_trace_records>;
type CoverageGap = { type: "market_watch_state" } & (
  { reason: "unsupported_snapshot" } | { reason: "legacy_state_not_projected" | "no_persisted_state"; watches: number }
);

function get_trace_coverage(db: DatabaseSync, session: string, records: TraceRecords, has_market_state: boolean) {
  const records_by_type: Record<string, number> = Object.fromEntries(Object.keys(projections).map(type => [type, 0]));
  for (const { type } of records) records_by_type[type] = (records_by_type[type] ?? 0) + 1;
  const missing: CoverageGap[] = [];
  if (has_market_state) {
    const counts = db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE
      json_extract(registration_json, '$.market_checked_slot_ms') IS NOT NULL
      OR json_extract(registration_json, '$.market_bid_baseline') IS NOT NULL
      OR json_extract(registration_json, '$.market_last_trigger_at_ms') IS NOT NULL) AS legacy
      FROM watches WHERE ${owned_session} AND ${market_watch}
      AND NOT EXISTS (SELECT 1 FROM market_watch_state WHERE watch_id = watches.id)`).get({ session });
    const legacy = integer.parse(counts?.legacy);
    const unsampled = integer.parse(counts?.total) - legacy;
    if (legacy > 0) missing.push({ type: "market_watch_state", reason: "legacy_state_not_projected", watches: legacy });
    if (unsampled > 0) missing.push({ type: "market_watch_state", reason: "no_persisted_state", watches: unsampled });
  } else {
    missing.push({ type: "market_watch_state", reason: "unsupported_snapshot" });
  }
  return { coverage: { records_by_type }, missing };
}

const trace_format_version = 1;

function read_trace(snapshot: string, session: string, audit: boolean) {
  using db = open_validated_snapshot(snapshot, "preserve");
  db.exec("PRAGMA query_only = ON; BEGIN");
  if (!db.prepare("SELECT 1 FROM trading_sessions WHERE id = ?").get(session)) {
    throw new TraceFailure("session_unavailable");
  }
  const has_market_state = !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='market_watch_state'").get();
  try {
    const records = list_trace_records(db, session, has_market_state);
    const json = JSON.stringify({ format_version: trace_format_version, records }, null, 2) + "\n";
    const summary = audit ? {
      ...get_trace_coverage(db, session, records, has_market_state),
      artifact: { format_version: trace_format_version, records: records.length, bytes: Buffer.byteLength(json),
        sha256: createHash("sha256").update(json).digest("hex") },
    } : null;
    return { json, summary };
  } catch (error) {
    if (error instanceof z.ZodError) throw new TraceFailure("invalid_projection");
    throw error;
  }
}

function publish_trace_receipt(path: string, data: object): void {
  using temporary = mkdtempDisposableSync(join(dirname(path), ".hrafn-trace-receipt-"));
  const staged = join(temporary.path, "receipt.json");
  writeFileSync(staged, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  publish_private_file(staged, path);
}

export async function export_trace(args: string[]) {
  const request = parse_export_args(args);
  const { backup, grant_path, session, output } = request;
  check_trace_destination_name(output);
  using publications = new DisposableStack();
  const receipt = request.receipt ? get_private_path(request.receipt) : undefined;
  if (receipt !== undefined) {
    check_trace_destination_name(receipt);
    check_trace_path_aliases(receipt, [backup, grant_path, output]);
    publications.use(reserve_trace_destination(receipt));
  }

  let authorization_result: "unverified" | "granted" | "denied" = "unverified";
  let delivered: ReturnType<typeof read_trace>["summary"] = null;
  let failure: TraceFailure | undefined;
  try {
    const grant = read_authorization(request);
    const source = get_private_path(backup);
    check_private_file(source, true);
    await verify_backup_digest(source, grant.backup_sha256);
    authorization_result = "granted";
    const destination = get_private_path(output);
    check_trace_path_aliases(destination, [source, grant_path]);
    check_standalone_database(source);
    publications.use(reserve_trace_destination(destination));

    using temporary = mkdtempDisposableSync(join(dirname(destination), ".hrafn-trace-"));
    const snapshot = join(temporary.path, "snapshot.sqlite");
    copyFileSync(source, snapshot, constants.COPYFILE_EXCL);
    chmodSync(snapshot, 0o600);
    // Check the exact bytes that SQLite will read even if the source changed after authorization.
    await verify_backup_digest(snapshot, grant.backup_sha256);
    check_standalone_database(snapshot);

    const { json, summary } = read_trace(snapshot, session, receipt !== undefined);
    const staged = join(temporary.path, "trace.json");
    writeFileSync(staged, json, { flag: "wx", mode: 0o600 });
    publish_private_file(staged, destination);
    delivered = summary;
  } catch (error) {
    failure = get_trace_failure(error);
    if (failure.code === "unauthorized") authorization_result = "denied";
  }

  if (receipt) {
    const status = delivered ? (delivered.missing.length ? "partial" : "complete")
      : authorization_result === "denied" ? "denied" : "not_delivered";
    try {
      publish_trace_receipt(receipt, {
        format_version: 1, request: { scope: "session", purpose: trace_purpose }, authorization: authorization_result,
        status, error: failure?.code ?? null, ...(delivered ?? {
          coverage: null, artifact: null, missing: [{ type: "trace", reason: "not_delivered" }],
        }),
      });
    } catch {
      throw new TraceFailure("receipt_publication_failed");
    }
  }
  if (failure) throw failure;
  return { format_version: trace_format_version };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(usage);
  } else {
    try {
      process.stdout.write(JSON.stringify({ ok: true, ...await export_trace(args) }) + "\n");
    } catch (error) {
      const { code: failure } = get_trace_failure(error);
      const code = failure === "session_unavailable" ? "unauthorized" : failure;
      process.stderr.write(JSON.stringify({ ok: false, error: code }) + "\n");
      process.exitCode = code === "invalid_arguments" ? 2 : 1;
    }
  }
}
