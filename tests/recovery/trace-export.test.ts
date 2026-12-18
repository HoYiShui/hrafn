import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { open_validated_snapshot, run_recovery } from "../../ops/sqlite-recovery.js";
import { export_trace } from "../../ops/trace-export.js";
import { record_proposal_decision, seal_proposal_view } from "../../src/trading/proposal-views.js";
import { build_pre_session_config_schema_for_tests } from "../db/preference-schema-fixture.js";

const cli = fileURLToPath(new URL("../../ops/trace-export.ts", import.meta.url));
const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8");
const pre_session_config_schema = build_pre_session_config_schema_for_tests(schema);
const session = "synthetic-selected-session";
const other_session = "synthetic-other-session";
const scope = "synthetic-selected-scope";
const system = "synthetic-system";
const secret_content = {
  text: "SYNTHETIC_FREE_TEXT",
  uri: "https://example.invalid/SYNTHETIC_URL",
  auth: "SYNTHETIC_AUTH_SAMPLE",
  config: "SYNTHETIC_CONFIG_SAMPLE",
  account_value: "1234567890.0123456789",
};
const body = JSON.stringify(secret_content);
const opaque = z.uuidv4();
const trace = z.strictObject({ format_version: z.literal(1), records: z.array(z.strictObject({
  type: z.string(), ref: opaque, at: z.int(), ordinal: z.int().optional(),
  details: z.record(z.string(), z.union([z.string(), z.int()])),
  links: z.record(z.string(), z.union([opaque, z.array(opaque)])),
})) });

function create_paths_for_tests(root: string) {
  for (const name of ["source", "backup", "output"]) mkdirSync(join(root, name), { mode: 0o700 });
  return {
    source: join(root, "source", "source.sqlite"), backup: join(root, "backup", "backup.sqlite"),
    grant: join(root, "backup", "authorization.json"), output: join(root, "output", "trace.json"),
  };
}

type Paths = ReturnType<typeof create_paths_for_tests>;

function authorize_trace_for_tests(paths: Paths, ids: string[], backup = paths.backup) {
  writeFileSync(paths.grant, JSON.stringify({ format_version: 1, purpose: "trace_export",
    backup_sha256: createHash("sha256").update(readFileSync(backup)).digest("hex"), session_ids: ids,
  }), { mode: 0o600 });
}

