import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { parse_session_reply } from "../../src/contracts/conversation.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";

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
  for (const kind of ["run", "scope", "watch"]) assert.ok(help.stdout.includes(`inspect ${kind} <id>`));

  const db = join(data, `${private_text}.sqlite`);
  for (const args of [
    ["unknown", private_text],
    ["inspect"],
    ["inspect", "--db", db, "--limit", "0"],
    ["inspect", "--db", db, "--limit", "101"],
    ["inspect", "--db", db, "--limit", "2.5"],
    ["inspect", "--db", db, "--db", db],
    ["inspect", "--db", db, "--unknown", private_text],
    ["inspect", "run", "--db", db],
    ["inspect", "run", "run-id", "--db", db, "--scope", "scope-id"],
    ["inspect", "watch", "watch-id", "--db", db, "--execution"],
    ["inspect", "scope", "scope-id", "--db", db, "--since-ms", "11", "--until-ms", "10"],
    ["inspect", "scope", "scope-id", "--db", db, "--until-ms", "9007199254740992"],
    ["inspect", "scope", "scope-id", "--db", db, "--source", "http"],
    ["inspect", "scope", "scope-id", "--db", db, "--request", "request-id", "--event", "event-id"],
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
  assert_detail_reports_for_tests(t);
});

function seed_detail_records_for_tests(db: DatabaseSync) {
  const scope = randomUUID(), general = randomUUID(), run = randomUUID(), general_run = randomUUID(), queued = randomUUID();
  const input = randomUUID(), duplicate = randomUUID(), trigger = randomUUID(), other = randomUUID(), run_event = randomUUID();
  const boundary = randomUUID(), boundary2 = randomUUID(), checkpoint = randomUUID(), checkpoint2 = randomUUID();
  const step = randomUUID(), step2 = randomUUID(), model = randomUUID(), model2 = randomUUID(), tool = randomUUID();
  const version = randomUUID(), evidence = randomUUID(), unrelated = randomUUID(), notice = randomUUID(), reminder = randomUUID();
  const watch = randomUUID(), waiting_watch = randomUUID(), missing_trigger = randomUUID();
  const request_id = `${private_text}-request`;
  db.exec(schema);
  db.exec("PRAGMA wal_autocheckpoint=0");
  db.exec(`BEGIN;
    INSERT INTO trading_systems VALUES ('system','${private_text}','active',1,1);
    INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
      VALUES ('session','system','active','{"channel":"telegram","chat_id":"${private_text}"}',1,1);
    INSERT INTO conversation_scopes VALUES ('${scope}','session','session',1), ('${general}','general',NULL,1);
    INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,schema_version,received_at,semantic_status)
      VALUES ('approval','${scope}','http','approval','user_message',1,'{}','{}',1,1,'pending'),
      ('${input}','${scope}','http','${request_id}','user_message',2,'{"text":"${private_text}"}','{"id":"${private_text}"}',1,12,'pending'),
      ('${duplicate}','${scope}','telegram:123456','${request_id}','user_message',3,'{}','{}',1,13,'pending'),
      ('${other}','${general}','telegram:234567','${request_id}','user_message',1,'{}','{}',1,12,'pending');
    INSERT INTO proposals VALUES ('proposal','session','presented',1);
    INSERT INTO proposal_items (id,proposal_id,session_id,system_id,kind,intent_json,schema_version,status,created_at)
      VALUES ('item','proposal','session','system','system_version','{}',1,'proposed',1);
    INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,replacement_map_json,schema_version,created_at)
      VALUES ('view','proposal','session',1,'{}','{}','[]',1,1);
    INSERT INTO proposal_view_items VALUES ('view','item','proposal','session',0);
    UPDATE proposal_views SET sealed_at=1 WHERE id='view';
    INSERT INTO proposal_decisions (id,request_id,view_id,proposal_id,session_id,input_id,action,outcome,selection_count,
      first_selected_item_id,principal_json,result_json,schema_version,created_at)
      VALUES ('decision','approval','view','proposal','session','approval','approve','accepted',1,'item','{}','{}',1,1);
    INSERT INTO proposal_decision_items VALUES ('decision','view','item','proposal','session',0,1);
    UPDATE proposal_items SET approval_decision_id='decision',approved_view_id='view',status='approved' WHERE id='item';
    INSERT INTO system_versions VALUES ('${version}','system',1,1,'{}','{}','item',1);
    INSERT INTO agent_runs (id,scope_id,status,created_at,started_at,claim_generation,lease_owner,lease_expires_at)
      VALUES ('${run}','${scope}','running',10,10,1,'${private_text}',100);
    INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at,finished_at)
      VALUES ('${boundary}','${run}',0,'input_boundary','succeeded','[]',1,12,12),
      ('${step}','${run}',1,'model','succeeded','[]',1,14,16),
      ('${boundary2}','${run}',2,'input_boundary','succeeded','[]',1,17,17),
      ('${step2}','${run}',3,'model','succeeded','[]',1,18,20);
    INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at) VALUES
      ('${checkpoint}','${run}','${boundary}',1,1,'{"version":1,"kind":"run_input","visible_input_refs":["${input}"],"active_input_ref":"${input}"}',12),
      ('${checkpoint2}','${run}','${boundary2}',2,1,'{"version":1,"kind":"run_input","visible_input_refs":["${input}"],"active_input_ref":"${input}"}',17);
    UPDATE inbox_events SET run_id='${run}',incorporated_at=12,incorporated_checkpoint_id='${checkpoint}' WHERE id='${input}';
    INSERT INTO run_events VALUES ('${run_event}','${run}',1,'step_finished','{"detail":"${private_text}"}',1,20);
  `);
  function insert_model_for_tests(id: string, owner_step: string, bound: string, count: number, at: number, include_tool_result: boolean) {
    const request = {
      model: private_text, system: private_text, max_tokens: 2048,
      messages: [{ role: "user", content: JSON.stringify({ inputs: [{ active: true, input_ref: input, kind: "user_message", seq: 2,
        text: private_text }], basis: { version_ref: version }, context: { system: { version_ref: version, revision: 1 },
        records: Array.from({ length: count }, () => ({ kind: "evidence", content_json: private_text })),
        order_binding: { account_ref: other }, history: [{ text: private_text }], fills: [{ price: "98765.4321" }] },
      }) }, ...(include_tool_result ? [{ role: "assistant", content: [{ type: "tool_use", name: "build_session_context",
        input: { private: private_text } }] }, { role: "user", content: [{ type: "tool_result", content: JSON.stringify({
          context_json: JSON.stringify({ records: [{ kind: "memory", content_json: private_text }] }),
        }) }] }] : [])],
      tools: [{ name: "build_session_context", description: private_text }, { name: private_text }],
    };
    db.prepare(`INSERT INTO model_calls (id,step_id,input_checkpoint_id,provider,model,request_json,response_json,status,
      input_tokens,output_tokens,cached_tokens,latency_ms,schema_version,created_at,finished_at)
      VALUES (?,?,?,'anthropic',?,?,?,'succeeded',?,?,?,2,1,?,?)`)
      .run(id, owner_step, bound, private_text, JSON.stringify(request), JSON.stringify({ content: private_text }),
        count * 100, 5, count, at, at + 2);
  }
  insert_model_for_tests(model, step, checkpoint, 1, 14, false);
  const args = JSON.stringify({ source: { record_ref: evidence, revision: 1 }, [private_text]: private_text });
  db.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,
    idempotency_key,status,result_json,claim_generation,schema_version,created_at,finished_at)
    VALUES (?,?,?,?,?,'build_session_context',?,?,?,'succeeded',?,1,1,15,16)`)
    .run(tool, step, model, input, tool, private_text, args, private_text,
      JSON.stringify({ context_json: JSON.stringify({ records: [{ kind: "memory", content_json: private_text }] }) }));
  db.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,
    canonical_call_id,status,claim_generation,schema_version,created_at,finished_at)
    VALUES (?,?,?,?,?,'build_session_context',?,?,?,'succeeded',1,1,15,16)`)
    .run(randomUUID(), step, model, input, randomUUID(), private_text, args, tool);
  insert_model_for_tests(model2, step2, checkpoint2, 2, 18, true);
  db.exec(`
    UPDATE inbox_events SET semantic_status='processed',processed_at=21,
      processing_json='{"kind":"session","outcome":{"kind":"no_reply","reason":"already_addressed","explanation":"${private_text}"}}'
      WHERE id='${input}';
    UPDATE agent_runs SET status='succeeded',finished_at=22,lease_owner=NULL,lease_expires_at=NULL WHERE id='${run}';
    INSERT INTO watches (id,session_id,system_id,pinned_version_id,kind,intent_json,scope_json,registration_json,capability_status,status,
      revision,trigger_generation,schema_version,created_at)
      VALUES ('${watch}','session','system','${version}','observation','{"trigger":{"kind":"mark_replay"},"purpose":"${private_text}"}',
        '{}','{"registration":"registered","detail":"${private_text}"}','available','active',2,1,1,5),
      ('${waiting_watch}','session','system','${version}','observation','{"trigger":{"kind":"btc_bid_below","price":"98765.4321"}}',
        '{}','{"registration":"registered"}','degraded','active',2,0,1,6),
      ('${missing_trigger}','session','system','${version}','observation','{}','{}','{}','available','active',2,1,1,6);
    INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
      VALUES ('${evidence}','observation','session','{}','mark_replay',1,'{"secret":"${private_text}"}',1,23,24),
      ('${unrelated}','observation','session','{}','mark_replay',1,'{}',1,24,25);
    INSERT INTO context_links (id,source_record_id,relation,target_watch_id,created_at)
      VALUES ('basis','${evidence}','depends_on','${watch}',24);
    INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,schema_version,received_at,semantic_status)
      VALUES ('${trigger}','${scope}','core:follow','${watch}:1','watch',4,
        '{"watch_ref":"${watch}","trigger_generation":1,"source":{"record_ref":"${evidence}","revision":1},"as_of_ms":23,"monitoring":false}',1,25,'pending'),
      ('unrelated-trigger','${scope}','core:follow','other:1','watch',5,
        '{"watch_ref":"${watch}","trigger_generation":1,"source":{"record_ref":"${unrelated}","revision":1}}',1,26,'pending');
    INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,status,schema_version,next_attempt_at,
      attempts,created_at,finished_at,result_remote_message_id,delivery_result_json)
      VALUES ('${notice}','${scope}','telegram:pending:${input}','{"channel":"telegram","chat_id":"${private_text}"}',
        '{"text":"${private_text}"}','response_lost',1,15,1,12,NULL,NULL,'{"kind":"response_lost","detail":"${private_text}"}'),
      ('${reminder}','${scope}','follow:${trigger}','{"channel":"http"}','{"text":"${private_text}"}',
        'sent',1,25,0,25,25,'${private_text}','{"kind":"api_available"}'),
      ('wrong-scope','${general}','http:reply:${input}','{"channel":"http"}','{}','queued',1,20,0,20,NULL,NULL,NULL);
    INSERT INTO agent_runs (id,scope_id,status,created_at,started_at,claim_generation,lease_owner,lease_expires_at)
      VALUES ('${general_run}','${general}','running',30,30,1,'${private_text}',100);
    INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at,finished_at)
      VALUES ('general-boundary','${general_run}',0,'input_boundary','succeeded','[]',1,30,30),
      ('general-model','${general_run}',1,'model','succeeded','[]',1,31,32),
      ('general-boundary-2','${general_run}',2,'input_boundary','succeeded','[]',1,33,33),
      ('general-model-2','${general_run}',3,'model','failed','[]',1,34,35);
    INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
      SELECT 'general-checkpoint-'||idx,'${general_run}',owner,idx,1,
        '{"version":1,"kind":"run_input","visible_input_refs":["${other}"],"active_input_ref":"${other}"}',30
      FROM (SELECT 1 idx,'general-boundary' owner UNION ALL SELECT 2,'general-boundary-2');
    UPDATE inbox_events SET run_id='${general_run}',incorporated_at=30,incorporated_checkpoint_id='general-checkpoint-1' WHERE id='${other}';
  `);
  const model_request = { system: private_text, messages: [{ role: "user", content: private_text },
    { role: "assistant", content: private_text }, { role: "user", content: JSON.stringify({ input_ref: other, active: true, text: private_text }) }] };
  const add_general_model = db.prepare(`INSERT INTO model_calls (id,step_id,input_checkpoint_id,provider,model,request_json,
    status,response_json,error_json,schema_version,created_at,finished_at) VALUES (?,?,?,'anthropic',?,?,?, ?,?,1,31,35)`);
  add_general_model.run(randomUUID(), "general-model", "general-checkpoint-1", private_text, JSON.stringify(model_request),
    "succeeded", "{}", null);
  add_general_model.run(randomUUID(), "general-model-2", "general-checkpoint-2", private_text,
    JSON.stringify({ ...model_request, system: private_text.repeat(60_000) }), "failed", null, '{"kind":"not_dispatched"}');
  db.exec(`UPDATE agent_runs SET status='failed',finished_at=36,lease_owner=NULL,lease_expires_at=NULL WHERE id='${general_run}';
    INSERT INTO agent_runs (id,scope_id,status,created_at) VALUES ('${queued}','${general}','queued',37);
    COMMIT;
  `);
  return { scope, general, run, general_run, queued, input, duplicate, other, run_event, model, model2, version, watch, waiting_watch,
    missing_trigger, trigger, notice, reminder, evidence, request_id };
}

