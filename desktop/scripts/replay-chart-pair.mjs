// From desktop, build the window example with replay-gpu then run with node --import tsx.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocketServer} from 'ws';
import {parse_role_config} from '../../src/bootstrap/config.ts';
import {start_core} from '../../src/bootstrap/core.ts';
import {reserve_port_for_tests, wait_for_for_tests} from '../../tests/scenarios/core-fixture.ts';

const hour = 3_600_000;
const intervals = {'15m':hour/4, '1h':hour, '4h':4*hour, '1d':24*hour};
const drawing = 'button,水平线 · 单击标出支撑或阻力';
const slot = (time, step) => Math.floor(time/step)*step;
const at = (action, point) => `${action},${point[1]},${point[2]}`;
const clean = ({chart}) => chart?.user_marks === 0 && chart.discussion === null;
const before = ({interval, startTime}) => ({interval, startTime:startTime-100*intervals[interval], endTime:startTime-1});
const same_window = (left, right) => right && left.interval===right.interval &&
  left.startTime===right.startTime && left.endTime===right.endTime;

function fixture_bar(coin, interval, time) {
  const step = intervals[interval];
  const phase = time / step;
  const open = Math.round(50900 + 920*Math.sin(phase/13) + 280*Math.sin(phase/3));
  const close = open + 145*Math.round(Math.sin(phase*1.13)) + 21;
  return {s:coin, i:interval, t:time, T:time+step-1, o:String(open), c:String(close),
    h:String(Math.max(open,close)+54), l:String(Math.min(open,close)-71), v:String(4+phase%11)};
}

