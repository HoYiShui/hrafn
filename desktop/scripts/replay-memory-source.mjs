// cargo build --locked --example window --features replay-gpu,progress-replay
// node scripts/replay-memory-source.mjs [--stdin < recall.json]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { json } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';

const root = await mkdtemp(resolve('target/memory-source-'));
console.log(root);
const token = randomUUID();
const epoch = randomUUID();
const endpoint = '/v1/personal/memory/source?event_ref=';
const ids = [randomUUID(), randomUUID()];
const { answer, sources } = process.argv.includes('--stdin') ? await json(process.stdin) : {
  answer: `核对两次记录。\n\n|记录|原话|\n|---|---|\n|第一次|[提前开仓](${endpoint}${ids[0]})|\n|第二次|[按计划开仓](${endpoint}${ids[1]})|`, sources: ids,
};
assert.equal(sources.length, 2);
const session = name => ({ session_ref: randomUUID(), name,
  activity: { latest_activity_ms: Date.now(), running: false, awaiting_confirmation: false } });
const personal = session('个人助手');
const sessions = [session('第一条记录'), session('第二条记录')];
const records = sources.map((event_ref, i) => ({ event_ref, session_ref: sessions[i].session_ref,
  text: `隔离回放原话 ${i + 1}`, origin: i ? 'telegram' : 'http', received_at_ms: Date.now(), partial: false }));
const row = (session_ref, text, reply, seq = 1, event_ref = randomUUID(), origin = 'http') => ({
  session_ref, text, seq, event_ref, origin, result: { state: 'reply', text: reply },
  request_id: origin === 'telegram' ? `tg-${event_ref}` : randomUUID(),
});
const question = row(personal.session_ref, '回看两次记录', answer);
const originals = records.map(r => row(r.session_ref, r.text, '收到', 1, r.event_ref, r.origin));
const later = row(sessions[0].session_ref, '后续问题', '收到', 2);
const reads = [];
let mode = 'ok';
let hold;
const server = createServer(async (req, res) => {
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  assert.equal(req.method, 'GET');
  const url = new URL(req.url, 'http://localhost');
  function send(data, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ schema_version: 1, ...data }));
  }
  if (req.url === '/v1/sessions?navigation=1') return send({ personal, sessions });
  if (url.pathname === '/v1/personal/messages') return send({ ...personal, messages: [question], binding_epoch: epoch });
  if (req.url.startsWith(endpoint)) {
    const i = sources.indexOf(req.url.slice(endpoint.length));
    assert(i >= 0);
    reads.push(i);
    if (hold) await hold.promise;
    if (mode === 'denied') return send({}, 403);
    if (mode === 'wrong') return send({ ...records[i], text: '错误的原话' });
    if (mode === 'partial') return send({ ...records[i], partial: true });
    if (mode === 'origin') return send({ ...records[i], origin: 'telegram' });
    if (mode === 'event') return send(records[1 - i]);
    return send(records[i]);
  }
  for (const [i, s] of sessions.entries()) {
    if (url.pathname !== `/v1/sessions/${s.session_ref}/messages`) continue;
    if (!i && !url.searchParams.has('before')) return send({ ...s, messages: [later], next_before: 2 });
    return send({ ...s, messages: [originals[i]] });
  }
  if (url.pathname.startsWith('/v1/results/')) {
    const m = [question, ...originals, later].find(m => url.pathname.endsWith(m.request_id));
    if (m) return send({ kind: 'result', event_ref: m.event_ref, ...m.result });
  }
  send({}, 404);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const child = spawn('target/debug/examples/window', ['--watch', '--gpu', resolve(root, 'frames'), '--stdin'], {
  stdio: ['pipe', 'pipe', 'inherit'], timeout: 80000,
  env: { ...process.env, API_AUTH_TOKEN: token, API_PORT: String(server.address().port),
    HRAFN_DESKTOP_SESSIONS: undefined, HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: root },
});
const exit = once(child, 'exit');
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function inspect(...commands) {
  child.stdin.write([...commands, 'inspect-chart', ''].join('\n'));
  for (;;) {
    const { done, value } = await lines.next();
    assert(!done, 'window closed');
    if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
  }
}
async function until(predicate, label) {
  const deadline = Date.now() + 10000;
  do {
    const state = await inspect();
    if (predicate(state)) return;
    await delay(120);
  } while (Date.now() < deadline);
  assert.fail(`${label}, source reads ${reads}`);
}
const general = s => s.active_scope === 'general' && s.ready && s.messages === 1;
try {
  await until(s => !s.initial_discovery && s.personal != null, 'navigation');
  await inspect('button,personal-session');
  await until(general, 'Personal');
  await inspect('wait,400', 'shot,table');
  const clicks = process.argv.includes('--stdin') ? ['click,380,276', 'click,380,303'] : ['click,753,348', 'click,753,378'];
  for (const i of [0, 1]) {
    await inspect(clicks[i]);
    await until(s => s.active_scope === `session:${sessions[i].session_ref}` && s.dialogue_target === sources[i], `source ${i}`);
    await inspect('wait,350', `shot,source-${i}`);
    if (!i) await inspect('button,source-back');
    else mode = 'denied';
    await until(general, 'return');
    await inspect('wait,300', `shot,return-${i}`);
  }
  // Revocation adds a notice above the table until the next session switch.
  const retryFirst = process.argv.includes('--stdin') ? 'click,380,298' : 'click,753,370';
  for (mode of ['denied', 'wrong', 'partial', 'origin', 'event']) {
    const count = reads.length;
    const state = await inspect(retryFirst, 'wait,400', 'no-button,source-back');
    assert(general(state) && !state.dialogue_target && reads.length > count, mode);
    assert.equal(reads.at(-1), 0, mode);
  }
  mode = 'ok';
  await inspect('right,90,133', 'wait,180', 'click,135,216', 'wait,250', 'shot,archived');
  const beforeArchiveLookup = reads.length;
  const archived = await inspect(retryFirst, 'wait,400', 'no-button,source-back');
  assert(general(archived) && !archived.dialogue_target);
  assert(reads.length > beforeArchiveLookup && reads.at(-1) === 0);
  await inspect('button,session-archive-list', 'wait,180', 'shot,archive-list', 'right,90,75', 'wait,180', 'click,135,158', 'wait,300', 'shot,restored');
  hold = Promise.withResolvers();
  const count = reads.length;
  await inspect(retryFirst);
  await until(() => reads.length > count && reads.at(-1) === 0, 'in-flight lookup');
  await inspect('click,90,159', 'wait,250', 'nav,active,第二条记录', 'button,personal-session');
  await until(general, 'back before response');
  hold.resolve();
  hold = undefined;
  assert(general(await inspect('wait,500', 'no-button,source-back')));
  await inspect(clicks[0]);
  await until(s => s.dialogue_target === sources[0], 'fresh lookup after restore');
  await inspect('button,source-back');
  await until(general, 'back after restore');
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  console.log({ clicks, reads });
} finally {
  child.kill();
  server.close();
  server.closeAllConnections();
}
