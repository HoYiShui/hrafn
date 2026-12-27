import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { api_principal, post_user_message } from '../src/adapters/http/protocol.ts';
import { parse_session_reply } from '../src/contracts/conversation.ts';
import { study_operations } from '../src/research/tasks.ts';
import { database_operations } from '../src/store/db-operations.ts';
import { run_transaction } from '../src/store/db-connection.ts';
import { session_operations } from '../src/tool_runtime/session.ts';
import { create_core_fixture_for_tests } from '../tests/scenarios/core-fixture.ts';

// Exercise the real ownership chain with a synthetic model reply and offline candles.
function create_study_for_tests(db) {
  db.exec(readFileSync(new URL('../src/store/schema.sql', import.meta.url), 'utf8'));
  const evidence = JSON.parse(execFileSync('python', ['-B', '-c',
    'import json, test_study_evidence as e; print(json.dumps(e.fixture(interval="4h")))'],
  { cwd: import.meta.dirname, encoding: 'utf8', env: { PATH: process.env.PATH } }));
  const ops = { ...database_operations, ...session_operations, ...study_operations };
  function execute(name, args) {
    const op = ops[name];
    return run_transaction(db, op.mode, 1, undefined, () => op.run(db, args));
  }
  const receipt = execute('record_session_command', { operation: { kind: 'create', args: { name: 'MCP 合成研究' } },
    origin: { channel: 'http' }, request_id: randomUUID(), now: Date.now(), simulate: false });
  const { session_ref } = JSON.parse(receipt.json).result;
  const scope_ref = db.prepare('SELECT id FROM conversation_scopes WHERE session_id=?').get(session_ref).id;
  const { annotation_index, instrument, interval, as_of_ms, ...rectangle } = evidence.selection;
  const { text } = post_user_message.parse({ text: '研究合成走势', discussion: { venue: 'hyperliquid', network: 'MAINNET',
    instrument_type: 'perpetual', instrument, interval, as_of_ms, annotations: [rectangle] } });
  const { event_ref: task_ref } = execute('record_inbound_event', { received_at: Date.now(),
    authorization: { scope_ref, source: 'http', principal: api_principal },
    event: { kind: 'user_message', source_event_id: randomUUID(), payload_json: JSON.stringify({ text }) } });
  const claim = execute('claim_scope_work', { scope_ref, lease_owner: randomUUID(), lease_ms: 60000 });
  const { scope, run_ref, claim_generation } = claim;
  const work = { scope, run_ref, claim_generation };
  const core = { core_instance: randomUUID(), api_enabled: true, telegram: null };
  const access = execute('get_session_access', { ...core, work });
  const { model_call_ref } = execute('prepare_run_step', { claim, model: { provider: 'anthropic', model: 'synthetic', access } });
  const input = { annotation_index, instruments: [instrument], lookback_days: 21, include_volume: false };
  const response_json = JSON.stringify({ model: 'synthetic', role: 'assistant', type: 'message', id: randomUUID(),
    usage: { input_tokens: 5, output_tokens: 8 }, stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'study', name: 'start_market_study', input }] });
  const batch = execute('record_model_reply', { claim, model_call_ref,
    reply: { response_json, tools: parse_session_reply(response_json).tools } });
  const call = batch.tools[0];
  const request = { kind: 'session_tool', tool_name: call.tool_name, args: JSON.parse(call.args_json),
    host: { ...work, core_instance: core.core_instance, input_ref: task_ref, tool_call_ref: call.tool_call_ref, model_call_ref } };
  execute('register_session_tool', { ...core, request });
  assert.equal(execute('commit_session_tool', { ...core, request }).outcome.kind, 'accepted');
  assert.equal(execute('record_step_completion', { claim, model_call_ref }), 'completed');
  assert.equal(execute('next_market_study').study.task_ref, task_ref);
  const { completed_pages, total_pages, summary } = evidence.study;
  assert.ok(execute('advance_market_study', { task_ref, revision: 1, status: 'completed', completed_pages, total_pages,
    summary, artifact_json: JSON.stringify({ ...evidence.artifact, task_ref, revision: 1 }) }));
  return session_ref;
}

test('official MCP client → stdio → isolated HTTP Core', { timeout: 60000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const db = new DatabaseSync(f.db, { timeout: 1000 });
  try {
    const session = create_study_for_tests(db);
    await f.start();
    const client = spawn('python', ['-B', 'study_mcp_client.py'], { cwd: import.meta.dirname,
      env: { PATH: process.env.PATH, HOME: dirname(f.db), API_PORT: String(f.port), API_AUTH_TOKEN: f.token },
      stdio: ['pipe', 'pipe', 'inherit'] });
    const closed = once(client, 'close');
    t.signal.addEventListener('abort', () => client.kill());
    try {
      for await (const line of createInterface({ input: client.stdout })) {
        assert.ok(!line.includes(f.token));
        if (line === 'archive') {
          assert.equal(db.prepare("UPDATE trading_sessions SET status='archived',archived_at=? WHERE id=?")
            .run(Date.now(), session).changes, 1);
          client.stdin.end('archived\n');
        } else console.log(line);
      }
      assert.equal((await closed)[0], 0);
      assert.equal(db.prepare('SELECT count(*) n FROM order_attempts').get().n, 0);
    } finally { client.kill(); }
  } finally { db.close(); }
});
