// Run from desktop/ after building the replay-gpu window example.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';

const state = await mkdtemp(resolve('target/instruments-'));
console.log(state);
const session = randomUUID();
const token = randomUUID();
let cutoff = Math.floor(Date.now()/86_400_000)*86_400_000;
const durations = {'15m':900_000, '1h':3_600_000, '4h':14_400_000, '1d':86_400_000};
const values = {BTC:'51892', ETH:'1588.5', SOL:'9.1234'};
let releaseEth;
let holdEth = true;
let failNextFourHour = true;
let writes = 0;
const posted = [];
const messages = [];
const requests = [];
const server = createServer(async (req, res) => {
  const {pathname, searchParams: params} = new URL(req.url,'http://127.0.0.1');
  const send = (body, status=200) => {
    res.writeHead(status, {'content-type':'application/json'});
    res.end(JSON.stringify(body));
  };
  if (req.headers.authorization !== `Bearer ${token}`) return send({},401);
  if (req.method === 'POST' && pathname === '/v1/messages') {
    assert.equal(params.get('scope'), `session:${session}`);
    let bytes = '';
    for await (const part of req) bytes += part;
    const body = JSON.parse(bytes);
    posted.push(body);
    const seq = posted.length;
    const event_ref = randomUUID();
    messages.push({session_ref:session, seq, event_ref, request_id:req.headers['idempotency-key'],
      text:body.text, discussion:body.discussion ?? null, received_at_ms:cutoff + seq*1000,
      result:{state:'reply', text:'已收件'}});
    return send({schema_version:1, kind:'accepted', event_ref, seq, scope_ref:`session:${session}`},201);
  }
  if (req.method !== 'GET') { ++writes; return send({},405); }
  if (pathname === `/v1/sessions/${session}/messages`) {
    return send({schema_version:1, session_ref:session, name:'标的切换', messages, next_before:null});
  }
  if (pathname.startsWith('/v1/results/')) {
    const row = messages.find(m => pathname.endsWith(`/${m.request_id}`));
    return row ? send({schema_version:1, kind:'result', event_ref:row.event_ref, ...row.result}) : send({},404);
  }
  if (pathname !== '/v1/market/candles') return send({},404);
  const instrument = params.get('instrument');
  const interval = params.get('interval');
  const step = durations[interval];
  const price = values[instrument];
  const n = Number(params.get('limit'));
  const end = Number(params.get('as_of_ms') ?? cutoff);
  assert(step && price && n>0 && n<=100);
  if (!params.has('as_of_ms')) requests.push(`${instrument}/${interval}`);
  const respond = () => send({
    kind:'candles', venue:'hyperliquid', network:'MAINNET', instrument, instrument_type:'perpetual',
    basis:'perpetual_trade_ohlcv', interval, as_of_ms:end, observed_at_ms:cutoff, requested_count:n,
    status:'current', source_time_ms:end, forming_excluded:false, missing_count:0,
    candles:Array.from({length:n}, (_,i) => ({
      open_time_ms:end-(n-i)*step, close_time_ms:end-(n-i-1)*step,
      open:price, high:price, low:price, close:price, volume:'2.5',
    })),
  });
  if (instrument==='ETH' && holdEth && !params.has('as_of_ms')) {
    holdEth = false;
    releaseEth = respond;
  } else if (interval==='4h' && failNextFourHour && !params.has('as_of_ms')) {
    failNextFourHour = false;
    send({},503);
  } else respond();
});
server.listen(0, '127.0.0.1');
await once(server,'listening');
const port = server.address().port;
const pair = symbol => ['button,chart-instrument',`button,${symbol}`];
const menu = 'button,indicator-trigger';
const indicators = ['study-sma','study-boll','study-rsi','study-macd'].map(id=>`button,${id}`);
const presets = ['sma-length','boll-range','rsi-length','macd-length'].map(id=>`button,${id}`);
const dismiss = 'click,681,80';
const composer = 'click,325,704';

// The focused Metal frame is 1184 x 784 points. With both oscillator panes open,
// the price panel is about 271 points tall and the flat SOL candle paints at y=351.
const lineY = 351;
const dragY = lineY - 54;
const solTicks = BigInt(values.SOL.replace('.',''));
// A flat candle gets a 20-tick minimum range. Its visible padding is 30% of
// that range divided by 0.7, so this drag moves round(54 * 20 * 3 / (271 * 7)) ticks.
const dragTicks = BigInt(Math.round((lineY - dragY) * 20 * 3 / (271 * 7)));
const editedTicks = solTicks + dragTicks;
const editedPrice = `${editedTicks / 10_000n}.${(editedTicks % 10_000n).toString().padStart(4,'0')}`;

