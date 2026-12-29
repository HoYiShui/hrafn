// Run from desktop/ with the window example built with replay-gpu,progress-replay.
// The paired Core scenario also uses this replay with the real history endpoints.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const [output, scope, part, original, reference, shared, privateEvent] = process.argv.slice(2);
assert(output, 'provide a new screenshot directory');
await mkdir(dirname(resolve(output)), { recursive: true });
const root = await mkdtemp(resolve('target/dialogue-references-'));
const pendingNotice = '正在查找引用的原文…';
const control = event => `dialogue-reference-${event}`;
const target = (part, event) => `reference-target-${part}-${event}`;
let fixture;
let child;
let exit;
let lines;

function launch(folder, env) {
  child = spawn('target/debug/examples/window', ['--watch', '--gpu', folder, '--stdin'], {
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 90_000,
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ...env,
      HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: root },
  });
  exit = once(child, 'exit');
  lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
}

async function inspect(...commands) {
  child.stdin.write([...commands, 'inspect-chart', ''].join('\n'));
  for (;;) {
    const { done, value } = await lines.next();
    assert(!done, 'native replay window closed');
    if (value.startsWith('CHART ')) {
      const state = JSON.parse(value.slice(6));
      return { ...state, ...state.reference };
    }
  }
}

async function until(predicate, label) {
  const deadline = Date.now() + 12_000;
  do {
    const state = await inspect();
    if (predicate(state)) return state;
    await delay(120);
  } while (Date.now() < deadline);
  assert.fail(label);
}

async function clickLink(event) {
  await until(s => s.reference_controls.includes(control(event)), `paint link ${event}`);
  return inspect(`button,${control(event)}`);
}

async function reached(part, event, screenshot) {
  const marker = target(part, event);
  await until(s => s.reference_targets.includes(marker), `paint ${marker}`);
  const state = await inspect(`shot,${screenshot}`);
  assert.deepEqual(state.reference_targets, [marker]);
  assert.equal(state.reference_notice, null);
  console.log(JSON.stringify({ screenshot, scope: state.active_scope, marker, rows: state.messages,
    scroll: [state.chat_top, state.chat_offset] }));
  return state;
}

try {
  if (scope) {
    const env = { API_AUTH_TOKEN: process.env.API_AUTH_TOKEN, API_PORT: process.env.API_PORT,
      HRAFN_DESKTOP_SESSIONS: scope === 'general' ? undefined : scope.slice('session:'.length) };
    launch(output, env);
    if (scope === 'general') {
      const state = await until(s => s.personal != null && !s.initial_discovery, 'Personal discovery');
      if (state.active_scope !== scope) await inspect('button,personal-session');
    }
    await until(s => s.active_scope === scope && s.ready, scope);
    if (shared) {
      const state = await until(s => s.forum_audience.includes(`forum-audience-${shared}`), 'shared question marker');
      assert(!state.forum_audience.includes(`forum-audience-${privateEvent}`));
      assert.deepEqual(state.forum_audience, [`forum-audience-${shared}`]);
      await inspect('shot,explicit-audience');
    }
    await clickLink(reference);
    assert.equal((await reached(part, original, `linked-${part}`)).active_scope, scope);
    if (process.env.HRAFN_REFERENCE_CAPTURE_WINDOW === '1') {
      const app = spawn('target/debug/hrafn-desktop', [], { stdio: 'ignore', env: { ...env,
        PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HRAFN_DESKTOP_BACKGROUND: '1',
        HRAFN_DESKTOP_STATE_DIR: root } });
      const appExit = once(app, 'exit');
      try {
        await delay(1800);
        const report = await promisify(execFile)('alma', ['cu', 'get_app_state', String(app.pid)], { timeout: 8000 })
          .then(({ stdout }) => stdout, ({ stderr, code }) => stderr || `Window probe failed with ${code}\n`);
        await writeFile(resolve(output, 'production-window-probe.txt'), `Hrafn executable PID ${app.pid}\n${report}`);
      } finally {
        app.kill();
        await appExit;
      }
    }
  } else {
    fixture = await startFixture();
    launch(output, fixture.env);
    await replayMissingPages(fixture);
  }
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
} finally {
  if (child && child.exitCode == null && child.signalCode == null) {
    child.kill();
    await exit;
  }
  fixture?.close();
  await rm(root, { recursive: true, force: true });
}

