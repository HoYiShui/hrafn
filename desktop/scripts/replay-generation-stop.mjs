import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from '../../tests/scenarios/core-fixture.ts';

const desktop = fileURLToPath(new URL('../', import.meta.url));
const evidence = resolve(desktop,'target');
const model = 'native-stop-fixture';
const prompt = '请给出一份行情观察';
const draft = '准备发送的下一条';
const event = (type, body) => `event: ${type}\ndata: ${JSON.stringify({type,...body})}\n\n`;

test('native GPUI Metal click stops the real Core and Agent round', {timeout: 120_000}, async t => {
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
  const evidenceEnv = {API_PORT: String(app.port), API_AUTH_TOKEN: app.token, HRAFN_DESKTOP_STATE_DIR: resolve(output, 'state'),
    HRAFN_DESKTOP_SESSIONS: session_ref, HRAFN_DESKTOP_BACKGROUND: '1'};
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
  assert.equal((await page()).messages[0].text, prompt);
  const held = requests[0];
  assert.equal(held.invocation.stream, true);
  held.response.writeHead(200, {'content-type': 'text/event-stream'});
  held.response.write(event('message_start', {message:{type:'message',role:'assistant',id:randomUUID(),model,
    content:[],stop_reason:null,usage:{input_tokens:9,output_tokens:0}}})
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
  const clickedAt = performance.now();
  reopened.command('button,stop-generation');
  await wait_for_for_tests(() => held.closed, 2500);
  assert.equal(held.response.writableFinished, false);
  console.log('provider socket closed after native click', Math.round(held.closedAt - clickedAt), 'ms');
  assert.equal((await page()).messages[0].result.state, 'stopped');
  assert.equal(requests.length, 1);
  held.response.end(event('message_stop', {}));
  reopened.command('wait,450');
  await reopened.shot('04-stopped-draft-retained');
  await reopened.close();
  assert.equal(savedDraft(), draft);

  const stopped = launch('stopped-reopened');
  stopped.command('wait,1200');
  await stopped.shot('05-stopped-reopened');
  stopped.command(`click,${inputPoint}`, 'key,enter');
  await wait_for_for_tests(() => requests.length === 2, 8000);
  assert.equal((await page()).messages[1].text, draft);
  requests[1].response.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({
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
  await stopped.shot('06-next-reply');
  await stopped.close();
  using db = new DatabaseSync(app.db, {readOnly:true});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM order_attempts').get().n,0);
  assert.equal(requests.length,2);
  console.log('2 input rows, 2 provider requests, 0 order attempts, stopped and reply restored from the original Session');
});
