// Run in desktop/ after building the window example with replay-gpu.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const output = resolve(process.argv[2]);
await mkdir(output, { recursive: true });
const state = await mkdtemp(`${output}/state-`);
const dialogue = randomUUID(), trading = randomUUID(), token = randomUUID();
const hour = 3600000, end = Math.floor(Date.now() / hour) * hour;
const fill = { fill_ref: randomUUID(), executed_at_ms: end - 5 * hour, price: '49319', quantity: '0.5',
  side: 'buy', fee: '1.25', fee_asset: 'USDC', source: { record_ref: randomUUID(), revision: 1 } };
const sessions = [{ session_ref: dialogue, name: '仅对话' }, { session_ref: trading, name: '授权会话' }];
let revokeOnNextRead = false, revoked = false, releaseNavigation, staleSent = false;
const reads = { dialogue: 0, trading: 0, revoked: 0, candles: 0, navigation: 0, writes: 0 };
const server = createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
  function send(data, code = 200) {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }
  if (req.headers.authorization !== `Bearer ${token}`) return send({}, 401);
  if (req.method !== 'GET') { reads.writes++; return send({}, 405); }
  if (pathname === '/v1/sessions' && searchParams.get('navigation') === '1') {
    reads.navigation++;
    const navigation = () => send({ schema_version: 1, sessions: sessions.map(s => ({ ...s, activity: {
      latest_activity_ms: end, running: false, awaiting_confirmation: false,
      dialogue_only: s.session_ref === dialogue || revoked,
    } })) });
    if (revokeOnNextRead) releaseNavigation = navigation;
    else navigation();
    return;
  }
  if (pathname === '/v1/market/candles') {
    reads.candles++;
    const limit = Number(searchParams.get('limit'));
    const cutoff = Number(searchParams.get('as_of_ms') ?? end);
    return send({ venue: 'hyperliquid', network: 'MAINNET', instrument: 'BTC', instrument_type: 'perpetual',
      interval: '1h', kind: 'candles', basis: 'perpetual_trade_ohlcv', as_of_ms: cutoff, observed_at_ms: end,
      requested_count: limit, status: 'current', source_time_ms: cutoff, forming_excluded: false, missing_count: 0,
      candles: Array.from({ length: limit }, (_, i) => ({ open_time_ms: cutoff - (limit - i) * hour,
        close_time_ms: cutoff - (limit - i - 1) * hour, open: '49300', close: '49320', high: '49400', low: '49200', volume: '10' })) });
  }
  const session = sessions.find(s => s.session_ref === pathname.split('/')[3]);
  if (!session) return send({}, 404);
  const { session_ref } = session;
  if (pathname.endsWith('/messages')) return send({ schema_version: 1, ...session, messages: [], next_before: null });
  if (pathname === `/v1/sessions/${session_ref}`) return send({ schema_version: 1, kind: 'session_history_page',
    session_ref, next_cursor: null, watches: [], follow_up: [] });
  if (pathname.endsWith('/chart-fills')) {
    if (session_ref === dialogue) { reads.dialogue++; return send({}, 404); }
    if (revoked) { reads.revoked++; return send({}, 404); }
    reads.trading++;
    const page = { fills: [fill], truncated: false };
    if (releaseNavigation) {
      // Deliver the permission change while the last authorized read is in flight.
      revoked = true;
      revokeOnNextRead = false;
      releaseNavigation();
      releaseNavigation = undefined;
      res.once('finish', () => { staleSent = true; });
      return setTimeout(() => send(page), 600);
    }
    return send(page);
  }
  send({}, 404);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const child = spawn('target/debug/examples/window', ['--watch', '--gpu', `${output}/frames`, '--stdin'], {
  env: { HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: state, API_AUTH_TOKEN: token,
    API_PORT: String(server.address().port), HRAFN_DESKTOP_SESSIONS: `${dialogue},${trading}` },
  stdio: ['pipe', 'pipe', 'inherit'], timeout: 45000,
});
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const observations = [];
async function observe(name, ...actions) {
  child.stdin.write([...actions, `shot,${name}`, 'inspect-chart'].join('\n') + '\n');
  for (;;) {
    const { value, done } = await lines.next();
    assert.ok(!done);
    if (!value.startsWith('CHART ')) continue;
    const { index, chart, trade_replay } = JSON.parse(value.slice(6));
    const sample = { name, index, trade_replay, staleSent, ...reads, fills: chart?.fills.length,
      selected: chart?.selected_fill === fill.fill_ref, unavailable: chart?.fills_unavailable, last: chart?.last_ms };
    observations.push(sample);
    console.log(sample);
    return chart;
  }
}
try {
  const first = await observe('dialogue', 'wait,3400');
  assert.equal(first.last_ms, end - hour);
  assert.ok(reads.navigation && reads.candles);
  assert.equal(reads.dialogue, 0);
  assert.equal(first.fills_unavailable, false);
  const authorized = await observe('authorized', 'key,cmd-k', 'commit,授权会话', 'key,enter', 'wait,1600');
  assert.ok(reads.trading > 0);
  assert.equal(authorized.fills[0][0], fill.fill_ref);
  const replay = await observe('selected', 'button,fill-next', 'button,replay-from-fill', 'wait,1300', 'button,fill-next');
  assert.equal(replay.selected_fill, fill.fill_ref);
  revokeOnNextRead = true;
  const cleared = await observe('revoked', 'wait,8500');
  assert.ok(staleSent);
  assert.equal(reads.revoked, 0);
  assert.deepEqual(cleared.fills, []);
  assert.equal(cleared.selected_fill, null);
  assert.equal(cleared.fills_unavailable, false);
  assert.equal(cleared.last_ms, replay.last_ms);
  await observe('still-revoked', 'wait,2200');
  assert.equal(reads.revoked, 0);
  revoked = false;
  const restored = await observe('restored', 'wait,7000');
  assert.equal(restored.fills[0][0], fill.fill_ref);
  const switched = await observe('switched', 'button,replay-exit', 'key,cmd-k', 'commit,仅对话', 'key,enter', 'wait,2200');
  assert.deepEqual(switched.fills, []);
  assert.equal(switched.fills_unavailable, false);
  assert.equal(reads.dialogue, 0);
  assert.equal(reads.writes, 0);
  assert.deepEqual(observations.map(s => s.index), [0, 1, 1, 1, 1, 1, 0]);
  assert.deepEqual(observations.map(s => s.trade_replay), [false, false, true, true, true, true, false]);
  child.stdin.end();
  assert.deepEqual(await once(child, 'exit'), [0, null]);
} finally {
  child.kill();
  server.close();
  server.closeAllConnections();
  await writeFile(`${output}/counts.json`, JSON.stringify(observations, null, 2));
}
