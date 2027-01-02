import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { route_api_request } from "../../src/adapters/http/api.js";
import { api_principal, loopback } from "../../src/adapters/http/protocol.js";
import { start_http } from "../../src/adapters/http/server.js";
import type { SessionRuntime } from "../../src/bootstrap/session-runtime.js";
import { initialize_connection } from "../../src/store/db-connection.js";
import { open_database } from "../../src/store/db.js";
import { reserve_port_for_tests } from "../scenarios/core-fixture.js";

test("HTTP progress preserves committed order through simultaneous calls, steering and terminal reconnect", async t => {
  const dir = mkdtempSync(join(tmpdir(), "progress-events-"));
  const path = join(dir, "test.sqlite");
  const token = randomUUID();
  const port = await reserve_port_for_tests();
  let reader = await open_database(path);
  const db = new DatabaseSync(path);
  await initialize_connection(db, 1000);
  const shutdown = new AbortController();
  const stop = await start_http({ kind: "enabled", host: loopback, port, auth_token: token }, request =>
    route_api_request(reader, request, { last_poll_at: null, connected: false },
      { order_mode: { simulate: false } } as SessionRuntime, token), shutdown.signal);
  t.after(async () => {
    shutdown.abort();
    await stop();
    db.close();
    await reader.close();
    rmSync(dir, { recursive: true });
  });
  const session = randomUUID(), scope = randomUUID(), run = randomUUID(), model = randomUUID();
  const first = randomUUID(), next = randomUUID(), secret = randomUUID();
  const step = randomUUID();
  db.exec("INSERT INTO trading_systems VALUES ('system','Progress','draft',0,0)");
  db.prepare(`INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
    VALUES (?,'system','active','{}',1,0)`).run(session);
  db.prepare("INSERT INTO conversation_scopes VALUES (?,'session',?,0)").run(scope, session);
  db.prepare(`INSERT INTO agent_runs (id,scope_id,status,claim_generation,lease_owner,lease_expires_at,created_at,started_at)
    VALUES (?,?,'running',1,'fixture',100,0,0)`).run(run, scope);
  db.prepare(`INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at)
    VALUES (?,?,0,'model','running','[]',1,0)`).run(step, run);
  function checkpoint(kind: string, fields: object, at = 5) {
    const ref = randomUUID();
    db.prepare(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
      VALUES (?,?,?,(SELECT coalesce(max(sequence),0)+1 FROM checkpoints WHERE run_id=?),1,?,?)`)
      .run(ref, run, step, run, JSON.stringify({ version: 1, kind, model_call_ref: model, ...fields }), at);
    return ref;
  }
  const boundary = checkpoint("input_boundary", {});
  const input = db.prepare(`INSERT INTO inbox_events
    (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,schema_version,received_at,semantic_status)
    VALUES (?,?,'http',?,'user_message',?,'{"text":"hello"}',?,1,0,'pending')`);
  input.run(first, scope, "first", 1, JSON.stringify(api_principal));
  input.run(next, scope, "next", 2, JSON.stringify(api_principal));
  db.prepare("UPDATE inbox_events SET run_id=?,incorporated_at=1,incorporated_checkpoint_id=? WHERE scope_id=?").run(run, boundary, scope);
  const binding = checkpoint("run_input", { active_input_ref: first, visible_input_refs: [first, next] });
  db.prepare(`INSERT INTO model_calls
    (id,step_id,input_checkpoint_id,provider,model,request_json,response_json,status,schema_version,created_at,finished_at)
    VALUES (?,?,?,'fixture','fixture','{}','{}','succeeded',1,0,0)`).run(model, step, binding);
  const get = (id = "first", key = token, ref: string = session, progress = true) =>
    fetch(`http://${loopback}:${port}/v1/results/${id}?scope=session:${ref}${progress ? "&progress=1" : ""}`,
      { headers: { Authorization: `Bearer ${key}` } });
  async function read(id = "first") {
    const response = await get(id);
    assert.equal(response.status, 200);
    const raw = await response.text();
    assert.ok(!raw.includes(secret));
    return z.object({ state: z.string(), progress: z.object({ turn_ref: z.literal(run),
      reply_ref: z.literal(id === "first" ? first : next), events_pending: z.literal(true).optional(), events: z.array(z.unknown()) }) }).parse(JSON.parse(raw));
  }
  const start = (id: string, at: number) => db.prepare(`INSERT INTO tool_calls
    (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,status,claim_generation,schema_version,created_at)
    VALUES (?,?,?,?,?,'get_candles','digest',?,'running',1,1,?)`).run(id, step, model, first, id, JSON.stringify({ secret }), at);
  const finish = (id: string, at: number) => db.prepare(`UPDATE tool_calls SET status='succeeded',result_json=?,finished_at=? WHERE id=?`)
    .run(JSON.stringify({ secret }), at, id);
  const [a, b, fast] = [randomUUID(), randomUUID(), randomUUID()].sort().reverse() as [string, string, string];
  const expected: object[] = [];
  function edge(tool_call_ref: string, at_ms: number, done = false) {
    expected.push({ seq: expected.length + 1, kind: done ? "tool_finished" : "tool_started", at_ms,
      tool_name: "get_candles", tool_call_ref, status: done ? "succeeded" : "running" });
  }
  checkpoint("model_retry", { layer: "request", retry_at_ms: 7, detail: secret });
  checkpoint("model_retry", { layer: "turn", retry_at_ms: null });
  checkpoint("auto_continue", { input_ref: first, reason: "truncated_tool_input", response_json: secret });
  checkpoint("auto_continue", { input_ref: next, reason: secret });
  expected.push({ seq: 1, kind: "retry", at_ms: 5, reason: "request" },
    { seq: 2, kind: "auto_continue", at_ms: 5, reason: "truncated_tool_input" });
  db.exec("BEGIN");
  start(randomUUID(), 9);
  db.exec("ROLLBACK");
  start(a, 10);
  edge(a, 10);
  assert.deepEqual((await read()).progress.events, expected);
  start(b, 10);
  edge(b, 10);
  finish(b, 10);
  edge(b, 10, true);
  start(fast, 6);
  finish(fast, 6);
  edge(fast, 6);
  edge(fast, 6, true);
  assert.deepEqual((await read()).progress.events, expected);
  assert.deepEqual((await read("next")).progress.events, []);
  const lost = randomUUID();
  start(lost, 8);
  edge(lost, 8);
  db.prepare("UPDATE tool_calls SET status='response_lost',finished_at=8 WHERE id=?").run(lost);
  expected.push({ seq: 9, kind: "tool_finished", tool_name: "get_candles", tool_call_ref: lost, at_ms: 8, status: "response_lost" });
  const before_recovery = await read();
  assert.ok(!Object.hasOwn(before_recovery.progress, "events_pending"));
  assert.deepEqual(before_recovery.progress.events, expected);
  finish(lost, 12);
  assert.deepEqual((await read()).progress.events, expected);
  const steering = { event_ref: first, reply_ref: first, next_reply_ref: next };
  checkpoint("steered", steering);
  const skipped = { tool_call_ref: randomUUID(), tool_name: "get_candles", status: "skipped" };
  for (let i = 0; i < 2; i++) checkpoint("tool_skipped", { ...steering, ...skipped, tool_use_id: secret });
  checkpoint("tool_skipped", { ...steering, tool_call_ref: randomUUID(), tool_name: secret });
  db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=20,processing_json=? WHERE id=?`)
    .run(JSON.stringify({ kind: "steered", next_reply_ref: next, model_call_ref: model, outcome: { kind: "no_reply" } }), first);
  expected.push({ seq: 10, kind: "steered", at_ms: 5, next_reply_ref: next }, { seq: 11, kind: "tool_skipped", at_ms: 5, ...skipped });
  const pending = await read();
  assert.equal(pending.state, "no_reply");
  assert.equal(pending.progress.events_pending, true);
  assert.deepEqual(pending.progress.events, expected);
  finish(a, 10);
  edge(a, 10, true);
  assert.equal((await read()).progress.events_pending, true);
  db.prepare("UPDATE agent_steps SET status='succeeded',finished_at=20 WHERE id=?").run(step);
  const terminal = await read();
  assert.ok(!Object.hasOwn(terminal.progress, "events_pending"));
  assert.equal(terminal.state, "no_reply");
  assert.deepEqual(terminal.progress.events, expected);
  await reader.close();
  reader = await open_database(path);
  assert.deepEqual(await read(), terminal);
  assert.deepEqual((await read("next")).progress.events, []);
  assert.equal((await get("first", randomUUID())).status, 401);
  assert.equal((await get("first", token, randomUUID())).status, 404);
  assert.equal(Object.hasOwn(await (await get("first", token, session, false)).json() as object, "progress"), false);
  db.prepare("UPDATE agent_runs SET error_json=? WHERE id=?").run(JSON.stringify({ kind: "access_denied", model_call_ref: model }), run);
  assert.deepEqual((await read()).progress.events, []);
});
