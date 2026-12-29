// Run from desktop after cargo build --locked --features progress-replay,replay-gpu --example window.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';

const root = await mkdtemp(resolve('target/decision-review-'));
const [session_ref, episode_ref, event_ref, item_ref, view_ref, token] = Array.from({length:6}, () => randomUUID());
const hour = 3600000, t = Date.UTC(2025, 6, 8, 10);
const text = '等待回踩，限价入场。';
const session = {session_ref, name:'BTC 计划复核', schema_version:1};
const rows = [
  {kind:'system_version', revision:3, text:'单次风险控制在预算内。'},
  {kind:'discussion', role:'user', seq:1, refs:{event_ref}, text},
  {kind:'proposal', episode_ref, refs:{item_ref, view_ref}, text:'BTC buy 0.5 BTC', plan:{market:'BTC',method:{kind:'limit',price:'50100'}}},
  {kind:'decision', episode_ref, text:'order · 批准已受理'},
  {kind:'basis', episode_ref, at_ms:t, text:'迟到证据 · 成交量放大'},
  {kind:'fill', episode_ref, refs:{item_ref,view_ref}, market:'BTC', limit_price:'50100', fee:'1.25', fee_asset:'USDC', text:'模拟成交 BTC buy 0.5 @ 50099 · 符合限价'},
].map((e,i) => ({refs:{}, at_ms:t+i*hour, known_at_ms:t+i*hour, ...e}));
const reads = [];
let writes = 0, chart = false, returnedLate = false;
const server = createServer((req,res) => {
  const {pathname,searchParams:q} = new URL(req.url,'http://127.0.0.1');
  const send = (body,status=200) => {
    res.writeHead(status,{'content-type':'application/json'});
    res.end(JSON.stringify(body));
  };
  if (req.method !== 'GET') { ++writes; return send({},405); }
  assert.equal(req.headers.authorization,`Bearer ${token}`);
  const base = `/v1/sessions/${session_ref}`;
  if (pathname === `${base}/review`) {
    assert(q.has('as_of_ms'));
    const cutoff = Number(q.get('as_of_ms')), round = q.get('episode_ref');
    if (round) assert.equal(round,episode_ref);
    const timeline = rows.filter(e => e.known_at_ms <= cutoff && (!round || e.episode_ref === round || e.kind === 'system_version'));
    reads.push({cutoff, round:!!round, kinds:timeline.map(e=>e.kind)});
    const episodes = cutoff < t+hour ? [] : [{episode_ref, started_at_ms:t+hour, known_at_ms:t+hour, system_version:{revision:3}}];
    const page = {session_ref, as_of_ms:cutoff, episodes, timeline};
    if (reads.length === 12) return setTimeout(() => { returnedLate = true; send(page); }, 850);
    if (reads.length >= 13) return send({},403);
    return send(page);
  }
  if (pathname === `${base}/messages`) return send({...session,next_before:null,messages:[{
    session_ref,seq:1,event_ref,request_id:'review-sample',received_at_ms:t+hour,text,result:{state:'reply',text:'已记录。'},
  }]});
  if (pathname === '/v1/results/review-sample') return send({schema_version:1,kind:'result',event_ref,state:'reply',text:'已记录。'});
  if (pathname === base) return send({schema_version:1,kind:'session_history_page',session_ref,next_cursor:null,watches:[],follow_up:[]});
  if (pathname === '/v1/market/candles') {
    const as_of_ms = Number(q.get('as_of_ms') ?? t+10*hour), limit = Number(q.get('limit'));
    if (as_of_ms === t+5*hour) chart = true;
    return send({kind:'candles',venue:'hyperliquid',network:'MAINNET',instrument:'BTC',instrument_type:'perpetual',interval:'1h',
      basis:'perpetual_trade_ohlcv',as_of_ms,observed_at_ms:t+10*hour,requested_count:limit,status:'current',source_time_ms:as_of_ms,
      forming_excluded:false,missing_count:0,candles:Array.from({length:limit},(_,i)=>({open_time_ms:as_of_ms-(limit-i)*hour,
        close_time_ms:as_of_ms-(limit-i-1)*hour,open:'50000',close:i%2?'50099':'49980',low:'49950',high:'50100',volume:'20'}))});
  }
  return send({},404);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const steps = [
  'wait,1300','shot,session','button,workspace-more','wait,220','button,decision-review','wait,350','shot,timeline',
  'button,review-mask-3','wait,350','no-button,review-mask-4','no-button,review-chart-5','shot,masked',
  'button,review-source-1','wait,350','shot,source','button,review-back','wait,350',
  'button,review-reveal','wait,350','shot,revealed','button,review-chart-5','wait,550','shot,chart',
  'button,review-back','wait,350','button,review-round-0','wait,350','no-button,review-source-1','shot,episode',
  'button,review-mask-0','wait,350','no-button,review-round-0','shot,before-episode',
  'button,review-reveal','wait,350','button,review-source-1','wait,350','no-button,review-exit','shot,jump',
  'button,workspace-more','wait,220','button,decision-review','wait,350','button,review-all','wait,120','no-button,review-chart-5','shot,loading','button,review-exit',
  'button,workspace-more','wait,220','button,decision-review','wait,1200','no-button,review-chart-5','no-button,review-mask-0','shot,denied',
];
console.log(root);
const child = spawn('target/debug/examples/window',['--watch','--gpu',resolve(root,'frames'),...steps],{
  stdio:'inherit',env:{...process.env,API_PORT:String(server.address().port),API_AUTH_TOKEN:token,
    HRAFN_DESKTOP_SESSIONS:session_ref,HRAFN_DESKTOP_BACKGROUND:'1',HRAFN_DESKTOP_STATE_DIR:root},
});
const timer = setTimeout(()=>child.kill(),45000);
try {
  const [code,signal] = await once(child,'exit');
  assert.equal(code,0,String(signal));
  assert.equal(reads.length,13);
  assert.deepEqual(reads[8],{cutoff:t,round:false,kinds:['system_version']});
  for (const read of reads.slice(1,4)) {
    assert.equal(read.cutoff,t+3*hour);
    assert.deepEqual(read.kinds,['system_version','discussion','proposal','decision']);
  }
  assert.deepEqual(reads[4].kinds.slice(-2),['basis','fill']);
  assert(reads[7].round && returnedLate && chart);
  assert.equal(writes,0);
  const frame = name => readFile(resolve(root,'frames',`${name}.png`));
  assert(!(await frame('masked')).equals(await frame('revealed')));
  console.log('Metal replay passed', {reads:reads.length,writes,chart,returnedLate});
} finally {
  clearTimeout(timer);
  server.close();
  server.closeAllConnections();
}
