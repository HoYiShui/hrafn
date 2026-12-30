// Run in desktop/ after building the replay-gpu window example.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {appendFile, mkdtemp} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';

const root = await mkdtemp(resolve('target/watch-replay-'));
console.log(root);
const [session, other, token, ref] = Array.from({length:4}, () => randomUUID());
const hour = 3_600_000;
const cutoff = Math.floor(Date.now()/hour)*hour;
const line = {kind:'horizontal_line', start_ms:cutoff-hour, price:'49340'};
const follow = {
  input_ref:randomUUID(), message_ref:randomUUID(), seq:8, received_at_ms:cutoff, queued_at_ms:cutoff+10_000,
  semantic_status:'processed', delivery:'sent', event:{kind:'market_observation', slot_ms:cutoff},
  text:'BTC 一小时收于 **49340**。你想看上一段区间吗？',
  chart_drawings:[{drawing_ref:ref, revision:1, interval:'1h', instrument:'BTC', as_of_ms:cutoff,
    annotation:line, label:'本根收盘 49340', removed:false}],
};
const prior = {
  ...follow, input_ref:randomUUID(), message_ref:randomUUID(), seq:7,
  received_at_ms:cutoff-hour, queued_at_ms:cutoff-hour+10_000,
  event:{kind:'market_observation', slot_ms:cutoff-hour}, text:'上一根收盘为 **49321**。',
  chart_drawings:[{...follow.chart_drawings[0], drawing_ref:randomUUID(), as_of_ms:cutoff-hour,
    annotation:{...line, start_ms:cutoff-2*hour, price:'49321'}, label:'上一根收盘 49321'}],
};
const origin = {event_ref:randomUUID(), seq:4};
const trend = process.argv.includes('--trend');
const submitted = trend ? {kind:'trend_line', start_ms:cutoff-4*hour, end_ms:cutoff-3*hour,
  start_price:'48581', end_price:'48593'} : {...line, price:'49365', start_ms:cutoff-3*hour};
const retest = trend || process.argv.includes('--retest');
const linked = {watch_ref:randomUUID(), revision:3, kind:'observation', status:'active', trigger:'price_cross',
  ...(retest && {trigger:'chart_retest',status:'completed',stage:'retested',record_ref:randomUUID(),
    touch_ref:randomUUID(),close_ref:randomUUID(),detail:'模拟行情 · 已确认后回踩'}),
  origin, purpose:'确认新的支撑位置', chart_line:{instrument:'BTC', interval:'1h', direction:'down',
    price:submitted.price, annotation_index:1, as_of_ms:cutoff-2*hour, start_ms:submitted.start_ms}};
const linkedInput = {...origin, session_ref:session, request_id:randomUUID(), received_at_ms:cutoff-2*hour,
  text:'支撑按第二条线看，下穿再提醒', discussion:{instrument:'BTC', interval:'1h', as_of_ms:cutoff-2*hour,
    network:'MAINNET', instrument_type:'perpetual', venue:'hyperliquid', annotations:[{...submitted,price:'49260'},submitted]},
  result:{state:'reply', text:'已提交观察。'}};
const linkedAlert = {...follow, input_ref:randomUUID(), message_ref:randomUUID(), seq:9,
  text:retest?'模拟行情 · 收盘确认后买一价回踩原线。':'买一价下穿支撑。', chart_drawings:[], event:{...follow.event,sources:[origin],checks:[{
    watch_ref:linked.watch_ref,disposition:'triggered',...(retest && {stage:'retested',record_ref:linked.record_ref}),
    sample:{kind:'best_bid',status:'current',instrument:'BTC',price:retest?submitted.price:'49340',
      source_time_ms:cutoff,observed_at_ms:cutoff}}]}};
