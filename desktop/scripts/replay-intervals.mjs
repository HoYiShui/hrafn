// Run in desktop/ with the replay-gpu window example. Prices distinguish the three feeds.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';

const root = await mkdtemp(resolve('target/intervals-'));
console.log('Interval replay in', root);
const cutoff = Date.UTC(2026, 11, 25);
const feeds = new Map([
  ['15m', [900_000, 45000n]], ['1h', [3_600_000, 51000n]], ['4h', [14_400_000, 54000n]],
]);
const mark = ['button,水平线 · 单击标出支撑或阻力', 'click,700,380'];

function build_page_for_tests(interval, end, count) {
  const [duration, price] = feeds.get(interval);
  return {
    kind:'candles', venue:'hyperliquid', network:'MAINNET', instrument:'BTC', instrument_type:'perpetual',
    basis:'perpetual_trade_ohlcv', interval, as_of_ms:end, observed_at_ms:cutoff, requested_count:count,
    status:'current', source_time_ms:end, forming_excluded:false, missing_count:0,
    candles:Array.from({length:count}, (_, i) => ({
      open_time_ms:end-(count-i)*duration, close_time_ms:end-(count-i-1)*duration,
      open:String(price), close:String(price+17n), high:String(price+150n), low:String(price-130n), volume:'1',
    })),
  };
}

async function replay_switch_for_tests(name, actions, expected) {
  const session = randomUUID();
  const state = resolve(root, name);
  await mkdir(state);
  const received = [];
  const completed = [];
  let writes = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (body, code = 200) => {
      res.writeHead(code, {'Content-Type':'application/json'});
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') { ++writes; return send({}, 405); }
    if (url.pathname === `/v1/sessions/${session}/messages`) {
      return send({schema_version:1, session_ref:session, name:'周期回放', messages:[], next_before:null});
    }
    if (url.pathname !== '/v1/market/candles') return send({}, 404);
    const params = url.searchParams;
    const interval = params.get('interval');
    const end = Number(params.get('as_of_ms') ?? cutoff);
    const count = Number(params.get('limit'));
    const first = !params.has('as_of_ms');
    if (first) received.push(interval);
    setTimeout(() => {
      if (end === cutoff - 300 * feeds.get(interval)[0]) completed.push(interval);
      send(build_page_for_tests(interval, end, count));
    }, first && interval === '4h' ? 1450 : 0);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  try {
    const child = spawn('target/debug/examples/window', [
      '--watch', '--gpu', resolve(state, 'frames'), 'wait,1300', 'button,focus-chart', 'shot,start',
      'button,chart-interval-trigger', 'shot,interval-menu', 'button,chart-interval-4h', 'wait,120', ...actions, 'wait,2200', 'shot,settled',
      ...(name === 'attach' ? [] : mark), 'assert,counts,0,1,1,0,0', 'wait,300', 'shot,marked',
    ], {stdio:'inherit', timeout:45000, env:{...process.env, API_AUTH_TOKEN:randomUUID(), API_PORT:String(port),
      HRAFN_DESKTOP_SESSIONS:session, HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_STATE_DIR:state}});
    const [code, signal] = await once(child, 'exit');
    assert.equal(code, 0, `${name} ${signal}`);
    assert.equal(writes, 0);
    assert.deepEqual(received, expected === '15m' ? ['1h','4h','15m'] : ['1h','4h']);
    assert.deepEqual(completed, expected === '15m' ? ['1h','15m','4h'] : ['1h','4h']);
    const {draft, pending} = JSON.parse(await readFile(resolve(state, `127.0.0.1-${port}`, `${session}.json`), 'utf8'));
    assert.deepEqual(pending, []);
    assert.equal(draft.discussion.interval, expected);
    assert.equal(draft.discussion.as_of_ms, cutoff);
    const [line] = draft.discussion.annotations;
    assert.equal(draft.discussion.annotations.length, 1);
    assert.equal(line.kind, 'horizontal_line');
    const [duration, price] = feeds.get(expected);
    assert.equal(line.start_ms % duration, 0);
    assert(BigInt(line.price) >= price-130n && BigInt(line.price) <= price+150n);
    console.log(name, {received, completed, interval:expected, price:line.price, writes});
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

await replay_switch_for_tests('return', ['button,chart-interval-trigger', 'button,chart-interval-1h'], '1h');
await replay_switch_for_tests('overtake', ['button,chart-interval-trigger', 'button,chart-interval-15m'], '15m');
await replay_switch_for_tests('attach', mark, '1h');
