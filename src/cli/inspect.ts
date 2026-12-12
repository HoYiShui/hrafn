import { lstatSync, realpathSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export interface InspectOptions {
  db: string;
  scope?: string;
  limit: number;
}

type Query = {
  table: string;
  order: string;
  states: readonly string[];
  state_column?: string;
  labels: Record<string, readonly string[]>;
  numbers: Record<string, string>;
  health?: string;
};

const supported_database_version = 1;
const check_time = "unixepoch('subsec') * 1000";

const inbox = {
  table: "inbox_events",
  order: "received_at DESC, id ASC",
  states: ["pending", "processed", "needs_clarification", "resolved"],
  state_column: "semantic_status",
  labels: { kind: ["user_message", "user_callback", "watch", "order_update", "system"] },
  numbers: {
    seq: "seq",
    received_at_ms: "received_at",
    incorporated_at_ms: "incorporated_at",
    processed_at_ms: "processed_at",
    resolved_at_ms: "resolved_at",
  },
} satisfies Query;

const runs = {
  table: "agent_runs",
  order: "created_at DESC, id ASC",
  states: ["queued", "running", "succeeded", "failed", "cancelled"],
  labels: {},
  numbers: {
    claim_generation: "claim_generation",
    lease_expires_at_ms: "lease_expires_at",
    created_at_ms: "created_at",
    started_at_ms: "started_at",
    finished_at_ms: "finished_at",
  },
  health: `, COUNT(*) FILTER (WHERE status = 'running' AND lease_expires_at <= ${check_time}) AS expired_leases`,
} satisfies Query;

const jobs = {
  table: "jobs",
  order: "created_at DESC, id ASC",
  states: ["queued", "running", "succeeded", "cancelled", "dead_letter"],
  labels: {
    kind: ["session_driver", "context_compaction", "recap", "submit_order", "reconcile_order", "bind_account", "unbind_account"],
  },
  numbers: {
    attempts: "attempts",
    max_attempts: "max_attempts",
    claim_generation: "claim_generation",
    available_at_ms: "available_at",
    lease_expires_at_ms: "lease_expires_at",
    created_at_ms: "created_at",
    finished_at_ms: "finished_at",
  },
  health: `, COUNT(*) FILTER (WHERE status = 'queued' AND available_at <= ${check_time}) AS due,
    COUNT(*) FILTER (WHERE status = 'running' AND lease_expires_at <= ${check_time}) AS expired_leases`,
} satisfies Query;

const outbox = {
  table: "outbox_messages",
  order: "created_at DESC, id ASC",
  states: ["queued", "sending", "response_lost", "sent", "dead_letter", "cancelled"],
  labels: { operation: ["send", "pin", "edit", "unpin"] },
  numbers: {
    attempts: "attempts",
    claim_generation: "claim_generation",
    next_attempt_at_ms: "next_attempt_at",
    lease_expires_at_ms: "lease_expires_at",
    created_at_ms: "created_at",
    finished_at_ms: "finished_at",
  },
  health: `, COUNT(*) FILTER (WHERE status = 'queued' AND next_attempt_at <= ${check_time}) AS due,
    COUNT(*) FILTER (WHERE status = 'sending' AND lease_expires_at <= ${check_time}) AS expired_leases`,
} satisfies Query;

function read_diagnostics(db: DatabaseSync, options: InspectOptions, query: Query) {
  const scope_params = options.scope === undefined ? [] : [options.scope];
  const where = options.scope === undefined ? "" : "WHERE scope_id = ?";
  const state_column = query.state_column ?? "status";
  const counts = query.states.map((state) => `COUNT(*) FILTER (WHERE ${state_column} = '${state}') AS ${state}`);
  const labels = Object.entries({ [state_column]: query.states, ...query.labels }).map(([column, values]) =>
    `CASE ${column} COLLATE BINARY ${values.map((value) => `WHEN '${value}' THEN '${value}'`).join(" ")} END AS ${column}`,
  );
  const numbers = Object.entries(query.numbers).map(([label, column]) => `CAST(${column} AS INTEGER) AS ${label}`);
  return {
    counts: db.prepare(`SELECT COUNT(*) AS total, ${counts.join(", ")}${query.health ?? ""} FROM main.${query.table} ${where}`)
      .get(...scope_params),
    recent: db.prepare(`SELECT ${[...labels, ...numbers].join(", ")} FROM main.${query.table}
      ${where} ORDER BY ${query.order} LIMIT ?`).all(...scope_params, options.limit),
  };
}

function get_database_mode(path: string) {
  const wal = lstatSync(path + "-wal", { throwIfNoEntry: false });
  const shm = lstatSync(path + "-shm", { throwIfNoEntry: false });
  const journal = lstatSync(path + "-journal", { throwIfNoEntry: false });
  if (journal && (!journal.isFile() || journal.size !== 0)) return "unavailable";
  if (!wal && !shm) return "standalone";
  return wal?.isFile() && shm?.isFile() ? "wal" : "unavailable";
}

function read_database_snapshot(db: DatabaseSync, options: InspectOptions) {
  db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY; BEGIN");
  if (db.prepare("PRAGMA main.user_version").get()?.user_version !== supported_database_version) {
    return { kind: "unsupported_database_version" } as const;
  }

  const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND strict = 1").all();
  const required_tables = ["conversation_scopes", inbox.table, runs.table, jobs.table, outbox.table];
  if (!required_tables.every((name) => tables.some((table) => table.name === name))) {
    return { kind: "database_unavailable" } as const;
  }

  let scope: "all" | "general" | "session" = "all";
  if (options.scope !== undefined) {
    const row = db.prepare("SELECT kind FROM main.conversation_scopes WHERE id = ?").get(options.scope);
    if (row?.kind !== "general" && row?.kind !== "session") return { kind: "scope_not_found" } as const;
    scope = row.kind;
  }

  const report = {
    schema_version: 1,
    scope,
    limit: options.limit,
    inbox: read_diagnostics(db, options, inbox),
    runs: read_diagnostics(db, options, runs),
    jobs: read_diagnostics(db, options, jobs),
    outbox: read_diagnostics(db, options, outbox),
  };
  return { kind: "ok", report } as const;
}

export function inspect_database(options: InspectOptions) {
  const path = realpathSync(options.db);
  const source = statSync(path, { bigint: true });
  if (!source.isFile()) return { kind: "database_unavailable" } as const;
  const mode = get_database_mode(path);
  if (mode === "unavailable") return { kind: "database_snapshot_unavailable" } as const;

  const uri = pathToFileURL(path);
  uri.searchParams.set(mode === "wal" ? "readonly_shm" : "immutable", "1");
  try {
    using db = new DatabaseSync(uri, { readOnly: true });
    const result = read_database_snapshot(db, options);
    if (mode === "wal") return result;

    const after = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (get_database_mode(path) !== mode || !after ||
      source.ino !== after.ino || source.dev !== after.dev || source.ctimeNs !== after.ctimeNs) {
      return { kind: "database_snapshot_unavailable" } as const;
    }
    return result;
  } catch (error) {
    if (mode === "wal") return { kind: "database_snapshot_unavailable" } as const;
    throw error;
  }
}
