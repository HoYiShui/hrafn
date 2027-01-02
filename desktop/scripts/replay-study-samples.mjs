// From desktop: mise exec -- node scripts/replay-study-samples.mjs [evidence.json] [output directory]
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';

const evidence = JSON.parse(await readFile(process.argv[2] ?? '../../Hrafn-Study-Live/second-r2/evidence.json','utf8'));
const {study, artifact} = evidence;
const [token, session_ref, event_ref, request_id] = Array.from({length:4}, () => randomUUID());
// Disposable identities and loopback Core fixture. Set HRAFN_SAMPLE_MODEL to exercise
// the real local Messages provider for BTC. Offline runs never invent a reply.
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
const live = process.env.HRAFN_SAMPLE_MODEL;
const {tsImport} = await import('tsx/esm/api');
const {route_study_forecast,build_forecast_input} = await tsImport('../../src/adapters/http/study-forecast.ts',import.meta.url);
const {open_private_json} = await tsImport('../../src/config/private-json.ts',import.meta.url);
const {resolve_provider_model,provider_record} = await tsImport('../../src/config/providers.ts',import.meta.url);
let selection, prediction;
const server = createServer(async (req,res)=>{
  assert.equal(req.headers.authorization,`Bearer ${token}`);
  const {pathname,searchParams} = new URL(req.url,'http://127.0.0.1');
  const send = (body,status=200)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify({schema_version:1,...body}));
  if (pathname===`${path}/studies/${event_ref}/forecast`) {
    assert.equal(req.method,'POST');
    let raw='';
    for await (const part of req) raw+=part;
    const input=JSON.parse(raw);
    assert.deepEqual(Object.keys(input).sort(),['end_ms','instrument','rank','request_id','revision']);
    assert.equal(input.end_ms,seventh(input.instrument).end_ms);
    const db={execute:async (op,args)=>{
      assert.equal(args.session_ref,session_ref);
      if(op==='read_market_study') {
        assert.equal(args.task_ref,event_ref);
        assert.equal(args.revision,study.revision);
        return {study,artifact_json:JSON.stringify(artifact)};
      }
      assert.equal(op,'get_session_model_config');
      return {kind:'session_model_status',disabled:!selection || input.instrument!=='BTC',effective:{value:selection},
        parameters:{timeout_ms:{value:90000},max_tokens:{value:1024}}};
    }};
    try {
      const response=await route_study_forecast(db,state,{pathname,method:req.method,has_query:false,
        signal:AbortSignal.timeout(95000),read_json:async()=>input});
      prediction=response.body;
      return send(prediction);
    } catch(error) {
      if(!error.status) throw error;
      console.log(input.instrument,error.status,error.code);
      return send({},error.status);
    }
  }
  assert.equal(req.method,'GET');
  if (pathname==='/v1/sessions') return send({sessions:[session],market_studies:true});
  if (pathname===path+'/messages') return send({...session,messages:[message],next_before:null});
  if (pathname===`/v1/results/${request_id}`) return send({kind:'result',event_ref,...message.result});
  if (pathname===path+'/studies') return mode==='denied' ? send({},403) : send({studies:[study]});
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
const state = await mkdtemp('/private/tmp/hrafn-sample-state-');
if (live) {
  const provider=provider_record.parse({name:'sample',protocol:'messages',base_url:'http://127.0.0.1:3425',
    api_key:randomUUID(),credential_ref:randomUUID(),timeout_ms:90000,models:[{model:live,max_tokens:1024}],enabled:true,version:1});
  open_private_json(state,'provider').create(provider.name,provider);
  selection=resolve_provider_model(provider,{name:provider.name,model:live});
}
server.listen(0,'127.0.0.1');
await once(server,'listening');
console.log(output);
const child = spawn('target/debug/examples/window',['--watch','--gpu',output,'--stdin'],{
  stdio:['pipe','pipe','inherit'],timeout:180000,env:{...process.env,API_AUTH_TOKEN:token,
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
  const deadline = Date.now()+(steps.includes('button,study-agent') ? 100000 : 10000);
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
  assert(study_controls.includes(revealed?'study-hide':'study-24h-up') || (!revealed && study_controls.includes('study-reveal')));
  assert(!study_controls.some(id=>id.startsWith('study-copy-')));
}
const entry = 'study-replay-'+event_ref;
const open = async ()=>until(s=>s.study_controls.includes('study-rank-7'),'button,'+entry);
try {
  await until(s=>s.ready && s.chart?.bars && s.study_controls.includes(entry),'resize,1350,860');
  const original = await until(s=>s.chart?.interval_ms===14400000,'button,chart-interval-trigger', 'button,chart-interval-4h');
  await inspect('shot,01-study');
  await open();
  const blind = await inspect('button,study-rank-7','shot,02-btc-blind');
  verify(blind,'BTC');
  verify(await inspect('down,940,400','drag,180,400','up,180,400','scroll,800,360,180'),'BTC');
  const restored = await until(s=>s.study_controls.includes(entry),'button,study-back');
  assert.equal(restored.chart.sample_window,null);
  assert.equal(restored.chart.interval_ms,original.chart.interval_ms);
  assert.equal(restored.chart.last_ms,original.chart.last_ms);
  const future = pages.flatMap(p=>p.candles).find(b=>b.open_time_ms===btc.end_ms);
  const sample={rank:7,instrument:'BTC',revision:study.revision,end_ms:btc.end_ms};
  const payload=()=>build_forecast_input(artifact,event_ref,sample);
  const before=payload();
  const expected=pages.flatMap(p=>p.candles).filter(b=>b.open_time_ms>=btc.start_ms && b.close_time_ms<=btc.end_ms)
    .sort((a,b)=>a.open_time_ms-b.open_time_ms).map(b=>[b.open,b.high,b.low,b.close,b.volume]);
  assert.deepEqual(JSON.parse(before),{interval:study.interval,bars:expected});
  assert.throws(()=>build_forecast_input(artifact,event_ref,{...sample,end_ms:btc.end_ms+1}),{status:409});
  const request={method:'POST',pathname:`${path}/studies/${event_ref}/forecast`,has_query:false,
    signal:AbortSignal.timeout(1000),read_json:async()=>({...sample,request_id:randomUUID()})};
  await assert.rejects(route_study_forecast({execute:async()=>undefined},state,request),{status:404});
  await assert.rejects(route_study_forecast({},state,{...request,read_json:async()=>({...(await request.read_json()),owner:'up'})}),{status:400});
  const [high,pct]=[future.high,btc.return_7d_pct];
  future.high = '9999999';
  btc.return_7d_pct = '999.999999';
  assert.equal(payload(),before);
  await open();
  verify(await inspect('button,study-rank-7','shot,09-hidden-control'),'BTC');
  const png = name=>readFile(resolve(output,name+'.png'));
  assert((await png('02-btc-blind')).equals(await png('09-hidden-control')),'blind pixels changed');
  future.high=high;
  btc.return_7d_pct=pct;
  await until(s=>s.study_controls.includes(entry),'button,study-back');
  await open();
  await inspect('button,study-rank-7');
  for (const name of study.instruments) {
    if (name!=='BTC') verify(await inspect('button,study-coin-'+name,'resize,1100,760','shot,blind-'+name),name);
    const start=Date.now();
    await inspect('no-button,study-reveal','no-button,study-agent','button,study-24h-up','no-button,study-lock',
      'button,study-7d-down','button,study-lock','no-button,study-24h-up','no-button,study-reveal','shot,locked-'+name);
    const record=async()=>JSON.parse(await readFile(resolve(state,'study-samples',server.address().port+'-'+session_ref,[name,seventh(name).end_ms,study.interval,seventh(name).start_ms].join('-')+'.json'),'utf8'));
    const owner=await record();
    assert.deepEqual(owner.owner,['up','down']);
    assert.equal(owner.owner_source,'gpui_replay');
    assert.equal(owner.task,event_ref);
    assert.equal(owner.revision,study.revision);
    assert.equal(owner.agent,null);
    assert(owner.predicted_at_ms>=start && owner.predicted_at_ms<=Date.now());
    const ready=await until(s=>s.study_controls.includes('study-reveal'),'button,study-agent');
    assert.equal(ready.chart.as_of_ms,seventh(name).end_ms);
    const locked=await record();
    assert.equal(locked.revealed_at_ms,null);
    if (live && name==='BTC') {
      assert(prediction,'real model did not return a valid forecast');
      assert.deepEqual(locked.agent,prediction);
      assert(locked.agent.predicted_at_ms>=owner.predicted_at_ms);
      assert(!ready.study_controls.includes('study-agent'));
    } else {
      assert.equal(locked.agent,null);
      assert(locked.failed_at_ms>=start);
    }
    const shown=await inspect('shot,sealed-'+name,'button,study-reveal','shot,reveal-'+name);
    verify(shown,name,true);
    if(name==='BTC') assert.equal(shown.chart.bars-blind.chart.bars,week/blind.chart.interval_ms);
    const final=await record();
    assert(final.revealed_at_ms>=(locked.agent?.predicted_at_ms??locked.failed_at_ms));
    await writeFile(resolve(output,'forecast-'+name+'.json'),JSON.stringify({
      ...final,actual:seventh(name),source:'isolated Metal GPUI replay',
    },null,2),{mode:0o600});
    console.log(name,final.owner,final.predicted_at_ms,final.agent,final.revealed_at_ms,seventh(name).return_24h_pct,seventh(name).return_7d_pct);
    verify(await inspect('button,study-hide','no-button,study-24h-up','no-button,study-agent'),name);
  }
  await until(s=>s.study_controls.includes(entry),'button,study-back','resize,1350,860','shot,08-return');
  const matches=artifact.results.find(r=>r.report.instrument==='BTC').report.matches;
  [matches[5],matches[6]]=[matches[6],matches[5]];
  await open();
  const repeat=await inspect('button,study-rank-6','no-button,study-24h-up','no-button,study-agent','shot,repeat');
  assert(repeat.study_controls.includes('study-reveal'));
  assert.equal(repeat.chart.as_of_ms,btc.end_ms);
  mode = 'stale';
  await until(s=>s.study_controls.includes(entry),'button,study-back');
  await inspect('button,'+entry,'wait,600','no-button,study-reveal','shot,10-stale');
  await until(s=>s.study_controls.includes(entry),'key,escape');
  mode = 'ok';
  [matches[5],matches[6]]=[matches[6],matches[5]];
  await inspect('key,cmd-l','commit,研究','nav,focus,composer','nav,draft,研究');
  await open();
  await until(s=>s.study_controls.includes(entry),'button,study-back');
  await inspect('nav,focus,composer','commit,草稿','nav,draft,研究草稿');
  await open();
  verify(await inspect('button,study-rank-7','shot,11-before-denial'),'BTC');
  mode = 'denied';
  await until(s=>!s.studies.length && !s.chart?.sample_window);
  await inspect(`no-button,${entry}`,'no-button,study-rank-7','nav,focus,composer',
    'commit,续写','nav,draft,研究草稿续写','shot,12-after-denial');
  mode = 'ok';
  const regained=await until(s=>s.study_controls.includes(entry));
  assert.equal(regained.chart.sample_window,null);
  await inspect('no-button,study-rank-7','nav,draft,研究草稿续写','shot,13-restored');
  child.stdin.end();
  assert.deepEqual(await exit,[0,null]);
  console.log(`PASS Metal rank 7, ${study.instruments.join('/')}, blind frame equality, pan, reveal, reset, return, stale revision`);
} finally {
  child.kill();
  server.close();
  await rm(state,{recursive:true,force:true});
}
