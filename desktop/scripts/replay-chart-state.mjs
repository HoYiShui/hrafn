// Run from desktop/ with --features replay-gpu --example window.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';

const output = await mkdtemp(resolve('target/chart-state-'));
const session = randomUUID();
const otherSession = randomUUID();
const hour = 3_600_000;
const initialCutoff = Math.floor(Date.now() / (4 * hour)) * 4 * hour - 24 * hour;
let cutoff = initialCutoff;
let live = false;
let readsBeforeDenial = Infinity;
let submissions = 0;
const requests = [];

function serve(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (code, data) => {
    res.writeHead(code, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(data));
  };
  if (req.method !== 'GET') {
    ++submissions;
    return send(405, {});
  }
  const match = /^\/v1\/sessions\/(.+)\/messages$/.exec(url.pathname);
  if (match && [session, otherSession].includes(match[1])) {
    if (readsBeforeDenial-- <= 0) return send(403, {});
    return send(200, {
      schema_version: 1, session_ref: match[1], name: '图表恢复回放', messages: [], next_before: null,
    });
  }
  const interval = url.searchParams.get('interval');
  const duration = interval === '4h' ? 4 * hour : hour;
  const price = interval === '4h' ? 54_000 : 51_000;
  const bar = open => ({
    open_time_ms: open, close_time_ms: open + duration,
    open: String(price), close: String(price + 17), high: String(price + 150),
    low: String(price - 130), volume: '1',
  });
  if (live && url.pathname === '/v1/market/live') {
    const forming = cutoff + duration;
    return send(200, {
      kind: 'live_candle', instrument: 'BTC', interval, status: 'live',
      observed_at_ms: forming + 5_000, candle: bar(forming),
    });
  }
  if (url.pathname !== '/v1/market/candles') return send(404, {});
  const count = Number(url.searchParams.get('limit'));
  const end = Number(url.searchParams.get('as_of_ms') ?? cutoff);
  if (!url.searchParams.has('as_of_ms')) requests.push(interval);
  const close = end - (end % duration);
  send(200, {
    kind: 'candles', venue: 'hyperliquid', network: 'MAINNET', instrument: 'BTC',
    instrument_type: 'perpetual', basis: 'perpetual_trade_ohlcv', interval, as_of_ms: end,
    observed_at_ms: Math.max(cutoff, end), requested_count: count, status: 'current',
    source_time_ms: close, forming_excluded: false, missing_count: 0,
    candles: Array.from({length: count}, (_, i) => bar(close - (count - i) * duration)),
  });
}

const servers = [createServer(serve), createServer(serve)];
for (const server of servers) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
}
const [port, otherPort] = servers.map(server => server.address().port);
const state = async () => JSON.parse(await readFile(resolve(output, `127.0.0.1-${port}`, `${session}.json`), 'utf8'));
const focus = 'click,1056,32';
const restoreLayout = 'click,1116,32';

async function run(name, actions, sessionRef = session, apiPort = port) {
  const child = spawn('target/debug/examples/window', [
    '--watch', '--gpu', resolve(output, name), 'wait,1300', ...actions,
  ], {
    stdio: ['ignore', 'pipe', 'inherit'], timeout: 35_000,
    env: {...process.env, API_AUTH_TOKEN: randomUUID(), API_PORT: String(apiPort),
      HRAFN_DESKTOP_SESSIONS: sessionRef, HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: output},
  });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const [code, signal] = await once(child, 'exit');
  console.log(name, stdout.trim());
  assert.equal(code, 0, `${name} ${signal}`);
  return stdout.split('\n').filter(line => line.startsWith('CHART ')).map(line => JSON.parse(line.slice(6)));
}

