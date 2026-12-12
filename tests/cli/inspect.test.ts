import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

const root = resolve(import.meta.dirname, "../..");
const schema = readFileSync(join(root, "src/store/schema.sql"), "utf8");
const private_text = "synthetic-private-value";

function create_sandbox_for_tests(t: TestContext) {
  const home = mkdtempSync(join(import.meta.dirname, ".inspect-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const data = join(home, "data");
  mkdirSync(data);
  return { home, data };
}

function snapshot_files_for_tests(directory: string) {
  return readdirSync(directory).sort().map((name) => {
    const path = join(directory, name);
    const stat = statSync(path, { bigint: true });
    return { name, modified: stat.mtimeNs, changed: stat.ctimeNs, bytes: readFileSync(path) };
  });
}

function run_cli_for_tests(home: string, ...args: string[]) {
  return run_command_for_tests(home, "pnpm", ["--silent", "hrafn", ...args]);
}

function run_cli_with_preload_for_tests(home: string, path: string, preload: string) {
  return run_command_for_tests(home, process.execPath, [
    "--disable-warning=ExperimentalWarning", "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
    "--import", "tsx", "src/cli/main.ts", "inspect", "--db", path,
  ]);
}

function run_command_for_tests(home: string, command: string, args: string[]) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: home,
      COREPACK_HOME: process.env.COREPACK_HOME ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "node/corepack"),
      COREPACK_ENABLE_NETWORK: "0",
      TSX_DISABLE_CACHE: "1",
    },
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(private_text));
  assert.deepEqual(readdirSync(home).filter((name) => name.startsWith("hrafn-inspect-")), []);
  return result;
}

function assert_cli_error_for_tests(result: ReturnType<typeof run_cli_for_tests>, exit: number, code: string) {
  assert.equal(result.status, exit, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, `${JSON.stringify({ schema_version: 1, error: { code } })}\n`);
}

function seed_database_for_tests(path: string) {
  using db = new DatabaseSync(path);
  db.exec(schema);
  db.exec(`
    INSERT INTO trading_systems VALUES ('sys', 'Synthetic system', 'active', 1, 1);
    INSERT INTO trading_sessions (id, system_id, status, route_json, schema_version, created_at)
      VALUES ('session', 'sys', 'active', '{}', 1, 1);
    INSERT INTO conversation_scopes VALUES
      ('general-scope', 'general', NULL, 1), ('session-scope', 'session', 'session', 1);
    INSERT INTO agent_runs (id, scope_id, status, claim_generation, lease_owner, lease_expires_at,
      created_at, started_at, finished_at, error_json)
      VALUES ('run-general', 'general-scope', 'running', 1, '${private_text}-owner', 10, 2, 3, NULL, NULL),
      ('run-old', 'general-scope', 'failed', 0, NULL, NULL, 1, NULL, 2, '{"error":"${private_text}"}'),
      ('run-session', 'session-scope', 'queued', 0, NULL, NULL, 5, NULL, NULL, NULL);
    INSERT INTO inbox_events (id, scope_id, source, source_event_id, kind, seq, payload_json, principal_json,
      schema_version, received_at, semantic_status) VALUES
      ('inbox-1', 'general-scope', '${private_text}-source', '${private_text}-event-1', 'user_message', 1,
        '{"body":"${private_text}"}', '{"native_user_id":"${private_text}"}', 1, 2, 'pending'),
      ('inbox-2', 'general-scope', '${private_text}-source', '${private_text}-event-2', 'system', 2,
        '{}', NULL, 1, 3, 'pending'),
      ('inbox-3', 'session-scope', '${private_text}-source', '${private_text}-event-3', 'system', 1,
        '{}', NULL, 1, 5, 'pending');
    INSERT INTO jobs (id, scope_id, kind, dedupe_key, payload_json, schema_version, status,
      available_at, max_attempts, created_at) VALUES
      ('job-general', 'general-scope', 'session_driver', '${private_text}-job-1',
        '{"detail":"${private_text}"}', 1, 'queued', 3, 5, 2),
      ('job-session', 'session-scope', 'session_driver', '${private_text}-job-2', '{}',
        1, 'queued', 4102444800000, 5, 5);
    INSERT INTO outbox_messages (id, scope_id, dedupe_key, target_snapshot_json, content_json,
      status, schema_version, next_attempt_at, created_at, result_remote_message_id, delivery_result_json) VALUES
      ('message-general', 'general-scope', '${private_text}-message-1', '{"chat_id":"${private_text}"}',
        '{"text":"${private_text}"}', 'queued', 1, 3, 2, NULL, NULL),
      ('message-session', 'session-scope', '${private_text}-message-2', '{}', '{}',
        'response_lost', 1, 5, 5, '${private_text}-remote', '{"detail":"${private_text}"}');
  `);
}