async function start_pair_core_for_tests(t, root) {
  const upstream = globalThis.fetch;
  const NativeWebSocket = globalThis.WebSocket;
  const socket = new WebSocketServer({host:'127.0.0.1', port:0});
  await once(socket, 'listening');
  const requests = [];
  let failSnapshot = false;
  let failWarmup = true;
  let firstWarmup;
  let firstCoarseWarmup;
  let snapshotWarmup;
  let heldWarmup;
  let streamOnline = false;
  const gap = slot(Date.now(), 4*hour) - 32*hour;
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  let held = false;
  let overtaken = false;
  const publicMarket = process.env.HRAFN_PAIR_PUBLIC_MARKET === '1';
  if (!publicMarket) {
    t.mock.method(globalThis, 'WebSocket', class extends NativeWebSocket {
      constructor(url) {
        assert.equal(url, 'wss://api.hyperliquid.xyz/ws');
        super(`ws://127.0.0.1:${socket.address().port}`);
      }
    });
  }
  function publish_fixture_candle(client, {coin, interval}) {
    const time = slot(Date.now(),intervals[interval]);
    client.send(JSON.stringify({channel:'candle', data:fixture_bar(coin,interval,time)}));
  }
  socket.on('connection', client => {
    if (!streamOnline) {
      client.terminate();
      return;
    }
    const subscriptions = new Map();
    const heartbeat = setInterval(() => {
      for (const subscription of subscriptions.values()) publish_fixture_candle(client,subscription);
    },1000);
    client.on('close', () => clearInterval(heartbeat));
    client.on('message', bytes => {
      const {method, subscription} = JSON.parse(bytes);
      if (method==='ping') client.send(JSON.stringify({channel:'pong'}));
      if (method==='subscribe') {
        subscriptions.set(`${subscription.coin}:${subscription.interval}`,subscription);
        publish_fixture_candle(client,subscription);
      } else if (method==='unsubscribe') {
        subscriptions.delete(`${subscription.coin}:${subscription.interval}`);
      }
    });
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.hyperliquid.xyz/info');
    const {type, req} = JSON.parse(String(options.body));
    assert.equal(type, 'candleSnapshot');
    const {coin, interval, startTime, endTime} = req;
    assert.equal(coin, 'BTC');
    const window = {interval, startTime, endTime};
    requests.push(window);
    if (interval==='1h' && !firstWarmup) firstWarmup = before(window);
    if (interval==='4h' && !firstCoarseWarmup) firstCoarseWarmup = before(window);
    // Keep this fixture window uncached so the snapshot can exercise its own upstream outage.
    let omitFirst = same_window(window,firstCoarseWarmup);
    if (same_window(window,firstWarmup)) {
      if (failWarmup) throw new TypeError('fixture upstream disconnected');
      if (heldWarmup && !heldWarmup.started) {
        heldWarmup.started = true;
        omitFirst = heldWarmup.omitFirst;
        await heldWarmup.read;
      }
    }
    if (same_window(window,snapshotWarmup)) throw new TypeError('fixture history upstream disconnected');
    if (interval === '4h' && !held) {
      held = true;
      await slow;
      overtaken = true;
    }
    if (publicMarket) return upstream(url, options);
    if (failSnapshot && interval==='4h') return new Response(null,{status:503});
    const step = intervals[interval];
    const bars = [];
    for (let time = startTime; time <= endTime; time += step) {
      if ((interval === '4h' && time === gap) || (omitFirst && time === startTime)) continue;
      bars.push(fixture_bar(coin,interval,time));
    }
    return Response.json(bars);
  });
  const port = await reserve_port_for_tests();
  const token = randomUUID();
  const config = parse_role_config('core', {HRAFN_MARKET:'hyperliquid', HRAFN_DB_PATH:resolve(root,'core.sqlite'),
    HRAFN_CONFIG_DIR:resolve(root,'config'), API_AUTH_TOKEN:token, CONFIG_AUTH_TOKEN:randomUUID(), API_PORT:String(port)});
  assert.equal(config.kind, 'ok');
  const umask = process.umask();
  const core = start_core(config.value, {accounts:[]});
  void core.catch(() => {});
  t.after(async () => {
    release();
    heldWarmup?.release();
    process.emit('disconnect');
    try { await core; }
    finally {
      process.umask(umask);
      for (const client of socket.clients) client.terminate();
      await new Promise(done => socket.close(done));
    }
  });
  async function api(path, body) {
    const response = await upstream(`http://127.0.0.1:${port}${path}`, {
      method:body ? 'POST' : 'GET', signal:AbortSignal.timeout(5000),
      headers:{Authorization:`Bearer ${token}`, ...(body && {'Content-Type':'application/json','Idempotency-Key':randomUUID()})},
      ...(body && {body:JSON.stringify(body)}),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  const deadline = Date.now()+12_000;
  for (;;) {
    try { await api('/v1/health'); break; }
    catch (error) { if (Date.now()>=deadline) throw error; }
    await delay(60);
  }
  return {port, token, api, gap, requests, publicMarket, release, held:()=>held, overtaken:()=>overtaken,
    hourly_warmup_for_tests:()=>firstWarmup,
    restore_upstream_for_tests:()=>{failWarmup=false; streamOnline=true;},
    hold_warmup_for_tests:(omitFirst=false)=>{
      const {promise, resolve} = Promise.withResolvers();
      heldWarmup = {read:promise, release:resolve, started:false, omitFirst};
      return heldWarmup;
    },
    set_snapshot_failure_for_tests:enabled=>{failSnapshot=enabled;},
    set_snapshot_warmup_failure_for_tests:window=>{snapshotWarmup=window;}};
}

function start_pair_window_for_tests(t, root, core, sessions, name) {
  const frames = resolve(root, name);
  const child = spawn('target/debug/examples/window',['--watch','--gpu',frames,'--stdin'],{
    stdio:['pipe','pipe','inherit'], env:{HOME:root, PATH:process.env.PATH, API_PORT:String(core.port), API_AUTH_TOKEN:core.token,
      HRAFN_DESKTOP_SESSIONS:sessions.join(','), HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_STATE_DIR:root},
  });
  const exit = once(child, 'exit');
  t.after(() => child.kill());
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const dispatch = (...commands) => child.stdin.write(commands.join('\n')+'\n');
  const inspect = async () => {
    dispatch('inspect-chart');
    for (;;) {
      const {value, done} = await lines.next();
      assert(!done, 'window stopped before inspection');
      if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
    }
  };
  const until = async (predicate, name) => {
    const deadline = Date.now()+18_000;
    for (;;) {
      const value = await inspect();
      if (predicate(value)) return value;
      assert(Date.now()<deadline, `${name}: ${JSON.stringify({...value,pair:undefined}).slice(0,4500)}`);
      await delay(120);
    }
  };
  return {dispatch, inspect, until, stop:async()=>{
    child.stdin.end();
    assert.equal((await exit)[0],0);
  }};
}

test('independent charts, immutable discussions and cutoff on the Metal window', {timeout:150_000}, async t => {
  await mkdir('target', {recursive:true});
  const root = process.env.HRAFN_PAIR_EVIDENCE
    ? await mkdtemp(resolve(process.env.HRAFN_PAIR_EVIDENCE,'chart-pair-'))
    : await mkdtemp(resolve('target/chart-pair-'));
  console.log('Chart pair evidence:', root);
  const core = await start_pair_core_for_tests(t,root);
  const first = await core.api('/v1/sessions',{name:'双周期复盘'});
  const second = await core.api('/v1/sessions',{name:'独立交易会话'});
  const sessions = [first.session_ref,second.session_ref];
  const {dispatch, inspect, until, stop} = start_pair_window_for_tests(t,root,core,sessions,'frames');
  dispatch('resize,1184,784');
  const initial = await until(s=>s.index===0 && s.chart?.interval_ms===hour,'initial hourly chart');
  assert.equal(initial.chart.bars,100);
  assert.equal(initial.chart.ema_group[3],null);
  assert.equal(initial.chart.warmup,'预热历史不足（图表窗口前 0/104 根连续 K 线） · 历史行情读取失败');
  dispatch('button,chart-pair');
  await wait_for_for_tests(core.held,12_000);
  dispatch('button,chart-pair-1-trigger', 'button,chart-pair-1-15m');
  await until(s=>s.pair?.companion.interval_ms===hour/4,'15m overtakes slow 4h');
  core.release();
  await wait_for_for_tests(core.overtaken,8_000);
  dispatch('wait,350');
  assert.equal((await inspect()).pair.companion.interval_ms,hour/4);
  dispatch('button,chart-pair-1-trigger', 'button,chart-pair-1-4h');
  const stacked = await until(s=>s.pair?.companion.interval_ms===4*hour && s.pair.companion.points.length>0,'4h companion');
  assert(stacked.pair.active.points[0][2]<stacked.pair.companion.points[0][2]);
  dispatch('shot,01-stacked','button,focus-chart');
  const wide = await until(s=>s.workspace.chart_focused && s.pair?.active.points.length>0,'focused pair');
  const {active,companion} = wide.pair;
  assert.equal(active.instrument,companion.instrument);
  assert.equal(active.points[0][2],companion.points[0][2]);
  assert(active.points[0][1]<companion.points[0][1]);
  const linked = active.points.find(([ms])=>ms!==slot(ms,4*hour) &&
    companion.points.some(([other])=>other===slot(ms,4*hour)));
  assert(linked);
  dispatch(at('move',linked));
  const linkedState = await until(s=>s.pair?.companion.cursor?.candle_ms===slot(linked[0],4*hour),'crosshair on the containing 4h candle');
  assert.equal(linkedState.pair.companion.cursor.time_ms,linked[0]);
  dispatch('shot,02-linked');
  if (!core.publicMarket) {
    const gap = active.points.find(([ms])=>slot(ms,4*hour)===core.gap);
    assert(gap);
    dispatch(at('move',gap));
    const missing = await until(s=>s.pair?.companion.cursor?.time_ms===gap[0],'missing target bucket');
    assert.deepEqual(missing.pair.companion.cursor,{time_ms:gap[0],candle_ms:null,price:null,ohlc:null});
    assert.equal(missing.pair.companion.linked_notice,'对应时段无 K 线');
    dispatch(at('shift-click',gap),'move,41,12','shot,03-gap');
    const fixed = await until(s=>s.pair?.companion.located_ms===gap[0],'pin a UTC time across a gap');
    assert.equal(fixed.pair.active.located_ms,gap[0]);
    assert.equal(fixed.pair.active.cursor.candle_ms,gap[0]);
    assert.deepEqual(fixed.pair.companion.cursor,missing.pair.companion.cursor);
    assert.equal(fixed.pair.active.marks,0);
    dispatch('button,clear-pair-location');
    await until(s=>s.pair?.active.located_ms===null && s.pair.companion.located_ms===null,'clear the fixed time');
  }
  dispatch(at('click',companion.points[4]));
  const promoted = await until(s=>s.pair?.active.interval_ms===4*hour,'activate 4h by clicking its plot');
  dispatch(drawing,at('click',promoted.pair.active.points[5]));
  const drawn = await until(s=>s.chart?.discussion?.interval==='4h','draw on 4h');
  const attachment = drawn.chart.discussion;
  assert.equal(attachment.annotations.length,1);
  assert.equal(attachment.annotations[0].start_ms% (4*hour),0);
  dispatch(at('click',drawn.pair.companion.points[5]));
  const hourly = await until(s=>s.pair?.active.interval_ms===hour,'activate 1h with a 4h draft');
  assert.deepEqual(hourly.chart.discussion,attachment);
  dispatch(drawing,at('click',hourly.pair.active.points[6]));
  const local = await until(s=>s.pair?.active.marks===1,'independent hourly mark');
  assert.equal(local.pair.active.attached,0);
  assert.deepEqual(local.chart.discussion,attachment);
  dispatch('shot,04-attachment-owner');
  const failedWindow = core.hourly_warmup_for_tests();
  if (!core.publicMarket) {
    assert.equal(local.pair.active.live_label,'实时行情暂不可用');
    const offset = core.requests.length;
    dispatch('button,retry-warmup-1h');
    await wait_for_for_tests(()=>core.requests.length>offset,8_000);
    const failedAgain = await until(s=>s.chart?.warmup && !s.chart.warmup_loading,'retry while upstream is offline');
    assert.equal(failedAgain.chart.ema_group[3],null);
    assert.deepEqual(core.requests.slice(offset).find(r=>r.interval==='1h'),failedWindow);
  }
  core.restore_upstream_for_tests();
  if (!core.publicMarket) {
    await until(s=>s.pair.active.live_label==='实时 · 形成中','live stream recovers independently');
    const switchedChart = core.hold_warmup_for_tests(true);
    dispatch('button,retry-warmup-1h');
    await wait_for_for_tests(()=>switchedChart.started,8_000);
    dispatch('button,chart-pair-0-trigger', 'button,chart-pair-0-15m');
    await until(s=>s.pair?.active.interval_ms===hour/4,'switch intervals during an older-page read');
    dispatch('button,chart-pair-0-trigger', 'button,chart-pair-0-1h');
    await until(s=>s.pair?.active.interval_ms===hour,'return to the hourly chart');
    switchedChart.release();
    const stillPartial = await until(s=>!s.chart.warmup_loading,'discard warmup result from the removed hourly panel');
    assert.equal(stillPartial.chart.ema_group[3],null);
    assert.deepEqual(stillPartial.chart.discussion,attachment);

    const switchedSession = core.hold_warmup_for_tests(true);
    dispatch('button,retry-warmup-1h');
    await wait_for_for_tests(()=>switchedSession.started,8_000);
    dispatch('button,restore-layout','button,session-open-1');
    await until(s=>s.index===1,'switch sessions during an older-page read');
    switchedSession.release();
    const isolated = await until(s=>s.index===1 && clean(s),'load the independent session');
    assert.equal(isolated.pair,undefined);
    dispatch('button,session-open-0');
    await until(s=>s.index===0 && s.pair?.active.interval_ms===hour,'return to the first session');
    dispatch('button,focus-chart');
    const returned = await until(s=>s.workspace.chart_focused && !s.chart.warmup_loading,'discard read from the prior session view');
    assert.equal(returned.chart.ema_group[3],null);
    assert.deepEqual(returned.chart.discussion,attachment);
  }
  const recovering = core.hold_warmup_for_tests();
  const offset = core.requests.length;
  dispatch('button,retry-warmup-1h');
  await wait_for_for_tests(()=>recovering.started,8_000);
  const pending = await until(s=>s.pair?.active.warmup_loading,'active hourly warmup retry');
  const cursor = pending.pair.active.points.find(([ms])=>ms===linked[0]);
  assert(cursor);
  dispatch(at('shift-click',cursor),'move,41,12');
  const beforeRecovery = await until(s=>s.pair?.companion.located_ms===cursor[0],'fixed time during retry');
  assert.equal(beforeRecovery.pair.companion.cursor.candle_ms,slot(cursor[0],4*hour));
  assert.equal(beforeRecovery.chart.ema_group[3],null);
  assert.deepEqual(core.requests.slice(offset).find(r=>r.interval==='1h'),failedWindow);
  dispatch('shot,04b-warmup-pending');
  recovering.release();
  const recovered = await until(s=>s.chart?.ema_group[3]!=null && s.chart.warmup===null,'hourly EMA104 recovers');
  assert.equal(recovered.chart.bars,400);
  assert.equal(recovered.chart.last_ms,initial.chart.last_ms);
  assert(recovered.chart.ordered);
  assert.equal(recovered.chart.as_of_ms,beforeRecovery.chart.as_of_ms);
  assert.deepEqual(recovered.chart.visible,beforeRecovery.chart.visible);
  assert.deepEqual(recovered.chart.annotations,local.chart.annotations);
  assert.deepEqual(recovered.chart.discussion,attachment);
  assert.equal(recovered.pair.active.located_ms,cursor[0]);
  assert.equal(recovered.pair.companion.located_ms,cursor[0]);
  assert.deepEqual(recovered.pair.companion.cursor,beforeRecovery.pair.companion.cursor);
  assert.equal(recovered.pair.companion.ema104,beforeRecovery.pair.companion.ema104);
  console.log('Recovered the original hourly window', failedWindow, 'EMA104',recovered.chart.ema_group[3],
    'live',recovered.pair.active.live_label);
  dispatch('shot,04c-warmup-recovered','button,trade-replay');
  let replay = await until(s=>s.trade_replay && s.pair?.companion.points.length>0,'dual replay');
  const cutoff = replay.pair.active.as_of_ms;
  function assert_cutoff_for_tests(pair) {
    for (const pane of [pair.active,pair.companion]) {
      assert.equal(pane.as_of_ms,pair.active.as_of_ms);
      assert(pane.last_closed_ms<=pane.as_of_ms);
      assert.equal(pane.forming,false);
      assert.equal(pane.marks,0);
    }
  }
  assert_cutoff_for_tests(replay.pair);
  let unclosed;
  for (let step=0; step<8; step++) {
    unclosed = replay.pair.active.points.find(([ms])=>slot(ms,4*hour)!==core.gap &&
      slot(ms,4*hour)+4*hour>replay.pair.active.as_of_ms);
    if (unclosed) break;
    const previous = replay.pair.active.as_of_ms;
    dispatch('button,replay-step');
    replay = await until(s=>s.pair?.active.as_of_ms>previous,'step to a partially elapsed 4h bucket');
  }
  assert(unclosed);
  dispatch(at('shift-click',unclosed),'move,41,12','shot,05-replay');
  replay = await until(s=>s.pair?.companion.located_ms===unclosed[0],'replay pins the same UTC in both plots');
  assert.equal(replay.pair.active.cursor.candle_ms,unclosed[0]);
  assert.deepEqual(replay.pair.companion.cursor,{time_ms:unclosed[0],candle_ms:null,price:null,ohlc:null});
  assert.equal(replay.pair.companion.linked_notice,'截止时该周期未收盘');
  assert_cutoff_for_tests(replay.pair);
  const close = slot(unclosed[0],4*hour)+4*hour;
  while (replay.pair.active.as_of_ms<close) {
    const previous = replay.pair.active.as_of_ms;
    dispatch('button,replay-step');
    replay = await until(s=>s.pair?.active.as_of_ms>previous,'step towards the 4h close');
    assert_cutoff_for_tests(replay.pair);
    if (replay.pair.active.as_of_ms<close) assert.equal(replay.pair.companion.cursor.price,null);
  }
  assert(replay.pair.active.as_of_ms>cutoff);
  assert.equal(replay.pair.companion.cursor.time_ms,unclosed[0]);
  assert.equal(replay.pair.companion.cursor.candle_ms,slot(unclosed[0],4*hour));
  assert.notEqual(replay.pair.companion.cursor.price,null);
  dispatch('shot,05d-replay-closed');
  dispatch('button,replay-exit','button,discuss-drawings','commit,核对四小时图上的水平线','key,enter');
  const sent = await until(s=>s.messages===1 && s.chart?.discussion===null,'Core receipt clears only the 4h draft');
  assert.equal(sent.pair.active.marks,1);
  assert.equal(sent.pair.companion.marks,1);
  const messagePath = ref=>`/v1/sessions/${ref}/messages?limit=50`;
  const history = await core.api(messagePath(sessions[0]));
  assert.equal(history.messages.length,1);
  assert.deepEqual(history.messages[0].discussion,attachment);
  // The 4h draft belongs to the companion, even though the hourly chart is active at send time.
  assert.equal(sent.pair.active.interval_ms,hour);
  assert.equal(sent.pair.companion.interval_ms,4*hour);
  const submitted = history.messages[0].chart_context;
  assert.equal(submitted.interval,'4h');
  assert.equal(submitted.as_of_ms,attachment.as_of_ms);
  assert.deepEqual([submitted.visible_from_ms,submitted.visible_to_ms],sent.pair.companion.visible);
  assert.notDeepEqual(sent.pair.active.visible,sent.pair.companion.visible);
  if (!core.publicMarket) core.set_snapshot_failure_for_tests(true);
  dispatch('button,snapshot-0');
  const opened = await until(s=>s.history && (s.history_chart_error || s.chart?.history_mark),'open the Core history snapshot');
  if (!core.publicMarket) assert(opened.history_chart_error && !opened.chart);
  let snapshot = opened;
  if (opened.history_chart_error && !opened.chart) {
    const failedRequest = core.requests.findLast(r=>r.interval==='4h');
    dispatch('shot,05b-history-error');
    core.set_snapshot_failure_for_tests(false);
    const snapshotWarmup = before(failedRequest);
    if (!core.publicMarket) core.set_snapshot_warmup_failure_for_tests(snapshotWarmup);
    const offset = core.requests.length;
    dispatch('button,retry-snapshot');
    snapshot = await until(s=>s.history && s.chart?.history_mark,'retry the same history snapshot');
    assert.deepEqual(core.requests.slice(offset).find(r=>r.interval==='4h'),failedRequest);
    console.log('Recovered original 4h request', failedRequest);
    if (!core.publicMarket) {
      assert.match(snapshot.chart.warmup,/历史行情读取失败/);
      assert.equal(snapshot.chart.ema_group[3],null);
      dispatch('shot,05c-history-partial');
      core.set_snapshot_warmup_failure_for_tests(undefined);
      const offset = core.requests.length;
      dispatch('button,retry-warmup-4h');
      const refreshed = await until(s=>s.history && s.chart?.bars>snapshot.chart.bars && !s.chart.warmup_loading,
        'backfill the already loaded snapshot without replacing it');
      assert.deepEqual(core.requests.slice(offset).find(r=>r.interval==='4h'),snapshotWarmup);
      assert.equal(refreshed.chart.as_of_ms,snapshot.chart.as_of_ms);
      assert.equal(refreshed.chart.last_ms,snapshot.chart.last_ms);
      assert.deepEqual(refreshed.chart.visible,snapshot.chart.visible);
      assert.deepEqual(refreshed.chart.history_mark,snapshot.chart.history_mark);
      // This fixture has a real gap near the annotation. Older pages cannot seed EMA through it.
      assert.equal(refreshed.chart.ema_group[3],null);
      snapshot = refreshed;
    }
  }
  assert.equal(snapshot.chart.interval_ms,4*hour);
  assert.equal(snapshot.chart.as_of_ms,attachment.as_of_ms);
  assert.deepEqual(snapshot.chart.visible,sent.pair.companion.visible);
  assert.deepEqual(snapshot.chart.history_mark,attachment.annotations[0]);
  dispatch('shot,06-history','button,restore');
  await until(s=>s.pair?.companion.interval_ms===4*hour,'restore pair after reading history');
  dispatch('button,session-open-1');
  const isolated = await until(s=>s.index===1 && clean(s),'switch to independent session');
  assert.equal(isolated.pair,undefined);
  assert.deepEqual((await core.api(messagePath(sessions[1]))).messages,[]);
  dispatch('button,session-open-0');
  const returned = await until(s=>s.index===0 && s.pair?.companion.interval_ms===4*hour,'restore first session pair');
  assert.equal(returned.pair.active.marks,1);
  assert.equal(returned.pair.companion.marks,1);
  dispatch('shot,07-returned');
  await stop();

  const reopened = start_pair_window_for_tests(t,root,core,sessions,'reopened');
  reopened.dispatch('resize,1184,784');
  const restored = await reopened.until(s=>s.index===0 && s.pair?.companion.interval_ms===4*hour,'reopen persisted pair');
  assert.equal(restored.pair.active.interval_ms,hour);
  assert.equal(restored.pair.active.marks,1);
  assert.equal(restored.pair.companion.marks,1);
  reopened.dispatch('shot,08-reopened');
  await reopened.stop();
  await writeFile(resolve(root,'verification.json'),JSON.stringify({market:core.publicMarket?'public':'fixture',
    requests:core.requests, linked_ms:linked[0], coarse_open_ms:slot(linked[0],4*hour),
    gap_ms:core.gap, attachment, replay_cutoff:replay.pair.active.as_of_ms},null,2));
  for (const frame of ['01-stacked','02-linked','05-replay','05d-replay-closed','06-history','07-returned']) {
    const bytes = await readFile(resolve(root,'frames',frame+'.png'));
    assert(bytes.length>10000,frame);
  }
});
