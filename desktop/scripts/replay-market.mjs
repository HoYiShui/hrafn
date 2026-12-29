// Run in desktop/ after building --features replay-gpu --example window.
// This fixture drives authenticated loopback reads and native GPUI input and painting.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';

const hour = 3_600_000;
const origin = Math.floor(Date.now() / hour) * hour;
const session = randomUUID();
const token = randomUUID();
const state = await mkdtemp(resolve('target/market-replay-'));
const frames = resolve(state, 'frames');
const timeline = {bucket: origin, cutoff: origin, price: 52_000, volume: '5.25', offline: false, releaseOlder: null};
let olderRequests = 0;
let liveReads = 0;
let authenticatedReads = 0;
let denied = 0;
const historyOnly = process.argv.includes('--history');
const oldAnchor = origin - 450 * hour;
const snapshotCutoff = origin + 12_345;
const messages = historyOnly ? [{
  session_ref:session, event_ref:randomUUID(), request_id:randomUUID(), seq:1,
  text:'对照两条历史水平线', received_at_ms:snapshotCutoff + 1,
  discussion:{venue:'hyperliquid',network:'MAINNET',instrument:'BTC',instrument_type:'perpetual',interval:'1h',
    as_of_ms:snapshotCutoff,annotations:[
      {kind:'horizontal_line',start_ms:origin-hour,price:'51001'},
      {kind:'horizontal_line',start_ms:oldAnchor,price:'51180'},
    ]},
  result:{state:'reply',text:'已收件'},
}] : [];

function candle(open, price, volume) {
  return {open_time_ms:open, close_time_ms:open + hour,
    open:String(price - 90), high:String(price + 130), low:String(price - 230), close:String(price), volume};
}