test("help and invalid input leave the isolated directory empty", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const help = run_cli_for_tests(home, "--help");
  assert.equal(help.status, 0);
  assert.equal(help.stderr, "");
  assert.match(help.stdout, /Usage: pnpm --silent hrafn inspect --db/);
  assert.match(help.stdout, /--scope <id>/);
  assert.match(help.stdout, /--limit <n>/);

  const db = join(data, `${private_text}.sqlite`);
  for (const args of [
    ["unknown", private_text],
    ["inspect"],
    ["inspect", "--db", db, "--limit", "0"],
    ["inspect", "--db", db, "--limit", "101"],
    ["inspect", "--db", db, "--limit", "2.5"],
    ["inspect", "--db", db, "--db", db],
    ["inspect", "--db", db, "--unknown", private_text],
  ]) {
    assert_cli_error_for_tests(run_cli_for_tests(home, ...args), 2, "INVALID_ARGUMENTS");
  }
  assert_cli_error_for_tests(run_cli_for_tests(home, "inspect", "--db", db), 3, "DATABASE_UNAVAILABLE");
  assert.deepEqual(readdirSync(data), []);
});

test("inspect returns bounded redacted diagnostics and leaves checkpointed WAL databases unchanged", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, `${private_text} ?#%.sqlite`);
  seed_database_for_tests(path);
  const other = join(data, "unselected.sqlite");
  writeFileSync(other, "untouched");
  const before = snapshot_files_for_tests(data);

  const all = run_cli_for_tests(home, "inspect", "--db", path);
  assert.equal(all.status, 0, all.stderr);
  assert.equal(all.stderr, "");
  assert.equal(all.stdout.trimEnd().split("\n").length, 1);
  assert.partialDeepStrictEqual(JSON.parse(all.stdout), {
    schema_version: 1,
    scope: "all",
    limit: 20,
    inbox: {
      counts: { total: 3, pending: 3, processed: 0, needs_clarification: 0, resolved: 0 },
      recent: [{ received_at_ms: 5 }, { received_at_ms: 3 }, { received_at_ms: 2 }],
    },
    runs: { counts: { total: 3, queued: 1, running: 1, succeeded: 0, failed: 1, cancelled: 0, expired_leases: 1 } },
    jobs: { counts: { total: 2, queued: 2, running: 0, succeeded: 0, cancelled: 0, dead_letter: 0, due: 1, expired_leases: 0 } },
    outbox: { counts: { total: 2, queued: 1, sending: 0, response_lost: 1, sent: 0, dead_letter: 0, cancelled: 0, due: 1, expired_leases: 0 } },
  });

  const scoped = run_cli_for_tests(home, "inspect", "--db", path, "--scope", "general-scope", "--limit", "1");
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.equal(scoped.stderr, "");
  assert.deepEqual(JSON.parse(scoped.stdout), {
    schema_version: 1,
    scope: "general",
    limit: 1,
    inbox: {
      counts: { total: 2, pending: 2, processed: 0, needs_clarification: 0, resolved: 0 },
      recent: [{
        semantic_status: "pending", kind: "system", seq: 2, received_at_ms: 3,
        incorporated_at_ms: null, processed_at_ms: null, resolved_at_ms: null,
      }],
    },
    runs: {
      counts: { total: 2, queued: 0, running: 1, succeeded: 0, failed: 1, cancelled: 0, expired_leases: 1 },
      recent: [{
        status: "running", claim_generation: 1, lease_expires_at_ms: 10,
        created_at_ms: 2, started_at_ms: 3, finished_at_ms: null,
      }],
    },
    jobs: {
      counts: { total: 1, queued: 1, running: 0, succeeded: 0, cancelled: 0, dead_letter: 0, due: 1, expired_leases: 0 },
      recent: [{
        status: "queued", kind: "session_driver", attempts: 0, max_attempts: 5, claim_generation: 0,
        available_at_ms: 3, lease_expires_at_ms: null, created_at_ms: 2, finished_at_ms: null,
      }],
    },
    outbox: {
      counts: { total: 1, queued: 1, sending: 0, response_lost: 0, sent: 0, dead_letter: 0, cancelled: 0, due: 1, expired_leases: 0 },
      recent: [{
        status: "queued", operation: "send", attempts: 0, claim_generation: 0,
        next_attempt_at_ms: 3, lease_expires_at_ms: null, created_at_ms: 2, finished_at_ms: null,
      }],
    },
  });
  assert.doesNotMatch(all.stdout + scoped.stdout, /general-scope|session-scope|run-general|_json|dedupe_key|lease_owner/);

  assert_cli_error_for_tests(run_cli_for_tests(home, "inspect", "--db", path, "--scope", "' OR 1=1 --"), 5, "SCOPE_NOT_FOUND");
  assert.deepEqual(snapshot_files_for_tests(data), before);
});

