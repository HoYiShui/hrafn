// From desktop/ after building the window example with replay-gpu,progress-replay.
// mise exec -- node scripts/replay-study-compare.mjs [output-prefix] [--computer-use]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const output = await mkdtemp(resolve(args.find(arg => arg !== '--computer-use') ?? 'target/study-compare-'));
console.log(output);
const stateDir = resolve(output, 'state');
const computerUse = [];
function observe(app, pid) {
  if (!pid) return computerUse.push({ app, status: 'no running process' });
  let text;
  try {
    text = execFileSync('alma', ['cu', 'get_app_state', String(pid)], { encoding: 'utf8', timeout: 8000 });
  } catch (error) {
    text = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
  }
  computerUse.push({ app, pid, status: text.split('\n').filter(line => /^(app|window|screenshot|error|elements):/i.test(line)) });
}
if (args.includes('--computer-use')) {
  const processes = execFileSync('ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' });
  const alma = processes.match(/^\s*(\d+) \/Applications\/Alma\.app\/Contents\/MacOS\/Alma$/m);
  observe('Alma', alma?.[1]);
}

const [token, session, other, first, second, legacy, unfinished] = Array.from({ length: 7 }, randomUUID);
const hour = 3_600_000;
const cutoff = Date.UTC(2026, 11, 27, 12);
const sessions = [{ session_ref: session, name: '选区对照' }, { session_ref: other, name: '另一会话' }];
const market = { venue: 'hyperliquid', network: 'MAINNET', instrument_type: 'perpetual' };
const highlight = (instrument, samples, median_24h_pct, median_7d_pct) => ({
  instrument, samples, median_24h_pct, median_7d_pct,
});
const completed = (task_ref, end_ms, interval, lookback_days, include_volume, instruments, highlights = []) => ({
  task_ref, revision: 1, status: 'completed', instruments, interval, start_ms: end_ms - 12 * hour,
  end_ms, lookback_days, include_volume, completed_pages: 12, total_pages: 12, summary: '原研究报告',
  highlights, created_at_ms: cutoff, updated_at_ms: cutoff,
});
const studies = [
  completed(first, cutoff - 3 * hour, '1h', 365, false, ['BTC', 'ETH'], [
    highlight('BTC', 18, '-0.123456', '1.234567'), highlight('ETH', 11, '0.000000', '-0.000000'),
  ]),
  completed(second, cutoff - 36 * hour, '4h', 90, true, ['SOL', 'BTC'], [
    highlight('SOL', 8, '10.234567', '-21.123456'), highlight('BTC', 7, '0.234567', '-2.123456'),
  ]),
  completed(legacy, cutoff - 48 * hour, '1h', 30, false, ['SOL', 'BTC']),
  { ...completed(unfinished, cutoff - 56 * hour, '1h', 60, false, ['ETH']), status: 'running', completed_pages: 5 },
];
const secondary = [completed(first, cutoff - 72 * hour, '1h', 15, false, ['ETH'], [
  highlight('ETH', 3, '41.234567', '-50.123456'),
])];
const messages = studies.map((study, i) => ({
  session_ref: session, event_ref: study.task_ref, seq: i + 1, request_id: randomUUID(),
  text: `研究选区 ${i + 1}。`, received_at_ms: cutoff + i,
  discussion: { ...market, instrument: study.instruments[0], interval: study.interval, as_of_ms: cutoff,
    annotations: [{ kind: 'rectangle', start_ms: study.start_ms, end_ms: study.end_ms,
      start_price: '49300', end_price: '50100' }] },
  result: { state: 'reply', text: `已受理选区 ${i + 1}。` },
}));
function candles(params) {
  const asOf = Number(params.get('as_of_ms') ?? cutoff);
  const count = Number(params.get('limit'));
  const interval = params.get('interval');
  const step = interval === '4h' ? 4 * hour : hour;
  const end = asOf - asOf % step;
  return { ...market, kind: 'candles', instrument: params.get('instrument'), interval,
    basis: 'perpetual_trade_ohlcv', as_of_ms: asOf, observed_at_ms: cutoff, source_time_ms: end,
    requested_count: count, status: 'current', forming_excluded: end !== asOf, missing_count: 0,
    candles: Array.from({ length: count }, (_, i) => {
      const open_time_ms = end - (count - i) * step;
      const price = 49_700 + (i % 42) * 4;
      return { open_time_ms, close_time_ms: open_time_ms + step, open: String(price),
        close: String(price + 20), high: String(price + 50), low: String(price - 30), volume: '10.5' };
    }) };
}
let mode = 'available';
const heldStudyReads = [];
const requests = [];
const server = createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
  requests.push({ method: req.method, pathname, query: searchParams.toString(), mode });
  const send = (body, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  };
  if (req.headers.authorization !== `Bearer ${token}`) return send({}, 401);
  if (req.method !== 'GET') return send({}, 405);
  if (pathname === '/v1/sessions') return send({ schema_version: 1, sessions, market_studies: true });
  if (pathname === '/v1/market/candles') return send(candles(searchParams));
  for (const scope of sessions) {
    const base = `/v1/sessions/${scope.session_ref}`;
    if (pathname === base) return send({ schema_version: 1, ...scope });
    if (pathname === `${base}/messages`) {
      const before = Number(searchParams.get('before') ?? Infinity);
      return send({ schema_version: 1, ...scope, next_before: null,
        messages: scope.session_ref === session ? messages.filter(m => m.seq < before) : [] });
    }
    if (pathname === `${base}/studies`) {
      if (scope.session_ref === session && mode === 'offline') return send({}, 503);
      if (scope.session_ref === session && mode === 'denied') return send({}, 403);
      if (scope.session_ref === session && mode === 'hold-return') {
        heldStudyReads.push(() => send({ schema_version: 1, studies }));
        return;
      }
      return send({ schema_version: 1, studies: scope.session_ref === session ? studies : secondary });
    }
  }
  const message = messages.find(m => pathname === `/v1/results/${m.request_id}`);
  if (message) return send({ schema_version: 1, kind: 'result', event_ref: message.event_ref, ...message.result });
  return send({}, 404);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

