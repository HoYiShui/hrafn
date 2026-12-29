// cargo build --locked --offline --features replay-gpu,progress-replay --example window
// mise exec -- node scripts/replay-studies.mjs
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';

const root = await mkdtemp(resolve('target/study-replay-'));
const [token, session, other] = Array.from({length:3}, () => randomUUID());
const hour = 3600000, cutoff = 499000 * hour;
const rows = [], writes = [];
let heldRead, holdNext = false, paged = false;
const archived = randomUUID();
let study, outage = false, legacy = false, conflict = true, reads = 0, navigation = 0;
const sessions = [{session_ref:session,name:'选区回测'}, {session_ref:other,name:'另一会话'}];

let denied = false, personal, reply, newer, hideQuestion = false;
const epoch = randomUUID();
function completeReport() {
  const highlights = study.instruments.map((instrument,i)=>({instrument,samples:19-i,
    median_24h_pct:['0.123400','-0.736650','12.001203'][i],median_7d_pct:['-1.204500','-0.858841','0.000000'][i]}));
  const summary = highlights.map(h=>[
    `${h.instrument} 1h · ${h.samples} 个相似样本 · 量价`,
    `24小时　中位数 ${h.median_24h_pct}%，上涨 8/${h.samples}，持平 0。均值 -0.586624%，中间一半落在 -2.475930% 至 1.195891%。`,
    `7天　中位数 ${h.median_7d_pct}%，上涨 8/${h.samples}，持平 0。均值 -1.399476%，中间一半落在 -4.508154% 至 2.383069%。`,
    '按首日方向分组，第 7 天跌、平、涨的样本数分别统计。各组均与形态末收比较。', '',
    '全体 2134 个窗口基准（含近邻，可重叠）',
    '24小时　中位数 -0.002657%，上涨 1064/2134，持平 3。均值 -0.152922%，中间一半落在 -1.679972% 至 1.229164%。',
    '7天　中位数 -0.665304%，上涨 962/2134，持平 0。均值 -1.031189%，中间一半落在 -5.277004% 至 2.990716%。', '',
    '最相似窗口收于 2026-12-08 16:00 UTC，距离 0.84131850。24 小时收益 8.126107%，7 天收益 -1.905774%。',
    '选区首尾开盘 2026-12-21 04:00 至 2026-12-22 04:00 UTC，回看 365 天。逐根比较前收收益率和量变，按每根两项差平方和的均值开方排序。',
    `${h.instrument} 各入选形态及后续 7 天不重叠，样本有限且可能相关，未扣费用和资金费。终点收益不能说明期间路径或未来概率。`,
  ].join('\n')).join('\n\n');
  Object.assign(study,{status:'completed',completed_pages:18,total_pages:18,highlights,summary});
}

function candles(params) {
  const limit = Number(params.get('limit'));
  const end = Number(params.get('as_of_ms') ?? cutoff);
  const bars = Array.from({length:limit}, (_, i) => {
    const open_time_ms = end - (limit-i)*hour;
    const turn = open_time_ms / hour % 18;
    const price = 49420 + Math.min(turn, 18-turn)*44;
    return {open_time_ms, close_time_ms:open_time_ms+hour, open:String(price-35),
      high:String(price+190), low:String(price-300), close:String(price), volume:'12'};
  });
  return {kind:'candles',venue:'hyperliquid',network:'MAINNET',instrument:'BTC',instrument_type:'perpetual',
    basis:'perpetual_trade_ohlcv',interval:'1h',as_of_ms:end,observed_at_ms:cutoff+1000,requested_count:limit,
    status:'current',source_time_ms:end,forming_excluded:false,missing_count:0,candles:bars};
}

