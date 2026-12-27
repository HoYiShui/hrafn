// From desktop: mise exec -- node scripts/replay-study-samples.mjs [evidence.json] [output directory]
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';

const evidence = JSON.parse(await readFile(process.argv[2] ?? '../../Hrafn-Study-Live/second-r2/evidence.json','utf8'));
const {study, artifact} = evidence;
const [token, session_ref, event_ref, request_id] = Array.from({length:4}, () => randomUUID());
// Use disposable identities and a loopback-only, read-only Core fixture.
Object.assign(evidence,{session_ref});
study.task_ref = artifact.task_ref = event_ref;
const session = {session_ref,name:'选区研究'};
const message = {session_ref,event_ref,request_id,seq:1,text:'研究这段走势的历史相似样本。',result:{state:'reply',text:'研究已完成。'}};
const path = `/v1/sessions/${session_ref}`;
const seventh = name => artifact.results.find(r=>r.report.instrument===name).report.matches[6];
const btc = seventh('BTC');
const pages = artifact.results.find(r=>r.report.instrument==='BTC').data.pages;
study.highlights ??= artifact.results.map(({report:r})=>({instrument:r.instrument,samples:r.matches.length,
  median_24h_pct:r.after_24h.median_pct,median_7d_pct:r.after_7d.median_pct}));
const week = 7 * 86400000;
let mode = 'original';
const server = createServer((req,res)=>{
  assert.equal(req.method,'GET');
  assert.equal(req.headers.authorization,`Bearer ${token}`);
  const {pathname,searchParams} = new URL(req.url,'http://127.0.0.1');
  const send = (body,status=200)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify({schema_version:1,...body}));
  if (pathname==='/v1/sessions') return send({sessions:[session],market_studies:true});
  if (pathname===path+'/messages') return send({...session,messages:[message],next_before:null});
  if (pathname===`/v1/results/${request_id}`) return send({kind:'result',event_ref,...message.result});
  if (pathname===path+'/studies') return send({studies:[study]});
  if (pathname===path+'/studies/'+event_ref) {
    assert.equal(searchParams.get('revision'),String(study.revision));
    if (mode==='stale') return send({...evidence,artifact:{...artifact,revision:artifact.revision+1}});
    return send(evidence);
  }
  if (pathname==='/v1/market/candles') {
    if (searchParams.get('interval')==='4h') {
      const cutoff = Number(searchParams.get('as_of_ms') ?? pages[0].as_of_ms);
      const page = pages.find(p=>p.as_of_ms===cutoff);
      return page ? send(page) : send({},404);
    }
    const end = Number(searchParams.get('as_of_ms') ?? study.updated_at_ms);
    const hour = 3600000, source = Math.floor(end/hour)*hour;
    const requested_count = Number(searchParams.get('limit'));
    const candles = Array.from({length:requested_count},(_,i)=>{
      const open_time_ms = source-(requested_count-i)*hour;
      return {open_time_ms,close_time_ms:open_time_ms+hour,open:'42',close:'43',low:'41',high:'44',volume:'1'};
    });
    return send({kind:'candles',venue:'hyperliquid',network:'MAINNET',instrument:'BTC',instrument_type:'perpetual',
      basis:'perpetual_trade_ohlcv',interval:'1h',as_of_ms:end,observed_at_ms:end,requested_count,
      status:'current',source_time_ms:source,forming_excluded:end!==source,missing_count:0,candles});
  }
  send({},404);
});
execFileSync('cargo',['build','--locked','--offline','--features','replay-gpu,progress-replay','--example','window'],{stdio:'inherit'});
const root = resolve(process.argv[3] ?? '../../Hrafn-Next/replay');
await mkdir(root,{recursive:true});
const output = resolve(root,`samples-${Date.now()}`);
const state = await mkdtemp(resolve('target/sample-state-'));
server.listen(0,'127.0.0.1');
await once(server,'listening');
console.log(output);
const child = spawn('target/debug/examples/window',['--watch','--gpu',output,'--stdin'],{
  stdio:['pipe','pipe','inherit'],timeout:90000,env:{...process.env,API_AUTH_TOKEN:token,
    API_PORT:String(server.address().port),HRAFN_DESKTOP_SESSIONS:session_ref,
    HRAFN_DESKTOP_BACKGROUND:'1',HRAFN_DESKTOP_STATE_DIR:state}});