function prepare_inbox_insert_for_tests(db: DatabaseSync) {
  return db.prepare(`INSERT INTO inbox_events (id, scope_id, source, source_event_id, kind, seq,
    payload_json, schema_version, received_at, semantic_status)
    VALUES (?, 'general-scope', 'fixture', ?, 'system', ?, '{}', 1, ?, 'pending')`);
}

test("inspect sees committed WAL data and leaves the live database and both sidecars unchanged", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, `${private_text}-active.sqlite`);
  seed_database_for_tests(path);
  const checkpointed = readFileSync(path);
  using writer = new DatabaseSync(path);
  writer.exec("PRAGMA wal_autocheckpoint = 0");
  const insert = prepare_inbox_insert_for_tests(writer);
  insert.run("wal-event", "wal-event", 3, 8);
  insert.run("latest-wal-event", "latest-wal-event", 4, 9);
  const committed_size = statSync(path + "-wal").size;
  writer.exec("PRAGMA cache_size = 1; BEGIN IMMEDIATE");
  insert.run("uncommitted", "uncommitted", 5, 10);
  writer.exec(`CREATE TABLE fixture_spill(payload BLOB) STRICT;
    INSERT INTO fixture_spill VALUES (zeroblob(65536))`);
  assert.ok(statSync(path + "-wal").size > committed_size);
  assert.deepEqual(readFileSync(path), checkpointed);
  const alias = join(home, "alias.sqlite");
  symlinkSync(path, alias);
  const before = snapshot_files_for_tests(data);

  const result = run_cli_for_tests(home, "inspect", "--db", alias, "--scope", "general-scope");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.partialDeepStrictEqual(JSON.parse(result.stdout), {
    inbox: {
      counts: { total: 4, pending: 4 },
      recent: [{ received_at_ms: 9 }, { received_at_ms: 8 }, { received_at_ms: 3 }, { received_at_ms: 2 }],
    },
  });
  assert.deepEqual(snapshot_files_for_tests(data), before);
  writer.exec("ROLLBACK");
});

test("inspect rejects a WAL that loses a committed transaction during recovery", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, `${private_text}-corrupt-wal.sqlite`);
  {
    using db = new DatabaseSync(path);
    db.exec(schema);
    db.exec("INSERT INTO conversation_scopes VALUES ('general-scope', 'general', NULL, 1)");
  }
  using writer = new DatabaseSync(path);
  writer.exec("PRAGMA wal_autocheckpoint = 0");
  const insert = prepare_inbox_insert_for_tests(writer);
  insert.run("first", "first", 1, 1);
  writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  insert.run("second", "second", 2, 2);
  const wal = readFileSync(path + "-wal");
  wal.writeUInt8(wal.readUInt8(48) ^ 1, 48);
  writeFileSync(path + "-wal", wal);
  assert.equal(writer.prepare("SELECT count(*) AS total FROM inbox_events").get()?.total, 2);
  const before = snapshot_files_for_tests(data);

  const result = run_cli_for_tests(home, "inspect", "--db", path);
  assert.equal(result.status, 4, result.stdout || result.stderr);
  assert_cli_error_for_tests(result, 4, "DATABASE_SNAPSHOT_UNAVAILABLE");
  assert.deepEqual(snapshot_files_for_tests(data), before);
});

