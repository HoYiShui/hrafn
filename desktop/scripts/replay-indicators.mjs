// From desktop/ after cargo build --locked --features replay-gpu --example window
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';

const output = await mkdtemp(resolve('target/indicator-metal-'));
console.log(output);
const session = randomUUID(), token = randomUUID();
const recorded = process.argv[2] ? JSON.parse(await (await import('node:fs/promises')).readFile(process.argv[2], 'utf8')) : null;
const end = recorded ? recorded.BTC.at(-1).close_time_ms : Date.UTC(2025, 0, 1), hour = 3600000;
if (recorded) {
  for (const symbol of ['BTC','ETH']) {
    const bars = recorded[symbol];
    assert.equal(bars.length,400);
    bars.forEach((b,i) => {
      assert.equal(b.open_time_ms,end-(400-i)*hour);
      assert.equal(b.close_time_ms,b.open_time_ms+hour);
    });
  }
  console.log('Recorded market through',new Date(end).toISOString(),'with one injected ETH gap');
}
const samples = [];
let writes = 0;
function candle(symbol, time) {
  const k = (end-time)/hour;
  if (symbol === 'ETH' && k === 4) return null;
  if (recorded) return recorded[symbol][399-k];
  const close = (symbol === 'BTC' ? 50000 : 2400) + Math.round(150*Math.sin(k/3)) + (k ? 0 : 900);
  return {open_time_ms:time-hour, close_time_ms:time, open:String(close-3), close:String(close),
    high:String(close+12+k%5), low:String(close-8), volume:String(k ? 10+k%7 : 10000)};
}
const server = createServer((req,res) => {
  const {pathname,searchParams:q} = new URL(req.url,'http://127.0.0.1');
  function send(data,status=200) {
    res.writeHead(status,{'content-type':'application/json'});
    res.end(JSON.stringify(data));
  }
  if (req.method !== 'GET') { ++writes; return send({},405); }
  if (pathname === `/v1/sessions/${session}/messages`) return send({schema_version:1,session_ref:session,name:'指标验证',messages:[],next_before:null});
  if (pathname !== '/v1/market/candles') return send({},404);
  const instrument = q.get('instrument'), n = Number(q.get('limit')), t = Number(q.get('as_of_ms') ?? end);
  const candles = Array.from({length:n},(_,i)=>candle(instrument,t-(n-1-i)*hour)).filter(Boolean);
  send({kind:'candles',venue:'hyperliquid',network:'MAINNET',instrument,instrument_type:'perpetual',
    basis:'perpetual_trade_ohlcv',interval:'1h',as_of_ms:t,observed_at_ms:end,requested_count:n,status:'current',
    source_time_ms:t,forming_excluded:false,missing_count:n-candles.length,candles});
});