function seed_trace_for_tests(db: DatabaseSync) {
  db.exec(`INSERT INTO trading_systems VALUES ('${system}','SYNTHETIC_SYSTEM_NAME','active',100,100);
    INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at,archived_at) VALUES
      ('${session}','${system}','active','${body}',1,100,NULL),
      ('${other_session}','${system}','archived','${body}',1,9000,9001);
    INSERT INTO conversation_scopes VALUES ('${scope}','session','${session}',100),
      ('synthetic-other-scope','session','${other_session}',9000),('synthetic-general-scope','general',NULL,9000);
    INSERT INTO accounts VALUES ('synthetic-account','backpack','SYNTHETIC_NETWORK','SYNTHETIC_EXTERNAL_ACCOUNT',
      'SYNTHETIC_CREDENTIAL_REF','${body}','${body}',1,100);
    INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,schema_version,received_at,semantic_status) VALUES
      ('synthetic-input-1','${scope}','SYNTHETIC_SOURCE','first','user_message',1,'${body}','{"id":"SYNTHETIC_USER","kind":"user"}',1,110,'pending'),
      ('synthetic-input-2','${scope}','SYNTHETIC_SOURCE','second','user_callback',2,'${body}','{"kind":"user","id":"SYNTHETIC_USER"}',1,111,'pending'),
      ('synthetic-input-3','${scope}','SYNTHETIC_SOURCE_ALT','third','user_message',3,'${body}','{"kind":"user","id":"SYNTHETIC_USER"}',1,111,'pending'),
      ('synthetic-other-input','synthetic-other-scope','SYNTHETIC_SOURCE','other','user_message',1,'${body}','{"kind":"user","id":"SYNTHETIC_USER"}',1,9002,'pending'),
      ('synthetic-general-input','synthetic-general-scope','SYNTHETIC_SOURCE','general','user_message',1,'${body}',NULL,1,9003,'pending');
    INSERT INTO agent_runs (id,scope_id,status,claim_generation,lease_owner,lease_expires_at,created_at,started_at) VALUES
      ('synthetic-run','${scope}','running',1,'SYNTHETIC_LEASE',900,112,113),
      ('synthetic-other-run','synthetic-other-scope','queued',0,NULL,NULL,9004,NULL);
    INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at,finished_at) VALUES
      ('synthetic-boundary','synthetic-run',0,'input_boundary','succeeded','{}',1,114,114),
      ('synthetic-model-step','synthetic-run',1,'model','succeeded','{}',1,114,116),
      ('synthetic-tool-step','synthetic-run',2,'tool','failed','${body}',1,116,117);
    INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at) VALUES
      ('synthetic-checkpoint','synthetic-run','synthetic-boundary',1,1,
        '{"version":1,"kind":"run_input","active_input_ref":"synthetic-input-1","visible_input_refs":["synthetic-input-1","synthetic-input-2"]}',114);
    UPDATE inbox_events SET run_id='synthetic-run', incorporated_at=114, incorporated_checkpoint_id='synthetic-checkpoint'
      WHERE id IN ('synthetic-input-1','synthetic-input-2');
    INSERT INTO model_calls (id,step_id,input_checkpoint_id,provider,model,request_json,response_json,status,cost,schema_version,created_at,finished_at) VALUES
      ('synthetic-model','synthetic-model-step','synthetic-checkpoint','SYNTHETIC_PROVIDER','SYNTHETIC_MODEL','${body}','${body}',
       'succeeded','${secret_content.account_value}',1,115,116);
    INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,status,error_json,claim_generation,schema_version,created_at,finished_at) VALUES
      ('synthetic-tool','synthetic-tool-step','synthetic-model','synthetic-input-1','SYNTHETIC_HOST_CALL','SYNTHETIC_TOOL_NAME',
       'SYNTHETIC_DIGEST','${body}','response_lost','${body}',1,1,116,117);
    INSERT INTO run_events VALUES
      ('synthetic-run-event-1','synthetic-run',1,'input_incorporated','{"input_checkpoint_ref":"synthetic-checkpoint"}',1,114),
      ('synthetic-run-event-2','synthetic-run',2,'step_finished','{"model_call_ref":"synthetic-model"}',1,114);
    INSERT INTO context_records (id,kind,session_id,account_id,supersedes_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at) VALUES
      ('synthetic-evidence','evidence','${session}',NULL,NULL,'${body}','SYNTHETIC_SOURCE',1,
        '{"input_ref":"synthetic-input-1","content":{"claim":"SYNTHETIC_CLAIM","event_time":{"kind":"known","at_ms":105},
         "published_time":{"kind":"unknown","reason":"SYNTHETIC_REASON","at_ms":9007},"acquired_time":{"kind":"known","at_ms":107},
         "verification":{"kind":"unverified","limitations":"SYNTHETIC_LIMIT"}}}',1,107,119),
      ('synthetic-correction','correction','${session}',NULL,'synthetic-evidence','{}','SYNTHETIC_SOURCE',2,'${body}',1,NULL,120),
      ('synthetic-calculation','calculation','${session}','synthetic-account',NULL,'{}','SYNTHETIC_SOURCE',1,'${body}',1,121,121),
      ('synthetic-other-context','observation','${other_session}','synthetic-account',NULL,'{}','SYNTHETIC_SOURCE',1,'${body}',1,9005,9005),
      ('synthetic-unowned-context','observation',NULL,'synthetic-account',NULL,'{}','SYNTHETIC_SOURCE',1,'${body}',1,9006,9006);
    INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at) VALUES
      ('synthetic-local-link','synthetic-correction','derived_from','synthetic-evidence',122),
      ('synthetic-cross-link','synthetic-evidence','depends_on','synthetic-other-context',123),
      ('synthetic-reverse-link','synthetic-other-context','depends_on','synthetic-evidence',124),
      ('synthetic-unowned-link','synthetic-evidence','derived_from','synthetic-unowned-context',125);`);

  const input = { scope_ref: scope, session_ref: session, system_ref: system, input_ref: "synthetic-input-2", seq: 2,
    now: 130, version_ref: null, channel: "http" } satisfies Parameters<typeof seal_proposal_view>[1];
  for (const kind of ["system_version", "account_bind", "order"]) {
    const proposal = `synthetic-${kind}-proposal`;
    const item = `synthetic-${kind}-item`;
    const view = `synthetic-${kind}-view`;
    const decision_ref = `synthetic-${kind}-decision`;
    db.prepare("INSERT INTO proposals VALUES (?,?,'presented',126)").run(proposal, session);
    db.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,account_id,kind,intent_json,schema_version,status,created_at)
      VALUES (?,?,?,?,?,?,?,1,'proposed',127)`).run(item, proposal, session, system,
      kind === "system_version" ? null : "synthetic-account", kind, body);
    seal_proposal_view(db, input, proposal, view, 1, secret_content, [item], {}, []);
    record_proposal_decision(db, { ...input, now: 131 }, { view_ref: view, decision: "approve", item_refs: [item] },
      proposal, [item], { decision_ref, state: "approved" }, `${decision_ref}-request`);
    db.prepare("UPDATE proposal_items SET status='approved', approval_decision_id=?, approved_view_id=? WHERE id=?")
      .run(decision_ref, view, item);
  }
  const watch_intent = JSON.stringify({ trigger: { kind: "price_cross" }, ...secret_content });
  db.exec(`INSERT INTO system_versions VALUES ('synthetic-version','${system}',1,1,'${body}','${body}','synthetic-system_version-item',133);
    UPDATE trading_sessions SET default_version_id='synthetic-version' WHERE id='${session}';
    INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
      VALUES ('synthetic-episode','${session}','${system}','synthetic-version','ongoing','synthetic-evidence',134);
    INSERT INTO account_bindings (id,account_id,session_id,approval_item_id,binding_generation,status,opened_at)
      VALUES ('synthetic-binding','synthetic-account','${session}','synthetic-account_bind-item',1,'active',135);
    INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,request_json,
      calculation_record_id,status,reconciliation_outcome,schema_version,created_at,sent_at)
      VALUES ('synthetic-attempt','synthetic-order-item','synthetic-account','${session}','synthetic-binding','SYNTHETIC_CLIENT_ORDER',
        'SYNTHETIC_OPERATION_KEY','${body}','synthetic-calculation','response_lost','unknown',1,136,137);
    INSERT INTO orders (id,account_id,exchange_namespace,exchange_order_id,origin_session_id,attribution_source,status,
      price,quantity,last_observation_id,schema_version,recorded_at) VALUES
      ('synthetic-external-order','synthetic-account','SYNTHETIC_MARKET','SYNTHETIC_EXTERNAL_ORDER','${other_session}',
       'exchange','open','${secret_content.account_value}','3','synthetic-other-context',1,9007);
    INSERT INTO orders (id,account_id,exchange_namespace,exchange_order_id,attempt_id,origin_session_id,episode_id,
      attribution_source,attribution_record_id,parent_order_id,status,price,quantity,last_observation_id,schema_version,recorded_at) VALUES
      ('synthetic-order','synthetic-account','SYNTHETIC_MARKET','SYNTHETIC_ORDER','synthetic-attempt','${session}','synthetic-episode',
       'submission','synthetic-evidence','synthetic-external-order','unknown','${secret_content.account_value}','3','synthetic-other-context',1,138);
    INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,attribution_source,price,quantity,fee,
      observation_id,executed_at,recorded_at) VALUES
      ('synthetic-fill','synthetic-account','SYNTHETIC_MARKET','SYNTHETIC_FILL','synthetic-order','${session}','submission',
       '${secret_content.account_value}','3','0.72','synthetic-calculation',137,139);
    INSERT INTO watches (id,session_id,system_id,pinned_version_id,episode_id,kind,intent_json,scope_json,registration_json,
      capability_status,status,schema_version,created_at) VALUES
      ('synthetic-watch','${session}','${system}','synthetic-version','synthetic-episode','observation','${watch_intent}','${body}',
        '${body}','unverified','active',1,140);
    INSERT INTO outbox_messages (id,scope_id,view_id,dedupe_key,target_snapshot_json,content_json,schema_version,status,next_attempt_at,created_at) VALUES
      ('synthetic-delivery','${scope}','synthetic-order-view','synthetic-dedupe','${body}','${body}',1,'response_lost',140,140);
    INSERT INTO jobs (id,kind,scope_id,item_id,attempt_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at) VALUES
      ('synthetic-job','reconcile_order','${scope}','synthetic-order-item','synthetic-attempt','synthetic-job','${body}',1,'queued',141,2,141);`);
}

async function create_backup_for_tests(paths: Paths, seed = false) {
  writeFileSync(paths.source, "", { flag: "wx", mode: 0o600 });
  {
    using db = new DatabaseSync(paths.source);
    db.exec(schema);
    if (seed) {
      db.exec("BEGIN IMMEDIATE");
      seed_trace_for_tests(db);
      db.exec("COMMIT");
    }
  }
  await run_recovery(["backup", "--db", paths.source, "--output", paths.backup]);
}

function trace_args_for_tests(paths: Paths, selected = session) {
  return ["--backup", paths.backup, "--authorization", paths.grant, "--session", selected, "--output", paths.output];
}

function run_cli_for_tests(args: string[]) {
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", cli, ...args], {
    env: { TMPDIR: process.env.TMPDIR, TSX_DISABLE_CACHE: "1", NODE_V8_COVERAGE: undefined },
    encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function reject_export_for_tests(code: string, args: string[]) {
  const result = run_cli_for_tests(args);
  assert.equal(result.status, code === "invalid_arguments" ? 2 : 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, JSON.stringify({ ok: false, error: code }) + "\n");
}

test("audited Trace publishes matching coverage and only the requested Watch state", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-audit-"));
  const paths = create_paths_for_tests(root.path);
  await create_backup_for_tests(paths, true);
  {
    using db = new DatabaseSync(paths.backup);
    db.prepare(`INSERT INTO watches (id,session_id,system_id,pinned_version_id,kind,intent_json,scope_json,
      registration_json,capability_status,status,schema_version,created_at)
      SELECT 'synthetic-other-watch',?,system_id,pinned_version_id,kind,intent_json,scope_json,registration_json,
        capability_status,status,schema_version,9000 FROM watches WHERE id='synthetic-watch'`).run(other_session);
    db.prepare("INSERT INTO market_watch_state VALUES ('synthetic-watch', 200, ?, 190), ('synthetic-other-watch', 9100, ?, 9090)")
      .run(body, body);
    db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
      VALUES ('synthetic-market-receipt','receipt',?,?,'core:market-watch',1,?,1,201,201)`).run(session,
      JSON.stringify({ watch_ref: "synthetic-watch", extra: secret_content.text }), body);
  }
  authorize_trace_for_tests(paths, [session]);
  const receipt = join(root.path, "backup", "audit.json");
  const result = run_cli_for_tests([...trace_args_for_tests(paths), "--receipt", receipt]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '{"ok":true,"format_version":1}\n');
  assert.equal(statSync(receipt).mode & 0o777, 0o600);
  const json = readFileSync(paths.output, "utf8");
  const receipt_json = readFileSync(receipt, "utf8");
  const audit = JSON.parse(receipt_json);
  assert.deepEqual(audit.request, { scope: "session", purpose: "trace_export" });
  assert.equal(audit.authorization, "granted");
  assert.equal(audit.status, "complete");
  assert.equal(audit.error, null);
  assert.deepEqual(audit.missing, []);
  const { records } = trace.parse(JSON.parse(json));
  assert.deepEqual(audit.artifact, { format_version: 1, records: records.length, bytes: Buffer.byteLength(json),
    sha256: createHash("sha256").update(json).digest("hex") });
  for (const [type, count] of Object.entries(audit.coverage.records_by_type)) {
    assert.equal(count, records.filter(row => row.type === type).length, type);
  }
  for (const row of records) assert.ok(Object.hasOwn(audit.coverage.records_by_type, row.type));
  assert.equal(audit.coverage.records_by_type.market_watch_state, 1);
  assert.ok(records.every(row => row.at < 9000));
  const watch = records.find(row => row.type === "watch");
  const state = records.find(row => row.type === "market_watch_state");
  const market_receipt = records.find(row => row.type === "context" && row.details.kind === "receipt");
  assert.ok(watch && state && market_receipt);
  assert.deepEqual(state.details, { checked_slot_ms: 200, last_trigger_source_time_ms: 190, baseline: "stored" });
  assert.equal(state.at, 200);
  assert.deepEqual(state.links, { watch_ref: watch.ref });
  assert.equal(market_receipt.links.watch_ref, watch.ref);
  for (const marker of [root.path, "synthetic-", "SYNTHETIC_", ...Object.values(secret_content)]) {
    for (const output of [json, receipt_json, result.stdout, result.stderr]) assert.ok(!output.includes(marker), marker);
  }
  assert.ok(!receipt_json.includes(createHash("sha256").update(readFileSync(paths.backup)).digest("hex")));
});