function assert_detail_reports_for_tests(t: TestContext) {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, `${private_text}-details.sqlite`);
  using writer = new DatabaseSync(path);
  const refs = seed_detail_records_for_tests(writer);
  const before = snapshot_files_for_tests(data);
  const read = (kind: string, id: string, ...args: string[]) => {
    const result = run_cli_for_tests(home, "inspect", kind, id, "--db", path, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.trimEnd().split("\n").length, 1);
    assert.doesNotMatch(result.stdout, /98765\.4321|telegram:(123456|234567)|chat_id|account_ref|_json|unrelated-trigger/);
    assert.ok(!result.stdout.includes(refs.other) || id === refs.general || id === refs.general_run);
    return JSON.parse(result.stdout);
  };
  const run = read("run", refs.run);
  assert.partialDeepStrictEqual(run, {
    schema_version: 1, kind: "run", execution: "model_call_recorded", run: { run_ref: refs.run, status: "succeeded", elapsed_ms: 12 },
    inputs: { rows: [{ event_ref: refs.input, outcome: "no_reply", no_reply_reason: "already_addressed" }] },
    model_calls: { rows: [
      { model_call_ref: refs.model, active_input_ref: refs.input, visible_input_count: 1, latency_ms: 2,
        tokens: { input: 100, output: 5, cached: 1 }, request: { state: "recorded", system_prompt_present: true,
          session_snapshot: { basis: { version_ref: refs.version }, context: { sections: { records: 1, fills: 1 },
            record_counts: { evidence: 1 }, order_binding_present: true } }, tool_contexts: { rows: [] } } },
      { model_call_ref: refs.model2, tokens: { input: 200 }, request: { session_snapshot: { context: { sections: { records: 2 } } },
        tool_contexts: { rows: [{ message_index: 2, block_index: 0, context: { record_counts: { memory: 1 } } }] } } },
    ] },
    deliveries: { rows: [{ event_ref: refs.input, message_ref: refs.notice, purpose: "pending_notice", status: "response_lost",
      result_kind: "response_lost" }], truncated: false },
  });
  assert.equal(run.deliveries.rows.length, 1);
  assert.equal(run.tool_calls.rows.length, 2);
  for (const tool of run.tool_calls.rows) assert.partialDeepStrictEqual(tool, { model_call_ref: refs.model, elapsed_ms: 1,
    args: { state: "recorded", source_revision: 1 }, result: { context: { sections: { records: 1 } } } });
  assert.ok(run.tool_calls.rows.some((tool: { canonical_result: unknown }) => tool.canonical_result === "linked"));
  const bounded = read("run", refs.run, "--limit", "1");
  assert.equal(bounded.model_calls.rows.length, 1);
  assert.equal(bounded.model_calls.truncated, true);
  assert.equal(bounded.model_calls.rows[0].request.tools.truncated, true);
  assert.equal(bounded.tool_calls.rows.length, 1);
  assert.equal(bounded.tool_calls.truncated, true);
  assert.equal(read("run", refs.queued).execution, "not_started");
  const general = read("run", refs.general_run);
  assert.deepEqual(general.model_calls.rows[0].request.messages.rows, [
    { role: "user", kind: "text" }, { role: "assistant", kind: "text" }, { role: "user", kind: "active_input" },
  ]);
  assert.equal(general.model_calls.rows[0].active_input_ref, refs.other);
  assert.equal(general.model_calls.rows[1].error_kind, "not_dispatched");
  assert.deepEqual(general.model_calls.rows[1].request, { state: "size_limit" });

  const scope = read("scope", refs.scope, "--since-ms", "12", "--until-ms", "20", "--limit", "1");
  assert.deepEqual(scope.inputs.rows.map((event: { event_ref: string }) => event.event_ref), [refs.duplicate]);
  assert.equal(scope.inputs.truncated, true);
  assert.equal(scope.runs.rows[0].run_ref, refs.run);
  assert.equal(scope.run_events.rows[0].event_ref, refs.run_event);
  assert.deepEqual(read("scope", refs.scope, "--request", refs.request_id, "--limit", "1").lookup, { state: "ambiguous" });
  const by_request = read("scope", refs.scope, "--request", refs.request_id, "--source", "http");
  assert.equal(by_request.lookup.event.event_ref, refs.input);
  assert.equal(by_request.run.run_ref, refs.run);
  assert.equal(read("scope", refs.scope, "--event", refs.run_event).run.run_ref, refs.run);
  const pending = read("scope", refs.scope, "--event", refs.duplicate);
  assert.equal(pending.lookup.event.run_state, "not_run");
  assert.equal(pending.run, null);
  assert.deepEqual(read("scope", refs.general, "--event", refs.input).lookup, { state: "not_found" });
  assert.deepEqual(read("scope", refs.scope, "--event", refs.input, "--since-ms", "13").lookup, { state: "not_found" });

  const watch = read("watch", refs.watch);
  assert.partialDeepStrictEqual(watch, {
    sample_history: "unknown", trigger_state: "recorded",
    watch: { registration: "registered", capability_status: "available", trigger_kind: "mark_replay", trigger_generation: 1 },
    triggers: { rows: [{ event_ref: refs.trigger, run_state: "not_run", evidence: { state: "linked", record_ref: refs.evidence,
      monitoring: false, as_of_ms: 23, observed_at_ms: null } }], truncated: false },
    basis: { rows: [{ record_ref: refs.evidence, relation: "depends_on" }] },
    deliveries: { rows: [{ message_ref: refs.reminder, purpose: "follow_up", status: "sent", result_kind: "api_available" }] },
  });
  assert.equal(watch.triggers.rows.length, 1);
  assert.partialDeepStrictEqual(read("watch", refs.waiting_watch), { trigger_state: "not_triggered", sample_history: "unknown",
    deliveries: { state: "not_recorded", rows: [] } });
  assert.equal(read("watch", refs.missing_trigger).trigger_state, "trigger_record_missing");
  for (const [kind, exit, error] of [["scope", 5, "SCOPE_NOT_FOUND"], ["run", 9, "RUN_NOT_FOUND"],
    ["watch", 9, "WATCH_NOT_FOUND"]] as const) {
    assert_cli_error_for_tests(run_cli_for_tests(home, "inspect", kind, private_text, "--db", path), exit, error);
  }
  assert.deepEqual(snapshot_files_for_tests(data), before);
}