const exit = once(child,'exit');
const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
async function inspect(...steps) {
  child.stdin.write([...steps,'inspect-chart',''].join('\n'));
  for (;;) {
    const {value,done} = await lines.next();
    assert(!done,`window closed during ${steps.join(' ')}`);
    if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
  }
}
async function until(test,...steps) {
  const deadline = Date.now()+10000;
  let s = await inspect(...steps);
  while (!test(s)) {
    assert(Date.now()<deadline,`${test} ${s.ready} ${s.study_controls} ${s.chart?.bars}`);
    s = await inspect('wait,120');
  }
  return s;
}
function verify({chart:c,study_controls},name,revealed=false) {
  const m = seventh(name);
  const cutoff = m.end_ms + (revealed ? week : 0);
  assert.equal(c.instrument,name);
  assert.deepEqual(c.sample_window,[m.start_ms,m.end_ms]);
  assert.equal(c.as_of_ms,cutoff);
  assert.equal(c.last_ms+c.interval_ms,cutoff);
  assert(c.visible[1]<=cutoff && c.ordered);
  assert.equal(c.last_close.replace(/\.0+$/,''),(revealed?m.close_7d:m.close).replace(/\.0+$/,''));
  assert.equal(c.forming,null);
  assert.equal(c.user_marks,0);
  assert.deepEqual(c.agent_marks,[]);
  assert.deepEqual(c.fills,[]);
  assert(study_controls.includes(revealed?'study-hide':'study-reveal'));
  assert(!study_controls.some(id=>id.startsWith('study-copy-')));
}
const entry = 'study-replay-'+event_ref;
const open = async ()=>until(s=>s.study_controls.includes('study-rank-7'),'button,'+entry);
try {
  await until(s=>s.ready && s.chart?.bars && s.study_controls.includes(entry),'resize,1350,860');
  const original = await until(s=>s.chart?.interval_ms===14400000,'button,4h');
  await inspect('shot,01-study');
  await open();
  const blind = await inspect('button,study-rank-7','shot,02-btc-blind');
  verify(blind,'BTC');
  verify(await inspect('down,940,400','drag,180,400','up,180,400','scroll,800,360,180'),'BTC');
  const shown = await inspect('button,study-reveal','shot,03-btc-reveal');
  verify(shown,'BTC',true);
  assert.equal(shown.chart.bars-blind.chart.bars,week/blind.chart.interval_ms);
  verify(await inspect('button,study-coin-ETH','shot,04-eth-blind'),'ETH');
  verify(await inspect('button,study-reveal','shot,05-eth-reveal'),'ETH',true);
  verify(await inspect('button,study-hide'),'ETH');
  if (study.instruments.includes('SOL')) {
    verify(await inspect('button,study-coin-SOL','resize,1100,760','shot,06-sol-blind'),'SOL');
    verify(await inspect('button,study-reveal','shot,07-sol-reveal'),'SOL',true);
  } else {
    await inspect('no-button,study-coin-SOL');
  }
  const restored = await until(s=>s.study_controls.includes(entry),'button,study-back','resize,1350,860','shot,08-return');
  assert.equal(restored.chart.sample_window,null);
  // Change only hidden values in memory. The entire blind Metal frame must stay identical.
  assert.equal(restored.chart.interval_ms,original.chart.interval_ms);
  assert.equal(restored.chart.last_ms,original.chart.last_ms);
  const future = pages.flatMap(p=>p.candles).find(b=>b.open_time_ms===btc.end_ms);
  future.high = '9999999';
  btc.return_7d_pct = '999.999999';
  await open();
  verify(await inspect('button,study-rank-7','shot,09-hidden-control'),'BTC');
  const png = name=>readFile(resolve(output,name+'.png'));
  assert((await png('02-btc-blind')).equals(await png('09-hidden-control')),'blind pixels changed');
  mode = 'stale';
  await until(s=>s.study_controls.includes(entry),'button,study-back');
  await inspect('button,'+entry,'wait,600','no-button,study-reveal','shot,10-stale');
  await until(s=>s.study_controls.includes(entry),'key,escape');
  child.stdin.end();
  assert.deepEqual(await exit,[0,null]);
  console.log(`PASS Metal rank 7, ${study.instruments.join('/')}, blind frame equality, pan, reveal, reset, return, stale revision`);
} finally {
  child.kill();
  server.close();
  await rm(state,{recursive:true,force:true});
}