function closedPage(end, limit) {
  const bars = Array.from({length:limit}, (_, i) => end - (limit - i) * hour)
    .filter(open => open < timeline.cutoff)
    .map(open => candle(open, open >= origin ? 51_780 : 51_000 + (open / hour % 21) * 15, '2.5'));
  const sourceTime = bars.at(-1)?.close_time_ms ?? null;
  return {kind:'candles', venue:'hyperliquid', network:'MAINNET', instrument:'BTC', instrument_type:'perpetual',
    basis:'perpetual_trade_ohlcv', interval:'1h', as_of_ms:end, observed_at_ms:Math.max(end, timeline.cutoff) + 1000,
    requested_count:limit, status:sourceTime === null ? 'missing' : sourceTime === end ? 'current' : 'stale',
    source_time_ms:sourceTime, forming_excluded:false, missing_count:limit - bars.length, candles:bars};
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (body, code = 200) => {
    res.writeHead(code, {'Content-Type':'application/json'});
    res.end(JSON.stringify(body));
  };
  if (req.method !== 'GET' || req.headers.authorization !== `Bearer ${token}`) {
    ++denied;
    return send({}, 403);
  }
  ++authenticatedReads;
  if (url.pathname === `/v1/sessions/${session}/messages`) {
    return send({schema_version:1, session_ref:session, name:'模拟行情回放', messages, next_before:null});
  }
  if (historyOnly && url.pathname === `/v1/results/${messages[0].request_id}`) {
    return send({schema_version:1,kind:'result',event_ref:messages[0].event_ref,...messages[0].result});
  }
  if (url.pathname === '/v1/market/live') {
    ++liveReads;
    assert.equal(url.searchParams.get('instrument'), 'BTC');
    assert.equal(url.searchParams.get('interval'), '1h');
    if (timeline.offline) return send({}, 503);
    return send({kind:'live_candle', instrument:'BTC', interval:'1h', status:'live',
      observed_at_ms:timeline.bucket + 60_000 + liveReads, candle:candle(timeline.bucket, timeline.price, timeline.volume)});
  }
  if (url.pathname !== '/v1/market/candles') return send({}, 404);
  const end = Number(url.searchParams.get('as_of_ms') ?? origin);
  const limit = Number(url.searchParams.get('limit'));
  if (end <= origin - 400 * hour) {
    ++olderRequests;
    if (!historyOnly && olderRequests === 1) {
      timeline.releaseOlder = () => send(closedPage(end, limit));
      return;
    }
  }
  return send(closedPage(end, limit));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
const window = process.env.HRAFN_REPLAY_WINDOW ?? 'target/debug/examples/window';
const child = spawn(window, ['--watch', '--gpu', frames, '--stdin'], {
  stdio:['pipe','pipe','inherit'], timeout:60_000,
  env:{...process.env, API_AUTH_TOKEN:token, API_PORT:String(port), HRAFN_DESKTOP_SESSIONS:session,
    HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_STATE_DIR:state},
});
const exited = once(child, 'exit');
const output = createInterface({input:child.stdout})[Symbol.asyncIterator]();

function dispatch(...commands) {
  for (const command of commands) child.stdin.write(`${command}\n`);
}

async function inspect() {
  dispatch('inspect-chart');
  for (;;) {
    const {value, done} = await output.next();
    assert(!done, 'native replay exited before reporting chart state');
    if (value.startsWith('CHART ')) return JSON.parse(value.slice(6)).chart;
    console.log(value);
  }
}

async function waitFor(test, description) {
  const stop = Date.now() + 18_000;
  let chart;
  do {
    chart = await inspect();
    if (chart && test(chart)) return chart;
    await delay(150);
  } while (Date.now() < stop);
  assert.fail(`${description}: ${JSON.stringify({chart, liveReads, authenticatedReads, olderRequests})}`);
}

async function verify_history_for_tests() {
  dispatch('shot,attachments', 'button,snapshot-1');
  const history = await waitFor(chart => chart.first_ms < oldAnchor, 'second annotation outside initial page');
  assert.equal(history.as_of_ms, snapshotCutoff);
  assert.equal(history.forming, null);
  assert(history.ordered && history.last_ms > oldAnchor && history.last_ms + hour <= snapshotCutoff);
  assert(history.visible[0] < oldAnchor && oldAnchor < history.visible[1]);
  assert(olderRequests > 0);
  dispatch('shot,old-annotation', 'button,restore');
  const returned = await waitFor(chart => chart.forming?.[0] === origin, 'return to the original live chart');
  assert.equal(returned.bars, 400);
  assert.equal(denied, 0);
  console.log(JSON.stringify({frames, oldAnchor, snapshotCutoff, history, returned:returned.bars}));
}

async function verify_live_for_tests() {
  dispatch('button,focus-chart', 'shot,initial');
  const initial = await inspect();
  assert.equal(initial.as_of_ms, origin);
  assert.deepEqual(initial.forming, [origin, 52_000, 5.25]);

  timeline.price = 52_260;
  timeline.volume = '8.125';
  const tick = await waitFor(chart => chart.forming?.[1] === timeline.price, 'live tick');
  assert.deepEqual(tick.forming, [origin, 52_260, 8.125]);
  assert.equal(tick.as_of_ms, initial.as_of_ms);
  assert.deepEqual(tick.visible, initial.visible);
  dispatch('shot,tick', 'button,水平线 · 单击标出支撑或阻力', 'click,700,380');
  const drawn = await waitFor(chart => chart.attachments === 1, 'user drawing');
  assert.equal(drawn.as_of_ms, origin);

  timeline.bucket += hour;
  timeline.price = 52_300;
  const previousReads = liveReads;
  await waitFor(chart => liveReads > previousReads + 1 && chart.forming?.[0] === origin, 'provisional hold');
  dispatch('shot,unconfirmed');
  timeline.cutoff = timeline.bucket;
  const closed = await waitFor(chart => chart.forming?.[0] === timeline.bucket, 'boundary reconciliation');
  assert.equal(closed.last_ms, origin);
  assert.equal(closed.as_of_ms, origin + hour);
  assert.equal(closed.bars, initial.bars + 1);
  assert(closed.ordered);
  dispatch('shot,closed');

  timeline.offline = true;
  timeline.cutoff += 3 * hour;
  timeline.bucket = timeline.cutoff;
  await delay(1400);
  dispatch('shot,stale');
  timeline.offline = false;
  const recovered = await waitFor(chart => chart.forming?.[0] === timeline.bucket, 'reconnected live bar');
  assert.equal(recovered.bars, closed.bars + 3);
  assert.equal(recovered.last_ms, timeline.cutoff - hour);
  assert(recovered.ordered);
  dispatch('shot,reconnected');
  const persisted = JSON.parse(await readFile(resolve(state, `127.0.0.1-${port}`, `${session}.json`), 'utf8'));
  assert.equal(persisted.draft.discussion.as_of_ms, origin);

  // Drag in the real native plot with HTTP held at the first old page.
  for (let i = 0; i < 4 && olderRequests === 0; ++i) {
    dispatch('down,160,285', 'drag,1080,285', 'up,1080,285');
    await inspect();
    await delay(1150);
  }
  assert.equal(olderRequests, 1);
  assert(timeline.releaseOlder);
  dispatch('shot,left-before');
  const anchor = await inspect();
  timeline.releaseOlder();
  const older = await waitFor(chart => chart.bars >= recovered.bars + 100, 'older page');
  assert.equal(older.first_ms, recovered.first_ms - 100 * hour);
  assert.deepEqual(older.visible, anchor.visible);
  assert(older.ordered);
  dispatch('shot,left-after');
  await inspect();
  assert.equal(denied, 0);
  assert(authenticatedReads > 10);
  assert.notDeepEqual(await readFile(resolve(frames, 'initial.png')), await readFile(resolve(frames, 'tick.png')));
  assert.notDeepEqual(await readFile(resolve(frames, 'left-before.png')), await readFile(resolve(frames, 'left-after.png')));
  console.log(JSON.stringify({frames, authenticatedReads, initial:initial.bars, closed:closed.bars,
    recovered:recovered.bars, older:older.bars, visible:older.visible, draft_cutoff:persisted.draft.discussion.as_of_ms}));
}

try {
  await waitFor(chart => chart.bars === 400 && chart.forming?.[0] === origin, 'initial live bar');
  if (historyOnly) await verify_history_for_tests();
  else await verify_live_for_tests();
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
} finally {
  child.kill();
  server.closeAllConnections();
  server.close();
}