test("inspect accepts checkpointed, reused, and empty WALs", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, "checkpoint.sqlite");
  seed_database_for_tests(path);
  using writer = new DatabaseSync(path);
  writer.exec(`PRAGMA wal_autocheckpoint = 0; BEGIN IMMEDIATE;
    CREATE TABLE fixture_pages(payload BLOB) STRICT;
    INSERT INTO fixture_pages VALUES (zeroblob(65536)); COMMIT`);
  const insert = prepare_inbox_insert_for_tests(writer);
  insert.run("first", "first", 3, 8);

  function assert_inbox_total_for_tests(total: number) {
    const before = snapshot_files_for_tests(data);
    const result = run_cli_for_tests(home, "inspect", "--db", path);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.partialDeepStrictEqual(JSON.parse(result.stdout), { inbox: { counts: { total } } });
    assert.deepEqual(snapshot_files_for_tests(data), before);
  }

  const wal = path + "-wal";
  const original = readFileSync(wal);
  const checkpoint = writer.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
  assert.ok(typeof checkpoint?.log === "number" && checkpoint.log > 0);
  assert.equal(checkpoint.checkpointed, checkpoint.log);
  assert.deepEqual(readFileSync(wal), original);
  assert_inbox_total_for_tests(4);

  insert.run("second", "second", 4, 9);
  const reused = readFileSync(wal);
  assert.equal(reused.length, original.length);
  assert.notDeepEqual(reused.subarray(16, 24), original.subarray(16, 24));
  assert.deepEqual(reused.subarray(-4096), original.subarray(-4096));
  assert_inbox_total_for_tests(5);

  writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.equal(statSync(wal).size, 0);
  assert_inbox_total_for_tests(5);
});

test("inspect rejects a recovered commit with the same frame boundary and different checksums", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, "source.sqlite");
  const variant = join(data, "variant.sqlite");
  seed_database_for_tests(path);
  using writer = new DatabaseSync(path);
  writer.exec("PRAGMA wal_autocheckpoint = 0");
  const insert = prepare_inbox_insert_for_tests(writer);
  insert.run("first", "first", 3, 8);
  copyFileSync(path, variant);
  copyFileSync(path + "-wal", variant + "-wal");
  using variant_writer = new DatabaseSync(variant);
  variant_writer.exec("PRAGMA wal_autocheckpoint = 0");
  insert.run("second", "second", 4, 9);
  prepare_inbox_insert_for_tests(variant_writer).run("second", "second", 4, 10);

  const source_header = readFileSync(path + "-shm");
  const variant_header = readFileSync(variant + "-shm");
  assert.deepEqual(source_header.subarray(16, 24), variant_header.subarray(16, 24));
  assert.deepEqual(source_header.subarray(32, 40), variant_header.subarray(32, 40));
  assert.notDeepEqual(source_header.subarray(24, 32), variant_header.subarray(24, 32));
  copyFileSync(variant + "-wal", path + "-wal");
  const before = snapshot_files_for_tests(data);

  assert_cli_error_for_tests(run_cli_for_tests(home, "inspect", "--db", path), 4, "DATABASE_SNAPSHOT_UNAVAILABLE");
  assert.deepEqual(snapshot_files_for_tests(data), before);
});