if (trend) {
  delete linked.chart_line;
  linkedInput.discussion.annotations[0] = {...line, price:'49260'};
  linkedInput.text = '按第二条趋势线观察，15 分钟收盘后回踩再提醒';
  linked.trend_line = {event_ref:origin.event_ref,annotation_index:1,instrument:'BTC',interval:'1h',
    as_of_ms:linkedInput.discussion.as_of_ms,annotation:{...submitted}};
  linked.trigger_details = {kind:'chart_retest',instrument:'BTC',interval:'15m',direction:'up',
    line:{event_ref:origin.event_ref,annotation_index:1}};
  linkedAlert.event.checks[0].sample.price = '48582.0';
  linkedAlert.event.checks[0].trend_line = structuredClone(linked.trend_line);
  linkedAlert.event.checks[0].trigger = structuredClone(linked.trigger_details);
}
// Reproduce the six-line reminder with fresh identities and relative timestamps.
const six = process.argv.includes('--six-lines');
const watches = [linked];
if (six) {
  assert(!retest);
  const prices = ['49266','49571','49604','49628','49661','49966'];
  const discussion = linkedInput.discussion;
  discussion.interval = '15m';
  linkedInput.text = '六条线分别观察，前三条下穿，后三条上穿。';
  Object.assign(submitted, {price:prices[4], start_ms:discussion.as_of_ms-hour/4});
  discussion.annotations = prices.map(price => ({...submitted,price}));
  watches.length = 0;
  prices.forEach((price, i) => watches.push({...linked, watch_ref:i===4?linked.watch_ref:randomUUID(),
    chart_line:{...linked.chart_line, interval:'15m', price, direction:i<3?'down':'up',
      annotation_index:i, start_ms:submitted.start_ms}}));
  linkedAlert.text = 'BTC 向上穿越 49661（原图第 5 条线）\n\n' +
    '本次仅触发第五条线，其余五条未触发。观察进入独立冷却期。\n\n' +
    '采样报价与收盘确认不同，请结合原图复核。\n\n'.repeat(8);
  linkedAlert.event.sources = watches.map(() => origin);
  const sample = {...linkedAlert.event.checks[0].sample,price:'49667.0'};
  linkedAlert.event.checks = [4,0,1,2,3,5].map(i => ({watch_ref:watches[i].watch_ref,
    disposition:i===4?'triggered':'no_crossing',sample}));
}
const results = process.argv.includes('--results');
const alerts = [linkedAlert];
const access = process.argv.includes('--access');
const cross = access || process.argv.includes('--cross');
let dialogueOnly = false, research = true, holdHistory = false, releaseHistory;
const crossMessage = randomUUID();
if (cross) {
  const watch = {watch_ref:randomUUID(),revision:1,kind:'observation',status:'completed',
    trigger:'cross_interval_close',origin,purpose:'核对同刻收盘'};
  watches.push(watch);
  const legs = ['1h','15m'].map(interval => ({instrument:'BTC',interval,close:'49340',close_time_ms:cutoff,
    venue:'hyperliquid',network:'MAINNET',basis:'perpetual_trade_ohlcv'}));
  alerts.unshift({...linkedAlert,seq:10,message_ref:crossMessage,input_ref:randomUUID(),queued_at_ms:cutoff+11000,
    text:'两个周期同时收盘。',event:{...linkedAlert.event,checks:[{watch_ref:watch.watch_ref,
      disposition:'triggered',record_ref:randomUUID(),sample:{kind:'cross_interval_close',status:'current',
        instrument:'BTC',source_time_ms:cutoff,legs}}]}});
}
if (results) {
  linkedInput.result.text = '当前无法查看这条回复。请重新查询。';
  linkedInput.text = '分别观察 BTC 上沿和下沿，收盘越界时提醒我。';
  delete linkedInput.discussion;
  delete linked.chart_line;
  Object.assign(linked,{status:'completed',trigger:'channel_close',purpose:'BTC 上沿'});
  linkedAlert.text = 'BTC 15m · 首次收盘高于上沿 · 收 49771';
  linkedAlert.event.checks[0].sample = {kind:'candles',status:'current',instrument:'BTC',interval:'15m',close:'49771',source_time_ms:cutoff,observed_at_ms:cutoff};
  for (const [seq, purpose, text] of [[10,'BTC 下沿','BTC 15m · 首次收盘低于下沿 · 收 47010'],
    [11,'其他观察','另一条消息的跟进']]) {
    const source = seq===10 ? origin : {event_ref:randomUUID(),seq:5};
    const watch = {...linked,origin:source,purpose,watch_ref:randomUUID()};
    watches.push(watch);
    const sample = {...linkedAlert.event.checks[0].sample,close:'47010'};
    const check = {watch_ref:watch.watch_ref,disposition:'triggered',sample};
    const checks = seq===10 ? [check] : [{...linkedAlert.event.checks[0],disposition:'no_crossing'},check];
    alerts.push({...linkedAlert,seq,text,message_ref:randomUUID(),input_ref:randomUUID(),queued_at_ms:cutoff+seq*1000,
      event:{...linkedAlert.event,checks,sources:seq===10?[origin]:[origin,source]}});
  }
}
let phase = results ? 'linked' : 'empty';
let reads = 0;
let writes = 0;
let unauthorized = 0;
const server = createServer((req, res) => {
  const url = new URL(req.url,'http://127.0.0.1');
  const send = (json, code=200) => {
    res.writeHead(code, {'Content-Type':'application/json'});
    res.end(JSON.stringify(json));
  };
  if (req.headers.authorization !== `Bearer ${token}`) { unauthorized++; return send({},401); }
  if (req.method !== 'GET') { writes++; return send({},405); }
  if ((results || cross) && phase==='linked' && url.pathname===`/v1/results/${linkedInput.request_id}` &&
      url.searchParams.get('scope')===`session:${session}`) {
    return send({schema_version:1,kind:'result',event_ref:origin.event_ref,...linkedInput.result});
  }
  if (access && url.pathname === '/v1/sessions' && url.searchParams.has('navigation')) {
    return send({schema_version:1, market_studies:research, sessions:[session,other].map(sid => ({
      session_ref:sid, name:sid===session?'收盘讨论':'独立会话', activity:{latest_activity_ms:cutoff,
        running:false, awaiting_confirmation:false, dialogue_only:sid===session && dialogueOnly}}))});
  }
  if (url.pathname === '/v1/market/candles') {
    const limit = Number(url.searchParams.get('limit'));
    const end = Number(url.searchParams.get('as_of_ms') ?? cutoff);
    const interval = url.searchParams.get('interval');
    const duration = {'1h':hour, '15m':hour/4}[interval];
    assert(duration && limit > 0 && limit <= 100);
    const candles = Array.from({length:limit}, (_, i) => ({open_time_ms:end-(limit-i)*duration,
      close_time_ms:end-(limit-i-1)*duration, open:'49321', high:six?'49670':'49441', low:'49233', close:'49340', volume:'32'}));
    const respond = () => send({kind:'candles', venue:'hyperliquid', network:'MAINNET', instrument:'BTC', instrument_type:'perpetual',
      basis:'perpetual_trade_ohlcv', interval, as_of_ms:end, observed_at_ms:cutoff, requested_count:limit,
      status:'current', source_time_ms:end, forming_excluded:false, missing_count:0, candles});
    if (holdHistory && end === linkedInput.discussion.as_of_ms) {
      holdHistory = false;
      releaseHistory = () => new Promise(resolve => { res.once('finish',resolve); respond(); });
      return;
    }
    return respond();
  }
  for (const sid of [session,other]) {
    const path = `/v1/sessions/${sid}`;
    if (url.pathname === `${path}/messages`) {
      return send({schema_version:1, session_ref:sid, name:sid===session?'收盘讨论':'独立会话', messages:sid===session && phase==='linked'?[linkedInput]:[], next_before:null});
    }
    if (url.pathname === path) {
      if (sid === session) {
        reads++;
        if (phase === 'linked') return send({kind:'session_history_page',schema_version:1,session_ref:sid,
          next_cursor:null,watches,follow_up:alerts});
        if (phase === 'outage') return send({},503);
        if (phase === 'revoked') return send({},403);
      }
      return send({kind:'session_history_page', schema_version:1, session_ref:sid, next_cursor:null, watches:[],
        follow_up:sid===session && phase==='published' ? [follow,follow,prior] : []});
    }
  }
  return send({},404);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const child = spawn('target/debug/examples/window',['--watch','--gpu',resolve(root,'frames'),'--stdin'],{
  stdio:['pipe','pipe','inherit'], timeout:220_000,
  env:{...process.env, API_AUTH_TOKEN:token, API_PORT:String(server.address().port), HRAFN_DESKTOP_SESSIONS:`${session},${other}`,
    HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_STATE_DIR:root},
});
const exit = once(child,'exit');
const rows = createInterface({input:child.stdout})[Symbol.asyncIterator]();
async function inspect(...commands) {
  child.stdin.write([...commands,'inspect-chart',''].join('\n'));
  for (;;) {
    const {done,value} = await rows.next();
    assert(!done,'Window closed before reporting state');
    if (value.startsWith('CHART ')) {
      const state = JSON.parse(value.slice(6));
      if (commands.length) await appendFile(resolve(root,'states.jsonl'),JSON.stringify({commands,reads,state})+'\n');
      return state;
    }
  }
}
async function until(accept, label) {
  const deadline = Date.now()+22_000;
  let state;
  do {
    state = await inspect();
    if (accept(state)) return state;
    await delay(250);
  } while (Date.now()<deadline);
  assert.fail(`${label} (${reads} reads) ${JSON.stringify(state)}`);
}
const displayed = state => state.chart?.agent_marks.length===1 && state.chart.agent_marks[0][0]===ref;
const empty = state => state.chart?.agent_marks.length===0;
async function checkPublishedDrawings(before) {
  phase = 'published';
  const arrived = await until(displayed,'unprompted Watch arrival');
  assert.deepEqual(arrived.chart.agent_marks,[[ref,1,false]]);
  assert.deepEqual(arrived.chart.agent_annotations,[line]);
  assert.deepEqual(arrived.chart.visible,before.chart.visible);
  assert.equal(arrived.chart.attachments,0);
  const badge = `button,agent-badge-${ref}-1`;
  const selected = await inspect('commit,。','assert,draft,0,committed,保留我的草稿。','shot,arrival',badge,'shot,badge');
  assert.deepEqual(selected.chart.agent_marks,[[ref,1,true]]);
  assert.deepEqual(selected.agent_badges,[badge.slice(7)]);
  assert.deepEqual(selected.chart.visible,before.chart.visible);
  assert.equal(selected.chart.attachments,0);
  assert.deepEqual((await inspect(badge)).chart.agent_marks,[[ref,1,false]]);
  await inspect('button,chart-interval-trigger', 'button,chart-interval-15m');
  await until(s => s.chart?.interval_ms===hour/4 && empty(s),'different interval');
  await inspect('shot,other-interval',`button,watch-locate-${follow.message_ref}-BTC-1h-${ref}`);
  await until(s => s.chart?.interval_ms===hour && displayed(s) && s.chart.agent_marks[0][2],'locate from card');
  const source = await inspect('shot,located','button,focus-chart','assert,layout,0,focused','shot,focus',
    'button,agent-source','wait,380','shot,source');
  assert.equal(source.dock_tab,'Watch');
  assert.equal(source.workspace.chart_focused,false);
  assert.equal(source.workspace.chart_width,480);
  const old = await inspect(`button,watch-locate-${prior.message_ref}-BTC-1h-${prior.chart_drawings[0].drawing_ref}`,'wait,380','assert,layout,0,480','shot,prior');
  assert.equal(old.dock_tab,'Chart');
  assert.deepEqual(old.chart.agent_marks,[[prior.chart_drawings[0].drawing_ref,1,true]]);
  assert.deepEqual(old.chart.agent_annotations,[prior.chart_drawings[0].annotation]);
  assert(empty(await inspect('button,agent-layer-toggle','wait,220','shot,hidden')));
  const hiddenRead = reads;
  await until(s => reads>hiddenRead && empty(s),'hidden layer after polling');
  assert(empty(await inspect('wait,350')));
  const shown = await inspect('button,agent-layer-toggle','wait,220','shot,latest');
  assert.deepEqual(shown.chart.agent_marks,[[ref,1,false]]);
  assert.equal(shown.watch_unread[0],1);
  await inspect('resize,912,624','wait,380','assert,sidebar,0,false,split','shot,auto-split',
    'button,toggle-sidebar','wait,380','assert,sidebar,0,true,chat','shot,narrow',
    `button,watch-toggle-${follow.message_ref}`,'shot,expanded',
    `button,watch-locate-${follow.message_ref}-BTC-1h-${ref}`,'wait,300','assert,sidebar,0,true,chart','shot,narrow-chart',
    'resize,1184,784','wait,250','button,session-open-1');
  await until(s => s.index===1 && empty(s),'session isolation');
  await inspect('shot,other-session','button,session-open-0');
  await until(s => s.index===0 && displayed(s),'restore published line');
  const ready = reads;
  phase = 'outage';
  await until(s => reads>ready && displayed(s),'transient failure');
  assert(displayed(await inspect('wait,420','shot,outage')));
  phase = 'empty';
  await until(empty,'withdrawn publication');
  await inspect('shot,withdrawn');
  phase = 'published';
  await until(displayed,'readable again');
  await inspect('click,330,702','assert,draft,0,committed,保留我的草稿。');
}
async function checkResults() {
  const ids = alerts.map(a => `watch-result-${origin.event_ref}-${a.message_ref}`);
  console.log(ids);
  await until(s => s.ready && s.messages===1 && s.watch_unread[0]===3,'three published results');
  await inspect('wait,350','shot,loaded','no-button,'+ids[2]);
  const closed = await inspect('button,toggle-chart','wait,350','button,dock-more','wait,250',
    'button,dock-auto-hide','move,320,345','wait,400','shot,unread-hidden-rail');
  assert.equal(closed.workspace.chart_open,false);
  assert.equal(closed.watch_unread[0],3);
  const hover = await inspect('move,1014,19','wait,450','shot,unread-hover-rail','button,dock-chart','wait,380');
  assert.equal(hover.dock_tab,'Chart');
  assert.equal(hover.watch_unread[0],3);
  for (const i of [0,1]) {
    const state = await inspect('button,'+ids[i],'wait,350','shot,result-'+i);
    assert(state.watch_open);
    assert.equal(state.watch_unread[0],2-i);
    await inspect('button,toggle-watch','wait,250');
  }
  // Keep the messages and follow-ups unchanged while removing just the Watch origins.
  for (const watch of watches) delete watch.origin;
  const before = reads;
  await until(() => reads>before,'updated Watch sources');
  await inspect('wait,450','no-button,'+ids[0],'no-button,'+ids[1],'shot,unlinked');
  phase = 'revoked';
  await until(s => !s.messages && !s.watch_open && !s.watch_unread[0],'permission revoked');
  await inspect('no-button,'+ids[0],'no-button,'+ids[1],'shot,revoked');
}
async function checkAccess() {
  phase = 'linked';
  const button = `reminder-line-${linkedAlert.message_ref}-${linked.watch_ref}`;
  const pair = `watch-close-charts-${crossMessage}`;
  const clean = s => s.ready && !s.history && !s.watch_close_charts && empty(s) &&
    !s.chart.history_mark && !s.agent_badges.length && !s.reminder_controls.includes(button);
  async function openLine() {
    await until(s => s.messages===1 && s.watch_controls.includes(pair),'Watch history available');
    if (!(await inspect()).watch_open) await inspect('button,toggle-watch');
    await until(s => s.reminder_controls.includes(button),'original line available');
    await inspect('button,'+button);
  }
  await until(s => s.market_studies && s.ready && s.chart,'initial access');
  await openLine();
  const history = await until(s => s.history && s.chart?.history_mark,'Watch original');
  assert.deepEqual(history.chart.history_mark,submitted);
  assert.equal(history.chart.as_of_ms,linkedInput.discussion.as_of_ms);
  research = false;
  await until(s => !s.market_studies,'research unavailable');
  const independent = await inspect('shot,without-research');
  assert.deepEqual(independent.chart.history_mark,submitted);
  await inspect('button,'+pair);
  await until(s => s.watch_close_charts,'paired history');
  await inspect('shot,paired');
  dialogueOnly = true;
  await until(s => s.dialogue_only,'trading revoked');
  const revoked = await inspect('wait,300','shot,dialogue-only');
  assert(clean(revoked) && revoked.messages===1 && !revoked.watch_controls.includes(pair));
  dialogueOnly = false;
  await openLine();
  await until(s => s.history && s.chart?.history_mark,'restored grant');
  await inspect('button,toggle-watch','wait,300');
  assert((await inspect()).reminder_controls.includes(button));
  delete linked.origin;
  await until(s => !s.reminder_controls.includes(button),'Watch origin removed');
  assert(clean(await inspect('wait,300','shot,removed')));
  linked.origin = origin;
  holdHistory = true;
  await openLine();
  await until(s => s.history && releaseHistory,'delayed candles');
  await inspect('button,session-open-1');
  await until(s => s.index===1 && s.ready,'other session');
  await releaseHistory();
  const otherState = await inspect('wait,400','shot,other-late');
  assert(clean(otherState) && !otherState.messages && !otherState.dialogue_target);
  await inspect('button,session-open-0');
  await until(s => !s.index && s.watch_controls.includes(pair),'fresh Watch read');
  const back = await inspect('wait,350','shot,back-late');
  assert(!back.history && empty(back) && !back.agent_badges.length);
}
async function checkCrossHistory() {
  phase = 'linked';
  const open = 'watch-close-charts-' + crossMessage;
  await until(s => s.ready && s.messages===1 && s.watch_controls.includes(open),'published close pair');
  await inspect('button,toggle-watch','wait,300',`button,reminder-line-${linkedAlert.message_ref}-${linked.watch_ref}`);
  const previous = await until(s => s.history && s.chart?.history_mark && s.watch_controls.includes(open),'original history');
  assert.deepEqual(previous.chart.history_mark,submitted);
  await inspect('shot,history','button,'+open);
  const paired = await until(s => s.watch_close_charts && s.watch_controls.includes('watch-close-return-chart'),'both closes');
  for (const [key,duration] of [['active',hour],['companion',hour/4]]) {
    const chart = paired.watch_close_charts[key];
    assert.equal(chart.instrument,'BTC');
    assert.equal(chart.interval_ms,duration);
    assert.equal(chart.as_of_ms,cutoff);
    assert.equal(chart.located_ms,cutoff);
    assert.equal(chart.editable,false);
  }
  const restored = await inspect('shot,paired','button,watch-close-return-chart','wait,300','shot,restored');
  assert(restored.history && !restored.watch_close_charts);
  assert.deepEqual(restored.chart.history_mark,submitted);
  assert.equal(restored.chart.as_of_ms,previous.chart.as_of_ms);
  await inspect('button,'+open);
  await until(s => s.watch_close_charts,'pair before a conflicting Watch update');
  const event = alerts.find(alert => alert.message_ref===crossMessage).event;
  event.slot_ms = cutoff-hour;
  const withdrawn = await until(s => !s.watch_close_charts && !s.watch_controls.includes(open),'wrong slot withdraws the pair');
  assert(withdrawn.history);
  assert.deepEqual(withdrawn.chart.history_mark,submitted);
  await inspect('shot,wrong-slot');
  event.slot_ms = cutoff;
  await until(s => s.watch_controls.includes(open),'verified pair available again');
  await inspect('button,'+open);
  await until(s => s.watch_close_charts,'pair over history before revocation');
  phase = 'revoked';
  await until(s => !s.ready && !s.history && !s.watch_close_charts && !s.messages && !s.chart,'revoked history');
  await inspect('no-button,watch-close-return-chart','no-button,watch-close-return-source','no-button,'+open,'shot,revoked');
}
async function checkCharts() {
  const before = await until(s => s.ready && reads && empty(s),'initial read');
  await inspect('click,330,702','commit,保留我的草稿','shot,empty');
  if (six) await inspect('commit,。');
  else await checkPublishedDrawings(before);
  phase = 'linked';
  await until(s => s.messages===1 && empty(s), 'Watch and submitted levels');
  const sourceButton = 'reminder-source-' + linkedAlert.message_ref + '-';
  const lineButton = 'reminder-line-' + linkedAlert.message_ref + '-';
  await inspect('button,toggle-watch', 'wait,300', 'shot,linked-alert',
    ...watches.slice(1).map((_,i) => 'no-button,' + sourceButton + (i+1)),
    ...watches.filter(w => w.watch_ref!==linked.watch_ref).map(w => 'no-button,' + lineButton + w.watch_ref),
    `button,reminder-line-${linkedAlert.message_ref}-${linked.watch_ref}`);
  const snapshot = await until(s => s.history && s.chart?.history_mark,'jump to exact submitted level');
  assert.equal(snapshot.dialogue_target,origin.event_ref);
  assert.equal(snapshot.chart.as_of_ms,linkedInput.discussion.as_of_ms);
  assert.deepEqual(snapshot.chart.history_mark,submitted);
  await inspect('shot,linked-history');
  if (six) {
    assert.equal(snapshot.chart.interval_ms,hour/4);
    const back = await inspect('pointer-at,move,hide-chat','button,hide-chat','shot,linked-chart','button,show-chat',
      'wait,300','no-button,show-chat','shot,linked-message');
    assert.deepEqual(back.chart.history_mark,submitted);
    assert.equal(back.dialogue_target,origin.event_ref);
  }
  await inspect('button,restore','wait,350');
  await until(s => !s.history && s.chart?.as_of_ms===cutoff,'back to live after Watch review');
  if (six) {
    await inspect('button,toggle-watch','wait,300','button,' + sourceButton + '0');
    await until(s => !s.watch_open && !s.history && s.dialogue_target===origin.event_ref,'single original question link');
    await inspect('button,toggle-watch','wait,300','button,' + lineButton + linked.watch_ref);
    await until(s => s.history && s.chart?.history_mark,'history before revocation');
  } else {
    phase = 'published';
    await until(displayed, 'restore a published chart before testing withdrawal');
  }
  await inspect('click,330,702','assert,draft,0,committed,保留我的草稿。','shot,back-to-draft');
  const beforeRevocation = reads;
  phase = 'revoked';
  await until(s => reads>beforeRevocation && (!s.chart || empty(s)) && !s.watch_open &&
    !s.history && !s.messages && !s.dialogue_target, 'permission revoked');
  await inspect('no-button,' + lineButton + linked.watch_ref,'no-button,' + sourceButton + '0',
    'assert,draft,0,committed,保留我的草稿。','shot,revoked');
}
try {
  if (access) await checkAccess();
  else if (cross) await checkCrossHistory();
  else if (results) await checkResults();
  else await checkCharts();
  assert.deepEqual([writes,unauthorized],[0,0]);
  child.stdin.end();
  assert.deepEqual(await exit,[0,null]);
  console.log({reads,writes,unauthorized});
} finally {
  child.kill();
  server.close();
  server.closeAllConnections();
}
