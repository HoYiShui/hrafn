// cargo build --locked --offline --features replay-gpu,progress-replay --example window
// mise exec -- node scripts/replay-memory.mjs [frames-directory]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const root = await mkdtemp(resolve('target/memory-'));
const token = randomUUID(), trade = randomUUID();
let epoch = randomUUID();
const activity = { latest_activity_ms: Date.now(), running: false, awaiting_confirmation: false };
const personal = { session_ref: randomUUID(), name: '个人助手', activity };
const session = { session_ref: trade, name: 'BTC 复盘', activity };
const source = { event_ref: randomUUID(), session_ref: trade, origin: 'http', text: '突破后等收盘确认。', received_at_ms: Date.now(), partial: true };
const counter = { ...source, event_ref: randomUUID(), session_ref: null, origin: 'telegram', text: '上次突破没有等到收盘。', partial: false };
const old = { ...source, event_ref: randomUUID(), text: '已经过期的搜索结果' };
const correction = { ...source, event_ref: randomUUID(), session_ref: null, text: '这次等两次确认。' };
const original = { ...correction, text: `请纠正突破那条记忆。${correction.text}只适用于当天。`, partial: false };
let memories = [], visible = true, conflict = false, hold = false, denied = false;
let release, navigation = 0;
const writes = [], queries = [];
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  function send(data, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ schema_version: 1, ...data }));
  }
  if (req.url === `/v1/personal/memory/source?event_ref=${correction.event_ref}`) {
    assert.equal(req.method, 'GET');
    return denied ? send({}, 403) : send(original);
  }
  if (url.pathname === '/v1/personal/memory') {
    if (denied) return send({}, 403);
    if (req.method === 'GET') {
      const q = url.searchParams.get('q');
      queries.push(q);
      const page = { memories, records: q === '旧' ? [old] : [source, counter], more: false };
      if (hold) {
        hold = false;
        await new Promise(resolve => { release = resolve; });
      }
      return send(page);
    }
    assert.equal(req.method, 'POST');
    let body = '';
    for await (const part of req) body += part;
    const edit = JSON.parse(body);
    writes.push(edit);
    const receipt = { record_ref: randomUUID(), revision: (edit.expected_revision ?? 0) + 1 };
    if (conflict) {
      memories = [{ ...memories[0], ...receipt, text: '这次突破等两次确认。', correction, created_at_ms: Date.now() }];
      conflict = false;
      return send({ error: { code: 'REVISION_CONFLICT' } }, 409);
    }
    memories = edit.action === 'delete' ? [] : [{ ...receipt, kind: edit.kind, text: edit.text,
      sources: [source], counterexamples: [counter], created_at_ms: Date.now() }];
    return send(receipt);
  }
  assert.equal(req.method, 'GET');
  if (req.url === '/v1/sessions?navigation=1') {
    navigation++;
    return send({ personal, sessions: visible ? [session] : [] });
  }
  if (url.pathname === '/v1/personal/messages') return send({ ...personal, binding_epoch: epoch, messages: [], next_before: null });
  if (url.pathname === `/v1/sessions/${trade}/messages`) return send({ ...session, messages: [], next_before: null });
  return send({}, 404);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const frames = resolve(process.argv[2] ?? `${root}/frames`);