const delegated = [];
let unconfirmed, personalReads=0, todayMode=false, withdrawn=false;
let analysis = null, wrongRevision = false, holdAnalysis = false, releaseAnalysis;
const server = createServer(async (req,res) => {
  const {pathname, searchParams} = new URL(req.url, 'http://127.0.0.1');
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  const send = (body, code=200) => res.writeHead(code, {'Content-Type':'application/json'}).end(JSON.stringify(body));
  if (todayMode && pathname==='/v1/personal/today') {
    assert.equal(req.method,'GET');
    return send({schema_version:1,revision:3,checked_at_ms:null,now_ms:cutoff,through:0,notices:[],more:false,
      settings:{enabled:false,morning:'08:30',evening:'20:30',weekly_day:7,quiet_start:'23:00',quiet_end:'07:00',utc_offset:480},
      items:withdrawn?[]:[{session_ref:session,task_ref:study.task_ref,revision:study.revision,kind:'study',
        title:'选区研究完成',detail:'BTC · 过去一年相似样本'}]});
  }
  if (reply && pathname.endsWith('/analysis')) {
    const sourceRef = todayMode ? 'today' : reply.event_ref;
    const source = pathname === `/v1/sessions/${session}/studies/${newer.task_ref}/analysis` ? newer : study;
    assert.equal(pathname,`/v1/sessions/${session}/studies/${source.task_ref}/analysis`);
    const revision = source===study ? study.revision-(todayMode?0:1) : newer.revision;
    if (req.method==='GET') {
      assert.equal(searchParams.get('personal_ref'),personal.session_ref);
      assert.equal(searchParams.get('source_ref'),sourceRef);
      assert.equal(searchParams.get('revision'),String(revision));
      if (denied) return send({},403);
      const result = {study:{...source,revision:wrongRevision?revision+1:revision},analysis:source===study?analysis:null};
      if (holdAnalysis) { holdAnalysis=false; releaseAnalysis=()=>send(result); return; }
      return send(result);
    }
    let data='';
    for await (const part of req) data+=part;
    const body=JSON.parse(data);
    assert.equal(source,study);
    assert.equal(body.action,'start');
    assert.equal(body.revision,revision);
    assert.deepEqual(body.personal,{personal_ref:personal.session_ref,source_ref:sourceRef,expected_run_ref:analysis?.run_ref??null});
    if (!unconfirmed) { unconfirmed=body; return send({},503); }
    if (!delegated.length) assert.deepEqual(body,unconfirmed);
    delegated.push(body);
    analysis={run_ref:body.run_ref,revision,question:body.question,status:'generating'};
    return send({analysis});
  }
  if (req.method === 'POST') {
    let data = '';
    for await (const part of req) data += part;
    const body = JSON.parse(data);
    if (pathname === '/v1/messages') {
      assert.equal(searchParams.get('scope'), `session:${session}`);
      const seq = rows.length+1, event_ref = randomUUID();
      rows.push({...body, session_ref:session, event_ref, seq, request_id:req.headers['idempotency-key'],
        received_at_ms:cutoff+seq*1000, result:{state:'reply',text:seq===1?'开始研究这段行情。':'收到，继续看盘。'}});
      if (seq===1) {
        const mark = body.discussion.annotations[0];
        assert.equal(mark.kind,'rectangle');
        study = {task_ref:event_ref,revision:1,status:'queued',instruments:['BTC'],interval:'1h',
          start_ms:mark.start_ms,end_ms:mark.end_ms,lookback_days:365,include_volume:false,
          completed_pages:0,total_pages:12,summary:'',created_at_ms:cutoff,updated_at_ms:cutoff};
      }
      return send({schema_version:1,kind:'accepted',event_ref,seq,scope_ref:`session:${session}`},201);
    }
    assert.equal(pathname,`/v1/sessions/${session}/studies/${study.task_ref}`);
    assert.equal(body.expected_revision,study.revision);
    writes.push(body);
    if (conflict) { study.revision++; conflict=false; return send({},409); }
    if (body.action==='cancel') {
      assert(['queued','running'].includes(study.status));
      Object.assign(study,{status:'cancelled',summary:'研究已取消'});
    } else {
      if (body.action==='retry') {
        assert(['cancelled','failed'].includes(study.status));
      } else {
        assert.equal(body.action,'extend');
        assert(body.instruments.length>0);
        study.instruments = [...new Set([...study.instruments,...body.instruments])];
        study.include_volume ||= body.include_volume;
      }
      Object.assign(study,{revision:study.revision+1,status:'queued',completed_pages:0,total_pages:0,summary:''});
      delete study.highlights;
      if (body.include_volume && study.revision===4) await delay(800);
    }
    return send({schema_version:1,study});
  }
  assert.equal(req.method,'GET');
  if (pathname==='/v1/sessions') {
    navigation++;
    return send({schema_version:1,sessions,personal,market_studies:legacy?undefined:true});
  }
  if (pathname==='/v1/personal/messages') {
    personalReads++;
    return send({schema_version:1,...personal,binding_epoch:epoch,messages:[reply],next_before:null});
  }
  if (reply && pathname===`/v1/results/${reply.request_id}`) {
    return send({schema_version:1,kind:'result',event_ref:reply.event_ref,...reply.result});
  }
  if (pathname==='/v1/market/candles') return send(candles(searchParams));
  const citedStudy = [study, newer].find(item=>item && pathname===`/v1/sessions/${session}/studies/${item.task_ref}`);
  if (citedStudy) {
    assert.equal(searchParams.get('personal_ref'), personal.session_ref);
    assert.equal(searchParams.get('source_ref'), reply.event_ref);
    if (denied || !reply.study_links?.some(link=>link.task_ref===citedStudy.task_ref)) return send({},404);
    return send({study:citedStudy});
  }
  for (const s of sessions) {
    const path = `/v1/sessions/${s.session_ref}`;
    if (pathname===path+'/messages') {
      const older = searchParams.has('before');
      if (older && hideQuestion) return send({schema_version:1,...s,messages:[],next_before:null});
      const page = s.session_ref!==session ? [] : older ? rows.slice(0,1) : rows.length>1 ? rows.slice(1) : rows;
      return send({schema_version:1,...s,messages:page,next_before:page[0]?.seq===2?2:null});
    }
    if (pathname===path+'/studies') {
      reads++;
      if (denied) return send({},403);
      if (outage) return send({},503);
      if (s.session_ref!==session || !study) return send({schema_version:1,studies:[]});
      if (newer && !holdNext) return send({schema_version:1,studies:[newer,study]});
      if (holdNext) {
        holdNext=false;
        const old = structuredClone(study);
        heldRead = () => send({schema_version:1,studies:[old]});
        return;
      }
      if (paged && !searchParams.has('before')) return send({schema_version:1,studies:[study],next_before:10});
      if (searchParams.has('before')) {
        assert.equal(searchParams.get('before'),'10');
        return send({schema_version:1,studies:[{...study,task_ref:archived,status:'cancelled'}]});
      }
      return send({schema_version:1,studies:[study]});
    }
  }
  const row = rows.find(r=>pathname===`/v1/results/${r.request_id}`);
  if (row) return send({schema_version:1,kind:'result',event_ref:row.event_ref,...row.result});
  return send({},404);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
console.log(root);
async function replay(name, scenario) {
  // The links scenario starts cold on the other Session, without a restored selection.
  const state = name==='links' ? await mkdtemp(resolve(root,'links-state-')) : root;
  const child = spawn('target/debug/examples/window',['--watch','--gpu',resolve(root,name),'--stdin'],{
    stdio:['pipe','pipe','inherit'],timeout:90000,env:{...process.env,API_AUTH_TOKEN:token,
      API_PORT:String(server.address().port),HRAFN_DESKTOP_SESSIONS:personal?`${other},${session}`:`${session},${other}`,
      HRAFN_DESKTOP_BACKGROUND:'1',HRAFN_DESKTOP_STATE_DIR:state}});
  console.log(name,child.pid);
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
    const deadline = Date.now()+14000;
    let state = await inspect(...steps);
    while (!test(state)) {
      assert(Date.now()<deadline,`${test} ${JSON.stringify(state)}`);
      state = await inspect('wait,120');
    }
    return state;
  }
  try {
    await until(s=>s.ready && s.chart?.bars>=100,'resize,1350,860');
    await scenario(inspect,until);
    child.stdin.end();
    assert.deepEqual(await exit,[0,null]);
  } finally {child.kill();}
}
const button = action => `button,study-${action}-${study.task_ref}`;
try {
  await replay('active', async (inspect,until)=>{
    await until(s=>s.market_studies);
    const drawn = await inspect('button,矩形 · 拖动标记区间','down,1122,472','drag,1202,639','up,1202,639','shot,selection');
    assert.equal(drawn.chart.discussion.annotations[0].kind,'rectangle');
    const question = '研究这个矩形内的回踩，过去一年类似走势之后通常怎么走？';
    await until(s=>s.studies[0]?.status==='queued','click,320,780',`commit,${question}`,'key,enter');
    assert.equal(rows[0].text,question);
    Object.assign(study,{status:'running',completed_pages:3});
    await until(s=>s.studies[0]?.completed_pages===3);
    const running = await inspect('shot,running');
    assert(running.study_controls.includes('study-cancel-'+study.task_ref));
    holdNext=true;
    await until(()=>heldRead);
    await until(s=>s.study_notice && s.studies[0].revision===2,button('ETH'));
    heldRead();
    assert.equal((await inspect('wait,150')).studies[0].revision,2);
    assert.equal(writes.length,1);
    await until(s=>s.studies[0]?.instruments.includes('ETH') && !s.study_pending.length,button('ETH'));
    await until(s=>s.study_pending.includes(study.task_ref),button('volume'));
    await until(s=>s.messages===2 && s.studies[0]?.status==='queued','click,320,780','commit,继续看盘，不用等研究结束','key,enter');
    assert.equal(rows[1].discussion,undefined);
    await until(s=>s.studies[0]?.include_volume && !s.study_pending.length);
    paged=true;
    await until(s=>s.studies.length===2);
    await until(s=>s.study_controls.includes('study-locate-'+archived),'button,study-next');
    paged=false;
    await until(s=>s.index===1 && s.ready && !s.studies.length,'button,session-open-1');
    await until(s=>s.index===0 && s.studies[0]?.include_volume,'button,session-open-0');
    outage=true;
    await until(s=>s.study_offline);
    outage=false;
    Object.assign(study,{status:'completed',completed_pages:12,total_pages:12,summary:[
      'BTC · 1h · 回看 365 天',
      '24 小时后上涨 14/24，7 天后上涨 12/24。',
      '成交量高于均值的样本共 9 次。相似形态按收益率与成交量变化筛选，各样本后续七天的收益区间互不重叠。',
      '',
      'ETH · 1h · 回看 365 天',
      '24 小时后上涨 10/20，7 天后上涨 8/20。',
      '历史样本有限，未扣费用和资金费。',
    ].join('\n')});
    await until(s=>!s.study_offline && s.studies[0]?.summary===study.summary);
    await until(s=>s.dialogue_target===study.task_ref,button('locate'));
    const complete=await inspect('shot,completed');
    assert(complete.study_controls.includes('study-copy-'+study.task_ref));
  });
  await replay('reopened',async (inspect,until)=>{
    await until(s=>s.has_older && s.messages===1 && s.studies[0]?.status==='completed');
    await until(s=>s.dialogue_target===study.task_ref && s.messages===2,button('locate'));
    const snapshot=await until(s=>s.history && s.chart?.history_mark,'button,snapshot-0');
    assert.deepEqual(snapshot.chart.history_mark,rows[0].discussion.annotations[0]);
    assert.equal(snapshot.chart.as_of_ms,rows[0].discussion.as_of_ms);
    await inspect('shot,history','button,restore');
    const queued = revision => s => s.studies[0]?.status==='queued' && s.studies[0].revision===revision && !s.study_pending.length;
    await inspect('no-button,study-toggle-'+study.task_ref);
    completeReport();
    await until(s=>s.study_controls.includes('study-toggle-'+study.task_ref));
    await inspect('shot,two-coins');
    await until(queued(5),'no-button,study-retry-'+study.task_ref,button('SOL'));
    Object.assign(study,{status:'failed',summary:'研究数据暂不可用\nSOL 行情返回不完整。'});
    await until(s=>s.studies[0]?.status==='failed');
    await inspect('shot,failed','no-button,study-cancel-'+study.task_ref);
    await until(queued(6),button('retry'));
    Object.assign(study,{status:'running',completed_pages:4,total_pages:18});
    await until(s=>s.studies[0]?.status==='running');
    await until(s=>s.studies[0]?.status==='cancelled' && s.studies[0].revision===6 && !s.study_pending.length,
      'no-button,study-retry-'+study.task_ref,button('cancel'));
    await inspect('shot,cancelled','no-button,study-cancel-'+study.task_ref);
    const restarted = await until(queued(7),button('retry'));
    assert.deepEqual(restarted.studies[0].instruments,['BTC','ETH','SOL']);
    assert.equal(restarted.studies[0].include_volume,true);
    assert.equal(restarted.studies[0].task_ref,rows[0].event_ref);
    assert.equal(restarted.studies[0].summary,'');
    await inspect('shot,restarted','no-button,study-retry-'+study.task_ref);
    completeReport();
    assert(study.summary.length>1500);
    const compact = await until(s=>s.studies[0]?.highlights?.length===3 && s.study_controls.includes('study-toggle-'+study.task_ref));
    assert.deepEqual(compact.studies[0].highlights,study.highlights);
    assert.deepEqual(compact.study_expanded,[]);
    assert.equal((await inspect(button('copy'))).copied, study.summary);
    await inspect('shot,compact','resize,1100,760','shot,narrow','resize,1350,860');
    const open = s=>s.study_expanded.includes(study.task_ref);
    await until(open,button('toggle'));
    await inspect('shot,expanded','scroll,450,620,-3000','shot,end');
    await until(s=>!open(s),button('toggle'));
    await until(open,button('toggle'));
    await until(s=>s.index===1 && s.ready && !s.study_expanded.length,'button,session-open-1');
    await until(s=>s.index===0 && s.studies.length,'button,session-open-0');
  });
  await replay('reports',async (inspect,until)=>{
    await until(s=>s.studies[0]?.highlights?.length===3);
    const reopened=await until(s=>s.study_controls.includes('study-toggle-'+study.task_ref),button('locate'));
    assert.deepEqual(reopened.study_expanded,[]);
    await until(s=>s.study_expanded.length,button('toggle'));
    study.revision++;
    study.highlights[0].samples++;
    await until(s=>s.studies[0]?.revision===8 && !s.study_expanded.length);
    await until(s=>s.study_expanded.length,button('toggle'));
    study.summary+='\n补充样本说明';
    await until(s=>s.studies[0]?.summary===study.summary && !s.study_expanded.length);
    await until(s=>s.study_expanded.length,button('toggle'));
    assert.equal((await inspect(button('copy'))).copied, study.summary);
    denied=true;
    await until(s=>!s.studies.length && !s.study_expanded.length && !s.study_controls.length);
    denied=false;
    await until(s=>s.studies.length && !s.study_expanded.length);
    legacy=true;
    await until(s=>!s.market_studies && !s.studies.length);
  });
  const baseline=reads, initial=navigation;
  await replay('legacy',async (inspect,until)=>{
    await until(s=>!s.market_studies && navigation>initial);
    await inspect('wait,2300');
    assert.equal(reads,baseline);
  });
  legacy=false;
  personal={session_ref:randomUUID(),name:'个人助手'};
  newer={...study,task_ref:rows[1].event_ref,instruments:['ETH'],revision:1,summary:'另一项研究',highlights:[]};
  const link=({task_ref,revision,instruments,interval,start_ms,end_ms})=>({session_ref:session,task_ref,revision,instruments,interval,start_ms,end_ms});
  const links=[link(newer),{...link(study),revision:study.revision-1},{...link(study),session_ref:randomUUID()},
    {...link(study),task_ref:randomUUID()}];
  reply={session_ref:personal.session_ref,event_ref:randomUUID(),request_id:randomUUID(),seq:1,text:'之前的研究结果如何？',
    result:{state:'reply',text:`两项研究已完成。原始引用 ${session} 和 ${study.task_ref}。`}};
  await replay('links',async (inspect,until)=>{
    const id=n=>`study-open-${reply.event_ref}-${n}`;
    const open=n=>'button,'+id(n);
    await until(s=>s.personal!=null && s.index===0);
    await until(s=>s.active_scope==='general' && s.messages===1,'button,personal-session');
    await inspect('no-button,'+id(0));
    reply.study_links=links;
    await until(s=>s.study_controls.includes(id(3)));
    await inspect('shot,personal');
    const delegate=n=>`button,study-delegate-${reply.event_ref}-${n}`;
    const action=name=>`button,study-analysis-${name}`;
    const visible=name=>s=>s.active_scope==='general' && s.study_controls.includes(`study-analysis-${name}`);
    const returned=s=>s.study_controls.includes(id(1));
    wrongRevision=true;
    await until(s=>returned(s) && s.study_link_notice?.includes('来源'),delegate(1));
    wrongRevision=false;
    holdAnalysis=true;
    await until(s=>releaseAnalysis && visible('back')(s),delegate(0));
    await until(returned,action('back'));
    await until(visible('start'),delegate(1));
    releaseAnalysis();
    const question='分组统计样本数。';
    await until(s=>unconfirmed && visible('start')(s),`commit,${question}`,action('start'));
    assert.equal(delegated.length,0);
    await until(visible('cancel'),action('start'));
    assert.equal(delegated[0].question,question);
    await until(returned,action('back'));
    analysis.status='failed';
    await until(visible('rerun'),delegate(1));
    await until(visible('cancel'),action('rerun'));
    assert.notEqual(delegated[1].run_ref,delegated[0].run_ref);
    assert.equal(delegated[1].question,question);
    await until(s=>visible('cancel')(s) && delegated.length===3,action('edit'),'commit,再比较中位数。',action('start'));
    assert.equal(delegated[2].question,question+'再比较中位数。');
    Object.assign(analysis,{status:'completed',result:{result:{samples:19,median:'0.123400'}}});
    await until(visible('rerun'));
    const chart=await until(s=>s.history && s.chart?.history_mark,action('report'),'shot,delegated-report',action('chart'));
    assert.deepEqual(chart.chart.history_mark,rows[0].discussion.annotations[0]);
    assert.deepEqual(chart.study_cited,[study.task_ref,study.revision-1]);
    assert.equal(chart.studies.find(item=>item.task_ref===study.task_ref).revision,study.revision);
    const refreshed=await inspect('wait,650','shot,delegated-chart');
    assert.equal(refreshed.history,true);
    assert.deepEqual(refreshed.chart.history_mark,chart.chart.history_mark);
    await until(returned,'button,restore','button,personal-session');
    await until(visible('rerun'),delegate(1));
    denied=true;
    await until(s=>returned(s) && s.study_link_notice?.includes('无权'));
    denied=false;
    await until(visible('start'),delegate(0));
    const removed = sessions.shift();
    await until(s=>returned(s) && s.study_link_notice?.includes('来源'));
    sessions.unshift(removed);
    const beforeRestore=navigation;
    await until(()=>navigation>beforeRestore);
    await inspect('wait,300');
    await until(visible('start'),delegate(0));
    delete reply.study_links;
    await until(s=>!visible('start')(s) && !returned(s) && s.study_link_notice?.includes('来源'));
    assert.equal(delegated.length,3);
    const withdrawnAt=personalReads;
    reply.study_links=links;
    await until(()=>personalReads>withdrawnAt);
    await until(returned,'wait,250','shot,restored-links');
    console.log('PASS Personal delegation, pinned version, late read, retry, append, report, original rectangle and revocation');
    const error=async (n,reason)=>until(s=>s.active_scope==='general' && s.study_link_notice?.includes(reason),open(n));
    holdNext=true;
    heldRead=undefined;
    await until(s=>heldRead && s.study_link_notice?.includes('查找'),open(1));
    await error(2,'未连接');
    heldRead();
    assert.equal((await inspect('wait,400')).active_scope,'general');
    await error(3,'失效');
    hideQuestion=true;
    await error(1,'找不到');
    hideQuestion=false;
    denied=true;
    await error(1,'无权');
    denied=false;
    const located=await until(s=>s.index===1 && s.ready && s.dialogue_target===study.task_ref && s.study_controls.includes('study-locate-'+study.task_ref),open(1));
    assert.deepEqual(located.study_cited,[study.task_ref,study.revision-1]);
    assert.equal(located.study_selected,study.task_ref);
    assert.equal(located.studies[1].revision,study.revision);
    const restored=await until(s=>s.history && s.chart?.history_mark,'shot,updated','button,snapshot-0');
    assert.deepEqual(restored.chart.history_mark,rows[0].discussion.annotations[0]);
    await until(s=>s.study_controls.includes(id(0)),'button,restore','button,personal-session');
    await until(s=>s.dialogue_target===newer.task_ref && s.study_selected===newer.task_ref,open(0));
    await until(s=>s.study_controls.includes(id(1)),'button,personal-session');
    delete reply.study_links;
    await until(s=>!s.study_controls.includes(id(1)) && s.messages===1);
    console.log('PASS Personal links, cold history, original chart, multiple tasks, updated revision, missing and denied targets, withdrawn links');
  });
  todayMode=true;
  analysis=null;
  await replay('today',async (inspect,until)=>{
    const action=name=>`button,study-analysis-${name}`;
    const visible=name=>s=>s.active_scope==='general' && s.study_controls.includes(`study-analysis-${name}`);
    await until(s=>s.personal!=null);
    await until(s=>s.active_scope==='general' && s.messages===1,'button,personal-session');
    await until(s=>s.study_controls.includes('study-today-0'),'button,personal-today');
    await until(visible('start'),'button,study-today-0');
    const question='请按首日涨跌分组。';
    await until(visible('cancel'),`commit,${question}`,action('start'));
    assert.equal(delegated.at(-1).question,question);
    Object.assign(analysis,{status:'completed',code:'print(summary)',result:{result:{rows:[{'相似样本':19}]}}});
    await until(visible('rerun'));
    await inspect('shot,today-result',action('code'),'shot,today-code',action('size'),'shot,today-max',
      action('size'),action('report'),'shot,today-report');
    const chart=await until(s=>s.index===1 && s.history && s.chart?.history_mark,action('chart'));
    assert.deepEqual(chart.chart.history_mark,rows[0].discussion.annotations[0]);
    assert.equal(chart.dialogue_target,study.task_ref);
    assert.deepEqual(chart.study_cited,[study.task_ref,study.revision]);
    await inspect('shot,today-original','button,restore','button,personal-session');
    await until(s=>s.study_controls.includes('study-today-0'),'button,personal-today');
    await until(visible('rerun'),'button,study-today-0');
    await inspect('resize,740,635','wait,250',action('code'),'shot,today-narrow');
    withdrawn=true;
    await until(s=>s.active_scope==='general' && !visible('back')(s) && /失效|来源/.test(s.study_link_notice),action('chart'));
    await inspect('no-button,study-today-0','no-button,today-source-0','shot,today-withdrawn');
    withdrawn=false;
    await until(s=>s.study_controls.includes('study-today-0'),'button,today-refresh');
    await until(visible('rerun'),'button,study-today-0');
    withdrawn=true;
    denied=true;
    await until(s=>!visible('back')(s) && /来源/.test(s.study_link_notice));
    denied=false;
    await inspect('no-button,study-today-0','no-button,today-source-0','shot,today-poll-withdrawn');
    assert.equal(delegated.length,4);
    console.log('PASS Today delegation, wide and narrow, original trading chart and withdrawn source');
  });
  todayMode=false;
  reply.study_links=links;
  await writeFile(resolve(root,'session-navigation.json'),JSON.stringify({version:1,sessions:{[`session:${session}`]:{archived:true}}}));
  await replay('archived',async (inspect,until)=>{
    await until(s=>s.personal!=null);
    const id=`study-open-${reply.event_ref}-1`;
    await until(s=>s.study_controls.includes(id),'button,personal-session');
    await until(s=>s.active_scope==='general' && s.study_link_notice?.includes('已归档'),'button,'+id);
    await inspect('shot,archived');
    console.log('PASS archived target stays in Personal');
  });
  assert.deepEqual(writes,[1,2].map(expected_revision=>({action:'extend',expected_revision,instruments:['ETH'],include_volume:false})).concat([
    {action:'extend',expected_revision:3,instruments:['BTC','ETH'],include_volume:true},
    {action:'extend',expected_revision:4,instruments:['SOL'],include_volume:true},
    {action:'retry',expected_revision:5},{action:'cancel',expected_revision:6},{action:'retry',expected_revision:6}]));
  console.log('PASS Metal compact reports, expansion, revision, revocation, study progress, conflict, extensions, parallel chat, switching, reconnect, history, cancellation, retry after failure/cancellation and legacy Core');
} finally { server.close(); }
