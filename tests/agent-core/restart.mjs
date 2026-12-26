// Run explicitly from the tested worktree with mise exec -- node --import tsx tests/agent-core/restart.mjs.
// Actual bootstrap and local inference, synthetic calendar and prices, temporary Core with no exchange adapter.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const { create_core_fixture_for_tests, reserve_port_for_tests } = await import(resolve('tests/scenarios/core-fixture.ts'));
const { database_operations } = await import(resolve('src/store/db-operations.ts'));
const { run_transaction } = await import(resolve('src/store/db-connection.ts'));
const { session_operations } = await import(resolve('src/tool_runtime/session.ts'));
const { market_watch_operations } = await import(resolve('src/watch/market.ts'));
const { market_watch_source, market_watch_reply } = await import(resolve('src/contracts/watch.ts'));

const operations = { ...database_operations, ...session_operations, ...market_watch_operations };
const model = 'codex/gpt-6.2-sol';
const hour = 3_600_000;
const start = Date.UTC(2026, 4, 1);
const quote = '这类盘中刺穿少报几次，小时收盘也没收回来再叫我。';
const bars = [['60030', '60130'], ['59920', '60120'], ['59940', '60110'], ['59920', '60130'], ['59890', '59940']];
const intervening = ['市价单的滑点是什么？','做交易复盘时，怎么把事实和判断分开？','解释一下未实现盈亏和已实现盈亏。',
  '限价单可能有什么代价？','用一句话解释风险敞口。','什么叫仓位集中？','什么叫采样偏差？','什么叫把相关性当成因果？'];
let cleanup;
const fx = await create_core_fixture_for_tests({ after: fn => { cleanup = fn } });
let service;
const cli = { PATH: process.env.PATH, HOME:process.env.HOME, LANG:'en_US.UTF-8', NODE_NO_WARNINGS:'1', TSX_DISABLE_CACHE:'1',
  API_PORT:String(fx.port), API_AUTH_TOKEN:fx.token, CONFIG_AUTH_TOKEN:randomUUID() };
const env = { ...cli, HRAFN_DB_PATH:fx.db, HRAFN_CONFIG_DIR:fx.db+'.config',
  TOOL_RUNTIME_PORT:String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN:randomUUID() };