function assert_flat_sol_readings(readings) {
  // All fixture closes are identical, so each average and both bands equal the
  // close, RSI is neutral, and subtracting either pair of EMAs yields zero.
  const close = Number(values.SOL);
  assert(Math.abs(readings.sma-close)<1e-10);
  assert.equal(readings.bands.length,2);
  for (const band of readings.bands) assert(Math.abs(band-close)<1e-10);
  assert.equal(readings.rsi,50);
  assert.equal(readings.macd,0);
  assert.equal(readings.signal,0);
  assert.equal(readings.histogram,0);
}
async function run(name, offline, body) {
  const env = {...process.env, HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_STATE_DIR:state};
  if (offline) {
    delete env.API_AUTH_TOKEN;
    delete env.HRAFN_DESKTOP_SESSIONS;
  } else {
    Object.assign(env,{API_AUTH_TOKEN:token,API_PORT:String(port),HRAFN_DESKTOP_SESSIONS:session});
  }
  const child = spawn('target/debug/examples/window', [...(offline ? [] : ['--watch']),'--gpu',resolve(state,name),'--stdin'],
    {env,stdio:['pipe','pipe','inherit'],timeout:120_000});
  const exit = once(child,'exit');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  async function inspect(...actions) {
    for (const cmd of [...actions,'inspect-chart']) child.stdin.write(`${cmd}\n`);
    for (;;) {
      const {value,done} = await lines.next();
      assert(!done,`window stopped in ${name}`);
      if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
    }
  }
  async function chart(symbol, interval, ...actions) {
    let s = await inspect(...actions);
    const deadline = Date.now()+15_000;
    while ((!s.ready || s.loading || !s.chart) && Date.now()<deadline) {
      await delay(140);
      s=await inspect();
    }
    assert(s.ready && !s.loading && s.chart,JSON.stringify(s));
    assert.equal(s.chart.instrument,symbol);
    assert.equal(s.chart.interval_ms,durations[interval]);
    if (!offline) assert.equal(s.chart.last_close,values[symbol]);
    return s.chart;
  }
  try { await body(chart,inspect); }
  finally {
    child.stdin.end();
    const [code,signal]=await exit;
    assert.equal(code,0,`${name} ${signal}`);
  }
}
try {
  let saved;
  await run('switch',false,async (chart,inspect)=>{
    await chart('BTC','1h');
    const pending = await inspect('button,focus-chart',...pair('ETH'),'wait,150');
    assert(pending.loading && pending.chart.instrument==='BTC');
    assert(releaseEth);
    const sol=await chart('SOL','1h',...pair('SOL'));
    assert.equal(sol.readings,null);
    releaseEth();
    await chart('SOL','1h','wait,650','shot,sol');
    assert.deepEqual(requests.slice(0,3),['BTC/1h','ETH/1h','SOL/1h']);
    const s=await chart('SOL','1h',menu,...indicators,...presets,'shot,menu',dismiss,'shot,studies');
    for(const key of ['average_period','band_width','rsi_period','macd_periods']) assert.equal(s.indicators[key],'short');
    assert_flat_sol_readings(s.readings);
    const scaled=await chart('SOL','1h','down,1134,260','drag,1134,284','up,1134,284');
    assert(scaled.manual_price_range);
    const panned=await chart('SOL','1h','down,430,630','drag,535,645','up,535,645','shot,pan');
    assert(panned.visible[0]<s.visible[0]);
    assert.deepEqual(panned.manual_price_range,scaled.manual_price_range);
    const failed=await chart('SOL','1h','double,1134,260','button,chart-interval-trigger', 'button,chart-interval-4h','wait,300','shot,failed');
    assert.equal(failed.manual_price_range,null);
    assert.deepEqual(failed.indicators,s.indicators);
    assert.equal(failNextFourHour,false);
    const other=await chart('SOL','4h','button,chart-interval-trigger', 'button,chart-interval-4h');
    assert.equal(requests.filter(r=>r==='SOL/4h').length,2);
    assert.equal(other.readings,null);
    const back=await chart('SOL','1h','button,chart-interval-trigger', 'button,chart-interval-1h');
    assert.deepEqual(back.indicators,s.indicators);
    assert.deepEqual(back.visible,panned.visible);
    const mark=await chart('SOL','1h','button,水平线 · 单击标出支撑或阻力',`click,665,${lineY}`,'shot,mark');
    assert.equal(mark.attachments,1);
    const snapped=mark.annotations[0];
    assert.equal(snapped.price,values.SOL);
    assert.equal(snapped.start_ms % durations['1h'],0);
    const edited=await chart('SOL','1h',`down,840,${lineY}`,`drag,840,${dragY}`,`up,840,${dragY}`,'shot,edited');
    saved=edited.annotations[0];
    assert.equal(edited.attachments,1);
    assert.deepEqual(saved,{...snapped,price:editedPrice});
    const blocked=await chart('SOL','1h',...pair('BTC'),'wait,300','shot,blocked');
    assert.deepEqual(blocked.annotations,[saved]);
    assert.equal(blocked.attachments,1);
    assert.equal(requests.filter(r=>r==='BTC/1h').length,1);
  });
  const file=resolve(state,`127.0.0.1-${port}`,`${session}.json`);
  const disk=JSON.parse(await readFile(file,'utf8'));
  assert.equal(disk.draft.discussion.instrument,'SOL');
  assert.deepEqual(disk.draft.discussion.annotations,[saved]);
  assert.equal(disk.draft.discussion.interval,'1h');
  assert.equal(disk.draft.discussion.as_of_ms,cutoff);
  assert.equal(posted.length,0);
  await run('reopen',false,async (chart,inspect)=>{
    const restored=await chart('SOL','1h');
    assert.equal(restored.attachments,1);
    assert.deepEqual(restored.annotations,[saved]);
    assert.equal(restored.indicators.rsi_period,'short');
    assert_flat_sol_readings(restored.readings);
    await chart('SOL','1h','shot,restored','button,restore-layout','shot,narrow');
    const sent=await chart('SOL','1h',composer,'commit,核对标注','key,enter','wait,850','shot,sent');
    assert.equal(sent.attachments,0);
    assert.deepEqual(posted[0].discussion,disk.draft.discussion);
    assert.equal(posted[0].chart_context.instrument,'SOL');
    holdEth=true;
    const pending=await inspect(...pair('ETH'),'wait,160','shot,pending');
    assert(pending.loading && pending.chart.instrument==='SOL' && !holdEth);
    await inspect(composer,'commit,给当前图画支撑线','key,enter','wait,550','shot,sending');
    assert.equal(posted.length,2);
    assert.equal(posted[1].discussion,undefined);
    assert.equal(posted[1].chart_context.instrument,'SOL');
    assert.equal(posted[1].chart_context.interval,'1h');
    releaseEth();
    const eth=await chart('ETH','1h','wait,360','shot,eth');
    assert.equal(eth.user_marks,0);
    assert.equal(eth.readings,null);
    await chart('ETH','1h','down,700,350','drag,650,350','up,650,350','assert,layout,0,530');
    await chart('SOL','1h',...pair('SOL'));
    await chart('SOL','1h','assert,layout,0,480');
  });
  cutoff += durations['1h'];
  await run('history',false,async (chart,inspect)=>{
    await chart('SOL','1h');
    await chart('SOL','1h','assert,layout,0,480');
    holdEth=true;
    const pending=await inspect(...pair('ETH'),'wait,140');
    assert(pending.loading && pending.chart.instrument==='SOL' && !holdEth);
    const opening=await inspect('button,snapshot-0','wait,300','shot,history-opening');
    assert(opening.history);
    releaseEth();
    const snapshot=await chart('SOL','1h','wait,380','shot,history-ready');
    assert.equal(snapshot.as_of_ms,posted[0].discussion.as_of_ms);
    assert.equal(snapshot.last_ms+durations['1h'],snapshot.as_of_ms);
    assert.equal(snapshot.forming,null);
    const returning=await inspect('button,restore');
    assert.equal(returning.history,false);
    const current=await chart('ETH','1h','shot,returned');
    await chart('ETH','1h','assert,layout,0,530');
    assert.equal(current.as_of_ms,cutoff);
    assert.equal(current.user_marks,0);
    assert.equal(posted.length,2);
  });
  await run('offline-frames',true,async chart=>{
    await chart('BTC','1h','button,focus-chart');
    for(const symbol of ['BTC','ETH','SOL']) {
      await chart(symbol,'1h',...pair(symbol));
      for (const interval of ['15m','4h','1d','1h']) {
        const c=await chart(symbol,interval,'button,chart-interval-trigger',`button,chart-interval-${interval}`);
        assert(c.bars>100 && c.ordered && !c.forming);
      }
    }
    await chart('SOL','1h',menu,...indicators,dismiss,'shot,offline');
  });
  assert.equal(writes,0);
  console.log('PASS', {requests, price:saved.price, messages:posted.length, unexpectedWrites:writes, offlineCharts:12});
} finally {
  server.close();
  server.closeAllConnections();
}