async function replayMissingPages({ rows, reads, topic, setMode, closeGate, openGate }) {
  const { parent, nested, missing, small, denied } = rows;
  const topicScope = `session:${topic}`;
  const start = await until(s => s.ready && s.active_scope === topicScope, 'Topic history');
  assert.equal(start.messages, 4);
  assert(start.has_older);
  await inspect('resize,1350,860', `assert,sidebar,${start.index},true,split`, 'shot,topic-three-columns');

  closeGate();
  await clickLink(nested.event_ref);
  await until(s => s.reference_notice === pendingNotice && reads.includes(4), 'pending older history');
  await inspect('shot,older-loading', 'button,personal-session');
  await until(s => s.ready && s.active_scope === 'general', 'switch to Personal with page pending');
  openGate();
  await inspect('wait,400', 'nav,active,个人助手');
  const personal = await inspect();
  assert.equal(personal.messages, 1);
  assert.deepEqual(personal.reference_targets, []);
  assert.equal(personal.reference_notice, null);
  await inspect('shot,switch-no-jump', `button,session-open-${start.index}`);
  await until(s => s.ready && s.active_scope === topicScope, 'return to Topic');
  assert.deepEqual((await inspect()).reference_targets, []);

  const earlier = reads.length;
  await clickLink(nested.event_ref);
  const reply = await reached('reply', parent.event_ref, 'older-reply');
  assert.equal(reply.messages, 6);
  assert(reply.chat_offset > 500, `offset must pass the long question, got ${reply.chat_offset}`);
  assert.deepEqual([...new Set(reads.slice(earlier).filter(Boolean))], [4, 2]);

  // Bubble wrapping changes row heights. Scroll from the latest reply until
  // the actual link is painted rather than relying on a particular line count.
  async function clickOlderLink(event) {
    let frame = await inspect('button,follow-reply', 'wait,120');
    for (let step = 0; step < 18 && !frame.reference_controls.includes(control(event)); step++) {
      frame = await inspect('scroll,500,390,126', 'wait,80');
    }
    assert(frame.reference_controls.includes(control(event)), `older link not reachable by scrolling: ${event}`);
    await clickLink(event);
  }
  await clickOlderLink(small.event_ref);
  await reached('question', parent.event_ref, 'older-question');
  await clickOlderLink(missing.event_ref);
  await until(s => s.reference_notice?.startsWith('找不到原回答'), 'missing parent notice');
  assert.deepEqual((await inspect('shot,missing-parent')).reference_targets, []);

  setMode('hidden');
  await clickLink(nested.event_ref);
  await until(s => s.reference_notice === '原回答正文当前不可查看', 'hidden reply notice');
  assert.deepEqual((await inspect('shot,hidden-reply')).reference_targets, []);

  // Hold history polls until the click has put the link into its loading state.
  // Otherwise a periodic refresh can remove the link before the click arrives.
  async function failReferenceRead(mode) {
    closeGate();
    setMode(mode);
    try {
      await clickLink(denied.event_ref);
      await until(s => s.reference_notice === pendingNotice, `pending reference before ${mode}`);
    } finally {
      openGate();
    }
  }
  await inspect('button,follow-reply');
  await failReferenceRead('offline');
  await until(s => s.reference_notice === '暂时无法读取引用，请重试', 'temporary read failure');
  assert.deepEqual((await inspect('shot,read-error')).reference_targets, []);
  setMode('ready');
  await inspect('button,retry-history');
  await until(s => s.reference_controls.includes(control(denied.event_ref)), 'history restored');
  await failReferenceRead('denied');
  const lost = await until(s => s.reference_notice === '引用所在会话不存在或当前无权访问', 'revoked session notice');
  assert.deepEqual(lost.reference_targets, []);
  assert.equal(lost.messages, 0);
  await inspect('shot,access-revoked');
  console.log(JSON.stringify({ pagination: reads.filter(Boolean), activeScopeAfterSwitch: personal.active_scope,
    missing: 'unavailable target', hidden: 'unavailable answer', denied: lost.reference_notice }));
}

