// Run in desktop/ after building the replay-gpu window example.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const root = await mkdtemp(resolve('target/continuity-'));
// Use the actual Core read model before and after closure. Only the transport, prices,
// watch and episode are fabricated here. The source messages and their links are not.
const projection = execFileSync(process.execPath, ['--import', 'tsx', '--test', '--test-name-pattern=Desktop shows original',
  'tests/scenarios/watch-market-siblings.test.ts'], { cwd: fileURLToPath(new URL('../../', import.meta.url)),
  env: { ...process.env, HRAFN_REPLAY_MEMORY_PAGES: '1' }, encoding: 'utf8' });
const [initialPage, closedPage] = Array.from(projection.matchAll(/HRAFN_REPLAY_PAGE ([a-zA-Z0-9+/=]+)/g),
  match => JSON.parse(Buffer.from(match[1], 'base64').toString()));
assert.equal(initialPage.length, 2);
assert.equal(closedPage.length, 3);
const [older, newer] = initialPage;
const closed = closedPage[2];
const { session_ref: session, event_ref: earlier } = older;
const { event_ref: later, text: newQuote } = newer;
const reply = newer.evidence.reply_ref;
const oldMemory = older.evidence.memories[0].record_ref;
const newMemory = newer.evidence.memories[0].record_ref;
const oldSource = { event_ref: earlier, seq: older.seq };
const newSource = { event_ref: later, seq: newer.seq };
let showClosure = false;
const [other, token, watch, notice, episode, fill, drawing] = Array.from({ length: 7 }, randomUUID);
const hour = 3_600_000;
const cutoff = Math.floor(Date.now() / hour) * hour;
const fillTime = cutoff - hour - 2000;
const watchRow = { watch_ref: watch, revision: 3, kind: 'observation', status: 'active', capability_status: 'available',
  trigger: 'candle_close', condition: '检查小时收盘能否站回 49,400。', purpose: '观察 BTC 区间下沿', checked_slot_ms: cutoff,
  origin: oldSource, episode_ref: episode };
const follow = { input_ref: randomUUID(), message_ref: notice, seq: 7, delivery: 'sent', semantic_status: 'processed',
  queued_at_ms: cutoff, received_at_ms: cutoff, text: 'BTC 小时线收于 49,340，仍低于区间下沿 49,400。',
  event: { kind: 'market_observation', slot_ms: cutoff, checks: [{ watch_ref: watch, disposition: 'triggered',
    sample: { status: 'current', instrument: 'BTC', interval: '1h', close: '49340', source_time_ms: cutoff, observed_at_ms: cutoff } }],
  sources: [oldSource] }, chart_drawings: [{ drawing_ref: drawing, revision: 1, instrument: 'BTC', interval: '1h',
    as_of_ms: cutoff, label: '观察收盘', removed: false, annotation: { kind: 'horizontal_line', start_ms: cutoff - hour, price: '49340' } }] };
const recap = { episode_ref: episode, started_at_ms: fillTime, finished_at_ms: cutoff,
  recap: { state: 'recap_available', text: '事前等待区间确认。事中补充新反证仍须提醒。复盘保留首笔成交时间与当时判断。' },
  replay: { fill_ref: fill, executed_at_ms: fillTime } };