test("audited denial leaves an invalid or unavailable snapshot unopened and records no delivered coverage", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-audit-"));
  const paths = create_paths_for_tests(root.path);
  const args = trace_args_for_tests(paths);
  const receipts: string[] = [];
  for (const reason of ["missing_manifest", "multiple_sessions", "wrong_session", "changed_snapshot"]) {
    if (reason !== "missing_manifest") writeFileSync(paths.backup, "SYNTHETIC_INVALID_SQLITE", { mode: 0o600 });
    if (reason === "multiple_sessions") authorize_trace_for_tests(paths, [session, other_session]);
    if (reason === "wrong_session") authorize_trace_for_tests(paths, [other_session]);
    if (reason === "changed_snapshot") {
      authorize_trace_for_tests(paths, [session]);
      writeFileSync(paths.backup, "SYNTHETIC_MODIFIED");
    }
    const receipt = join(root.path, "output", `${reason}.json`);
    reject_export_for_tests("unauthorized", [...args, "--receipt", receipt]);
    assert.deepEqual(JSON.parse(readFileSync(receipt, "utf8")), {
      format_version: 1, request: { scope: "session", purpose: "trace_export" }, authorization: "denied",
      status: "denied", error: "unauthorized", coverage: null, artifact: null,
      missing: [{ type: "trace", reason: "not_delivered" }],
    });
    receipts.push(`${reason}.json`);
  }
  assert.deepEqual(readdirSync(join(root.path, "output")).sort(), receipts.sort());
});

