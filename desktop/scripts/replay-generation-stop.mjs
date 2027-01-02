import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

// Run with mise exec -- node --import tsx desktop/scripts/replay-generation-stop.mjs.
// Defaults to this checkout. To exercise a previous Core with stop support, set
// HRAFN_RECOVERY_BACKEND to its root and HRAFN_LEGACY_STOP=1.
const desktop = fileURLToPath(new URL('../', import.meta.url));
const backend = process.env.HRAFN_RECOVERY_BACKEND;
const fixture = pathToFileURL(resolve(backend ?? resolve(desktop, '..'), 'tests/scenarios/core-fixture.ts'));
const { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } = await import(fixture.href);
const evidence = resolve(desktop,'target');
const model = 'native-stop-fixture';
const prompt = '请给出一份行情观察';
const draft = '准备发送的下一条';
const event = (type, body) => `event: ${type}\ndata: ${JSON.stringify({type,...body})}\n\n`;

for (const recoveryKind of process.env.HRAFN_LEGACY_STOP === '1' ? [undefined] : ['withdraw_text', 'finish_text']) {
  test(`native GPUI Metal stop and ${recoveryKind ?? 'legacy protocol'}`, {timeout: 120_000},
    t => replay_stop(t, recoveryKind));
}

async function replay_stop(t, recoveryKind) {
  const output = mkdtempSync(resolve(evidence, 'native-'));
  console.log('artifact', output);
  const app = await create_core_fixture_for_tests(t);
  const requests = [];
  const provider = createServer(async (request, response) => {
    assert.equal(request.url, '/v1/messages');
    let body = '';
    for await (const part of request) body += part;
    const invocation = JSON.parse(body);
    const record = { invocation, response, closed: false };
    response.once('close', () => { record.closed = true; record.closedAt = performance.now(); });
    requests.push(record);
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const tools = {TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID()};
  const entry = 'src/bootstrap/role-process.ts';
  await app.start({...tools, HRAFN_SESSION_MESSAGES_STREAM: 'true'}, entry);
  const agent = run_entry_for_tests(entry, ['--roles=agent'], {...tools, HRAFN_DB_PATH: app.db,
    TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model, TEST_MODEL_URL: `http://127.0.0.1:${provider.address().port}`, TEST_MODEL_TIMEOUT: '45000'});
  t.after(async () => { agent.child.kill('SIGTERM'); await agent.finished; });
  const made = await app.api('/v1/sessions', {method: 'POST', id: randomUUID(), body: {name: '生成控制验收'}});
  assert.equal(made.status, 200);
  const {session_ref} = await made.json();
  const page = async () => (await app.api(`/v1/sessions/${session_ref}/messages?limit=50`)).json();
  let otherSession;
  if (recoveryKind) {
    const response = await app.api('/v1/sessions', {method: 'POST', id: randomUUID(), body: {name: '其他隔离会话'}});
    assert.equal(response.status, 200);
    otherSession = (await response.json()).session_ref;
  }
  const evidenceEnv = {API_PORT: String(app.port), API_AUTH_TOKEN: app.token, HRAFN_DESKTOP_STATE_DIR: resolve(output, 'state'),
    HRAFN_DESKTOP_SESSIONS: [session_ref, otherSession].filter(Boolean).join(','), HRAFN_DESKTOP_BACKGROUND: '1'};
  const launch = name => {
    const dest = resolve(output, name);
    const cli = spawn(resolve(desktop, 'target/debug/examples/window'), ['--watch','--gpu',dest,'--stdin'], {
      cwd: desktop, env: {...process.env,...evidenceEnv}, stdio:['pipe','inherit','inherit'],
    });
    const exited = once(cli, 'exit');
    cli.stdin.on('error', () => {});
    t.after(() => { if (cli.exitCode === null && cli.signalCode === null) cli.kill('SIGTERM'); });
    const command = (...lines) => cli.stdin.write(lines.join('\n')+'\n');
    const shot = async name => {
      command(`shot,${name}`);
      await wait_for_for_tests(() => {
        assert.equal(cli.exitCode, null, `Metal replay exited while saving ${name}`);
        assert.equal(cli.signalCode, null, `Metal replay killed while saving ${name}`);
        return existsSync(resolve(dest, `${name}.png`));
      }, 7500).catch(error => {
        throw new Error(`Expected Metal frame ${resolve(dest, `${name}.png`)}; directory exists: ${existsSync(dest)}`, {cause: error});
      });
    };
    const close = async () => {
      cli.stdin.end();
      assert.deepEqual(await exited,[0,null]);
    };
    return {pid: cli.pid, command, shot, close};
  };
  const initial = launch('initial');
  console.log('native Hrafn pid', initial.pid);
  const inputPoint = process.env.HRAFN_COMPOSER_CLICK ?? '322,703';
  initial.command('wait,1200');
  await initial.shot('00-open');
  initial.command(`click,${inputPoint}`,`commit,${prompt}`,'key,enter','wait,300');
  await initial.shot('00-after-send');
  await wait_for_for_tests(() => requests.length === 1, 8000).catch(async error => {
    const states = (await page()).messages.map(({result}) => result.state);
    throw new Error(`Provider request missing, input states: ${states.join(', ')}`, {cause: error});
  });
  const original = (await page()).messages[0];
  assert.equal(original.text, prompt);
  let retained;
  if (recoveryKind === 'finish_text') {
    save_evidence(requests[0].response);
    await wait_for_for_tests(() => requests.length === 2, 8000);
    using db = new DatabaseSync(app.db, {readOnly:true});
    retained = db.prepare(`SELECT id FROM context_records WHERE kind='evidence'
      AND content_json->>'$.input_ref'=?`).get(original.event_ref)?.id;
    assert.ok(retained, 'provider has saved evidence before stopping');
  }
  const held = requests.at(-1);
  const stoppedRequestCount = requests.length;
  assert.equal(held.invocation.stream, true);
  held.response.writeHead(200, {'content-type': 'text/event-stream'});
  held.response.write(start_stream()
    + event('content_block_start',{index:0,content_block:{type:'text',text:''}})
    + event('content_block_delta',{index:0,delta:{type:'text_delta',text:'正在分析行情。这段预览将被停止。'}}));
  initial.command('wait,550');
  await initial.shot('01-generating');
  await initial.close();
  const reopened = launch('reopened');
  console.log('reopened Hrafn pid', reopened.pid);
  reopened.command('wait,1250');
  await reopened.shot('02-reopened-generating');
  reopened.command(`click,${inputPoint}`, `commit,${draft}`);
  const saved = resolve(evidenceEnv.HRAFN_DESKTOP_STATE_DIR, `127.0.0.1-${app.port}`, `${session_ref}.json`);
  const savedDraft = () => JSON.parse(readFileSync(saved, 'utf8')).draft.text;
  await wait_for_for_tests(() => existsSync(saved) && savedDraft() === draft);
  await reopened.shot('03-draft-and-stop');
  if (recoveryKind === 'finish_text') {
    reopened.command('button,composer-expand', 'wait,250', 'key,escape', 'wait,250');
    await reopened.shot('03-collapsed-still-generating');
    assert.equal(held.closed, false);
    assert.equal(savedDraft(), draft);
  }
  const stoppedAt = performance.now();
  reopened.command(recoveryKind === 'finish_text' ? 'key,escape' : 'button,stop-generation');
  await wait_for_for_tests(() => held.closed, 2500);
  assert.equal(held.response.writableFinished, false);
  console.log('provider socket closed after stop action', Math.round(held.closedAt - stoppedAt), 'ms');
  const result = async () => (await app.api(`/v1/results/${original.request_id}?scope=session:${session_ref}&progress=1`)).json();
  const recovery = recoveryKind ? {kind: recoveryKind, input_ref: original.event_ref} : undefined;
  for (const snapshot of [(await page()).messages[0].result, await result()]) {
    assert.equal(snapshot.state, 'stopped');
    assert.deepEqual(snapshot.text_recovery, recovery);
  }
  assert.equal(requests.length, stoppedRequestCount);
  held.response.end(event('message_stop', {}));
  reopened.command('wait,450');
  await reopened.shot('04-stopped-draft-retained');
  await reopened.close();
  assert.equal(savedDraft(), draft);

  const stopped = launch('stopped-reopened');
  stopped.command('wait,1200');
  await stopped.shot('05-stopped-reopened');
  const actionButton = `text-recovery-${original.event_ref}`;
  const confirmButton = `confirm-${actionButton}`;
  if (recovery) {
    stopped.command(`button,${actionButton}`);
    await stopped.shot('06-confirmation');
    assert.deepEqual((await result()).text_recovery, recovery, 'opening confirmation is read-only');
    stopped.command(`button,cancel-${actionButton}`, `no-button,${confirmButton}`, `button,${actionButton}`);
    stopped.command('key,cmd-k', 'commit,其他隔离会话', 'key,enter', 'nav,active,其他隔离会话',
      `no-button,${confirmButton}`, `no-button,${actionButton}`);
    stopped.command('key,cmd-k', 'commit,生成控制验收', 'key,enter', 'nav,active,生成控制验收',
      `no-button,${confirmButton}`);
    await stopped.shot('07-session-return');
    assert.deepEqual((await result()).text_recovery, recovery, 'switching sessions clears confirmation');
    stopped.command(`button,${actionButton}`, `button,${confirmButton}`);
    for (let age = 0; (await result()).text_recovery; age++) {
      assert.ok(age < 65, 'original result has resolved after native confirmation');
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    for (const snapshot of [(await page()).messages[0].result, await result()]) {
      assert.equal(snapshot.state, 'stopped');
      assert.equal(snapshot.notice, undefined);
      assert.equal(snapshot.text_recovery, undefined);
    }
    stopped.command('wait,500', `no-button,${actionButton}`, `no-button,${confirmButton}`);
    await stopped.shot('08-resolved');
    assert.deepEqual((await (await app.api(`/v1/sessions/${otherSession}/messages?limit=50`)).json()).messages, []);
    assert.equal(requests.length, stoppedRequestCount, 'resolution must not call the model');
  } else {
    stopped.command(`no-button,${actionButton}`);
  }
  assert.equal(savedDraft(), draft);
  stopped.command(`click,${inputPoint}`, 'key,enter');
  await wait_for_for_tests(() => requests.length === stoppedRequestCount + 1, 8000);
  assert.equal((await page()).messages[1].text, draft);
  requests.at(-1).response.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({
    id:randomUUID(),type:'message',role:'assistant',model,stop_reason:'end_turn',
    content:[{type:'text',text:'下一条已经正常完成。'}],usage:{input_tokens:10,output_tokens:4},
  }));
  for (let age = 0;; age++) {
    const messages = (await page()).messages;
    if (messages[1]?.result.state === 'reply') {
      assert.equal(messages[0].result.state, 'stopped');
      assert.equal(messages[1].result.text, '下一条已经正常完成。');
      break;
    }
    assert.ok(age < 50);
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  stopped.command('wait,400');
  await stopped.shot('09-next-reply');
  await stopped.close();
  using db = new DatabaseSync(app.db, {readOnly:true});
  for (const table of ['order_attempts', 'proposal_decisions']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  }
  if (recovery) {
    const resolution = db.prepare("SELECT processing_json->'$.resolution' AS value FROM inbox_events WHERE id=?")
      .get(original.event_ref);
    const recorded = JSON.parse(resolution.value);
    assert.equal(recorded.kind, retained ? 'finished_text' : 'withdrawn_text');
    const recoveryRef = retained ? recorded.finished_by_input_ref : recorded.withdrawn_by_input_ref;
    const command = db.prepare('SELECT payload_json FROM inbox_events WHERE id=?').get(recoveryRef);
    assert.ok(command, 'the original message has a durable recovery event');
    if (retained) {
      assert.deepEqual(recorded.retained_refs, [retained]);
      assert.ok(db.prepare('SELECT id FROM context_records WHERE id=?').get(retained));
    }
  }
  assert.equal(requests.length, stoppedRequestCount + 1);
  console.log('stopped result and next reply verified, zero proposal decisions and order attempts');
}

function start_stream() {
  return event('message_start', {message:{type:'message',role:'assistant',id:randomUUID(),model,
    content:[],stop_reason:null,usage:{input_tokens:9,output_tokens:0}}});
}

function save_evidence(response) {
  const unknown = {kind: 'unknown', reason: '未提供'};
  const input = {kind: 'evidence', content: {
    claim: '这是隔离环境的行情观察', sources: [{kind: 'current_input'}], event_time: unknown,
    published_time: unknown, acquired_time: unknown, market: {kind: 'not_applicable', reason: '无报价'},
    verification: {kind: 'unverified', limitations: '合成样例'}, assessments: [], dependents: [],
  }};
  response.writeHead(200, {'content-type': 'text/event-stream'}).end(start_stream()
    + event('content_block_start', {index: 0, content_block: {
      type: 'tool_use', id: randomUUID(), name: 'record_evidence', input: {},
    }})
    + event('content_block_delta', {index: 0, delta: {type: 'input_json_delta', partial_json: JSON.stringify(input)}})
    + event('content_block_stop', {index: 0})
    + event('message_delta', {delta: {stop_reason: 'tool_use', stop_sequence: null}, usage: {output_tokens: 10}})
    + event('message_stop', {}));
}
