// From repo root, after building the replay-gpu,progress-replay window example:
// mise exec -- node --import tsx --test desktop/scripts/replay-native-chart.mjs
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

// Only a fresh, empty Core. No agent, exchange account, or execution role.
// Set HRAFN_RECOVERY_BACKEND to a checkout with HTTP Session history and workspace support.
const desktop = resolve(import.meta.dirname, '..');
const backend = process.env.HRAFN_RECOVERY_BACKEND ?? resolve(desktop,'..');
const {create_core_fixture_for_tests, reserve_port_for_tests} = await import(
  pathToFileURL(resolve(backend,'tests/scenarios/core-fixture.ts')).href);
async function open_session_for_tests(t, market = false) {
  const core = await create_core_fixture_for_tests(t);
  await core.start({TOOL_RUNTIME_PORT:String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN:randomUUID(),
    ...(market ? {HRAFN_MARKET:'hyperliquid'} : {})}, 'src/bootstrap/role-process.ts');
  const res = await core.api('/v1/sessions', {method:'POST', id:randomUUID(), body:{name:'原生图表复核'}});
  assert.ok(res.ok);
  const {session_ref:session} = await res.json();
  const root = await mkdtemp(resolve(desktop, 'target/chart-native-'));
  t.diagnostic(root);
  const history = async () => (await (await core.api(`/v1/sessions/${session}/messages?limit=50`)).json()).messages;
  function launch(name, port = core.port) {
    const dir = resolve(root, name);
    const child = spawn('target/debug/examples/window', ['--watch','--gpu',dir,'--stdin'], {
      cwd:desktop, env:{HOME:process.env.HOME, PATH:process.env.PATH, TMPDIR:process.env.TMPDIR,
        API_PORT:String(port), API_AUTH_TOKEN:core.token, HRAFN_DESKTOP_SESSIONS:session,
        HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_STATE_DIR:root}, stdio:['pipe','pipe','inherit'], timeout:90000});
    const exited = once(child,'exit');
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM'); });
    const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
    const inspect = async (...commands) => {
      child.stdin.write([...commands,'inspect-chart',''].join('\n'));
      for (;;) {
        const {done,value} = await lines.next();
        assert.ok(!done, `window closed in ${name}`);
        if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
      }
    };
    const until = async predicate => {
      const end = Date.now()+25000;
      while (Date.now()<end) {
        const state = await inspect('wait,150');
        if (predicate(state)) return state;
      }
      throw Error(`window did not reach ${predicate}`);
    };
    return {dir, inspect, until, pid:child.pid, close:async () => {
      child.stdin.end();
      assert.deepEqual(await exited,[0,null]);
    }};
  }
  return {core, session, root, history, launch};
}

test('native chart drag on a public candle page', async t => {
  const {launch, history} = await open_session_for_tests(t,true);
  const ui = launch('drag');
  const ready = await ui.until(s => s.ready && s.chart?.bars > 0 && !s.loading);
  assert.equal(ready.chart.ordered,true);
  t.diagnostic(JSON.stringify({pid:ui.pid, instrument:ready.chart.instrument,interval_ms:ready.chart.interval_ms,
    bars:ready.chart.bars,first_ms:ready.chart.first_ms,last_ms:ready.chart.last_ms,as_of_ms:ready.chart.as_of_ms}));
  const initial = await ui.inspect('button,focus-chart','wait,450','button,水平线 · 单击标出支撑或阻力',
    'click,700,380','wait,300','shot,before');
  assert.equal(initial.chart.user_marks,1);
  const rss = () => Number(execFileSync('ps',['-p',String(ui.pid),'-o','rss='],{encoding:'utf8'}).trim());
  const before = rss();
  const updated = await ui.inspect('measure-drag,700,380');
  const after = rss();
  await ui.inspect('shot,after');
  const samples = (await readFile(resolve(ui.dir,'drag.csv'),'utf8')).trim().split('\n').slice(1).map(r=>r.split(','));
  assert.equal(samples.length,35);
  assert.equal(updated.chart.user_marks,1);
  assert.equal(updated.chart.presentations[0][0],initial.chart.presentations[0][0]);
  assert.equal(updated.chart.annotations[0].price,samples.at(-1)[1]);
  assert.notEqual(initial.chart.annotations[0].price,updated.chart.annotations[0].price);
  const undone = await ui.inspect('stroke,cmd-z','shot,undo');
  assert.deepEqual(undone.chart.annotations,initial.chart.annotations);
  assert.deepEqual(await history(),[]);
  await ui.close();
  const quantiles = index => {
    const ms = samples.slice(5).map(r=>Number(r[index])/1e6).sort((a,b)=>a-b);
    return [0.5,0.95,1].map(p=>ms[Math.ceil(ms.length*p)-1]);
  };
  t.diagnostic(JSON.stringify({warmup:5,frames:30,distinct_prices:new Set(samples.map(r=>r[1])).size,
    dispatch_to_paint_ms:quantiles(2),paint_interval_ms:quantiles(3),rss_kib:[before,after]}));
});