test("audited publication reports an authorized failure and never replaces either destination", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-audit-"));
  const paths = create_paths_for_tests(root.path);
  await create_backup_for_tests(paths, true);
  authorize_trace_for_tests(paths, [session]);
  writeFileSync(paths.output, "SYNTHETIC_KEEP_TRACE", { mode: 0o600 });
  const receipt = join(root.path, "output", "audit.json");
  const args = [...trace_args_for_tests(paths), "--receipt", receipt];
  reject_export_for_tests("destination_exists", args);
  const published = readFileSync(receipt, "utf8");
  const audit = JSON.parse(published);
  assert.equal(audit.authorization, "granted");
  assert.equal(audit.status, "not_delivered");
  assert.equal(audit.error, "destination_exists");
  assert.equal(audit.artifact, null);
  assert.equal(audit.coverage, null);
  assert.deepEqual(audit.missing, [{ type: "trace", reason: "not_delivered" }]);
  assert.equal(readFileSync(paths.output, "utf8"), "SYNTHETIC_KEEP_TRACE");
  const fresh = { ...paths, output: join(root.path, "output", "fresh.json") };
  reject_export_for_tests("destination_exists", [...trace_args_for_tests(fresh), "--receipt", receipt]);
  reject_export_for_tests("unsafe_path", [...trace_args_for_tests(fresh), "--receipt", fresh.output]);
  const unsafe = join(root.path, "unsafe");
  mkdirSync(unsafe, { mode: 0o700 });
  chmodSync(unsafe, 0o755);
  assert.equal(statSync(unsafe).mode & 0o777, 0o755);
  reject_export_for_tests("unsafe_path", [...trace_args_for_tests(fresh), "--receipt", join(unsafe, "audit.json")]);
  assert.equal(readFileSync(receipt, "utf8"), published);
  assert.deepEqual(readdirSync(join(root.path, "output")).sort(), ["audit.json", "trace.json"]);
});

test("an audited current snapshot distinguishes an unsampled Watch from an unavailable Session", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-audit-"));
  const paths = create_paths_for_tests(root.path);
  await create_backup_for_tests(paths, true);
  authorize_trace_for_tests(paths, [session]);
  const receipt = join(root.path, "output", "audit.json");
  const result = run_cli_for_tests([...trace_args_for_tests(paths), "--receipt", receipt]);
  assert.equal(result.status, 0, result.stderr);
  const audit = JSON.parse(readFileSync(receipt, "utf8"));
  assert.equal(audit.status, "partial");
  assert.equal(audit.coverage.records_by_type.watch, 1);
  assert.equal(audit.coverage.records_by_type.market_watch_state, 0);
  assert.deepEqual(audit.missing, [{ type: "market_watch_state", reason: "no_persisted_state", watches: 1 }]);

  const missing_session = "SYNTHETIC_ABSENT_SESSION";
  const unavailable = { ...paths, output: join(root.path, "output", "unavailable.json") };
  const unavailable_receipt = join(root.path, "output", "unavailable-audit.json");
  authorize_trace_for_tests(paths, [missing_session]);
  reject_export_for_tests("unauthorized", [...trace_args_for_tests(unavailable, missing_session), "--receipt", unavailable_receipt]);
  const unavailable_audit = JSON.parse(readFileSync(unavailable_receipt, "utf8"));
  assert.equal(unavailable_audit.authorization, "granted");
  assert.equal(unavailable_audit.status, "not_delivered");
  assert.equal(unavailable_audit.error, "session_unavailable");
  assert.equal(unavailable_audit.coverage, null);
  assert.equal(unavailable_audit.artifact, null);
  assert.deepEqual(readdirSync(join(root.path, "output")).sort(), ["audit.json", "trace.json", "unavailable-audit.json"]);
});

test("an upgraded snapshot distinguishes unprojected legacy sampling from unsampled Watches", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-legacy-"));
  const paths = create_paths_for_tests(root.path);
  writeFileSync(paths.backup, "", { flag: "wx", mode: 0o600 });
  const legacy_price = "3210987654.123456789";
  {
    using db = new DatabaseSync(paths.backup);
    db.exec(pre_session_config_schema);
    db.exec("DROP VIEW model_config_history; DROP TABLE model_config_updates; DROP TABLE run_model_bindings; DROP TABLE model_config_changes; DROP TABLE preference_changes; DROP TABLE preferences; DROP TABLE preference_requests; DROP TABLE market_watch_state; BEGIN IMMEDIATE");
    seed_trace_for_tests(db);
    db.prepare(`INSERT INTO watches (id,session_id,system_id,pinned_version_id,kind,intent_json,scope_json,
      registration_json,capability_status,status,schema_version,created_at)
      SELECT 'synthetic-unsampled-watch',session_id,system_id,pinned_version_id,kind,intent_json,scope_json,
        registration_json,capability_status,status,schema_version,created_at+1 FROM watches WHERE id='synthetic-watch'`).run();
    db.prepare(`UPDATE watches SET registration_json = ?, revision = revision+1 WHERE id='synthetic-watch'`).run(JSON.stringify({
      market_registered_at_ms: 1, market_checked_slot_ms: 60_000,
      market_bid_baseline: { price: legacy_price, source_time_ms: 59_000 }, detail: secret_content.text,
    }));
    db.exec("COMMIT");
  }
  {
    using db = open_validated_snapshot(paths.backup, "upgrade");
    assert.equal(db.prepare("SELECT count(*) AS count FROM market_watch_state").get()?.count, 0);
  }
  authorize_trace_for_tests(paths, [session]);
  const original = readFileSync(paths.backup);
  const receipt = join(root.path, "output", "audit.json");
  const result = run_cli_for_tests([...trace_args_for_tests(paths), "--receipt", receipt]);
  assert.equal(result.status, 0, result.stderr);
  const receipt_json = readFileSync(receipt, "utf8");
  const audit = JSON.parse(receipt_json);
  assert.equal(audit.status, "partial");
  assert.equal(audit.coverage.records_by_type.watch, 2);
  assert.equal(audit.coverage.records_by_type.market_watch_state, 0);
  assert.deepEqual(audit.missing, [
    { type: "market_watch_state", reason: "legacy_state_not_projected", watches: 1 },
    { type: "market_watch_state", reason: "no_persisted_state", watches: 1 },
  ]);
  const json = readFileSync(paths.output, "utf8");
  for (const marker of [legacy_price, secret_content.text, "market_bid_baseline", "market_checked_slot_ms"]) {
    assert.ok(!json.includes(marker));
    assert.ok(!receipt_json.includes(marker));
  }
  assert.deepEqual(readFileSync(paths.backup), original);
});