function post_session_command_for_tests(db: DatabaseSync, operation: object, now: number) {
  const receipt = run_transaction(db, "write", 1, undefined, () => session_operations.record_session_command.run(db, {
    origin: { channel: "http" }, operation, now, request_id: randomUUID(),
  }));
  assert.equal(receipt.kind, "receipt");
  return z.looseObject({}).parse(JSON.parse(receipt.json).result);
}

test("inspect reports a single Session input failure from its failed Run", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, "session-failure.sqlite");
  using db = new DatabaseSync(path);
  db.exec(schema);
  const now = Date.now();
  const session_ref = z.uuid().parse(post_session_command_for_tests(db, { kind: "create", args: { name: "Synthetic" } }, now).session_ref);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  function execute<R>(op: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, op.mode, 1, undefined, () => op.run(db, args));
  }
  const receipt = execute(database_operations.record_inbound_event, { received_at: now,
    authorization: { scope_ref, source: "http", principal: api_principal }, event: { kind: "user_message",
      source_event_id: randomUUID(), payload_json: JSON.stringify({ text: private_text }) } });
  assert.equal(receipt.kind, "accepted");
  const { event_ref } = receipt;
  const claim = execute(database_operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
  assert.ok(claim);
  const { run_ref, scope, claim_generation } = claim;
  const access = execute(session_operations.get_session_access, { api_enabled: true, telegram: null, core_instance: randomUUID(),
    work: { run_ref, scope, claim_generation } });
  const step = execute(database_operations.prepare_run_step, { claim, model: { provider: "anthropic", model: "synthetic", access } });
  assert.equal(step.kind, "model");
  assert.equal(execute(database_operations.record_model_failure, { claim, model_call_ref: step.model_call_ref, status: "max_tokens" }), false);
  assert.equal(db.prepare(`SELECT 1 FROM checkpoints WHERE run_id=? AND state_json->>'$.kind'='session_input_failed'`).get(run_ref), undefined);
  assert.equal(execute(database_operations.get_client_result, { event_ref, scope_ref })?.state, "failed");

  const inspect = (...args: string[]) => {
    const output = run_cli_for_tests(home, "inspect", ...args, "--db", path);
    assert.equal(output.status, 0, output.stderr);
    assert.equal(output.stderr, "");
    return JSON.parse(output.stdout);
  };
  const assert_failure = (reason: string | null) => {
    const run = inspect("run", run_ref);
    const lookup = inspect("scope", scope_ref, "--event", event_ref);
    for (const report of [run, lookup]) {
      assert.partialDeepStrictEqual(report.run, { run_ref, status: "failed", error_kind: reason });
    }
    assert.partialDeepStrictEqual(run.model_calls.rows, [{ model_call_ref: step.model_call_ref, error_kind: "max_tokens" }]);
    assert.equal(run.inputs.rows.length, 1);
    const inputs = [run.inputs.rows[0], lookup.lookup.event];
    for (const input of inputs) assert.partialDeepStrictEqual(input, { event_ref, semantic_status: "pending" });
    const expected = { outcome: "failed", failure_reason: reason };
    assert.deepEqual(inputs.map(({ outcome, failure_reason }) => ({ outcome, failure_reason })), [expected, expected]);
  };
  assert_failure("model_failure");
  db.prepare("UPDATE agent_runs SET error_json=? WHERE id=?").run(JSON.stringify({ kind: private_text }), run_ref);
  assert_failure(null);
});