test('accepted message loses the response and recovers once beside the next draft', async t => {
  const {core,session,root,history,launch} = await open_session_for_tests(t);
  let lost = false, reopened = false, posts = 0, request, event;
  const reads = [];
  const proxy = createServer(async (req,res) => {
    try {
      const path = new URL(req.url,'http://127.0.0.1').pathname;
      if (lost && !reopened) { res.writeHead(503); res.end('{}'); return; }
      const write = req.method === 'POST' && path === '/v1/messages';
      if (req.method !== 'GET' && !write) { res.writeHead(405); res.end(); return; }
      if (write) posts++;
      let body = '';
      for await (const part of req) body += part;
      const id = req.headers['idempotency-key'];
      const upstream = await core.api(req.url, write ? {method:'POST',id,body:JSON.parse(body)} : {});
      const text = await upstream.text();
      if (write && upstream.ok) {
        const receipt = JSON.parse(text);
        assert.equal(receipt.kind,'accepted');
        request = id;
        event = receipt.event_ref;
        lost = true;
        req.socket.destroy();
        return;
      }
      if (reopened && upstream.ok && (path.includes('/receipts/') || path.endsWith('/messages'))) reads.push(path);
      res.writeHead(upstream.status,{'Content-Type':'application/json'}); res.end(text);
    } catch (error) { res.destroy(); t.diagnostic(error.name); }
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(()=>{proxy.close();proxy.closeAllConnections()});
  const port = proxy.address().port;
  const disk = async () => JSON.parse(await readFile(resolve(root,`127.0.0.1-${port}`,`${session}.json`),'utf8'));
  const initial = launch('lost',port);
  await initial.until(s=>s.ready);
  const text='原消息核对', next='下一条草稿';
  await initial.inspect('key,cmd-l',`commit,${text}`,'key,enter','wait,700');
  assert.ok(lost && request && event);
  await initial.inspect('key,cmd-l','key,cmd-a',`commit,${next}`,'wait,650','shot,next');
  await initial.close();
  const pending = await disk();
  assert.equal(pending.pending.length,1);
  assert.equal(pending.pending[0].request_id,request);
  assert.equal(pending.draft.text,next);
  reopened=true;
  const resume = launch('reopen',port);
  await resume.until(s=>s.ready && s.messages===1);
  await resume.inspect('wait,800','shot,restored');
  await resume.close();
  const saved = await disk();
  assert.equal(saved.draft.text,next);
  assert.deepEqual(saved.pending,[]);
  const rows = await history();
  assert.equal(rows.length,1);
  assert.equal(rows[0].request_id,request);
  assert.equal(rows[0].event_ref,event);
  assert.equal(rows[0].text,text);
  assert.equal(posts,1);
  assert.ok(reads.length);
  t.diagnostic(JSON.stringify({session,request,event,posts,reads,rows:rows.length,pending:saved.pending.length,draft:saved.draft.text}));
});