test("concurrent audited exports report exactly one delivery for the same Trace path", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-audit-"));
  const paths = create_paths_for_tests(root.path);
  await create_backup_for_tests(paths, true);
  authorize_trace_for_tests(paths, [session]);
  const receipts = [join(root.path, "output", "first.json"), join(root.path, "output", "second.json")];
  const results = await Promise.allSettled(receipts.map(receipt => export_trace([...trace_args_for_tests(paths), "--receipt", receipt])));
  const digest = createHash("sha256").update(readFileSync(paths.output)).digest("hex");
  assert.deepEqual(results.map(row => row.status).sort(), ["fulfilled", "rejected"]);
  for (const [i, receipt] of receipts.entries()) {
    const audit = JSON.parse(readFileSync(receipt, "utf8"));
    assert.equal(audit.authorization, "granted");
    if (results[i]?.status === "fulfilled") {
      assert.equal(audit.status, "partial");
      assert.equal(audit.artifact.sha256, digest);
    } else {
      assert.equal(audit.status, "not_delivered");
      assert.match(audit.error, /^destination_(exists|reserved)$/u);
      assert.equal(audit.artifact, null);
    }
  }
  assert.deepEqual(readdirSync(join(root.path, "output")).sort(), ["first.json", "second.json", "trace.json"]);
});

