// Run in desktop/ after building the replay-gpu window example.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp} from 'node:fs/promises';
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
const submitted = {...line, price:'49365', start_ms:cutoff-3*hour};
const retest = process.argv.includes('--retest');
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
let phase = 'empty';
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
  if (url.pathname === '/v1/market/candles') {
    const limit = Number(url.searchParams.get('limit'));
    const end = Number(url.searchParams.get('as_of_ms') ?? cutoff);
    const interval = url.searchParams.get('interval');
    const duration = {'1h':hour, '15m':hour/4}[interval];
    assert(duration && limit > 0 && limit <= 100);
    const candles = Array.from({length:limit}, (_, i) => ({open_time_ms:end-(limit-i)*duration,
      close_time_ms:end-(limit-i-1)*duration, open:'49321', high:'49441', low:'49233', close:'49340', volume:'32'}));
    return send({kind:'candles', venue:'hyperliquid', network:'MAINNET', instrument:'BTC', instrument_type:'perpetual',
      basis:'perpetual_trade_ohlcv', interval, as_of_ms:end, observed_at_ms:cutoff, requested_count:limit,
      status:'current', source_time_ms:end, forming_excluded:false, missing_count:0, candles});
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
          next_cursor:null,watches:[linked],follow_up:[linkedAlert]});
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
    if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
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
try {
  const before = await until(s => s.ready && reads && empty(s),'initial read');
  await inspect('click,330,702','commit,保留我的草稿','shot,empty');
  phase = 'published';
  const arrived = await until(displayed,'unprompted Watch arrival');
  assert.deepEqual(arrived.chart.agent_marks,[[ref,1,false]]);
  assert.deepEqual(arrived.chart.agent_annotations,[line]);
  assert.deepEqual(arrived.chart.visible,before.chart.visible);
  assert.equal(arrived.chart.attachments,0);
  await inspect('commit,。','assert,draft,0,committed,保留我的草稿。','shot,arrival','button,15m');
  await until(s => s.chart?.interval_ms===hour/4 && empty(s),'different interval');
  await inspect('shot,other-interval',`button,watch-locate-${follow.message_ref}-BTC-1h-${ref}`);
  await until(s => s.chart?.interval_ms===hour && displayed(s) && s.chart.agent_marks[0][2],'locate from card');
  await inspect('shot,located','button,focus-chart','assert,layout,0,focused','shot,focus',
    'button,agent-source','assert,layout,0,480','wait,350','shot,source');
  const old = await inspect(`button,watch-locate-${prior.message_ref}-BTC-1h-${prior.chart_drawings[0].drawing_ref}`,'wait,350','shot,prior');
  assert.deepEqual(old.chart.agent_marks,[[prior.chart_drawings[0].drawing_ref,1,true]]);
  assert.deepEqual(old.chart.agent_annotations,[prior.chart_drawings[0].annotation]);
  assert(empty(await inspect('button,agent-layer-toggle','wait,220','shot,hidden')));
  const hiddenRead = reads;
  await until(s => reads>hiddenRead && empty(s),'hidden layer after polling');
  assert(empty(await inspect('wait,350')));
  const shown = await inspect('button,agent-layer-toggle','wait,220','shot,latest');
  assert.deepEqual(shown.chart.agent_marks,[[ref,1,false]]);
  assert.equal(shown.watch_unread[0],1);
  await inspect('resize,912,624','assert,sidebar,0,true,chat','shot,narrow',
    `button,watch-toggle-${follow.message_ref}`,'shot,expanded',
    `button,watch-locate-${follow.message_ref}-BTC-1h-${ref}`,'wait,300','assert,sidebar,0,true,chart','shot,narrow-chart',
    'resize,1184,784','wait,250','click,93,157');
  await until(s => s.index===1 && empty(s),'session isolation');
  await inspect('shot,other-session','click,93,118');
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
  phase = 'linked';
  await until(s => s.messages===1 && empty(s), 'Watch and submitted levels');
  await inspect('button,toggle-watch', 'wait,300', 'shot,linked-alert',
    `button,reminder-line-${linkedAlert.message_ref}-${linked.watch_ref}`);
  const snapshot = await until(s => s.history && s.chart?.history_mark,'jump to exact submitted level');
  assert.equal(snapshot.dialogue_target,origin.event_ref);
  assert.equal(snapshot.chart.as_of_ms,linkedInput.discussion.as_of_ms);
  assert.deepEqual(snapshot.chart.history_mark,submitted);
  await inspect('shot,linked-history','button,restore','wait,350');
  await until(s => !s.history && s.chart?.as_of_ms===cutoff,'back to live after Watch review');
  phase = 'published';
  await until(displayed, 'restore a published chart before testing withdrawal');
  // Restore the original access-loss precondition after intentionally moving focus to the chart.
  await inspect('click,330,702','assert,draft,0,committed,保留我的草稿。', 'shot,back-to-draft');
  const beforeRevocation = reads;
  phase = 'revoked';
  await until(s => reads>beforeRevocation && empty(s) && !s.watch_open, 'permission revoked');
  await inspect('assert,draft,0,committed,保留我的草稿。','shot,revoked');
  assert.deepEqual([writes,unauthorized],[0,0]);
  child.stdin.end();
  assert.deepEqual(await exit,[0,null]);
  console.log({reads,writes,unauthorized});
} finally {
  child.kill();
  server.close();
  server.closeAllConnections();
}