// Independent batch reference. Start from the candle timestamps, never from chart readings.
const sum = xs => xs.reduce((a,b)=>a+b,0);
const mean = xs => sum(xs)/xs.length;
function smooth(xs,n,alpha) {
  const out = [mean(xs.slice(0,n))];
  for (const x of xs.slice(n)) out.push((1-alpha)*out.at(-1)+alpha*x);
  return out;
}
function verify(c,rsi=11) {
  assert.equal(c.instrument,'BTC');
  assert.equal(c.last_ms+hour,c.as_of_ms);
  assert.equal(c.first_ms+c.bars*hour,c.as_of_ms);
  const bars = Array.from({length:c.bars},(_,i)=>candle('BTC',c.first_ms+(i+1)*hour));
  const prices = bars.map(b=>+b.close);
  const moves = prices.slice(1).map((v,i)=>v-prices[i]);
  const wilder = (xs,n) => smooth(xs,n,1/n).at(-1);
  const up = wilder(moves.map(x=>Math.max(0,x)),rsi);
  const down = wilder(moves.map(x=>Math.max(0,-x)),rsi);
  const tr = bars.map((b,i)=>Math.max(b.high-b.low,Math.abs(b.high-prices[i-1] || 0),Math.abs(b.low-prices[i-1] || 0)));
  const window = bars.slice(-13);
  const typical = b => (+b.high + +b.low + +b.close)/3;
  const fast = smooth(prices,8,2/9).slice(9);
  const lines = smooth(prices,17,2/18).map((v,i)=>fast[i]-v);
  const macd = lines.at(-1), signal = smooth(lines,6,2/7).at(-1);
  const sma = mean(prices.slice(-16));
  const radius = 1.75*Math.sqrt(mean(prices.slice(-16).map(x=>(x-sma)**2)));
  const expected = {ema:smooth(prices,1,2/18).at(-1), atr:wilder(tr,12), rsi:100-100/(1+up/down),
    vwap:sum(window.map(b=>typical(b)*b.volume))/sum(window.map(b=>+b.volume)),
    volume_ma:mean(bars.slice(-8).map(b=>+b.volume)), sma,bands:[sma-radius,sma+radius],macd,signal,histogram:macd-signal};
  const group = [5,14,31,89].map(n=>smooth(prices,1,2/(n+1)).at(-1));
  samples.at(-1).expected = {...expected,ema_group:group};
  group.forEach((v,i)=>assert(Math.abs(c.ema_group[i]-v)<1e-7));
  for (const [key,value] of Object.entries(expected)) {
    const actual = [c.readings[key]].flat();
    [value].flat().forEach((v,i)=>assert(typeof actual[i]==='number' && Math.abs(actual[i]-v)<1e-7,`${key} at ${c.as_of_ms}: ${actual[i]} vs ${v}`));
  }
}
function verifyGap(c) {
  assert.equal(c.bars,399);
  assert.equal(c.indicators.rsi_period.custom,3);
  assert.equal(c.readings.ema,null);
  // Only the four closes after the gap may seed Wilder RSI(3).
  const [a,b,d,e] = [3,2,1,0].map(k=>+candle('ETH',end-k*hour).close);
  const moves = [b-a,d-b,e-d];
  const total = sum(moves.map(Math.abs));
  const expected = total ? 100*sum(moves.map(x=>Math.max(0,x)))/total : 50;
  assert(Math.abs(c.readings.rsi-expected)<1e-10);
}
const edit = (i,v) => [`button,indicator-field-${i}`,'key,cmd-a',`commit,${v}`];
const pair = symbol => ['button,chart-instrument',`button,${symbol}`];
const menu = 'button,indicator-trigger', customize = 'button,indicator-edit', apply = 'button,indicator-apply';
const dismiss = 'click,580,120';
async function run(name,body) {
  const child = spawn('target/debug/examples/window',['--watch','--gpu',resolve(output,name),'--stdin'],{
    env:{...process.env,HRAFN_DESKTOP_BACKGROUND:'1',HRAFN_DESKTOP_STATE_DIR:output,HRAFN_DESKTOP_SESSIONS:session,
      API_PORT:String(server.address().port),API_AUTH_TOKEN:token},stdio:['pipe','pipe','inherit'],timeout:240000});
  const exit = once(child,'exit');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  async function inspect(...actions) {
    console.log(name,actions.join(' '));
    child.stdin.write([...actions,'inspect-chart',''].join('\n'));
    for (;;) {
      const {value,done} = await lines.next();
      assert(!done,'window closed');
      if (!value.startsWith('CHART ')) continue;
      const {chart,loading,trade_replay} = JSON.parse(value.slice(6));
      samples.push({name,actions,chart,loading,trade_replay});
      return chart;
    }
  }
  async function market(symbol,...actions) {
    let c = await inspect(...actions);
    for (let i=0;i<50 && (samples.at(-1).loading || c?.instrument!==symbol);i++) c=await inspect('wait,100');
    assert.equal(c?.instrument,symbol);
    assert(!samples.at(-1).loading);
    return c;
  }
  try { await body(inspect,market); }
  finally { child.stdin.end(); assert.equal((await exit)[0],0); }
}
server.listen(0,'127.0.0.1');
await once(server,'listening');
try {
  let saved;
  await run('edit',async (inspect,market)=>{
    await market('BTC');
    const before = await inspect('button,focus-chart',menu,...['ema-single','sma','boll','vol','rsi','macd','vwap','atr'].map(k=>`button,study-${k}`),customize,'shot,form');
    const invalid = await inspect(...edit(6,0),apply,'shot,invalid');
    assert.deepEqual(invalid.indicators,before.indicators);
    const fields = ['5/14/31/89',17,13,16,1.75,8,11,'8/17/6',12];
    saved = await inspect(...fields.flatMap((v,i)=>edit(i,v)),'shot,filled',apply,'shot,custom',dismiss,'shot,live');
    assert.deepEqual(saved.indicators.ema_group,[5,14,31,89]);
    verify(saved);
    const replay = await inspect('button,trade-replay','shot,cutoff');
    assert(samples.at(-1).trade_replay && replay.as_of_ms<end);
    verify(replay);
    const changed = await inspect(menu,customize,...edit(6,18),apply,dismiss,'shot,changed');
    assert.equal(changed.as_of_ms,replay.as_of_ms);
    verify(changed,18);
    for(let i=1;i<=3;i++) {
      const next = await inspect('button,replay-step',`shot,step-${i}`);
      assert.equal(next.as_of_ms,replay.as_of_ms+i*hour);
      verify(next,18);
    }
    verify(await inspect('button,replay-exit'));
    const eth = await market('ETH',...pair('ETH'));
    assert.equal(eth.readings,null);
    const gap = await inspect(menu,'button,study-rsi','button,study-ema-single',customize,...edit(6,3),apply,dismiss,'shot,gap');
    verifyGap(gap);
    verify(await market('BTC',...pair('BTC')));
    await inspect('wait,1000');
  });
  await run('reopen',async (inspect,market)=>{
    const reopened = await market('BTC');
    assert.deepEqual(reopened.indicators,saved.indicators);
    verify(reopened);
    await inspect('shot,reopened',menu,customize,'shot,restored',dismiss);
    const eth = await market('ETH',...pair('ETH'));
    verifyGap(eth);
  });
  assert.equal(writes,0);
  console.log('Verified',samples.filter(s=>s.expected).length,'Metal snapshots');
} finally {
  server.close();
  await writeFile(resolve(output,'states.json'),JSON.stringify(samples,null,2));
}