for (const overlap of ["both", "receipt", "output", "denied", "interrupted"]) {
  test(`separate exporters preserve publication with ${overlap} overlap`, { timeout: 20_000 }, async () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-audit-"));
    const paths = create_paths_for_tests(root.path);
    await create_backup_for_tests(paths, true);
    authorize_trace_for_tests(paths, [session]);
    const receipt = join(root.path, "backup", "audit.json");
    const args = [...trace_args_for_tests(paths), "--receipt", receipt];
    const resume = join(root.path, "resume");
    const pause_after_link = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { pathToFileURL } from 'node:url';
      const [cli, output, resume, ...args] = process.argv.slice(1);
      const link = fs.linkSync;
      fs.linkSync = (staged, dest) => {
        link(staged, dest);
        if (fs.realpathSync(dest) !== fs.realpathSync(output)) return;
        fs.writeSync(1, 'trace-linked\\n');
        const latch = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 15000;
        while (!fs.existsSync(resume) && Date.now() < deadline) Atomics.wait(latch, 0, 0, 10);
        if (!fs.existsSync(resume)) process.exit(70);
      };
      syncBuiltinESMExports();
      const { export_trace } = await import(pathToFileURL(cli).href);
      try { await export_trace(args); }
      catch (error) { process.stderr.write(error.message); process.exitCode = 1; }
    `;
    const first = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", "--input-type=module",
      "--eval", pause_after_link, cli, paths.output, resume, ...args], {
      env: { TMPDIR: process.env.TMPDIR, TSX_DISABLE_CACHE: "1" }, stdio: ["ignore", "pipe", "pipe"], timeout: 18_000,
    });
    let first_error = "";
    first.stderr.setEncoding("utf8").on("data", data => { first_error += data; });
    const closed = once(first, "close");
    try {
      const ready = await Promise.race([once(first.stdout, "data").then(([chunk]) => String(chunk)), closed]);
      assert.equal(ready, "trace-linked\n", first_error);
      const json = readFileSync(paths.output);
      trace.parse(JSON.parse(json.toString()));
      assert.equal(existsSync(receipt), false);
      if (overlap === "interrupted") {
        first.kill("SIGKILL");
        assert.deepEqual(await closed, [null, "SIGKILL"]);
      }
      const competing = { ...paths, output: overlap === "receipt" ? join(root.path, "output", "second.json") : paths.output,
        grant: overlap === "denied" ? join(root.path, "backup", "missing-grant.json") : paths.grant };
      const competing_receipt = overlap === "output" ? join(root.path, "output", "second-audit.json") : receipt;
      const second = run_cli_for_tests([...trace_args_for_tests(competing), "--receipt", competing_receipt]);
      if (overlap === "output") {
        assert.equal(second.status, 1, second.stderr);
        assert.equal(second.stderr, '{"ok":false,"error":"destination_exists"}\n');
        const audit = JSON.parse(readFileSync(competing_receipt, "utf8"));
        assert.equal(audit.status, "not_delivered");
        assert.equal(audit.artifact, null);
      } else {
        assert.equal(existsSync(receipt), false,
          `competing export wrote ${existsSync(receipt) ? readFileSync(receipt, "utf8") : second.stderr}`);
        assert.equal(second.status, 1, second.stderr);
        assert.equal(second.stderr, '{"ok":false,"error":"destination_reserved"}\n');
      }
      if (overlap === "receipt") assert.equal(existsSync(competing.output), false);
      assert.deepEqual(readFileSync(paths.output), json);
      if (overlap === "interrupted") {
        const fresh = { ...paths, output: join(root.path, "output", "fresh.json") };
        const retry = run_cli_for_tests([...trace_args_for_tests(fresh), "--receipt", join(root.path, "backup", "fresh-audit.json")]);
        assert.equal(retry.status, 0, retry.stderr);
      } else {
        writeFileSync(resume, "", { flag: "wx", mode: 0o600 });
        assert.deepEqual(await closed, [0, null], first_error);
        const audit = JSON.parse(readFileSync(receipt, "utf8"));
        assert.equal(audit.status, "partial");
        assert.equal(audit.artifact.sha256, createHash("sha256").update(json).digest("hex"));
        const backup_files = ["audit.json", "authorization.json", "backup.sqlite"];
        const trace_files = overlap === "output" ? ["second-audit.json", "trace.json"] : ["trace.json"];
        assert.deepEqual(readdirSync(join(root.path, "backup")).sort(), backup_files);
        assert.deepEqual(readdirSync(join(root.path, "output")).sort(), trace_files);
      }
    } finally {
      if (first.exitCode === null && first.signalCode === null) first.kill("SIGKILL");
      await closed;
    }
  });
}

for (const [output_name, receipt_name] of [["PathAlias.json", "pathalias.json"], ["café.json", "cafe\u0301.json"]]) {
  test(`filesystem-equivalent artifact paths are refused before publication (${JSON.stringify(output_name)})`, async t => {
    assert.ok(output_name && receipt_name);
    using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-alias-"));
    const paths = create_paths_for_tests(root.path);
    writeFileSync(join(root.path, output_name), "SYNTHETIC_PROBE", { mode: 0o600 });
    if (!existsSync(join(root.path, receipt_name))) return t.skip("temporary filesystem distinguishes these names");
    await create_backup_for_tests(paths, true);
    authorize_trace_for_tests(paths, [session]);
    const alias = join(root.path, "output-alias");
    symlinkSync(join(root.path, "output"), alias, "dir");
    const output = join(root.path, "output", output_name);
    const receipt = join(alias, receipt_name);
    const args = trace_args_for_tests({ ...paths, output });
    const rejected = run_cli_for_tests([...args, "--receipt", receipt]);
    assert.deepEqual(readdirSync(join(root.path, "output")), [], rejected.stderr);
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(rejected.stderr, '{"ok":false,"error":"unsafe_path"}\n');
    const separate_receipt = join(root.path, "backup", receipt_name);
    const separate = run_cli_for_tests([...args, "--receipt", separate_receipt]);
    assert.equal(separate.status, 0, separate.stderr);
    const trace_bytes = readFileSync(output);
    const receipt_bytes = readFileSync(separate_receipt);
    reject_export_for_tests("unsafe_path", [...args, "--receipt", receipt]);
    assert.deepEqual(readFileSync(output), trace_bytes);
    assert.deepEqual(readFileSync(separate_receipt), receipt_bytes);
  });
}

for (const destination of ["receipt", "output"]) {
  test(`SQLite sidecar spellings cannot publish through the ${destination} path`, async () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-sidecar-"));
    const paths = create_paths_for_tests(root.path);
    await create_backup_for_tests(paths, true);
    authorize_trace_for_tests(paths, [session]);
    const backup = readFileSync(paths.backup);
    for (const suffix of ["-WAL", "-sHm", "-Journal", "-wal"]) {
      const sidecar = paths.backup + suffix;
      const args = destination === "receipt" ? [...trace_args_for_tests(paths), "--receipt", sidecar]
        : trace_args_for_tests({ ...paths, output: sidecar });
      const result = run_cli_for_tests(args);
      assert.equal(existsSync(sidecar), false, result.stderr);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stderr, '{"ok":false,"error":"unsafe_path"}\n');
      assert.equal(existsSync(paths.output), false);
    }
    const sidecar = paths.backup + "-WAL";
    writeFileSync(sidecar, "SYNTHETIC_KEEP_SIDECAR", { flag: "wx", mode: 0o600 });
    if (destination === "receipt") {
      reject_export_for_tests("unsafe_path", [...trace_args_for_tests(paths), "--receipt", sidecar]);
    } else {
      reject_export_for_tests("unsafe_path", trace_args_for_tests({ ...paths, output: sidecar }));
    }
    assert.equal(readFileSync(sidecar, "utf8"), "SYNTHETIC_KEEP_SIDECAR");
    assert.deepEqual(readFileSync(paths.backup), backup);
  });
}

test("a private receipt and both entry points redact projection errors", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-audit-"));
  const paths = create_paths_for_tests(root.path);
  await create_backup_for_tests(paths, true);
  {
    using db = new DatabaseSync(paths.backup);
    db.prepare(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
      VALUES ('synthetic-bad-checkpoint','synthetic-run','synthetic-boundary',3,1,?,150)`).run(JSON.stringify({
      kind: "run_input", visible_input_refs: [{ content: secret_content }],
    }));
  }
  authorize_trace_for_tests(paths, [session]);
  const args = trace_args_for_tests(paths);
  const receipt = join(root.path, "output", "audit.json");
  await assert.rejects(export_trace(args), { message: "invalid_projection" });
  reject_export_for_tests("invalid_projection", [...args, "--receipt", receipt]);
  const json = readFileSync(receipt, "utf8");
  const audit = JSON.parse(json);
  assert.equal(audit.authorization, "granted");
  assert.equal(audit.status, "not_delivered");
  assert.equal(audit.error, "invalid_projection");
  assert.equal(audit.artifact, null);
  for (const marker of [root.path, "synthetic-", "SYNTHETIC_", ...Object.values(secret_content)]) assert.ok(!json.includes(marker));
  assert.deepEqual(readdirSync(join(root.path, "output")), ["audit.json"]);
});