const child = spawn('target/debug/examples/window', ['--watch', '--gpu', resolve(output, 'frames'), '--stdin'], {
  env: { ...process.env, HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: stateDir,
    HRAFN_DESKTOP_SESSIONS: `${session},${other}`, API_PORT: String(server.address().port), API_AUTH_TOKEN: token },
  stdio: ['pipe', 'pipe', 'inherit'], timeout: 120_000,
});
const exit = once(child, 'exit');
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const actions = [];
const observations = [];
async function inspect(...commands) {
  actions.push(...commands, 'inspect-chart');
  child.stdin.write([...commands, 'inspect-chart', ''].join('\n'));
  for (;;) {
    const line = await lines.next();
    assert(!line.done, `Window closed during ${commands.join(' ')}`);
    if (line.value.startsWith('CHART ')) return JSON.parse(line.value.slice(6));
  }
}
async function until(test, ...commands) {
  const deadline = Date.now() + 14_000;
  let state = await inspect(...commands);
  while (!test(state)) {
    assert(Date.now() < deadline, `Timed out during ${commands.join(' ')}\n${JSON.stringify(state)}`);
    state = await inspect('wait,120');
  }
  return state;
}
const compare = (state, action) => state.study_controls.includes(`study-compare-${action}`);
const select = (slot, task) => `study-compare-select-${slot}-${task}`;
const wide = 'resize,1480,900';
const narrow = 'resize,912,624';
const top = 'scroll,1280,480,1200';
const bottom = 'scroll,1280,480,-1200';
const draft = '切换研究时保留这份草稿';
const click = id => `button,${id}`;
async function frame(name, ...commands) {
  const state = await inspect(...commands, `shot,${name}`);
  const png = await readFile(resolve(output, 'frames', `${name}.png`));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  observations.push({ name, pixels: [png.readUInt32BE(16), png.readUInt32BE(20)],
    session: state.active_conversation, controls: state.study_controls.filter(id => id.startsWith('study-compare-')),
    studies: state.studies, draft: state.draft, history: state.history, dialogue_target: state.dialogue_target });
  return state;
}
async function selectPair(a, b) {
  await until(s => s.study_controls.includes(select('a', a)));
  await until(s => s.study_controls.includes(select('b', b)), click(select('a', a)));
  await until(s => compare(s, 'report-a') && compare(s, 'report-b'), click(select('b', b)));
}