const child = spawn('target/debug/examples/window', ['--watch', '--gpu', frames, '--stdin'], {
  stdio: ['pipe', 'pipe', 'inherit'], timeout: 80000,
  env: { ...process.env, API_PORT: String(server.address().port), API_AUTH_TOKEN: token,
    HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_SESSIONS: undefined, HRAFN_DESKTOP_STATE_DIR: root },
});
const exit = once(child, 'exit');
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function run(...commands) {
  child.stdin.write([...commands, 'inspect-chart', ''].join('\n'));
  for (;;) {
    const { value, done } = await lines.next();
    assert(!done, `window closed during ${commands.join(' ')}`);
    if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
  }
}
async function until(test) {
  for (let i = 0; i < 90; i++) {
    if (test(await run())) return;
    await delay(130);
  }
  assert.fail(String(test));
}
const click = id => `button,memory-${id}`;
const cite = `cite-false-${source.event_ref}`;
try {
  await until(s => s.personal != null && s.ready);
  if ((await run()).active_scope !== 'general') await run('button,personal-session');
  await until(s => s.active_scope === 'general' && s.ready);
  await run('shot,01-entry', 'button,personal-memory', 'wait,350');
  hold = true;
  await run('commit,旧', 'key,enter');
  await until(() => release && queries.includes('旧'));
  await run('key,cmd-a', 'commit,突破', 'key,enter');
  await until(() => queries.includes('突破'));
  release(); release = undefined;
  await run('wait,400', `no-button,memory-cite-false-${old.event_ref}`, 'shot,02-search', click(cite), 'commit,突破后等确认。',
    click(`cite-true-${counter.event_ref}`), click('kind-2'), 'shot,03-create', click('save'), 'wait,450');
  const refs = { source_refs: [source.event_ref], counterexample_refs: [counter.event_ref] };
  assert.deepEqual(writes, [{ action: 'create', kind: 'inference', text: '突破后等确认。', ...refs }]);
  const first = memories[0].record_ref;
  await run('shot,04-sources', 'resize,740,635', 'wait,250', click(`edit-${first}`), 'key,cmd-a', 'commit,等待收盘确认。',
    click('kind-1'), 'shot,04b-narrow', click('save'), 'wait,450');
  assert.deepEqual(writes[1], { action: 'replace', record_ref: first, expected_revision: 1, kind: 'judgment', text: '等待收盘确认。', ...refs });
  const second = memories[0].record_ref;
  await run('shot,05-replaced', click(`delete-${second}`));
  assert.equal(writes.length, 2);
  conflict = true;
  await run(click('confirm'), 'wait,450', `no-button,memory-edit-${second}`, 'shot,06-conflict');
  assert.deepEqual(writes[2], { action: 'delete', record_ref: second, expected_revision: 2 });
  const latest = memories[0].record_ref;
  await run(click(`source-${latest}-correction-${correction.event_ref}`));
  await until(s => s.memory?.source?.text === original.text);
  await run('shot,06-correction', click('source-back'));
  await until(s => !s.memory?.source && s.memory?.page?.memories[0]?.[0] === latest);
  await run('shot,06-return');
  await run(click(`delete-${latest}`), click('confirm'), 'wait,450', `no-button,memory-edit-${latest}`, 'shot,07-deleted');
  assert.deepEqual(writes[3], { action: 'delete', record_ref: latest, expected_revision: 3 });
  await run(click('records'), click(cite));
  denied = true;
  await run(click('search'), 'wait,450', 'no-button,memory-save', `no-button,memory-${cite}`, 'shot,08-denied');
  denied = false;
  await run(click('search'), 'wait,450', click('new'), 'commit,绑定变更前的草稿');
  const beforeRotation = navigation;
  epoch = randomUUID();
  await until(() => navigation > beforeRotation);
  await run('wait,450', 'no-button,memory-save', 'no-button,memory-search', 'shot,08b-binding');
  hold = true;
  await run('button,personal-memory');
  await until(() => release);
  const prior = navigation;
  visible = false;
  await until(() => navigation > prior);
  await run('wait,300', 'no-button,memory-search');
  release();
  await run('wait,450', `no-button,memory-${cite}`, 'no-button,memory-search', 'shot,09-revoked');
  assert.equal(writes.length, 4);
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  console.log('Metal memory replay passed: search, stale response, citations, create, replace, 409, delete, 403, source revocation');
} finally {
  release?.();
  child.kill();
  server.close();
  server.closeAllConnections();
  await rm(root, { recursive: true, force: true });
}