test("authorized Trace keeps sequence, evidence boundaries and decision-to-outcome links inside one Session", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-test-"));
  const paths = create_paths_for_tests(root.path);
  await create_backup_for_tests(paths, true);
  authorize_trace_for_tests(paths, [session, other_session]);
  chmodSync(paths.backup, 0o400);
  const original = readFileSync(paths.backup);
  const result = run_cli_for_tests(trace_args_for_tests(paths));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '{"ok":true,"format_version":1}\n');
  assert.equal(result.stderr, "");
  assert.equal(statSync(paths.output).mode & 0o777, 0o600);
  const json = readFileSync(paths.output, "utf8");
  const { records } = trace.parse(JSON.parse(json));
  const by_type = (type: string) => records.filter(record => record.type === type);
  const find = (type: string, match: (record: typeof records[number]) => boolean = () => true) => {
    const found = by_type(type).find(match);
    assert.ok(found, type);
    return found;
  };
  assert.ok(records.every(record => record.at < 9000));
  assert.deepEqual(records.map(record => record.at), records.map(record => record.at).sort((a, b) => a - b));
  assert.equal(new Set(records.map(record => record.ref)).size, records.length);
  assert.equal(by_type("session").length, 1);
  assert.equal(by_type("run").length, 1);
  assert.equal(by_type("order").length, 1);
  assert.equal(by_type("context").length, 3);
  assert.deepEqual(by_type("input").map(record => record.ordinal), [1, 2, 3]);
  const first = find("input", row => row.ordinal === 1);
  const second = find("input", row => row.ordinal === 2);
  const third = find("input", row => row.ordinal === 3);
  assert.ok(first.links.actor_ref);
  assert.equal(first.links.actor_ref, second.links.actor_ref);
  assert.notEqual(first.links.actor_ref, third.links.actor_ref);
  const checkpoint = find("checkpoint");
  const model = find("model_call");
  const tool = find("tool_call");
  assert.deepEqual(checkpoint.links.visible_input_refs, [first.ref, second.ref]);
  assert.equal(checkpoint.links.active_input_ref, first.ref);
  assert.equal(first.links.incorporated_checkpoint_ref, checkpoint.ref);
  assert.equal(first.links.run_ref, find("run").ref);
  assert.equal(model.links.input_checkpoint_ref, checkpoint.ref);
  assert.equal(tool.links.model_call_ref, model.ref);
  assert.equal(tool.links.input_ref, first.ref);
  assert.equal(tool.details.status, "response_lost");
  assert.deepEqual(by_type("run_event").map(row => [row.ordinal, row.links.checkpoint_ref ?? row.links.model_call_ref]),
    [[1, checkpoint.ref], [2, model.ref]]);
  const evidence = find("context", row => row.details.kind === "evidence");
  const correction = find("context", row => row.details.kind === "correction");
  assert.equal(evidence.links.input_ref, first.ref);
  assert.deepEqual(evidence.details, { kind: "evidence", revision: 1, observed_at: 107, event_time: 105,
    acquired_time: 107, verification: "unverified" });
  assert.equal(correction.links.supersedes_ref, evidence.ref);
  assert.deepEqual(by_type("evidence_link").map(row => row.links),
    [{ source_record_ref: correction.ref, target_record_ref: evidence.ref }]);
  const item = find("item", row => row.details.kind === "order");
  const approval = find("decision", row => row.ref === item.links.approval_decision_ref);
  const attempt = find("attempt");
  const order = find("order");
  assert.deepEqual(approval.details, { action: "approve", outcome: "accepted" });
  assert.equal(approval.links.input_ref, second.ref);
  assert.equal(find("decision_item", row => row.links.decision_ref === approval.ref).links.item_ref, item.ref);
  assert.equal(find("view_item", row => row.links.item_ref === item.ref).links.view_ref, approval.links.view_ref);
  assert.equal(attempt.links.item_ref, item.ref);
  assert.equal(attempt.links.binding_ref, find("binding").ref);
  assert.equal(attempt.links.account_ref, find("binding").links.account_ref);
  assert.equal(attempt.details.status, "response_lost");
  assert.equal(attempt.details.reconciliation_outcome, "unknown");
  assert.equal(order.links.attempt_ref, attempt.ref);
  assert.equal(order.links.parent_order_ref, undefined);
  assert.equal(order.links.last_observation_ref, undefined);
  assert.equal(find("fill").links.order_ref, order.ref);
  assert.equal(find("job").links.attempt_ref, attempt.ref);
  assert.equal(find("watch").links.episode_ref, find("episode").ref);
  assert.equal(find("session").links.default_version_ref, find("version").ref);
  assert.equal(find("delivery").links.view_ref, approval.links.view_ref);
  assert.equal(find("delivery").details.status, "response_lost");

  for (const marker of ["synthetic-", "SYNTHETIC_", ...Object.values(secret_content), root.path]) {
    assert.ok(!json.includes(marker), marker);
    assert.ok(!result.stdout.includes(marker), marker);
  }
  const second_output = join(root.path, "output", "second.json");
  await export_trace(trace_args_for_tests({ ...paths, output: second_output }));
  const fresh = trace.parse(JSON.parse(readFileSync(second_output, "utf8")));
  assert.equal(fresh.records.length, records.length);
  for (const record of records) assert.ok(!fresh.records.some(row => row.ref === record.ref));
  assert.deepEqual(readFileSync(paths.backup), original);
  assert.equal(statSync(paths.backup).mode & 0o777, 0o400);
  assert.deepEqual(readdirSync(join(root.path, "backup")).sort(), ["authorization.json", "backup.sqlite"]);
  assert.deepEqual(readdirSync(join(root.path, "output")).sort(), ["second.json", "trace.json"]);
});

test("missing, malformed or unsafe grants and out-of-scope requests deny before opening SQLite", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-test-"));
  const paths = create_paths_for_tests(root.path);
  // A readable but invalid SQLite file distinguishes grant denial from opening the backup.
  writeFileSync(paths.backup, "SYNTHETIC_INVALID_SQLITE", { mode: 0o600 });
  const args = trace_args_for_tests(paths);
  reject_export_for_tests("unauthorized", args);
  writeFileSync(paths.grant, '{"all":true}', { mode: 0o600 });
  reject_export_for_tests("unauthorized", args);
  authorize_trace_for_tests(paths, [other_session]);
  reject_export_for_tests("unauthorized", args);
  authorize_trace_for_tests(paths, [session, session]);
  reject_export_for_tests("unauthorized", args);
  authorize_trace_for_tests(paths, [session]);
  chmodSync(paths.grant, 0o640);
  reject_export_for_tests("unauthorized", args);
  chmodSync(paths.grant, 0o600);
  const alias = join(root.path, "backup", "authorization-link.json");
  symlinkSync(paths.grant, alias);
  reject_export_for_tests("unauthorized", trace_args_for_tests({ ...paths, grant: alias }));
  reject_export_for_tests("integrity_check_failed", args);
  reject_export_for_tests("invalid_arguments", [...args, "--session", other_session]);
  reject_export_for_tests("invalid_arguments", trace_args_for_tests(paths, ""));
  assert.deepEqual(readdirSync(join(root.path, "output")), []);
});