async function startFixture() {
  const topic = randomUUID();
  const personal = randomUUID();
  const token = randomUUID();
  const binding_epoch = randomUUID();
  const reads = [];
  let mode = 'ready';
  let gate;
  function message(session_ref, seq, text, reply_to) {
    const event_ref = randomUUID();
    return { session_ref, seq, text, event_ref, reply_to, origin: 'telegram', request_id: `tg-${event_ref}`,
      result: { state: 'reply', text: '隔离回放中的原回答。' } };
  }
  const parent = message(topic, 1, ['原问题开始。', ...Array(34).fill('用来验证长问题之后的回答定位。')].join('\n\n'));
  const filler = message(topic, 2, '分页边界之间的消息。');
  const question = { event_ref: parent.event_ref, part: 'question' };
  const answer = { event_ref: parent.event_ref, part: 'reply' };
  const small = message(topic, 4, '引用原问题。', question);
  const missing = message(topic, 5, '原消息已经不存在。', { ...answer, event_ref: randomUUID() });
  const nested = message(topic, 6, '引用长问题之后的回答。', answer);
  const denied = message(topic, 7, '用于验证读取错误和会话授权变化。', answer);
  const unrelated = message(personal, 1, 'Personal 留在自己的会话。');

  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    assert.equal(req.method, 'GET');
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ schema_version: 1, ...data }));
    if (url.pathname === '/v1/sessions') {
      return send({ sessions: [{ session_ref: topic, name: '隔离 Topic' }],
        personal: { session_ref: personal, name: '个人助手' } });
    }
    if (url.pathname === '/v1/personal/messages') {
      return send({ session_ref: personal, name: '个人助手', messages: [unrelated] });
    }
    if (url.pathname === `/v1/sessions/${topic}/messages`) {
      const before = Number(url.searchParams.get('before'));
      reads.push(before);
      if (before || mode === 'offline' || mode === 'denied') await gate?.promise;
      if (mode === 'denied') return send({}, 403);
      if (mode === 'offline') return send({}, 503);
      const old = mode === 'hidden' ? { ...parent, result: { state: 'unavailable' } } : parent;
      const messages = before === 4 ? [filler] : before === 2 ? [old] : [small, missing, nested, denied];
      return send({ session_ref: topic, name: '隔离 Topic', binding_epoch, messages,
        next_before: before === 4 ? 2 : before === 2 ? null : 4 });
    }
    if (url.pathname === `/v1/sessions/${topic}`) {
      return send({ kind: 'session_history_page', session_ref: topic, next_cursor: null,
        watches: [], follow_up: [], episodes: [] });
    }
    if (url.pathname === '/v1/market/candles') {
      const interval = url.searchParams.get('interval');
      const width = { '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 }[interval];
      const limit = Number(url.searchParams.get('limit'));
      const as_of_ms = Number(url.searchParams.get('as_of_ms') ?? Date.now());
      const end = as_of_ms - (as_of_ms % width);
      const candles = Array.from({ length: limit }, (_, i) => {
        const value = Math.round(49100 + 6 * i + 400 * Math.sin((end / width - limit + i) / 9));
        const open_time_ms = end - (limit - i) * width;
        return { open_time_ms, close_time_ms: open_time_ms + width, open: String(value), high: String(value + 30),
          low: String(value - 20), close: String(value + 10), volume: '8' };
      });
      return send({ kind: 'candles', venue: 'hyperliquid', network: 'MAINNET', instrument: url.searchParams.get('instrument'),
        instrument_type: 'perpetual', basis: 'perpetual_trade_ohlcv', interval, as_of_ms, observed_at_ms: Date.now(),
        requested_count: limit, status: 'current', source_time_ms: end, forming_excluded: as_of_ms !== end,
        missing_count: 0, candles });
    }
    send({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { env: { API_AUTH_TOKEN: token, API_PORT: String(server.address().port), HRAFN_DESKTOP_SESSIONS: topic },
    topic, rows: { parent, nested, missing, small, denied }, reads, setMode: value => { mode = value; },
    closeGate: () => { gate = Promise.withResolvers(); }, openGate: () => { gate?.resolve(); gate = undefined; },
    close: () => { gate?.resolve(); server.close(); server.closeAllConnections(); } };
}