test("inspect rejects both names of a hard-linked database with committed WAL data", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, "source.sqlite");
  const alias = join(data, "alias.sqlite");
  {
    using db = new DatabaseSync(path);
    db.exec(schema);
    db.exec("INSERT INTO conversation_scopes VALUES ('general-scope', 'general', NULL, 1)");
  }
  using writer = new DatabaseSync(path);
  writer.exec(`PRAGMA wal_autocheckpoint = 0;
    WITH events(seq) AS (VALUES (1), (2), (3), (4))
    INSERT INTO inbox_events (id, scope_id, source, source_event_id, kind, seq,
      payload_json, schema_version, received_at, semantic_status)
      SELECT 'event-' || seq, 'general-scope', 'fixture', 'event-' || seq, 'system', seq,
        '{}', 1, seq, 'pending' FROM events`);
  assert.ok(statSync(path + "-wal").size > 0);
  linkSync(path, alias);
  const before = snapshot_files_for_tests(data);

  for (const candidate of [path, alias]) {
    const result = run_cli_for_tests(home, "inspect", "--db", candidate);
    assert_cli_error_for_tests(result, 4, "DATABASE_SNAPSHOT_UNAVAILABLE");
  }
  assert.deepEqual(snapshot_files_for_tests(data), before);
});

test("inspect leaves no sidecars when the writer closes during source discovery", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, "source.sqlite");
  seed_database_for_tests(path);
  const preload = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    const path = process.argv.at(-1);
    const writer = new DatabaseSync(path);
    writer.exec('CREATE TABLE fixture_wal_frame(id INTEGER) STRICT');
    const lstat = fs.lstatSync;
    fs.lstatSync = (candidate, options) => {
      if (candidate === path + '-journal') {
        fs.lstatSync = lstat;
        syncBuiltinESMExports();
        writer.close();
      }
      return lstat(candidate, options);
    };
    syncBuiltinESMExports();
  `;
  const result = run_cli_with_preload_for_tests(home, path, preload);
  assert_cli_error_for_tests(result, 4, "DATABASE_SNAPSHOT_UNAVAILABLE");
  assert.deepEqual(readdirSync(data), ["source.sqlite"]);
});

test("inspect rejects a snapshot when a writer commits during the copy", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, "source.sqlite");
  seed_database_for_tests(path);
  const preload = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    const path = process.argv.at(-1);
    const writer = new DatabaseSync(path);
    writer.exec('PRAGMA wal_autocheckpoint = 0; PRAGMA user_version = 99');
    process.on('exit', () => writer.close());
    const source = fs.statSync(path);
    const read = fs.readSync;
    fs.readSync = (fd, ...args) => {
      const length = read(fd, ...args);
      const file = fs.fstatSync(fd);
      if (file.dev === source.dev && file.ino === source.ino) {
        fs.readSync = read;
        syncBuiltinESMExports();
        writer.exec('PRAGMA user_version = 1');
      }
      return length;
    };
    syncBuiltinESMExports();
  `;
  assert_cli_error_for_tests(run_cli_with_preload_for_tests(home, path, preload), 4, "DATABASE_SNAPSHOT_UNAVAILABLE");
  assert.deepEqual(readdirSync(data), ["source.sqlite"]);
  assert.equal(run_cli_for_tests(home, "inspect", "--db", path).status, 0);
});

