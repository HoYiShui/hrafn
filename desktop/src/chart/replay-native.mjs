// From desktop/ after cargo build --locked --features replay-gpu --example window
// mise exec -- node src/chart/replay-native.mjs
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';

const output = await mkdtemp(resolve('target/chart-native-'));
console.log(output);
const session = randomUUID();
const cutoff = Date.UTC(2025, 0, 1);
const periods = {'15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000};
let writes = 0;
const server = createServer((req, res) => {
  const {pathname, searchParams: params} = new URL(req.url, 'http://127.0.0.1');
  const send = (body, status = 200) => {
    res.writeHead(status, {'content-type': 'application/json'});
    res.end(JSON.stringify(body));
  };
  if (req.method !== 'GET') { ++writes; return send({}, 405); }
  if (pathname === `/v1/sessions/${session}/messages`) {
    return send({schema_version: 1, session_ref: session, name: 'UTC 图表回放', messages: [], next_before: null});
  }
  if (pathname !== '/v1/market/candles') return send({}, 404);
  const interval = params.get('interval');
  const step = periods[interval];
  const n = Number(params.get('limit'));
  const end = Number(params.get('as_of_ms') ?? cutoff);
  send({kind: 'candles', venue: 'hyperliquid', network: 'MAINNET', instrument: 'BTC',
    instrument_type: 'perpetual', basis: 'perpetual_trade_ohlcv', interval, as_of_ms: end,
    observed_at_ms: cutoff, requested_count: n, status: 'current', source_time_ms: end,
    forming_excluded: false, missing_count: 0,
    candles: Array.from({length: n}, (_, i) => {
      const close = end - (n - i - 1) * step;
      const offset = (cutoff - close) / step;
      const price = offset === 0 ? 58000 : 50000 + Math.round(230 * Math.sin(offset / 4));
      return {open_time_ms: close - step, close_time_ms: close, open: String(price - 10),
        close: String(price), high: String(price + 40), low: String(price - 40),
        volume: offset === 0 ? '20000' : String(10 + offset % 9)};
    }),
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const child = spawn('target/debug/examples/window', ['--watch', '--gpu', resolve(output, 'frames'), '--stdin'], {
  env: {...process.env, HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: output,
    HRAFN_DESKTOP_SESSIONS: session, API_PORT: String(server.address().port), API_AUTH_TOKEN: randomUUID()},
  stdio: ['pipe', 'pipe', 'inherit'], timeout: 120000,
});
const exit = once(child, 'exit');
const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
const actions = [];
const states = [];
async function inspect(...commands) {
  actions.push(...commands, 'inspect-chart');
  child.stdin.write([...commands, 'inspect-chart', ''].join('\n'));
  for (;;) {
    const {done, value} = await lines.next();
    assert(!done, `window closed during ${commands}`);
    if (!value.startsWith('CHART ')) continue;
    const {chart, trade_replay, loading} = JSON.parse(value.slice(6));
    states.push({commands, chart, trade_replay, loading});
    return chart;
  }
}
async function market(interval, ...commands) {
  let c = await inspect(...commands);
  for (let n = 0; n < 40 && (c?.interval_ms !== periods[interval] || states.at(-1).loading); ++n) {
    c = await inspect('wait,100');
  }
  assert.equal(c?.interval_ms, periods[interval]);
  return c;
}
const span = c => c.visible[1] - c.visible[0];
try {
  await market('1h');
  const initial = await inspect('button,focus-chart', 'shot,01-original');
  const toolbarZoom = await inspect('button,chart-zoom-in');
  assert(Math.abs(span(toolbarZoom) / span(initial) - 0.8) < 0.001);
  const toolbarPan = await inspect('button,chart-pan-left');
  assert(toolbarPan.visible[0] < toolbarZoom.visible[0]);
  assert(Math.abs(span(toolbarPan) - span(toolbarZoom)) <= 2);
  const day = await inspect('button,chart-range-1D');
  assert(day.visible[0] <= cutoff - 24 * periods['1h']);
  assert(day.visible[1] >= cutoff);
  await inspect('button,重置视图', 'button,chart-interval-trigger', 'shot,01b-interval-menu', 'button,chart-interval-1h');
  const enabled = await inspect('button,indicator-trigger', 'button,study-ema-single', 'button,study-sma',
    'button,study-atr', 'button,study-vol', 'button,study-rsi', 'button,study-vwap',
    'button,ema-length', 'button,sma-length', 'button,atr-length', 'button,vol-length',
    'button,rsi-length', 'button,vwap-anchor', 'shot,02-presets', 'click,740,215', 'move,630,340', 'shot,03-magnet');
  for (const key of ['ema_period', 'average_period', 'atr_period', 'volume_period', 'rsi_period', 'vwap_anchor']) {
    assert.equal(enabled.indicators[key], 'short');
  }
  assert(enabled.volume && enabled.readings.volume_ma > 4000);
  const free = await inspect('button,磁吸对齐', 'move,630,340', 'shot,04-free');
  assert.equal(free.cursor.time_ms, enabled.cursor.time_ms);
  assert.deepEqual(free.cursor.ohlc, enabled.cursor.ohlc);
  assert.equal(enabled.cursor.price, enabled.cursor.ohlc[3]);
  assert.notEqual(free.cursor.price, enabled.cursor.price);
  const zoom = await inspect('pinch,630,340,0.4', 'wheel,630,340,2');
  assert(span(zoom) < span(initial));
  const pan = await inspect('hscroll,630,340,48', 'down,450,620', 'drag,510,620', 'up,510,620');
  assert(pan.visible[0] < zoom.visible[0]);
  assert.equal(pan.manual_price_range, null);
  const scaled = await inspect('down,1134,260', 'drag,1134,306', 'up,1134,306', 'shot,05-price');
  assert(scaled.manual_price_range);
  const timeY = scaled.axes.time_y + 12;
  const time = await inspect(`down,600,${timeY}`, `drag,520,${timeY}`, `up,520,${timeY}`);
  assert(span(time) < span(scaled));
  const resetTime = await inspect(`double,600,${timeY}`);
  assert.deepEqual(resetTime.visible, initial.visible);
  assert.deepEqual(resetTime.manual_price_range, scaled.manual_price_range);
  const before = await inspect('double,1134,260', 'pinch,780,340,1.1', 'move,680,620', 'shot,06-before');
  assert.equal(before.manual_price_range, null);
  const replay = await inspect('button,trade-replay', 'hscroll,630,340,-1200', 'shot,07-cutoff');
  assert(states.at(-1).trade_replay);
  const next = await inspect('button,replay-step', 'shot,08-next');
  assert.equal(next.as_of_ms, replay.as_of_ms + periods['1h']);
  for (const c of [replay, next]) {
    assert(c.as_of_ms < cutoff && c.visible[1] <= c.as_of_ms);
    assert.equal(c.last_ms + c.interval_ms, c.as_of_ms);
    assert.equal(c.forming, null);
    for (const key of ['ema', 'sma', 'vwap']) assert(Math.abs(c.readings[key] - 50000) <= 230);
    assert(c.readings.volume_ma >= 10 && c.readings.volume_ma <= 18);
    assert(c.readings.atr >= 80 && c.readings.atr < 120);
  }
  const after = await inspect('button,replay-exit', 'move,680,620', 'shot,09-restored');
  assert.deepEqual({...after, cursor: null}, {...before, cursor: null});
  const frame = name => readFile(resolve(output, 'frames', `${name}.png`));
  assert((await frame('06-before')).equals(await frame('09-restored')), 'restored frame differs');
  assert(!(await frame('03-magnet')).equals(await frame('04-free')), 'magnet did not change the frame');
  for (const interval of ['15m', '4h', '1d']) await market(interval, 'button,chart-interval-trigger', `button,chart-interval-${interval}`);
  const daily = await inspect('button,indicator-trigger', 'button,study-vwap', 'click,740,215',
    'hscroll,630,340,240', 'shot,10-daily');
  assert.equal(daily.readings.vwap, 58000);
  await market('1h', 'button,chart-interval-trigger', 'button,chart-interval-1h');
  const restored = await inspect('shot,11-intervals');
  assert.deepEqual(restored.indicators, enabled.indicators);
  assert.deepEqual(restored.readings, enabled.readings);
  assert.equal(writes, 0);
} finally {
  child.stdin.end();
  const [code] = await exit;
  server.close();
  await writeFile(resolve(output, 'actions.txt'), actions.join('\n') + '\n');
  await writeFile(resolve(output, 'states.json'), JSON.stringify(states, null, 2));
  assert.equal(code, 0);
}