let finished = false;
try {
  await until(s => s.ready && s.studies.length === studies.length && s.chart?.bars > 0, wide);
  if (args.includes('--computer-use')) observe('Hrafn replay', child.pid);
  const before = await frame('01-before', 'key,cmd-l', `commit,${draft}`, click('dock-research'));
  assert.equal(before.draft, draft);
  assert(before.study_controls.includes(select('a', first)));
  assert(!before.study_controls.includes(select('a', unfinished)));
  await selectPair(first, second);
  const paired = await frame('02-wide');
  assert.equal(paired.dock_tab, 'Research');
  assert(paired.studies[1].highlights[1].instrument === 'BTC');
  for (const [slot, study] of [['a', studies[0]], ['b', studies[1]]]) {
    const source = await until(s => s.history && s.chart?.history_mark, click(`study-compare-chart-${slot}`));
    assert.equal(source.chart.history_mark.start_ms, study.start_ms);
    assert.equal(source.chart.history_mark.end_ms, study.end_ms);
    assert.equal(source.draft, draft);
    await frame(`02-direct-chart-${slot}`);
    await inspect(click('dock-research'));
  }
  assert(!paired.study_controls.includes(select('b', first)));
  const narrowPair = await frame('03-narrow', narrow, 'wait,450');
  assert(compare(narrowPair, 'report-a') && compare(narrowPair, 'report-b'));
  assert(observations.at(-1).pixels[0] < observations.at(-2).pixels[0]);

  await frame('04-candidates', wide, 'wait,450', bottom, `has-button,${select('b', legacy)}`);
  const replaced = await frame('05-replaced', click(select('b', legacy)), top);
  assert(compare(replaced, 'report-b'));
  const original = await frame('06-original-report', click('study-compare-report-b'), 'wait,200');
  assert.equal(original.study_selected, legacy);
  assert.equal(original.dialogue_target, legacy);
  assert.equal(original.draft, draft);
  assert(original.snapshot_controls.includes('snapshot-16'));
  const chart = await until(s => s.history && s.chart?.history_mark, click('snapshot-16'));
  assert.equal(chart.chart.history_mark.start_ms, studies[2].start_ms);
  assert.equal(chart.chart.history_mark.end_ms, studies[2].end_ms);
  await frame('07-original-chart');

  await inspect(click('dock-research'), top);
  const remaining = await frame('08-removed', click('study-compare-remove-b'));
  assert(compare(remaining, 'report-a') && !compare(remaining, 'report-b'));
  await until(s => s.study_controls.includes(select('b', second)));
  await inspect(click(select('b', second)));
  studies[0] = { ...studies[0], revision: 2, updated_at_ms: cutoff + 1,
    highlights: [highlight('BTC', 12, '2.345678', '3.456789'), studies[0].highlights[1]] };
  await until(s => s.studies[0]?.revision === 2 && !compare(s, 'report-a') && compare(s, 'report-b'));
  await frame('09-revision-cleared');
  await until(s => compare(s, 'report-a'), click(select('a', first)));
  await frame('10-reselected');

  await until(s => s.history && s.chart?.history_mark, click('study-compare-chart-a'));
  mode = 'offline';
  await until(s => s.study_offline && !s.history && !compare(s, 'clear'), click('dock-research'));
  await frame('11-offline');
  mode = 'available';
  await until(s => !s.study_offline && s.study_controls.includes(select('a', first)));
  await selectPair(first, second);
  mode = 'denied';
  await until(s => !s.studies.length && !compare(s, 'clear'));
  await frame('12-denied');
  mode = 'available';
  await selectPair(first, second);

  await until(s => s.active_conversation === other && s.ready && s.studies.length === 1, click('session-open-1'));
  const isolated = await frame('13-other-session', click('dock-research'));
  assert(!compare(isolated, 'clear'));
  assert(isolated.study_controls.includes(select('a', first)));
  assert.equal(isolated.draft, '');
  mode = 'hold-return';
  await until(s => s.active_conversation === session && s.ready && heldStudyReads.length, click('session-open-0'));
  const waiting = await frame('14-return-awaiting-read', click('dock-research'), 'key,cmd-l');
  assert(!compare(waiting, 'report-a') && !compare(waiting, 'report-b'));
  assert(!compare(waiting, 'chart-a') && !compare(waiting, 'chart-b'));
  assert.equal(waiting.studies.length, 0);
  mode = 'available';
  for (const release of heldStudyReads.splice(0)) release();
  const returned = await until(s => compare(s, 'report-a') && compare(s, 'report-b')
    && compare(s, 'chart-a') && compare(s, 'chart-b'));
  assert(!returned.study_controls.includes(select('a', first)));
  await frame('14-returned-pair');
  const canceled = await frame('15-cleared', click('study-compare-clear'));
  assert(!compare(canceled, 'clear'));
  assert.equal(canceled.draft, draft);
  await until(s => s.dialogue_target === legacy && s.snapshot_controls.includes('snapshot-16'),
    click(`research-study-${legacy}`));
  await until(s => s.history && s.chart?.history_mark, click('snapshot-16'));
  mode = 'offline';
  await until(s => s.study_offline);
  const ordinary = await frame('16-ordinary-chart-offline');
  assert(ordinary.history && ordinary.chart?.history_mark.start_ms === studies[2].start_ms);
  assert(requests.every(r => r.method === 'GET'), 'comparison and navigation are read-only');
  assert(!requests.some(r => /\/studies\/.+/.test(r.pathname)), 'comparison uses the existing study list');
  finished = true;
} finally {
  for (const release of heldStudyReads.splice(0)) release();
  child.stdin.end();
  const status = await exit;
  await new Promise(resolve => server.close(resolve));
  await writeFile(resolve(output, 'evidence.json'), JSON.stringify({
    backend: 'isolated loopback HTTP fixture with synthetic candles, reports and access changes',
    input: 'native GPUI client mouse events; Metal client-area frames',
    sessions, actions, requests, observations, computerUse, status,
  }, null, 2));
  await rm(stateDir, { recursive: true, force: true });
  if (finished) assert.deepEqual(status, [0, null]);
}
