// From desktop: mise exec -- node scripts/replay-study-analysis.mjs
// Real GPUI window, AppKit text input and Metal frames. Pass an analysis folder to replay export.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';

execFileSync('cargo',['build','-j1','--locked','--offline','--features','replay-gpu,progress-replay','--example','window'],{stdio:'inherit'});
// Optional read-only analysis bundle. Serve it only over authenticated loopback.
const fixture = process.argv[2];
const member = name => readFile(resolve(fixture,name),'utf8');
const manifest = fixture && JSON.parse(await member('source.json'));
const saved = fixture && JSON.parse(await member('evidence.json'));
if (fixture) {
  delete saved.sha256;
  delete saved.session_ref;
}
let mode = 'ok';
const exportsRead = [];
await mkdir('target',{recursive:true});
const root = await mkdtemp(resolve('target/study-analysis-'));
const state = await mkdtemp(resolve('target/analysis-state-'));
const [token, other] = [randomUUID(), randomUUID()];
const session = manifest?.session_ref ?? randomUUID();
const sessions = [{session_ref:session,name:'选区研究'}, {session_ref:other,name:'另一会话'}];
const hour = 3600000, cutoff = 499000 * hour;
const writes = [], reads = [], processes = [], history = new Map();
let message, followup, study, analysis = null, denied = false, hold = false, release;
function candles(params) {
  const requested_count = Number(params.get('limit'));
  const end = Number(params.get('as_of_ms') ?? cutoff);
  const candles = Array.from({length:requested_count},(_,i)=>{
    const open_time_ms = end - (requested_count-i)*hour;
    const price = 49420 + (open_time_ms/hour%18)*44;
    return {open_time_ms,close_time_ms:open_time_ms+hour,open:String(price-35),high:String(price+190),
      low:String(price-300),close:String(price),volume:'12'};
  });
  return {kind:'candles',venue:'hyperliquid',network:'MAINNET',instrument:'BTC',instrument_type:'perpetual',
    basis:'perpetual_trade_ohlcv',interval:'1h',as_of_ms:end,observed_at_ms:cutoff+1000,requested_count,
    status:'current',source_time_ms:end,forming_excluded:false,missing_count:0,candles};
}
const server = createServer(async (req,res)=>{
  assert.equal(req.headers.authorization,`Bearer ${token}`);
  const {pathname,search,searchParams} = new URL(req.url,'http://127.0.0.1');
  const send = (data,status=200)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(data));
  const core = data=>send({schema_version:1,...data});
  const path = `/v1/sessions/${session}`;
  if (req.method==='POST') {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    if (pathname==='/v1/messages') {
      assert.equal(searchParams.get('scope'),`session:${session}`);
      const event_ref = randomUUID();
      if (message) {
        assert(!followup);
        assert.equal(body.text,'保留会话草稿');
        assert(!('chart_context' in body));
        followup = {...body,event_ref,session_ref:session,seq:2,received_at_ms:cutoff+2000,
          request_id:req.headers['idempotency-key'],result:{state:'reply',text:'已收到。'}};
        return send({schema_version:1,kind:'accepted',event_ref,seq:2,scope_ref:`session:${session}`},201);
      }
      message = {...body,event_ref,session_ref:session,seq:1,received_at_ms:cutoff+1000,
        request_id:req.headers['idempotency-key'],result:{state:'reply',text:'研究完成。'}};
      const mark = body.discussion.annotations[0];
      assert.equal(mark.kind,'rectangle');
      study = {task_ref:event_ref,revision:3,status:'completed',instruments:['BTC'],interval:'1h',
        start_ms:mark.start_ms,end_ms:mark.end_ms,lookback_days:365,include_volume:true,
        completed_pages:12,total_pages:12,summary:'BTC · 过去一年共 19 个相似样本，未扣费用和资金费。',created_at_ms:cutoff,updated_at_ms:cutoff};
      return send({schema_version:1,kind:'accepted',event_ref,seq:1,scope_ref:`session:${session}`},201);
    }
    assert.equal(pathname,`${path}/studies/${study.task_ref}/analysis`);
    assert.equal(search,'');
    assert.equal(body.revision,study.revision);
    assert.match(body.run_ref,/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
    if (body.action==='cancel') {
      assert.deepEqual(body,{action:'cancel',run_ref:analysis.run_ref,revision:study.revision});
      analysis.status='cancelled';
    } else {
      assert.equal(body.action,'start');
      assert.deepEqual(Object.keys(body).sort(),['action','expected_run_ref','question','revision','run_ref']);
      assert.equal(body.expected_run_ref,analysis?.run_ref ?? null);
      assert(!writes.some(w=>w.run_ref===body.run_ref));
      if (analysis) {
        if (['queued','generating','running'].includes(analysis.status)) analysis.status='cancelled';
        history.set(analysis.run_ref,analysis);
      }
      analysis = {run_ref:body.run_ref,previous_run_ref:body.expected_run_ref,revision:body.revision,
        question:body.question,status:'queued',code:null,result:null,error:null};
    }
    writes.push(body);
    return send({analysis});
  }
  assert.equal(req.method,'GET');
  if (pathname==='/v1/sessions') return core({sessions,market_studies:true});
  if (pathname==='/v1/market/candles') return core(candles(searchParams));
  const reply = [message,followup].find(m=>m && pathname===`/v1/results/${m.request_id}`);
  if (reply) return core({kind:'result',event_ref:reply.event_ref,...reply.result});
  for (const s of sessions) {
    const base = `/v1/sessions/${s.session_ref}`;
    const own = s.session_ref===session;
    if (pathname===base+'/messages') return core({...s,messages:own?[message,followup].filter(Boolean):[],next_before:null});
    if (pathname===base+'/studies') return denied && own ? send({},403) : core({studies:own && study?[study]:[]});
  }
  if (fixture && pathname.endsWith('/export')) {
    assert.equal(pathname,`${path}/studies/${study.task_ref}/export`);
    assert.equal(search,`?revision=${study.revision}&run_ref=${manifest.analysis.run_ref}`);
    exportsRead.push(mode);
    if (mode==='denied') return send({},404);
    if (mode==='missing') return core({session_ref:session,evidence:saved});
    const {run_ref,question} = manifest.analysis;
    if (mode==='revoked') await new Promise(resolve=>{release=resolve;});
    return core({session_ref:session,evidence:saved,analysis:{run_ref:mode==='wrong'?randomUUID():run_ref,question,revision:study.revision,
      code:await member('analysis.py'),result_json:await member('analysis-result.json')}});
  }
  if (pathname.endsWith('/analysis')) {
    assert.equal(pathname,`${path}/studies/${study.task_ref}/analysis`);
    if (searchParams.has('run_ref')) {
      const prior = history.get(searchParams.get('run_ref'));
      assert.equal(prior.revision,study.revision);
      reads.push({revision:prior.revision,status:prior.status,run_ref:prior.run_ref});
      return denied ? send({},403) : send({analysis:prior});
    }
    assert.equal(search,`?revision=${study.revision}`);
    reads.push({revision:study.revision,status:analysis?.status,run_ref:analysis?.run_ref});
    if (denied) return send({},403);
    if (hold) {
      hold=false;
      const old = structuredClone(analysis);
      release = ()=>send({analysis:old});
      return;
    }
    return send({analysis});
  }
  send({},404);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
console.log(root);
const button = id=>`button,study-analysis-${id}`;
const visible = id=>s=>s.study_controls.includes(`study-analysis-${id}`);
async function replay(name,scenario) {
  const child = spawn(resolve(state,'window'),['--watch','--gpu',resolve(root,name),'--stdin'],{
    stdio:['pipe','pipe','inherit'],timeout:180000,env:{...process.env,API_AUTH_TOKEN:token,
      API_PORT:String(server.address().port),HRAFN_DESKTOP_SESSIONS:`${session},${other}`,
      HRAFN_DESKTOP_BACKGROUND:'1',HRAFN_DESKTOP_STATE_DIR:state}});
  processes.push(child.pid);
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
    let s = await inspect(...steps);
    while (!test(s)) {
      assert(Date.now()<deadline,`${test} after ${steps} index=${s.index} controls=${s.study_controls} writes=${writes.length}`);
      s = await inspect('wait,120');
    }
    return s;
  }
  try {
    await until(s=>s.ready && s.market_studies && s.chart?.bars>=100,'resize,1350,860');
    await scenario(inspect,until);
    child.stdin.end();
    assert.deepEqual(await exit,[0,null]);
  } finally {child.kill();}
}
const question = '按首日涨跌分组，比较七天收益。';
const extra = '追加样本数。';
async function replay_export() {
  study = saved.study;
  const {task_ref,revision} = study;
  const {question,run_ref} = manifest.analysis;
  message = {event_ref:task_ref,session_ref:session,seq:1,request_id:randomUUID(),received_at_ms:cutoff,
    text:'研究冻结行情',result:{state:'reply',text:'研究完成。'}};
  history.set(run_ref,{run_ref,revision,question,status:'completed',code:await member('analysis.py'),
    result:JSON.parse(await member('analysis-result.json'))});
  analysis = {run_ref:randomUUID(),revision,question:'后续分析',status:'failed',previous_run_ref:run_ref};
  const parent = await mkdtemp(resolve(root,'本地 目录-'));
  const output = resolve(parent,`Hrafn-${task_ref}-v${revision}-${run_ref}`);
  const control = id=>s=>s.study_controls.includes(`study-save-${id}`);
  const click = id=>`button,study-save-${id}`;
  await replay('export',async(inspect,until)=>{
    await until(visible(task_ref));
    await until(visible('previous'),button(task_ref));
    await until(control(run_ref),button('previous'));
    await until(control('confirm'),click(run_ref));
    await until(control(run_ref),`commit,${parent}`,'shot,01-selection',click('cancel'));
    assert.deepEqual(exportsRead,[]);
    assert.deepEqual(await readdir(parent),[]);
    await until(control('confirm'),click(run_ref));
    await inspect(`commit,${parent}`);
    let original;
    for (mode of ['denied','missing','wrong','ok','repeat']) {
      const count = exportsRead.length;
      await until(s=>exportsRead.length>count && control('confirm')(s),click('confirm'));
      assert.equal(exportsRead.length,count+1);
      await inspect(`shot,02-${mode}`);
      if (!['ok','repeat'].includes(mode)) {
        assert.deepEqual(await readdir(parent),[]);
        continue;
      }
      assert(existsSync(output));
      const info = await stat(output);
      assert.equal(info.mode & 0o777,0o700);
      const names = ['analysis-input.json','analysis-result.json','analysis.py','candles.csv','evidence.json','source.json'];
      assert.deepEqual((await readdir(output)).sort(),names);
      for (const name of names) {
        const path = resolve(output,name);
        assert.equal((await stat(path)).mode & 0o777,0o600);
        const bytes = await readFile(path);
        assert(!bytes.includes(token) && bytes.equals(await readFile(resolve(fixture,name))),name);
      }
      if (mode==='ok') original = info.ino;
      else assert.equal(info.ino,original);
    }
    console.log(execFileSync('/usr/bin/python3',['-SB','../ops/study_files.py','verify',output],{encoding:'utf8',env:{}}).trim());
    await until(control(run_ref),click('cancel'));
    mode='ok';
    const openExport = `outputs-analysis-${run_ref}-${revision}`;
    const countBeforeReopen = reads.length;
    await inspect(button('back'),'wait,350','button,dock-outputs','wait,450','shot,02-outputs');
    await inspect(`has-button,outputs-export-${run_ref}-${revision}`,`has-button,${openExport}`,
      'resize,912,624','wait,550','shot,02-outputs-narrow',`has-button,outputs-export-${run_ref}-${revision}`,`has-button,${openExport}`);
    await until(s=>visible('latest')(s) && control(run_ref)(s),`button,${openExport}`,'wait,450','shot,02-open-narrow');
    const grouped = JSON.parse(await member('analysis-result.json')).result?.results;
    if (Array.isArray(grouped) && grouped[0]?.instrument && grouped[0]?.end_close_time_ms_utc
        && grouped[0]?.start_open_time_ms_utc && grouped[0]?.complete_groups != null) {
      const first = 'analysis-column-instrument', last = 'analysis-column-end_close_time_ms_utc';
      await inspect(`has-button,${first}`,`no-button,${last}`,`scroll-at,${first},hscroll,-10000`,
        'wait,200','shot,02-right',`has-button,${last}`,`no-button,${first}`,
        `scroll-at,${last},hscroll,10000`,'wait,200','shot,02-left',`has-button,${first}`,`no-button,${last}`);
    }
    await inspect('resize,1350,860','wait,450');
    assert.deepEqual(reads.slice(countBeforeReopen).map(r=>r.run_ref),[run_ref]);
    await inspect('no-button,study-analysis-start','no-button,study-analysis-rerun','shot,02-exact-run');
    assert.equal(writes.length,0);
    await until(visible('copy-script'),button('report'));
    await inspect('shot,context',button('size'),'resize,1350,1120','wait,250','shot,context-full');
    const digest = data=>createHash('sha256').update(data).digest('hex');
    const hashes = {script:digest(await member('analysis.py')),input:digest(await member('analysis-input.json')),
      evidence:manifest.evidence_sha256,worker:manifest.analysis.worker_sha256,report:manifest.analysis.execution_report_sha256};
    for (const [id,hash] of Object.entries(hashes)) {
      assert.equal((await inspect(button(`copy-${id}`))).copied,hash,id);
    }
    console.log('PASS context',processes.at(-1),run_ref,hashes);
    await until(visible('previous'),button('latest'));
    await inspect('no-button,study-analysis-copy-script','shot,context-failed');
    const report = history.get(run_ref).result;
    report.source.revision++;
    await until(visible('latest'),button('previous'));
    await inspect('no-button,study-analysis-copy-script','shot,context-version');
    await until(visible('previous'),button('latest'));
    report.source.revision--;
    mode='revoked';
    await until(()=>release,button('previous'));
    await until(visible('previous'),button('latest'));
    release();
    release=undefined;
    await inspect('wait,500','no-button,study-analysis-copy-input','shot,context-late');
    mode='wrong';
    const count = exportsRead.length;
    await until(()=>exportsRead.length>count,button('previous'));
    await inspect('wait,500','no-button,study-analysis-copy-input','shot,context-conflict');
    mode='ok';
    await until(visible('copy-input'),button('report'));
    await inspect(button('result'),button('size'),'resize,1350,860','wait,250');
    const revoked = await mkdtemp(resolve(root,'revoked-'));
    await until(control('confirm'),click(run_ref));
    mode='revoked';
    await until(()=>release,`commit,${revoked}`,click('confirm'));
    denied=true;
    await until(s=>!s.studies.length);
    release();
    await inspect('wait,900','shot,03-revoked');
    assert.deepEqual(await readdir(revoked),[]);
    console.log('PASS Metal historical analysis, cancellation, authenticated reads',exportsRead,'six identical files');
  });
  mode='ok';
  const openExport=`outputs-analysis-${run_ref}-${revision}`;
  await replay('export-denied',async inspect=>{
    await inspect('button,dock-outputs','wait,500',`no-button,${openExport}`,'shot,04-denied');
  });
  denied=false;
  await replay('export-restored',async(inspect,until)=>{
    await until(visible(task_ref));
    await inspect('button,dock-outputs','wait,500','shot,05-restored',`has-button,${openExport}`);
    const count = reads.length;
    await until(s=>visible('latest')(s) && control(run_ref)(s),`button,${openExport}`);
    await inspect('no-button,study-analysis-start','no-button,study-analysis-rerun','shot,06-reopened');
    assert.deepEqual(reads.slice(count).map(r=>r.run_ref),[run_ref]);
    assert.equal(writes.length,0);
    const nav = await readFile(resolve(state,'session-navigation.json'),'utf8');
    assert(!nav.includes(parent) && !nav.includes(question) && !nav.includes('analysis.py'));
    console.log('PASS export revalidated after restart, exact Run, no new analysis writes');
  });
}
async function replay_synthetic() {
  await replay('first',async(inspect,until)=>{
    await inspect('button,矩形 · 拖动标记区间','down,1122,472','drag,1202,639','up,1202,639');
    await until(s=>study && s.study_controls.includes(`study-replay-${study.task_ref}`),'click,320,780','commit,研究矩形内的走势','key,enter');
    assert(visible(study.task_ref)(await inspect('shot,01-card')));
    await until(visible('start'),button(study.task_ref));
    await until(visible('cancel'),`commit,${question}`,button('start'));
    assert.equal(writes[0].question,question);
    analysis.status='generating';
    const task = study.task_ref;
    const activeRun = analysis.run_ref;
    const agent = `study-agent-${task}`;
    await inspect('button,dock-agents','wait,900','shot,01a-agents',`button,agent-study-${task}`);
    const details = await until(s=>s.study_controls.includes(agent));
    assert.equal(details.dock_tab,'Agents');
    await until(visible('cancel'),'shot,01b-generating',`button,${agent}`);
    assert.equal(reads.at(-1).run_ref,activeRun);
    assert.equal(writes.length,1,'viewing delegated work must not restart it');
    await inspect('shot,01c-resumed-analysis');
    hold=true;
    await until(()=>release);
    await until(visible('rerun'),button('cancel'));
    release();
    assert(visible('rerun')(await inspect('wait,700',button('report'),
      'no-button,study-analysis-copy-script','shot,02-cancelled')));
    await until(visible('cancel'),button('rerun'));
    assert.equal(writes[2].question,question);
    await until(s=>writes.length===4 && visible('cancel')(s),button('edit'),`commit,${extra}`,button('start'));
    assert.equal(writes[3].question,question+extra);
    analysis.status='running';
    analysis.code='groups = group_by_day_one(samples)\nreturn summarize(groups)';
    await until(()=>reads.at(-1)?.status==='running');
    await inspect(button('code'),'shot,03-running');
  });
  const count = reads.length;
  await replay('restart',async(inspect,until)=>{
    await until(visible(study.task_ref));
    const original = await inspect('down,866,350','drag,806,350','up,806,350','assert,layout,0,540');
    const opened = await until(visible('cancel'),button(study.task_ref));
    assert(visible('back')(opened) && visible(study.task_ref)(opened));
    const closed = await inspect('shot,04-before-close','button,toggle-chart','wait,350','shot,04-closed');
    assert(!visible('back')(closed) && !closed.history && !closed.workspace.chart_open);
    const reopened = await inspect('button,dock-chart','wait,300');
    assert.deepEqual(reopened.workspace, original.workspace);
    await until(visible('cancel'),button(study.task_ref));
    assert(reads.length>count);
    assert.equal(reads.at(-1).run_ref,writes[3].run_ref);
    assert.equal(writes.length,4);
    const sources = await inspect('shot,04-restored','button,dock-resources','wait,380','shot,04-sources');
    assert.equal(sources.dock_tab,'Outputs');
    assert(!visible('back')(sources));
    await until(visible('cancel'),button(study.task_ref));
    assert.equal(reads.at(-1).run_ref,writes[3].run_ref);
    assert.equal(writes.length,4,'opening sources and returning must preserve the running analysis');
    analysis.status='completed';
    analysis.result={source:{task_ref:study.task_ref,revision:study.revision},
      result:{columns:['首日方向','样本数','七天中位数'],rows:[['上涨',11,'1.24%'],['下跌',8,'-0.67%']]}};
    await until(visible('rerun'));
    await inspect('shot,05-table',button('code'),'shot,06-code',button('report'),
      'no-button,study-analysis-copy-input','shot,07-report',button('result'));
    await until(visible('cancel'),button('edit'),'commit,改看三天。',button('start'));
    assert.equal(writes[4].question,question+extra+'改看三天。');
    await inspect(button('start'),'wait,300');
    assert.equal(writes.length,5);
    analysis.status='failed';
    analysis.error='原会话未返回匹配的最终 Python 代码块。';
    await until(visible('rerun'));
    await inspect('shot,07a-failure');
    const prior = await until(visible('latest'),button('previous'));
    assert(!['start','rerun','cancel','edit'].some(id=>visible(id)(prior)));
    assert.equal(reads.at(-1).run_ref,writes[3].run_ref);
    const draft = '保留会话草稿';
    const full = await inspect('click,320,780',`commit,${draft}`,'shot,07b-history',button('code'),'shot,07c-code',
      button('size'),'shot,07c-max');
    assert.equal(full.draft,draft);
    assert(visible('latest')(full) && !visible(study.task_ref)(full));
    const restored = await inspect(button('size'),button('report'),'shot,07d-source');
    assert(visible('latest')(restored) && visible(study.task_ref)(restored));
    assert.deepEqual(restored.workspace,original.workspace);
    const small = await inspect('resize,740,635','wait,250',button('code'),'shot,07d-narrow-code',
      button('report'),'shot,07d-narrow-source');
    assert(!visible('size')(small) && visible('latest')(small));
    await until(visible('rerun'),button('latest'));
    const wide = await inspect('resize,1350,860','wait,250','shot,07d-latest');
    assert(visible('back')(wide) && visible(study.task_ref)(wide));
    assert.equal(wide.draft,draft);
    assert.equal(reads.at(-1).run_ref,writes[4].run_ref);
    await until(visible('cancel'),button('rerun'));
    assert.equal(writes[5].question,writes[4].question);
    analysis.status='completed';
    analysis.code='print(summary)';
    analysis.result={source:{task_ref:study.task_ref,revision:study.revision},result:{rows:[{'三天样本数':19}]}};
    await until(visible('rerun'));
    await inspect('shot,07e-rerun');
    const snapshot = await until(s=>s.history && s.chart?.history_mark,button('back'));
    assert.deepEqual(snapshot.chart.history_mark,message.discussion.annotations[0]);
    assert.deepEqual(snapshot.workspace,original.workspace);
    assert.equal(snapshot.draft,draft);
    await until(s=>!s.history && s.chart?.bars>=100,'shot,08-original','button,restore');
    await inspect('wait,300','shot,08-restored','assert,layout,0,540');
    await until(visible('rerun'),button(study.task_ref));
    const fromChat = await until(s=>s.history && s.chart?.history_mark && !visible('back')(s),'button,snapshot-0');
    assert.deepEqual(fromChat.chart.history_mark,message.discussion.annotations[0]);
    await until(s=>!s.history && s.chart?.bars>=100,'button,restore');
    await until(visible('rerun'),button(study.task_ref));
    await until(s=>followup && s.messages===2 && !s.pending_results && visible('rerun')(s),
      button('code'),'click,320,780','key,enter');
    await until(s=>!visible('back')(s) && !s.history && s.dock_tab==='Chart','shot,08-chat','button,dock-chart');
    await inspect('wait,300','shot,08-closed','assert,layout,0,540');
    await until(s=>s.index===1 && s.ready && !s.studies.length,'button,session-open-1');
    assert(!(await inspect('shot,09-other')).study_controls.some(id=>id.startsWith('study-analysis-')));
    await until(visible(study.task_ref),'button,session-open-0');
    await until(visible('rerun'),button(study.task_ref));
    study.revision++;
    analysis=null;
    await until(s=>s.studies[0]?.revision===4 && visible(study.task_ref)(s));
    const fresh = await until(visible('start'),button(study.task_ref));
    assert(!visible('rerun')(fresh));
    assert.equal(reads.at(-1).revision,4);
    await inspect('shot,10-new-version');
    await until(visible('cancel'),'commit,统计样本数',button('start'));
    analysis.status='failed';
    analysis.error='本次分析执行失败';
    await until(visible('rerun'));
    await inspect('shot,11-failed');
    const before = writes.length;
    const agent = `study-agent-${study.task_ref}`;
    const expand = `button,agent-study-${study.task_ref}`;
    const canResume = s=>s.study_controls.includes(agent);
    await inspect('button,dock-agents','wait,900');
    await until(canResume,expand);
    assert.equal(reads.at(-1).revision,4);
    release=undefined;
    hold=true;
    await until(()=>release);
    const late = release;
    study.revision++;
    analysis=null;
    await until(s=>s.studies[0]?.revision===5);
    late();
    const stale=await inspect('wait,400','shot,11b-stale-delegation');
    assert.equal(stale.dock_tab,'Agents');
    assert(!canResume(stale),'a stale read from the same task must not reopen revision 4');
    await inspect('wait,2400');
    await until(s=>canResume(s) && reads.at(-1)?.revision===5,expand);
    assert.equal(writes.length,before);
    await until(visible('start'), `button,${agent}`);
    const beforeDenial = await until(s=>s.history && s.chart?.history_mark,button('back'));
    assert.deepEqual(beforeDenial.chart.history_mark,message.discussion.annotations[0]);
    await inspect('shot,11c-original');
    denied=true;
    const afterDenial = await until(s=>!s.studies.length && !canResume(s) && !s.history &&
      !s.study_controls.some(id=>id.startsWith('study-analysis-')) && s.chart?.bars>=100);
    assert(afterDenial.ready && afterDenial.messages && !afterDenial.chart.history_mark);
    await inspect('shot,12-denied');
    await writeFile(resolve(root,'history-access.json'),JSON.stringify({beforeDenial,afterDenial}));
    assert.equal(writes.length,before,'stale and denied analysis views must not submit new work');
  });
  await writeFile(resolve(root,'passed.json'),JSON.stringify({processes,reads,writes},null,2));
  console.log('PASS Metal study analysis, stale poll, cancel, rerun, replace, restart, previews, original selection, switch, revision, failure, denial');
}
try {
  // Both launches must use the same build even when another replay relinks window.
  await copyFile(resolve(process.env.CARGO_TARGET_DIR ?? 'target','debug/examples/window'),resolve(state,'window'));
  if (fixture) await replay_export();
  else await replay_synthetic();
} finally {
  server.close();
  await rm(state,{recursive:true,force:true});
}