for (const close of ["withdraw_text", "finish_text"] as const) {
  test(`inspect reports only the current Session input failure before ${close}`, (t) => {
    const { home, data } = create_sandbox_for_tests(t);
    const path = join(data, "session-failure.sqlite");
    using db = new DatabaseSync(path);
    db.exec(schema);
    const now = Date.now();
    const session_ref = z.uuid().parse(post_session_command_for_tests(db, { kind: "create", args: { name: "Synthetic" } }, now).session_ref);
    const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
    function execute<R>(op: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
      return run_transaction(db, op.mode, 1, undefined, () => op.run(db, args));
    }
    const inputs = [1, 2].map(index => {
      const receipt = execute(database_operations.record_inbound_event, { received_at: now + index,
        authorization: { scope_ref, source: "http", principal: api_principal }, event: { kind: "user_message",
          source_event_id: randomUUID(), payload_json: JSON.stringify({ text: `${private_text}-${index}` }) } });
      assert.equal(receipt.kind, "accepted");
      return receipt.event_ref;
    });
    const [first, second] = z.tuple([z.uuid(), z.uuid()]).parse(inputs);
    const claim = execute(database_operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
    assert.ok(claim);
    const { run_ref, scope, claim_generation } = claim;
    const work = { run_ref, scope, claim_generation };
    const core = { api_enabled: true, telegram: null, core_instance: randomUUID() };
    const model = "synthetic";
    const prepare = () => execute(database_operations.prepare_run_step, { claim, model: { provider: "anthropic", model,
      access: execute(session_operations.get_session_access, { ...core, work }) } });
    let step = prepare();
    assert.equal(step.kind, "model");
    assert.equal(step.input.active_input_ref, first);
    assert.deepEqual(step.input.visible_input_refs, inputs);

    if (close === "finish_text") {
      const unknown = { kind: "unknown", reason: private_text };
      const response_json = JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
        usage: { input_tokens: 5, output_tokens: 8 }, stop_reason: "tool_use", content: [
          { type: "tool_use", id: "save", name: "record_evidence", input: { kind: "evidence", content: {
            claim: private_text, sources: [{ kind: "current_input" }], event_time: unknown, published_time: unknown,
            acquired_time: unknown, market: { kind: "not_applicable", reason: private_text },
            verification: { kind: "unverified", limitations: private_text }, assessments: [], dependents: [],
          } } },
        ] });
      const batch = execute(database_operations.record_model_reply, { claim, model_call_ref: step.model_call_ref,
        reply: { response_json, tools: parse_session_reply(response_json).tools } });
      const call = batch?.tools[0];
      assert.ok(call);
      const tool = { ...core, request: { kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work, core_instance: core.core_instance, input_ref: first, tool_call_ref: call.tool_call_ref,
          model_call_ref: step.model_call_ref } } };
      execute(session_operations.register_session_tool, tool);
      assert.equal(execute(session_operations.commit_session_tool, tool).outcome.kind, "accepted");
      assert.equal(execute(database_operations.record_step_completion, { claim, model_call_ref: step.model_call_ref }), "completed");
      step = prepare();
      assert.equal(step.kind, "model");
    }
    assert.equal(execute(database_operations.record_model_failure, { claim, model_call_ref: step.model_call_ref, status: "max_tokens" }), false);
    const result = (event_ref: string) => execute(database_operations.get_client_result, { event_ref, scope_ref });
    assert.equal(result(first)?.state, "failed");
    assert.deepEqual(result(second), { state: "pending" });
    assert.deepEqual({ ...db.prepare("SELECT status,error_json FROM agent_runs WHERE id=?").get(run_ref) },
      { status: "queued", error_json: null });

    const inspect = (kind: string, id: string, ...args: string[]) => {
      const output = run_cli_for_tests(home, "inspect", kind, id, "--db", path, ...args);
      assert.equal(output.status, 0, output.stderr);
      assert.equal(output.stderr, "");
      return JSON.parse(output.stdout);
    };
    const assert_input_reports = (event_ref: string, expected: object) => {
      const run = inspect("run", run_ref);
      const lookup = inspect("scope", scope_ref, "--event", event_ref);
      for (const report of [run, lookup]) assert.partialDeepStrictEqual(report.run, { run_ref, status: "queued", error_kind: null });
      const input = run.inputs.rows.find((row: { event_ref: string }) => row.event_ref === event_ref);
      assert.partialDeepStrictEqual(input, { event_ref, ...expected });
      assert.deepEqual(lookup.lookup.event, input);
      return run;
    };
    const run = assert_input_reports(first, { outcome: "failed", failure_reason: "model_failure", semantic_status: "pending" });
    assert.partialDeepStrictEqual(run.model_calls.rows.at(-1), { model_call_ref: step.model_call_ref, error_kind: "max_tokens" });
    assert.partialDeepStrictEqual(run.inputs.rows[1], { event_ref: second, semantic_status: "pending", outcome: null, failure_reason: null });

    if (close === "withdraw_text") {
      const other_run = randomUUID(), other_step = randomUUID();
      db.prepare(`INSERT INTO agent_runs (id,scope_id,status,created_at,finished_at) VALUES (?,?,'failed',?,?)`)
        .run(other_run, scope_ref, now, now);
      db.prepare(`INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at,finished_at)
        VALUES (?,?,0,'model','failed','[]',1,?,?)`).run(other_step, other_run, now, now);
      const append = db.prepare(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
        VALUES (?,?,?,(SELECT coalesce(max(sequence),0)+1 FROM checkpoints WHERE run_id=?),1,?,?)`);
      append.run(randomUUID(), other_run, other_step, other_run, JSON.stringify({ kind: "session_input_failed",
        input_ref: second, reason: "step_limit" }), now);
      append.run(randomUUID(), run_ref, step.step_ref, run_ref, JSON.stringify({ kind: "failed", input_ref: second,
        reason: "step_limit" }), now);
      assert_input_reports(second, { semantic_status: "pending", outcome: null, failure_reason: null });
      append.run(randomUUID(), run_ref, step.step_ref, run_ref, JSON.stringify({ kind: "session_input_failed",
        input_ref: first, reason: private_text }), now);
      assert_input_reports(first, { semantic_status: "pending", outcome: "failed", failure_reason: null });
    }

    const closed = post_session_command_for_tests(db, { kind: "command", session_ref,
      command: { kind: close, input_ref: first } }, Date.now());
    const [state, processing_kind] = close === "withdraw_text" ? ["withdrawn", "withdrawn_text"] : ["finished", "finished_text"];
    assert.equal(closed.state, state);
    assert.deepEqual(result(first), { state: "no_reply" });
    assert.deepEqual(result(second), { state: "pending" });
    assert_input_reports(first, { semantic_status: "processed", processing_kind, outcome: "no_reply",
      no_reply_reason: "no_action_required", failure_reason: null });
  });
}

test("inspect watch reports persisted evidence follow-ups only for their dependent Watches", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, "correction.sqlite");
  using db = new DatabaseSync(path);
  db.exec(schema);
  let now = 10;
  const session = z.uuid().parse(post_session_command_for_tests(db, { kind: "create", args: { name: "Synthetic" } }, now).session_ref);
  const command = (command: unknown) => post_session_command_for_tests(db, { kind: "command", session_ref: session, command }, ++now);
  const proposal = command({ kind: "system_version", content: { trading_logic: private_text,
    entry_exit_conditions: private_text, position_management: private_text } });
  const version = z.uuid().parse(command(proposal.approve).version_ref);
  const unknown = { kind: "unknown", reason: private_text };
  const content = { claim: private_text, sources: [{ kind: "current_input" }], event_time: unknown,
    published_time: unknown, acquired_time: unknown, market: { kind: "not_applicable", reason: private_text },
    verification: { kind: "unverified", limitations: private_text }, assessments: [], dependents: [] };
  const original = z.uuid().parse(command({ kind: "record_evidence", args: { kind: "evidence", content } }).record_ref);
  const register = (record_ref?: string) => z.uuid().parse(command({ kind: "register_watch",
    args: { kind: "create", draft: { kind: "observation", system_version_ref: version, purpose: private_text,
      scope: { kind: "session", session_ref: session }, trigger: { kind: "mark_replay", signal: "btc_hour_reclaim_previous_utc_day_low" },
      basis: record_ref === undefined ? undefined : [{ record_ref, revision: 1 }] } } }).watch_ref);
  const watch_ref = register(original);
  const same_purpose = register();
  const delivery = z.object({ input_ref: z.uuid(), notification: z.object({ message_ref: z.uuid() }) });
  const responses = [
    { kind: "counterevidence", against: { record_ref: original, revision: 1 } },
    { kind: "replace", record_ref: original, expected_revision: 1 },
  ].map(correction => command({ kind: "record_evidence", args: { kind: "correction", content, correction, reason: private_text } }));
  const messages = responses.map(response => {
    const [{ input_ref, notification }] = z.tuple([delivery]).parse(response.affected_sessions);
    assert.deepEqual({ ...db.prepare(`SELECT m.status, m.delivery_result_json->>'$.kind' result_kind,
      e.payload_json->>'$.dependents' dependents FROM inbox_events e JOIN outbox_messages m
      ON m.scope_id=e.scope_id AND m.dedupe_key='follow:'||e.id WHERE e.id=? AND m.id=?`)
      .get(input_ref, notification.message_ref) }, {
      status: "sent", result_kind: "api_available", dependents: JSON.stringify([watch_ref]),
    });
    return { event_ref: input_ref, message_ref: notification.message_ref, purpose: "follow_up", status: "sent", result_kind: "api_available" };
  }).reverse();

  const scope = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session)?.id);
  const other_scope = randomUUID();
  db.prepare("INSERT INTO conversation_scopes VALUES (?,'general',NULL,1)").run(other_scope);
  const add_event = db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,
    schema_version,received_at,semantic_status) VALUES (?,?,?,?,?,?,?,1,?,'pending')`);
  const add_message = db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,status,
    schema_version,next_attempt_at,created_at,finished_at,delivery_result_json)
    VALUES (?,?,?,'{"channel":"http"}',?,'sent',1,?,?,?,'{"kind":"api_available"}')`);
  const message_text = JSON.stringify({ text: private_text });
  for (const message of messages) {
    add_message.run(randomUUID(), scope, `http:reply:${message.event_ref}`, message_text, now, now, now);
  }
  for (const [event_scope, message_scope, source, kind, payload_kind, dependents, padding] of [
    [other_scope, other_scope, "core:follow", "watch", "evidence", [watch_ref]],
    [scope, other_scope, "core:follow", "watch", "evidence", [watch_ref]],
    [scope, scope, "http", "watch", "evidence", [watch_ref]],
    [scope, scope, "core:follow", "system", "evidence", [watch_ref]],
    [scope, scope, "core:follow", "watch", "observation", [watch_ref]],
    [scope, scope, "core:follow", "watch", "evidence", { watch_ref }],
    [scope, scope, "core:follow", "watch", "evidence", [watch_ref], "x".repeat(1024 * 1024)],
  ] as const) {
    const event = randomUUID(), record_ref = randomUUID(), seq = ++now + 100;
    add_event.run(event, event_scope, source, `evidence:${record_ref}:${session}`, kind, seq,
      JSON.stringify({ kind: payload_kind, record_ref, revision: 1, dependents, padding }), now);
    add_message.run(randomUUID(), message_scope, `follow:${event}`, message_text, now, now, now);
  }

  const before = snapshot_files_for_tests(data);
  const inspect_watch = (ref: string, ...args: string[]) => {
    const result = run_cli_for_tests(home, "inspect", "watch", ref, "--db", path, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /dependents|content_json|dedupe_key/);
    return JSON.parse(result.stdout);
  };
  const full = inspect_watch(watch_ref);
  assert.partialDeepStrictEqual(full, {
    trigger_state: "not_triggered", triggers: { rows: [], truncated: false },
    deliveries: { state: "recorded", rows: messages, truncated: false },
  });
  assert.equal(full.deliveries.rows.length, messages.length);
  assert.partialDeepStrictEqual(inspect_watch(watch_ref, "--limit", "1"), {
    deliveries: { state: "recorded", rows: messages.slice(0, 1), truncated: true },
  });
  assert.deepEqual(inspect_watch(same_purpose).deliveries, { state: "not_recorded", rows: [], truncated: false });
  assert.deepEqual(snapshot_files_for_tests(data), before);
});

test("inspect scope reports the structured replayed outcome from a persisted Session command", (t) => {
  const { home, data } = create_sandbox_for_tests(t);
  const path = join(data, "replay.sqlite");
  using db = new DatabaseSync(path);
  db.exec(schema);
  const session_ref = z.uuid().parse(post_session_command_for_tests(db, { kind: "create", args: { name: private_text } }, 1).session_ref);
  const as_of_ms = 1_800_000_000_000;
  const result = post_session_command_for_tests(db, { kind: "command", session_ref, command: { kind: "replay_mark", as_of_ms,
    text: JSON.stringify({ exchange: "backpack", price_type: "Mark", source: "synthetic", bars: [] }),
    fills: [{ market: "BTC", trade_id: private_text, delta: "98765.4321", event_at_ms: as_of_ms - 1, acquired_at_ms: as_of_ms - 1 }],
  } }, as_of_ms);
  const event = z.uuid().parse(result.input_ref);
  const scope = z.uuid().parse(db.prepare("SELECT scope_id FROM inbox_events WHERE id=?").get(event)?.scope_id);
  assert.equal(db.prepare("SELECT processing_json->>'$.result.state' AS state FROM inbox_events WHERE id=?").get(event)?.state, "replayed");
  const before = snapshot_files_for_tests(data);
  const read = run_cli_for_tests(home, "inspect", "scope", scope, "--db", path, "--event", event);
  assert.equal(read.status, 0, read.stderr);
  assert.equal(read.stderr, "");
  assert.doesNotMatch(read.stdout, /98765\.4321|snapshot|processing_json/);
  assert.partialDeepStrictEqual(JSON.parse(read.stdout), { lookup: { state: "matched", event: {
    event_ref: event, semantic_status: "processed", processing_kind: "session_command", outcome: "replayed", no_reply_reason: null,
  } } });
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
  for (const [request, expected] of [["latest-wal-event", "matched"], ["uncommitted", "not_found"]] as const) {
    const detail = run_cli_for_tests(home, "inspect", "scope", "general-scope", "--db", alias, "--request", request);
    assert.equal(detail.status, 0, detail.stderr);
    assert.equal(JSON.parse(detail.stdout).lookup.state, expected);
  }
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