let phase = 'authorized';
let legacy = false;
let oldEvidenceAllowed = true;
let olderReads = 0;
let resultReads = 0;
let writes = 0;
let invalidAuth = 0;
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (body, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ schema_version: 1, ...body }));
  };
  if (req.headers.authorization !== `Bearer ${token}`) { invalidAuth++; return send({}, 401); }
  if (req.method !== 'GET') { writes++; return send({}, 405); }
  if (url.pathname === '/v1/market/candles') {
    const limit = Number(url.searchParams.get('limit'));
    const end = Number(url.searchParams.get('as_of_ms') ?? cutoff);
    const interval = url.searchParams.get('interval');
    const duration = { '1h': hour, '15m': hour / 4 }[interval];
    assert(duration && limit > 0 && limit <= 100);
    // Derive bars from absolute time, keeping overlap identical across paging and replay.
    function price(time) {
      const h = (time - cutoff) / hour;
      if (h === 0) return 49340;
      if (h === -1) return 49321;
      return Math.round(49375 - h * 2 + 121*Math.sin(h*.13) + 47*Math.sin(h*.53) + 22*Math.sin(h*1.79));
    }
    const candles = Array.from({ length: limit }, (_, i) => {
      const start = end - (limit-i)*duration;
      const path = Array.from({length: duration/(hour/4)+1}, (_, k) => price(start+k*hour/4));
      const high = start+duration === cutoff ? 49441 : Math.max(...path)+15;
      const low = start === cutoff-hour ? 49233 : Math.min(...path)-12;
      return { open_time_ms: start, close_time_ms: start+duration, open: String(path[0]), high: String(high),
        low: String(low), close: String(path.at(-1)), volume: String(32*duration/hour) };
    });
    return send({ kind: 'candles', venue: 'hyperliquid', network: 'MAINNET', instrument: 'BTC', instrument_type: 'perpetual',
      basis: 'perpetual_trade_ohlcv', interval, as_of_ms: end, observed_at_ms: cutoff, requested_count: limit,
      status: 'current', source_time_ms: end, forming_excluded: false, missing_count: 0, candles });
  }
  for (const sid of [session, other]) {
    const path = `/v1/sessions/${sid}`;
    const enabled = sid === session;
    if (url.pathname === `${path}/messages`) {
      if (enabled && phase === 'revoked') return send({}, 403);
      const before = Number(url.searchParams.get('before'));
      const olderPage = before > 0 && before <= newSource.seq;
      if (enabled && olderPage) olderReads++;
      const rows = enabled ? (olderPage ? [oldEvidenceAllowed ? older : { ...older, evidence: undefined }]
        : showClosure ? closedPage.slice(1) : [legacy ? { ...newer, evidence: undefined } : newer]) : [];
      return send({ session_ref: sid, name: enabled ? '区间观察与复盘' : '独立会话', messages: rows,
        next_before: enabled && !olderPage ? newSource.seq : null });
    }
    if (url.pathname === `${path}/chart-fills`) {
      const from = Number(url.searchParams.get('from_ms'));
      const through = Number(url.searchParams.get('through_ms'));
      return send({ fills: enabled && phase === 'authorized' && from <= fillTime && through >= fillTime ? [{ fill_ref: fill,
        executed_at_ms: fillTime, price: '49321', quantity: '0.005', side: 'buy', fee: '0', fee_asset: 'USDC',
        source: { record_ref: fill, revision: 1 } }] : [], truncated: false });
    }
    if (url.pathname === path) {
      assert.equal(url.searchParams.get('desktop'), '1');
      if (enabled && phase === 'revoked') return send({}, 403);
      return send({ kind: 'session_history_page', session_ref: sid, next_cursor: null,
        watches: enabled && phase === 'authorized' ? [watchRow] : [],
        follow_up: enabled && phase === 'authorized' ? [follow] : [],
        episodes: enabled && phase === 'authorized' ? [recap] : [] });
    }
  }
  if (url.pathname.startsWith('/v1/results/')) {
    if (phase === 'revoked') return send({}, 403);
    resultReads++;
    const row = closedPage.find(item => url.pathname.endsWith(item.request_id)) ?? newer;
    return send({ kind: 'result', event_ref: row.event_ref, ...row.result });
  }
  return send({}, 404);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const child = spawn('target/debug/examples/window', ['--watch', '--gpu', resolve(root, 'frames'), '--stdin'], {
  stdio: ['pipe', 'pipe', 'inherit'], timeout: 150_000,
  env: { ...process.env, API_AUTH_TOKEN: token, API_PORT: String(server.address().port), HRAFN_DESKTOP_SESSIONS: `${session},${other}`,
    HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: root },
});
const exit = once(child, 'exit');
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function inspect(...commands) {
  child.stdin.write([...commands, 'inspect-chart', ''].join('\n'));
  for (;;) {
    const { done, value } = await lines.next();
    assert(!done, 'Window closed before reporting state');
    if (value.startsWith('CHART ')) {
      const state = JSON.parse(value.slice(6));
      if (resultReads > 0 && phase === 'authorized') assert.equal(state.disconnected, false, 'online result reads stay connected');
      return state;
    }
  }
}
async function until(accept, label) {
  const deadline = Date.now() + 16_000;
  let state;
  do {
    state = await inspect();
    if (accept(state)) return state;
    await delay(150);
  } while (Date.now() < deadline);
  assert.fail(`${label}: ${JSON.stringify(state)}`);
}
const frames = [];
const shot = (name) => { frames.push(name); return `shot,${name}`; };
try {
  await until(s => resultReads > 0 && s.ready && s.messages === 1 && s.chart?.fills.some(row => row[0] === fill), 'online with authorized fill and result');
  let opened = await inspect(`button,dialogue-evidence-${later}`, shot('01-memory-and-receipt'));
  assert.deepEqual(opened.expanded_evidence, [{ input: later, reply, memories: [['saved', 2, newQuote]] }]);
  assert.deepEqual(opened.open_receipts, []);
  const credentials = await inspect('scroll,490,380,360', 'wait,160', `button,dialogue-receipt-${later}`, shot('01b-technical-identifiers'));
  assert.deepEqual(credentials.open_receipts, [later]);
  assert.deepEqual((await inspect(`button,dialogue-receipt-${later}`)).open_receipts, []);
  await inspect(`button,memory-source-${newMemory}-0`);
  await until(s => s.dialogue_target === earlier && s.messages === 2, 'jump to paged original');
  assert(olderReads > 0);
  opened = await inspect(`button,dialogue-evidence-${earlier}`, shot('02-original-and-revision'));
  assert(opened.expanded_evidence.some(item => item.input === earlier && item.memories[0][0] === 'revised'));
  await inspect(`button,memory-source-${oldMemory}-0`);
  await until(s => s.dialogue_target === later, 'jump forward to revision');
  await inspect('button,toggle-watch', 'wait,350', shot('03-reminder-basis'));
  const selected = await inspect(`button,watch-locate-${notice}-BTC-1h-${drawing}`, 'wait,350', shot('04-reminder-chart'));
  assert(selected.chart.agent_marks.some(row => row[0] === drawing && row[2]));
  if (!selected.watch_open) await inspect('button,toggle-watch', 'wait,250');
  await inspect('button,watch-observations', shot('05-active-watch'));
  await inspect(`button,watch-episode-${watch}`, shot('06-linked-recap'));
  const replay = await inspect(`button,episode-play-${episode}`, shot('07-linked-fill-replay'));
  assert(replay.trade_replay);
  assert.equal(replay.chart.as_of_ms, cutoff - hour);
  const step = await inspect('button,replay-step');
  assert.equal(step.chart.as_of_ms, cutoff);
  await inspect('button,replay-exit', 'resize,912,624', 'wait,300', 'button,toggle-watch', 'wait,250', 'button,watch-observations', shot('08-narrow-watch'));
  await inspect(`button,watch-source-${watch}`, 'wait,300', shot('09-narrow-original'));
  assert.equal((await inspect()).dialogue_target, earlier);

  showClosure = true;
  await until(s => s.messages === 3 && s.expanded_evidence.some(item => item.input === later && item.memories[0]?.[0] === 'revised'), 'Core closure received');
  await inspect(`button,memory-source-${oldMemory}-0`, 'wait,350');
  await until(s => s.dialogue_target === later, 'move from original to revised card');
  await inspect(`button,memory-source-${newMemory}-1`, 'wait,350');
  await until(s => s.dialogue_target === closed.event_ref, 'jump to closure');
  const closure = await inspect(`button,dialogue-evidence-${closed.event_ref}`, shot('09b-closed-memory'));
  assert(closure.expanded_evidence.some(item => item.input === closed.event_ref && item.memories[0]?.[0] === 'closed' && item.memories[0][2] === closed.text));
  await inspect(`button,memory-source-${closed.evidence.memories[0].record_ref}-0`);
  await until(s => s.dialogue_target === later, 'return from closure');
  showClosure = false;
  legacy = true;
  oldEvidenceAllowed = false;
  await until(s => [earlier, later].every(event => s.expanded_evidence.some(item =>
    item.input === event && !item.reply && item.memories.length === 0)), 'old response and revalidation clear optional evidence');
  await inspect(`no-button,memory-source-${newMemory}-0`, `no-button,memory-source-${oldMemory}-0`, shot('10-legacy-response'));
  phase = 'revoked';
  await until(s => !s.ready && s.messages === 0 && !s.chart, 'revocation clears conversation and chart');
  await inspect(`no-button,dialogue-evidence-${later}`, `no-button,watch-source-${watch}`, shot('11-revoked'));
  assert.deepEqual([writes, invalidAuth], [0, 0]);
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  console.log(JSON.stringify({ frames: resolve(root, 'frames'), checks: frames, olderReads, resultReads, writes, invalidAuth }));
} finally {
  child.kill();
  server.close();
  server.closeAllConnections();
}