test("inspect rejects different valid SHM headers sampled across the copy", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, "source.sqlite");
  seed_database_for_tests(path);
  const preload = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    const path = process.argv.at(-1);
    const writer = new DatabaseSync(path);
    writer.exec('PRAGMA wal_autocheckpoint = 0; PRAGMA user_version = 1');
    const earlier = fs.readFileSync(path + '-shm').subarray(0, 96);
    writer.exec('PRAGMA user_version = 1');
    const shm = fs.statSync(path + '-shm');
    assert.notDeepEqual(fs.readFileSync(path + '-shm').subarray(0, 96), earlier);
    process.on('exit', () => writer.close());
    const read = fs.readSync;
    let header_reads = 0;
    fs.readSync = (fd, buffer, ...args) => {
      const length = read(fd, buffer, ...args);
      const file = fs.fstatSync(fd);
      if (file.dev === shm.dev && file.ino === shm.ino && ++header_reads === 2) {
        earlier.copy(buffer);
        fs.readSync = read;
        syncBuiltinESMExports();
      }
      return length;
    };
    syncBuiltinESMExports();
  `;
  assert_cli_error_for_tests(run_cli_with_preload_for_tests(home, path, preload), 4, "DATABASE_SNAPSHOT_UNAVAILABLE");
  assert.deepEqual(readdirSync(data), ["source.sqlite"]);
});

test("inspect rejects an invalid SHM header checksum even when both copies agree", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, "source.sqlite");
  seed_database_for_tests(path);
  using writer = new DatabaseSync(path);
  writer.exec("PRAGMA user_version = 1");
  const shm = readFileSync(path + "-shm");
  shm.writeUInt8(shm.readUInt8(40) ^ 1, 40);
  shm.writeUInt8(shm.readUInt8(88) ^ 1, 88);
  writeFileSync(path + "-shm", shm);
  const before = snapshot_files_for_tests(data);

  assert_cli_error_for_tests(run_cli_for_tests(home, "inspect", "--db", path), 4, "DATABASE_SNAPSHOT_UNAVAILABLE");
  assert.deepEqual(snapshot_files_for_tests(data), before);
});

test("inspect rejects version zero and unknown versions, including committed WAL changes", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, `${private_text}-version.sqlite`);
  seed_database_for_tests(path);
  {
    using writer = new DatabaseSync(path);
    writer.exec("PRAGMA user_version = 0");
  }
  const unsupported = (db: string) => {
    const before = snapshot_files_for_tests(data);
    assert_cli_error_for_tests(run_cli_for_tests(home, "inspect", "--db", db), 6, "UNSUPPORTED_DATABASE_VERSION");
    assert.deepEqual(snapshot_files_for_tests(data), before);
  };
  unsupported(path);

  const active = join(data, `${private_text}-active-version.sqlite`);
  seed_database_for_tests(active);
  const checkpointed = readFileSync(active);
  using writer = new DatabaseSync(active);
  writer.exec("PRAGMA wal_autocheckpoint = 0; PRAGMA user_version = 99");
  assert.deepEqual(readFileSync(active), checkpointed);
  unsupported(active);
});

test("inspect rejects an active rollback journal without changing its files", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, "source.sqlite");
  seed_database_for_tests(path);
  using writer = new DatabaseSync(path);
  writer.exec("PRAGMA journal_mode = DELETE; BEGIN IMMEDIATE; PRAGMA user_version = 99");
  assert.ok(statSync(path + "-journal").size > 0);
  const before = snapshot_files_for_tests(data);

  assert_cli_error_for_tests(run_cli_for_tests(home, "inspect", "--db", path), 4, "DATABASE_SNAPSHOT_UNAVAILABLE");
  assert.deepEqual(snapshot_files_for_tests(data), before);
  writer.exec("ROLLBACK");
  assert.equal(run_cli_for_tests(home, "inspect", "--db", path).status, 0);
});

test("inspect rejects invalid databases and incomplete WAL pairs without creating or changing files", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const invalid = join(data, `${private_text}-invalid.sqlite`);
  writeFileSync(invalid, `${private_text}-not-sqlite`);
  const empty = join(data, `${private_text}-empty.sqlite`);
  using sqlite = new DatabaseSync(empty);
  sqlite.exec("PRAGMA user_version = 1; CREATE TABLE unrelated(id INTEGER) STRICT");

  const path = join(data, `${private_text}-incomplete.sqlite`);
  seed_database_for_tests(path);
  using writer = new DatabaseSync(path);
  writer.exec("CREATE TABLE fixture_wal_frame(id INTEGER) STRICT");
  const incomplete = join(data, `${private_text}-wal-only.sqlite`);
  copyFileSync(path, incomplete);
  copyFileSync(path + "-wal", incomplete + "-wal");
  const before = snapshot_files_for_tests(data);

  for (const candidate of [data, invalid, empty]) {
    assert_cli_error_for_tests(run_cli_for_tests(home, "inspect", "--db", candidate), 3, "DATABASE_UNAVAILABLE");
  }
  assert_cli_error_for_tests(run_cli_for_tests(home, "inspect", "--db", incomplete), 4, "DATABASE_SNAPSHOT_UNAVAILABLE");
  assert.deepEqual(snapshot_files_for_tests(data), before);
});
