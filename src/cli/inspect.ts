import {
  closeSync, constants, fstatSync, lstatSync, mkdtempDisposableSync, openSync, readSync, realpathSync, writeFileSync,
  type BigIntStats,
} from "node:fs";
import { endianness, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { read_inspect_target, type InspectTarget } from "./inspect-details.js";

export interface InspectOptions {
  db: string;
  scope?: string | undefined;
  limit: number;
  execution?: boolean;
  target?: InspectTarget;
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

function count_statuses(states: readonly string[], column = "status") {
  return states.map((state) => `COUNT(*) FILTER (WHERE ${column} = '${state}') AS ${state}`).join(", ");
}

function read_diagnostics(db: DatabaseSync, options: InspectOptions, query: Query) {
  const scope_params = options.scope === undefined ? [] : [options.scope];
  const where = options.scope === undefined ? "" : "WHERE scope_id = ?";
  const state_column = query.state_column ?? "status";
  const counts = count_statuses(query.states, state_column);
  const labels = Object.entries({ [state_column]: query.states, ...query.labels }).map(([column, values]) =>
    `CASE ${column} COLLATE BINARY ${values.map((value) => `WHEN '${value}' THEN '${value}'`).join(" ")} END AS ${column}`,
  );
  const numbers = Object.entries(query.numbers).map(([label, column]) => `CAST(${column} AS INTEGER) AS ${label}`);
  return {
    counts: db.prepare(`SELECT COUNT(*) AS total, ${counts}${query.health ?? ""} FROM main.${query.table} ${where}`)
      .get(...scope_params),
    recent: db.prepare(`SELECT ${[...labels, ...numbers].join(", ")} FROM main.${query.table}
      ${where} ORDER BY ${query.order} LIMIT ?`).all(...scope_params, options.limit),
  };
}

const execution_tables = ["order_attempts", "orders", "fills"];
const attempt_statuses = ["prepared", "running", "succeeded", "failed", "response_lost"];
const order_statuses = ["unknown", "open", "partially_filled", "filled", "cancelled", "rejected", "expired"];

function read_execution_counts(db: DatabaseSync, scope: string | undefined) {
  const scope_params = scope === undefined ? [] : [scope];
  const job_scope = scope === undefined ? "" : "AND scope_id = ?";
  const session = "(SELECT session_id FROM main.conversation_scopes WHERE id = ?)";
  const attempt_scope = scope === undefined ? "" : `WHERE session_id = ${session}`;
  const fact_scope = scope === undefined ? "" : `WHERE origin_session_id = ${session}`;
  const count_jobs = db.prepare(`SELECT COUNT(*) AS total, ${count_statuses(jobs.states)}
    FROM main.jobs WHERE kind = ? ${job_scope}`);
  return {
    jobs: {
      submit_order: count_jobs.get("submit_order", ...scope_params),
      reconcile_order: count_jobs.get("reconcile_order", ...scope_params),
    },
    order_attempts: db.prepare(`SELECT COUNT(*) AS total, ${count_statuses(attempt_statuses)},
      COUNT(*) FILTER (WHERE status = 'response_lost' OR reconciliation_outcome = 'unknown') AS unknown,
      COUNT(*) FILTER (WHERE manual_review_requested_at IS NOT NULL) AS manual_review_requested
      FROM main.order_attempts ${attempt_scope}`).get(...scope_params),
    orders: db.prepare(`SELECT COUNT(*) AS total, ${count_statuses(order_statuses)} FROM main.orders ${fact_scope}`)
      .get(...scope_params),
    fills: db.prepare(`SELECT COUNT(*) AS total FROM main.fills ${fact_scope}`).get(...scope_params),
  };
}

function get_file_status(path: string) {
  return { path, stat: lstatSync(path, { bigint: true, throwIfNoEntry: false }) };
}

function is_file_unchanged(before: BigIntStats | undefined, after: BigIntStats | undefined) {
  if (!before || !after) return before === after;
  return before.dev === after.dev && before.ino === after.ino && before.nlink === after.nlink &&
    before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function open_snapshot_file(path: string) {
  if (constants.O_NOFOLLOW === undefined || constants.O_NONBLOCK === undefined) {
    throw new Error("Safe file open flags unavailable");
  }
  return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

// https://sqlite.org/walformat.html#the_wal_index_header
const wal_index_header_size = 48;
const wal_index_version = 3_007_000;
const wal_index_commit_offset = 13; // Checksum byte order, page size, mxFrame, nPage, frame checksum, salt.
const wal_index_frame_offset = 16;
const wal_index_checksum_offset = 40;
const wal_index_read_word = endianness() === "LE" ? "readUInt32LE" : "readUInt32BE";

function read_wal_index_header({ path, stat }: ReturnType<typeof get_file_status>) {
  if (!stat?.isFile() || stat.nlink !== 1n) return undefined;
  const fd = open_snapshot_file(path);
  try {
    if (!is_file_unchanged(stat, fstatSync(fd, { bigint: true }))) return undefined;
    const headers = Buffer.alloc(wal_index_header_size * 2);
    if (readSync(fd, headers, 0, headers.length, 0) !== headers.length ||
      !is_file_unchanged(stat, fstatSync(fd, { bigint: true }))) return undefined;

    const header = headers.subarray(0, wal_index_header_size);
    if (!header.equals(headers.subarray(wal_index_header_size)) || header[12] !== 1 ||
      header[wal_index_read_word](0) !== wal_index_version) return undefined;

    let first = 0;
    let second = 0;
    for (let offset = 0; offset < wal_index_checksum_offset; offset += 8) {
      first = (first + header[wal_index_read_word](offset) + second) >>> 0;
      second = (second + header[wal_index_read_word](offset + 4) + first) >>> 0;
    }
    if (first !== header[wal_index_read_word](wal_index_checksum_offset) ||
      second !== header[wal_index_read_word](wal_index_checksum_offset + 4)) return undefined;
    return header;
  } finally {
    closeSync(fd);
  }
}

function has_matching_wal_commit(source: Buffer, recovered: Buffer) {
  const frame = source[wal_index_read_word](wal_index_frame_offset);
  if (frame === 0) return recovered[wal_index_read_word](wal_index_frame_offset) === 0;
  return source.subarray(wal_index_commit_offset, wal_index_checksum_offset)
    .equals(recovered.subarray(wal_index_commit_offset, wal_index_checksum_offset));
}

function copy_snapshot_file(path: string, status: BigIntStats, destination: string) {
  const size = Number(status.size);
  if (!Number.isSafeInteger(size)) return false;

  const source = open_snapshot_file(path);
  try {
    if (!is_file_unchanged(status, fstatSync(source, { bigint: true }))) return false;

    const target = openSync(destination, "wx", 0o600);
    try {
      const buffer = Buffer.allocUnsafe(128 * 1024);
      for (let copied = 0; copied < size;) {
        const length = readSync(source, buffer, 0, Math.min(buffer.length, size - copied), null);
        if (length === 0) return false;
        writeFileSync(target, buffer.subarray(0, length));
        copied += length;
      }
    } finally {
      closeSync(target);
    }
    return is_file_unchanged(status, fstatSync(source, { bigint: true }));
  } finally {
    closeSync(source);
  }
}

function read_database_snapshot(db: DatabaseSync, options: InspectOptions) {
  const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND strict = 1").all();
  const required_tables = ["conversation_scopes", inbox.table, runs.table, jobs.table, outbox.table];
  if (options.execution) required_tables.push(...execution_tables);
  if (options.target?.kind === "run") required_tables.push("run_events", "agent_steps", "model_calls", "checkpoints", "tool_calls");
  if (options.target?.kind === "scope") required_tables.push("run_events");
  if (options.target?.kind === "watch") required_tables.push("watches", "context_records", "context_links");
  if (!required_tables.every((name) => tables.some((table) => table.name === name))) {
    return { kind: "database_unavailable" } as const;
  }
  if (options.target) return read_inspect_target(db, options.target, options.limit);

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
    ...(options.execution ? { execution: read_execution_counts(db, options.scope) } : {}),
  };
  return { kind: "ok", report } as const;
}

export function inspect_database(options: InspectOptions) {
  const path = realpathSync(options.db);
  const source = get_file_status(path);
  const database_unavailable = { kind: "database_unavailable" } as const;
  if (!source.stat?.isFile()) return database_unavailable;
  const snapshot_unavailable = { kind: "database_snapshot_unavailable" } as const;

  try {
    const wal = get_file_status(path + "-wal");
    const shm = get_file_status(path + "-shm");
    const journal = get_file_status(path + "-journal");
    const files = [source, wal, shm, journal];
    if ((wal.stat === undefined) !== (shm.stat === undefined) || (journal.stat && journal.stat.size !== 0n) ||
      files.some(({ stat }) => stat && (!stat.isFile() || stat.nlink !== 1n))) return snapshot_unavailable;

    const source_header = shm.stat && read_wal_index_header(shm);
    if (shm.stat && !source_header) return snapshot_unavailable;

    using directory = mkdtempDisposableSync(resolve(tmpdir(), "hrafn-inspect-"));
    const snapshot = join(directory.path, "snapshot.sqlite");
    if (!copy_snapshot_file(source.path, source.stat, snapshot) ||
      (wal.stat && !copy_snapshot_file(wal.path, wal.stat, snapshot + "-wal"))) return snapshot_unavailable;

    // mmap updates to the committed header may not change SHM file timestamps.
    if (source_header) {
      const after = read_wal_index_header(shm);
      if (!after || !source_header.equals(after)) return snapshot_unavailable;
    }
    if (files.some((file) => !is_file_unchanged(file.stat, get_file_status(file.path).stat))) return snapshot_unavailable;

    try {
      using db = new DatabaseSync(snapshot, { readOnly: true });
      db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY; BEGIN");
      const version = db.prepare("PRAGMA main.user_version").get()?.user_version;
      if (source_header) {
        // The first database read has let SQLite rebuild the private wal-index.
        const recovered = read_wal_index_header(get_file_status(snapshot + "-shm"));
        if (!recovered || !has_matching_wal_commit(source_header, recovered)) return snapshot_unavailable;
      }
      if (version !== supported_database_version) return { kind: "unsupported_database_version" } as const;
      return read_database_snapshot(db, options);
    } catch {
      return wal.stat ? snapshot_unavailable : database_unavailable;
    }
  } catch {
    return snapshot_unavailable;
  }
}