for (const generation of ["pre-market", "pre-sampling", "unknown"]) {
  test(`authorized Trace checks the exact ${generation} backup without rewriting it`, () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-legacy-"));
    const paths = create_paths_for_tests(root.path);
    writeFileSync(paths.backup, "", { flag: "wx", mode: 0o600 });
    {
      using db = new DatabaseSync(paths.backup);
      const legacy = pre_session_config_schema.replace(/,\n\s*'get_candles','get_market_snapshot'/, "");
      assert.notEqual(legacy, pre_session_config_schema);
      db.exec(generation === "pre-market" ? legacy : pre_session_config_schema);
      db.exec("DROP VIEW model_config_history; DROP TABLE model_config_updates; DROP TABLE run_model_bindings; DROP TABLE model_config_changes; DROP TABLE preference_changes; DROP TABLE preferences; DROP TABLE preference_requests; DROP TABLE market_watch_state");
      db.exec("BEGIN IMMEDIATE");
      seed_trace_for_tests(db);
      db.exec("COMMIT");
      if (generation === "unknown") db.exec("DROP TRIGGER tools_session_capabilities");
      assert.equal(db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode, "delete");
    }
    chmodSync(paths.backup, 0o400);
    const original = readFileSync(paths.backup);
    const args = trace_args_for_tests(paths);
    authorize_trace_for_tests(paths, [other_session]);
    reject_export_for_tests("unauthorized", args);
    authorize_trace_for_tests(paths, [session]);
    const receipt = join(root.path, "output", "audit.json");
    const audited_args = [...args, "--receipt", receipt];
    if (generation === "unknown") {
      reject_export_for_tests("unsupported_database", audited_args);
      const audit = JSON.parse(readFileSync(receipt, "utf8"));
      assert.equal(audit.authorization, "granted");
      assert.equal(audit.status, "not_delivered");
      assert.equal(audit.error, "unsupported_database");
      assert.equal(audit.artifact, null);
      assert.equal(audit.coverage, null);
      assert.deepEqual(readdirSync(join(root.path, "output")), ["audit.json"]);
    } else {
      const legacy_result = run_cli_for_tests(args);
      assert.equal(legacy_result.status, 0, legacy_result.stderr);
      assert.equal(legacy_result.stdout, '{"ok":true,"format_version":1}\n');
      const audited = { ...paths, output: join(root.path, "output", "audited.json") };
      const result = run_cli_for_tests([...trace_args_for_tests(audited), "--receipt", receipt]);
      assert.equal(result.status, 0, result.stderr);
      const json = readFileSync(audited.output, "utf8");
      const { records } = trace.parse(JSON.parse(json));
      const audit = JSON.parse(readFileSync(receipt, "utf8"));
      assert.equal(audit.authorization, "granted");
      assert.equal(audit.status, "partial");
      assert.equal(audit.error, null);
      assert.equal(audit.coverage.records_by_type.market_watch_state, 0);
      assert.deepEqual(audit.missing, [{ type: "market_watch_state", reason: "unsupported_snapshot" }]);
      assert.equal(audit.artifact.records, records.length);
      assert.equal(records.filter(row => row.type === "session").length, 1);
      assert.deepEqual(records.filter(row => row.type === "input").map(row => row.ordinal), [1, 2, 3]);
      assert.ok(records.every(row => row.at < 9000));
      for (const value of [session, other_session, ...Object.values(secret_content)]) assert.ok(!json.includes(value));
      assert.equal(statSync(paths.output).mode & 0o777, 0o600);
    }
    assert.deepEqual(readFileSync(paths.backup), original);
    assert.deepEqual(readdirSync(join(root.path, "backup")).sort(), ["authorization.json", "backup.sqlite"]);
  });
}

test("only the exact granted standalone backup is eligible and unknown Sessions stay private", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-test-"));
  const paths = create_paths_for_tests(root.path);
  await create_backup_for_tests(paths);
  const differently_granted = join(root.path, "backup", "other.sqlite");
  writeFileSync(differently_granted, "SYNTHETIC_OTHER_BACKUP", { mode: 0o600 });
  authorize_trace_for_tests(paths, [session], differently_granted);
  reject_export_for_tests("unauthorized", trace_args_for_tests(paths));
  authorize_trace_for_tests(paths, [session]);
  reject_export_for_tests("unauthorized", trace_args_for_tests(paths));
  reject_export_for_tests("unauthorized", trace_args_for_tests({ ...paths, backup: paths.source }));
  authorize_trace_for_tests(paths, [session], paths.source);
  reject_export_for_tests("not_standalone", trace_args_for_tests({ ...paths, backup: paths.source }));
  chmodSync(paths.backup, 0o644);
  reject_export_for_tests("unsafe_path", trace_args_for_tests(paths));
  assert.deepEqual(readdirSync(join(root.path, "output")), []);
});

test("existing destinations and concurrent publication preserve the first file", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-test-"));
  const paths = create_paths_for_tests(root.path);
  await create_backup_for_tests(paths, true);
  authorize_trace_for_tests(paths, [session]);
  const args = trace_args_for_tests(paths);
  const sidecar = `${paths.output}-wal`;
  writeFileSync(sidecar, "SYNTHETIC_KEEP_SIDECAR", { mode: 0o600 });
  reject_export_for_tests("destination_exists", args);
  assert.equal(readFileSync(sidecar, "utf8"), "SYNTHETIC_KEEP_SIDECAR");
  const results = await Promise.allSettled([export_trace(trace_args_for_tests({ ...paths, output: paths.output + ".new" })),
    export_trace(trace_args_for_tests({ ...paths, output: paths.output + ".new" }))]);
  assert.equal(results.filter(row => row.status === "fulfilled").length, 1);
  for (const row of results) if (row.status === "rejected") assert.match(String(row.reason), /destination_(exists|reserved)/u);
  const output = paths.output + ".new";
  const published = readFileSync(output);
  reject_export_for_tests("destination_exists", trace_args_for_tests({ ...paths, output }));
  assert.deepEqual(readFileSync(output), published);
  trace.parse(JSON.parse(published.toString("utf8")));
  assert.deepEqual(readdirSync(join(root.path, "output")).sort(), ["trace.json-wal", "trace.json.new"]);
});

test("a granted backup violating a stored status constraint cannot leak it into the export", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-trace-test-"));
  const paths = create_paths_for_tests(root.path);
  await create_backup_for_tests(paths, true);
  {
    using db = new DatabaseSync(paths.backup);
    db.exec("PRAGMA ignore_check_constraints = ON; UPDATE proposals SET status = 'SYNTHETIC_FREE_TEXT'");
  }
  authorize_trace_for_tests(paths, [session]);
  reject_export_for_tests("integrity_check_failed", trace_args_for_tests(paths));
  assert.deepEqual(readdirSync(join(root.path, "output")), []);
});
