// Run in desktop/ after building window with replay-gpu,progress-replay.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const root = await mkdtemp(resolve('target/telegram-'));
const session = randomUUID();
const token = randomUUID();
const path = `/v1/sessions/${session}`;
function message(seq, telegram) {
  const event_ref = randomUUID();
  return { session_ref: session, seq, event_ref, text: '这里怎么看？',
    origin: telegram ? 'telegram' : undefined, request_id: telegram ? `tg-${event_ref}` : randomUUID(),
    result: { state: 'reply', text: '看前低。', ...(telegram && { delivery: { status: 'sent' } }) } };
}
const first = message(1, true);
const second = message(2, true);
const http = message(3, false);
const memory = { record_ref: randomUUID(), revision: 1, state: 'saved', content: '原先的依据',
  sources: [{ event_ref: first.event_ref, seq: 1 }] };
let topic = first;
let offline = false;
let changedDuringRead = false;
const grants = [randomUUID(), randomUUID()];
let olderReads = 0;
let topicRequests = 0;
const sent = [];
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (data, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ schema_version: 1, ...data }));
  };
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  if (url.pathname.includes('/tg-')) topicRequests++;
  if (req.method !== 'GET') {
    assert.equal(req.method, 'POST');
    assert.equal(url.pathname, '/v1/messages');
    assert.equal(url.searchParams.get('scope'), `session:${session}`);
    let body = '';
    for await (const bytes of req) body += bytes;
    const row = { ...message(4, false), ...JSON.parse(body), request_id: req.headers['idempotency-key'] };
    assert(!row.request_id.startsWith('tg-'));
    sent.push(row);
    return send({ kind: 'accepted', scope_ref: `session:${session}`, seq: row.seq, event_ref: row.event_ref }, 201);
  }
  if (url.pathname === '/v1/sessions') return send({ sessions: [{ session_ref: session, name: 'BTC' }] });
  if (url.pathname === `${path}/messages`) {
    const older = url.searchParams.has('before');
    if (older) olderReads++;
    if (offline && older) return send({}, 503);
    const evidence = topic === first ? { memories: [memory] } : undefined;
    const messages = older ? [topic] : [{ ...http, evidence }, ...sent];
    const binding_epoch = topic ? grants[Number((topic === second) !== (older && changedDuringRead))] : undefined;
    return send({ session_ref: session, name: 'BTC', binding_epoch, messages: messages.filter(Boolean),
      next_before: !older && topic ? 3 : null });
  }
  if (url.pathname === path) return send({ kind: 'session_history_page', session_ref: session,
    next_cursor: null, watches: [], follow_up: [], episodes: [] });
  if (url.pathname.startsWith('/v1/results/')) {
    const row = [http, ...sent].find(m => url.pathname.endsWith(m.request_id));
    if (row) return send({ kind: 'result', event_ref: row.event_ref, ...row.result });
  }
  send({}, 404);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const child = spawn('target/debug/examples/window', ['--watch', '--gpu', resolve(root, 'frames'), '--stdin'], {
  stdio: ['pipe', 'pipe', 'inherit'], timeout: 100_000,
  env: { ...process.env, API_AUTH_TOKEN: token, API_PORT: String(server.address().port),
    HRAFN_DESKTOP_SESSIONS: session, HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: root },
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
  const deadline = Date.now() + 15_000;
  let state;
  do {
    state = await inspect();
    if (predicate(state)) return state;
    await delay(180);
  } while (Date.now() < deadline);
  assert.fail(`${label} ${JSON.stringify(state)}`);
}
try {
  await until(s => s.ready && s.messages === 1, 'HTTP history');
  await inspect('button,older-messages');
  await until(s => s.messages === 2 && s.telegram[0] === first.event_ref, 'older topic');
  const id = first.event_ref;
  const quoted = await inspect(`button,question-${id}`, `button,question-actions-quote-${id}`,
    `button,reply-${id}`, `no-button,reply-actions-regenerate-${id}`, `button,reply-actions-quote-${id}`);
  assert.equal(quoted.draft, '');
  assert.deepEqual(quoted.reference.draft_reply_to, { event_ref: id, part: 'reply' });
  assert.equal(sent.length, 0);
  await inspect('commit,继续核对。', 'key,enter');
  await until(s => sent.length === 1 && s.messages === 3, 'manual desktop send');
  assert.equal(sent[0].text, '继续核对。');
  assert.deepEqual(sent[0].reply_to, quoted.reference.draft_reply_to);
  offline = true;
  await until(s => s.history_error && s.messages === 2 && !s.telegram.length, 'older page disconnected');
  offline = false;
  await inspect('button,retry-history');
  await until(s => s.messages === 3 && s.telegram[0] === id, 'reconnect');
  changedDuringRead = true;
  await until(s => s.history_error && s.messages === 2 && !s.telegram.length, 'different grants within one read');
  changedDuringRead = false;
  topic = second;
  await inspect('button,retry-history');
  await until(s => s.messages === 3 && s.telegram.length === 1 && s.telegram[0] === second.event_ref, 'identity changed');
  const state = await inspect(`button,dialogue-evidence-${http.event_ref}`);
  assert.deepEqual(state.expanded_evidence[0].memories, []);
  topic = null;
  await until(s => s.ready && !s.history_error && !s.telegram.length && s.messages === 2, 'binding removed');
  topic = second;
  await until(s => !s.history_error && s.has_older, 'rebinding restores pagination');
  await inspect('button,older-messages');
  await until(s => s.messages === 3 && s.telegram[0] === second.event_ref, 'rebound history');
  assert.deepEqual([sent.length, topicRequests], [1, 0]);
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  console.log(JSON.stringify({ olderReads, topicRequests, desktopPosts: sent.length }));
} finally {
  child.kill();
  server.close();
  server.closeAllConnections();
  await rm(root, { recursive: true, force: true });
}