console.log(output);
try {
  const [before] = await run('before-quit', [
    'assert,layout,0,480', 'down,700,350', 'drag,650,350', 'up,650,350', 'assert,layout,0,530',
    focus, 'click,170,81', 'wait,900', 'click,1042,81', 'click,1082,81', 'click,36,396',
    'down,580,320', 'drag,680,320', 'up,680,320',
    'click,36,159', 'click,700,380', 'assert,counts,0,1,1,0,0', 'shot,selected',
    'click,1066,169', 'click,1000,416', 'click,1000,266', 'assert,counts,0,1,0,0,0',
    'assert,layout,0,focused', 'inspect-chart', 'shot,saved',
  ]);
  const saved = await state();
  assert.equal(saved.chart_workspace.active_interval_ms, 4 * hour);
  const local = saved.chart_workspace.charts[4 * hour];
  assert.equal(local.drawings.marks.length, 1);
  assert.deepEqual(local.drawings.locked, [0]);
  assert.deepEqual(local.drawings.attached, []);
  assert.equal(local.preferences.show_ema, false);
  assert.equal(local.preferences.show_volume, true);
  assert.equal(local.preferences.settings.magnet, false);
  assert.ok(local.preferences.view.time);
  assert.equal(saved.draft.discussion, null);

  cutoff += 24 * hour;
  const [reopened, hourly, restored] = await run('reopened', [
    'assert,layout,0,focused', 'assert,counts,0,1,0,0,0', 'inspect-chart', 'shot,reopened',
    'click,138,81', 'wait,650', 'assert,counts,0,0,0,0,0', 'inspect-chart',
    'click,170,81', 'wait,650', 'assert,counts,0,1,0,0,0', 'inspect-chart',
    restoreLayout, 'assert,layout,0,530', 'shot,split',
  ]);
  assert.equal(reopened.chart.interval_ms, 4 * hour);
  assert.equal(reopened.chart.as_of_ms, cutoff);
  assert.ok(reopened.chart.last_ms > before.chart.last_ms);
  assert.deepEqual(reopened.chart.visible, before.chart.visible);
  assert.deepEqual(restored.chart.visible, before.chart.visible);
  assert.equal(reopened.chart.ema, false);
  assert.equal(reopened.chart.volume, true);
  assert.equal(hourly.chart.interval_ms, hour);
  assert.equal(hourly.chart.ema, true);
  assert.equal(hourly.chart.volume, false);
  assert.deepEqual((await state()).chart_workspace.charts[4 * hour].drawings, local.drawings);
  assert.equal((await state()).draft.revision, saved.draft.revision);

  await run('new-draft', [
    focus, 'click,36,159', 'click,720,425', 'assert,counts,0,2,1,0,0', 'shot,draft',
  ]);
  const beforeTick = await state();
  assert.equal(beforeTick.draft.discussion.as_of_ms, cutoff);
  live = true;
  const [withTick] = await run('reopened-live', [
    'wait,2500', 'assert,layout,0,focused', 'assert,counts,0,2,1,0,0', 'inspect-chart', 'shot,live',
  ]);
  assert.equal(withTick.chart.as_of_ms, cutoff + 4 * hour);
  assert.equal(withTick.chart.forming[0], cutoff + 4 * hour);
  assert.deepEqual(withTick.chart.visible, before.chart.visible);
  assert.deepEqual((await state()).draft, beforeTick.draft);
  assert.deepEqual((await state()).pending, beforeTick.pending);
  live = false;

  readsBeforeDenial = 1;
  const [authorized, revoked] = await run('revoked', [
    'inspect-chart', 'wait,2450', 'inspect-chart', 'shot,revoked',
  ]);
  assert.equal(authorized.chart.user_marks, 2);
  assert.equal(revoked.ready, false);
  assert.equal(revoked.chart, null);
  const readCount = requests.length;
  const [denied] = await run('denied-on-open', ['inspect-chart']);
  assert.equal(denied.ready, false);
  assert.equal(denied.chart, null);
  assert.equal(requests.length, readCount);
  assert.deepEqual(await state(), beforeTick);
  readsBeforeDenial = Infinity;

  await run('other-session', ['assert,layout,0,480', 'assert,counts,0,0,0,0,0'], otherSession);
  await run('other-endpoint', ['assert,layout,0,480', 'assert,counts,0,0,0,0,0'], session, otherPort);
  assert.equal(submissions, 0);
  console.log('PASS online chart close and reopen, viewport, isolation and revoked access');
} finally {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
}