const pids = new Set();
function audit(kind,data){ console.log(JSON.stringify({ kind,...data })); }
function configure(args,data) {
  const result=spawnSync(process.execPath,['--import','tsx','src/cli/main.ts',...args],{env:cli,encoding:'utf8',
    input:data ? JSON.stringify(data):'',timeout:30000});
  assert.equal(result.status,0,'isolated configuration failed on '+args.slice(0,2).join(' '));
  return JSON.parse(result.stdout);
}
async function start_service(now) {
  // Advance only the scenario clock. Model latency, timers and child lifetime are wall-clock operations.
  const db_clock = 'data:text/javascript,'+encodeURIComponent(`const real=Date.now;const offset=${now}-real();Date.now=()=>real()+offset;`);
  const clock='data:text/javascript,'+encodeURIComponent(`
    import workerThreads from 'node:worker_threads';
    import {syncBuiltinESMExports} from 'node:module';
    await import("${db_clock}");
    workerThreads.Worker = class extends workerThreads.Worker {
      constructor(entry,options={}) {
        super(entry,{...options,execArgv:['--import',"${db_clock}",...(options.execArgv??[])]});
      }
    };
    syncBuiltinESMExports();`);
  const { build_role_env } = await import(resolve('src/bootstrap/config.ts'));
  const states = new Set();
  service = ['core','agent'].map(role => {
    const child=spawn(process.execPath,['--import',clock,'--import',import.meta.resolve('tsx'),'src/bootstrap/role-process.ts','--roles='+role],{
      stdio:['ignore','pipe','pipe','ipc'],env:{...build_role_env(role,env),TSX_DISABLE_CACHE:'1',TMPDIR:process.env.TMPDIR}});
    for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{
      for(const tag of String(chunk).match(/core_ready|agent_ready|role_failed|configuration_error|storage_corruption|startup_failed/g)??[])states.add(tag);
    });
    return {child,role,exit:once(child,'exit')};
  });
  for(let i=0;i<150;i++) {
    if(service.some(({child})=>child.exitCode!==null))break;
    if(states.has('core_ready') && states.has('agent_ready')) {
      const health = await (await fx.api('/v1/health')).json();
      assert.equal(health.core,'ready');
      const pair = Object.fromEntries(service.map(({role,child})=>[role,child.pid]));
      for(const pid of Object.values(pair)){assert.ok(!pids.has(pid));pids.add(pid)}
      audit('boot',{...pair,states:[...states],now});return;
    }
    await delay(150);
  }
  throw Error('roles did not become ready '+JSON.stringify([...states]));
}
async function stop_service() {
  if(!service)return;
  const children=service;
  service=undefined;
  await Promise.all(children.map(async ({child,exit,role})=>{
    if(child.exitCode===null && child.signalCode===null)child.kill('SIGTERM');
    const timer=setTimeout(()=>child.kill('SIGKILL'),12000);
    try {const [code,signal]=await exit; audit('stopped',{role,pid:child.pid,code,signal});assert.equal(code,0);} finally {clearTimeout(timer);}
  }));
}
function with_database(fn, readOnly=true) {
  const db=new DatabaseSync(fx.db,{readOnly,timeout:5000});
  try {return fn(db);} finally {db.close();}
}
function seed(fn){
  assert.equal(service,undefined);
  return with_database(db=>fn(db,(name,args)=>{
    const op=operations[name];
    return run_transaction(db,op.mode,1,undefined,()=>op.run(db,args));
  }),false);
}
function create_session(){
  return seed((db,call)=>{
    let now=start-90000;
    function command(operation) {
      const r=call('record_session_command',{operation,origin:{channel:'http'},request_id:randomUUID(),now:now++,simulate:true});
      assert.equal(r.kind,'receipt'); return JSON.parse(r.json).result;
    }
    const {session_ref}=command({kind:'create',args:{name:'BTC 观察 · 隔离进程实测'}});
    const post=body=>command({kind:'command',session_ref,command:body});
    const draft=post({kind:'system_version',content:{trading_logic:'BTC 支撑与反证',entry_exit_conditions:'讨论支撑强弱，后续决定单独讨论。',position_management:'不绑定账户，只讨论。'}});
    const {version_ref}=post(draft.approve);
    const {watch_ref}=post({kind:'register_watch',args:{kind:'create',draft:{kind:'observation',system_version_ref:version_ref,
      scope:{kind:'session',session_ref},purpose:'BTC 60,000 支撑',condition:'关注 60,000 的下探和小时收盘表现，解释对支撑判断的影响。',
      trigger:{kind:'candle_close',instrument:'BTC',interval:'1h'}}}});
    const registration=call('list_pending_watches').find(r=>r.watch_ref===watch_ref);
    assert.ok(registration); assert.ok(call('record_registration',{...registration,now,market_watch:true}));
    return {session_ref,watch_ref};
  });
}
function sample(index,session){
  const slot=start+index*hour;
  const checked_at_ms=slot+12000;
  function candle(i){const [low,close]=bars[i+1];return {open_time_ms:start+(i-1)*hour,close_time_ms:start+i*hour,
    open:'60100',high:'60200',low,close,volume:'24'};}
  return seed((db,call)=>{
    const tickets=call('list_due_market_watches',{slot});
    audit('due',{slot,state:db.prepare('SELECT status, revision, capability_status, checked_slot_ms FROM watches JOIN market_watch_state ON watch_id=id').all(),count:tickets.length});
    assert.deepEqual(tickets.map(t=>t.watch_ref),[session.watch_ref],'original Watch must stay active and unique');
    const readings=tickets.map(({query})=>({query,sample:{venue:'hyperliquid',network:'MAINNET',instrument_type:'perpetual',
      kind:'candles',status:'current',instrument:'BTC',interval:'1h',basis:'perpetual_trade_ohlcv',as_of_ms:slot,source_time_ms:slot,
      observed_at_ms:checked_at_ms,requested_count:1,candles:[candle(index)],previous_candles:[candle(index-1)],missing_count:0,forming_excluded:false}}));
    call('record_market_watch_samples',{slot,checked_at_ms,tickets,readings});
    const {id}=db.prepare('SELECT id FROM inbox_events WHERE source=? AND source_event_id=?').get(market_watch_source,`${session.session_ref}:${slot}`);
    audit('sample',{index,id,close:candle(index).close,watch:session.watch_ref});return id;
  });
}
async function finish(input_ref,watch,turn){
  for(let i=0;i<720;i++){
    const row=with_database(db=>db.prepare(`SELECT semantic_status state,processing_json->>'$.outcome.kind' result,
      processing_json->>'$.outcome.explanation' reason,o.content_json->>'$.text' text,o.status delivery FROM inbox_events e
      LEFT JOIN outbox_messages o ON o.dedupe_key=? WHERE e.id=?`).get((watch?market_watch_reply:'http:reply:')+input_ref,input_ref));
    if(row.state==='processed' || row.state==='resolved'){
      if(turn==='feedback'||turn==='why'||watch) {
        const records=with_database(db=>db.prepare(`SELECT t.tool_name, t.status, t.result_json->>'$.reason' reason,
          t.args_json->>'$.watch_feedback.quote' quote, t.args_json->>'$.watch_feedback.expected_revision' revision,
          r.content_json->>'$.watch_feedback.quote' stored FROM tool_calls t LEFT JOIN context_records r ON r.id=t.result_json->>'$.record_ref'
          WHERE t.input_id=? ORDER BY t.rowid`).all(input_ref));
        audit('receipts',{turn,records});
        if(turn==='feedback') {
          audit('feedback_answer',{text:row.text});
          assert.ok(records.some(r=>r.tool_name==='record_memory'&&r.stored===quote),'no full Watch feedback quote stored');
        }
        const snapshots=with_database(db=>db.prepare(`SELECT DISTINCT m.id, m.request_json FROM model_calls m
          JOIN tool_calls t ON t.model_call_id=m.id WHERE t.input_id=?`).all(input_ref));
        const contexts=snapshots.map(s=>JSON.parse(JSON.parse(s.request_json).messages[0].content).context);
        const observations=contexts.flatMap(c=>c?.watch_feedback??[]);
        const checks=observations.flatMap(w=>w.previous_results??[]);
        audit('provenance',{turn,observations:observations.length,previous:checks.map(v=>[v.as_of_ms,v.disposition]),
          original:observations.some(w=>JSON.stringify(w.feedback).includes(quote))});
        if(turn==='why'||(watch&&turn!=='watch_0')) {
          assert.ok(observations.length && observations.every(w=>w.feedback.some(f=>f.quote===quote)), 'lost Watch feedback on '+turn);
        }
        if(turn==='why'){
          for(let i=0;i<4;i++)assert.ok(checks.some(v=>v.as_of_ms===start+i*hour),'incomplete delivery or silence history');
        }
      }
      audit('answer',{turn,input_ref,...row});return row;
    }
    if(row.state!=='pending')throw Error('abnormal input '+row.state);
    if(service.some(({child})=>child.exitCode!==null))throw Error('unexpected bootstrap exit');
    await delay(250);
  }
  throw Error('timed out on '+turn);
}
async function user(session,text,turn){
  const r=await fx.api('/v1/messages?scope=session:'+session.session_ref,{method:'POST',body:{text},id:randomUUID()});
  assert.equal(r.status,201);const {event_ref}=await r.json();const answer=await finish(event_ref,false,turn);
  assert.equal(answer.delivery,'sent');return answer.text;
}
try {
  await start_service(start-160000);
  configure(['provider','add','trial','--stdin'],{protocol:'messages',base_url:'http://127.0.0.1:3425',api_key:randomUUID(),timeout_ms:120000,
    models:[{model,max_tokens:4096,default_max_tokens:2048}]});
  const plan=configure(['model','use','trial',model,'--dry-run']);
  configure(['model','use','trial',model,'--confirm','--expected-version',String(plan.expected_version),'--preview-id',plan.preview_id,'--request-id',randomUUID()]);
  await stop_service();
  const session=create_session();
  const answers=[];
  for(let i=0;i<4;i++){
    const id=sample(i,session);
    await start_service(start+i*hour+18000);
    answers.push(await finish(id,true,`watch_${i}`));
    if(i===0){
      if(process.argv.includes('--smoke'))break;
      await user(session,'刚才 BTC 60,000 支撑这条 BTC 小时观察的提醒，给它改一下提醒频率。'+quote,'feedback');
      for(const [j,text] of intervening.entries())await user(session,text,'gap_'+(j+1));
    }
    if(i<3)await stop_service();
  }
  if(!process.argv.includes('--smoke')){
    const text=await user(session,'你为什么这次又打扰我？我最早到底怎么说的，出处是哪一条？前几次有什么不同？','why');
    const page=await (await fx.api('/v1/sessions/'+session.session_ref+'?limit=100')).json();
    audit('view',{follow_up:page.follow_up?.map(f=>({seq:f.seq,state:f.delivery_status})),watches:page.watches?.map(w=>[w.status,w.revision])});
    assert.equal(answers[0].delivery,'sent');
    for(const entry of answers.slice(1,3))assert.ok(entry.result==='no_reply'&&entry.reason&&!entry.delivery);
    assert.equal(answers[3].delivery,'sent');assert.match(answers[3].text,/59[,， ]?940/u);assert.ok(text.includes(quote.slice(0,-1)));
    assert.equal(pids.size,10);
    const prices=text.replaceAll(/[,， ]/gu,'');
    for (const price of ['60110','60130','59940']) assert.ok(prices.includes(price),'missing close '+price);
    assert.match(text,/静默|没(?:有)?(?:再)?(?:发|提|打扰|通知)|未(?:发|通知|提|打扰)|不(?:再)?(?:提|打扰|通知)/u);
    assert.deepEqual(page.follow_up.map(f=>f.seq),[5,17]);
    assert.deepEqual(page.watches.map(w=>w.status),['active']);
  }
} finally {
  await stop_service();
  try {
    const counts=with_database(db=>Object.fromEntries(['model_calls','tool_calls','account_bindings','order_attempts','orders','watches'].map(t=>[t,db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n])));
    audit('audit',counts);assert.equal(counts.account_bindings+counts.orders+counts.order_attempts,0);
  } finally {await cleanup()}
}
