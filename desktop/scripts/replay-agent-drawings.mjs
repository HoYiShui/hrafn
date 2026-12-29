// Run in desktop/ after cargo build --locked --offline --features replay-gpu,progress-replay --example window -j 2.
// mise exec -- node scripts/replay-agent-drawings.mjs --adjustments
// Use only a synthetic loopback service and fresh desktop state.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';

const token = randomUUID();
const hour = 3_600_000;
const cutoff = 499_000 * hour;
const session = '2b02f8e4-0ef5-435d-8db7-095f79567601';
const other = '2b02f8e4-0ef5-435d-8db7-095f79567602';
const support = 'ea9ff37f-c60b-4e21-9e21-d23bb51f428a';
const position = '1a89293d-370c-4d59-9ee1-c531257df360';
const locatePosition = `button,agent-locate-BTC-1h-${position}`;
const supportBadge = `button,agent-badge-${support}-1`;
const positionBadge = `button,agent-badge-${position}-1`;
const output = await mkdtemp(resolve('target/agent-drawings-replay-'));
const rows = [];
const posted = [];
let published = false;
let archive = false;
let readingArchivedResults = false;
let redactedResult = false;
let revoked = false;
let resultReads = 0;
let unauthorized = 0;
let unexpectedWrites = 0;
const drawings = [
  {drawing_ref:support, annotation:{kind:'horizontal_line', start_ms:cutoff - 2*hour, price:'49340'},
    label:'支撑 49,340：最近十二根已收盘 K 线的最低价。'},
  {drawing_ref:position, annotation:{direction:'long', start_ms:cutoff - hour, end_ms:cutoff + 4*hour,
    entry:'49340', take_profit:'49869', stop_loss:'49250'},
    label:'假设多头：回踩 49,340 企稳后入场，止损放在支撑下方，止盈参考近期反弹高点 49,869。收盘以后再核对是否仍有成交量支持。'},
].map(draw => ({...draw, revision:1, interval:'1h', instrument:'BTC', as_of_ms:cutoff, removed:false}));

function result(row) {
  if (row.seq !== 1) return {state:'reply', text:'收到编辑后的标注。'};
  if (!published) return {state:'pending'};
  return {state:'reply', text:shapes ? '已画出上升趋势线和回踩区间。' : '已画出支撑线和假设回踩多头。', chart_drawings:drawings};
}

function candles(url) {
  const interval = url.searchParams.get('interval');
  const duration = {'15m':hour/4, '1h':hour, '4h':hour*4, '1d':hour*24}[interval];
  assert(duration, `unknown interval ${interval}`);
  const limit = Number(url.searchParams.get('limit'));
  const end = Number(url.searchParams.get('as_of_ms') ?? cutoff);
  const close = end - end % duration;
  const bars = Array.from({length:limit}, (_, i) => {
    const open_time_ms = close - (limit-i)*duration;
    const turn = Math.floor(open_time_ms / duration) % 18;
    const price = 49420 + (turn < 9 ? turn : 18-turn)*44;
    return {open_time_ms, close_time_ms:open_time_ms + duration, open:String(price - 35),
      high:String(price + 190), low:String(price - 300), close:String(price), volume:'12'};
  });
  return {kind:'candles', venue:'hyperliquid', network:'MAINNET', instrument:url.searchParams.get('instrument'), instrument_type:'perpetual',
    basis:'perpetual_trade_ohlcv', interval, as_of_ms:end, observed_at_ms:cutoff + 1000, requested_count:limit,
    status:close === end ? 'current' : 'stale', source_time_ms:close, forming_excluded:false,
    missing_count:0, candles:bars};
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (body, code = 200) => {
    res.writeHead(code, {'Content-Type':'application/json'});
    res.end(JSON.stringify(body));
  };
  if (req.headers.authorization !== `Bearer ${token}`) {
    unauthorized++;
    return send({}, 403);
  }
  if (req.method === 'POST' && url.pathname === '/v1/messages') {
    assert.equal(url.searchParams.get('scope'), `session:${session}`);
    assert(!revoked);
    let bytes = '';
    for await (const part of req) bytes += part;
    const body = JSON.parse(bytes);
    posted.push(body);
    const seq = rows.length+1;
    const event_ref = `2b02f8e4-0ef5-435d-8db7-095f7956770${seq}`;
    rows.push({session_ref:session, event_ref, seq, request_id:req.headers['idempotency-key'],
      text:body.text, discussion:body.discussion, received_at_ms:cutoff + seq*1000});
    return send({schema_version:1, kind:'accepted', event_ref, seq, scope_ref:`session:${session}`}, 201);
  }
  if (req.method !== 'GET') {
    unexpectedWrites++;
    return send({}, 405);
  }
  if (url.pathname === '/v1/market/candles') {
    if (failWarmup && url.searchParams.has('as_of_ms')) return send({}, 503);
    return send(candles(url));
  }
  if (url.pathname === '/v1/market/live') return send({}, 503);
  if (url.pathname === `/v1/sessions/${other}/messages`) {
    return send({schema_version:1, session_ref:other, name:'另一会话', messages:[], next_before:null});
  }
  if (url.pathname === `/v1/sessions/${session}/messages`) {
    if (revoked) return send({}, 403);
    const messages = archive ? rows.map(row => ({...row, result:result(row)})) : [];
    return send({schema_version:1, session_ref:session, name:'Agent 图层确定性回放', messages, next_before:null});
  }
  if (url.pathname.startsWith('/v1/results/')) {
    const row = rows.find(row => url.pathname.endsWith(`/${row.request_id}`));
    if (!row || revoked) return send({}, revoked ? 403 : 404);
    if (archive && !readingArchivedResults) return send({}, 503);
    resultReads++;
    const state = redactedResult && row.seq === 1 ? {state:'reply', text:'当前无法读取此回复'} : result(row);
    return send({schema_version:1, kind:'result', event_ref:row.event_ref, ...state});
  }
  return send({}, 404);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
console.log(output);

async function replay(name, work) {
  const frames = resolve(output, name);
  const child = spawn('target/debug/examples/window', ['--watch', '--gpu', frames, '--stdin'], {
    stdio:['pipe','pipe','inherit'], timeout:75_000,
    env:{...process.env, API_AUTH_TOKEN:token, API_PORT:String(server.address().port),
      HRAFN_DESKTOP_SESSIONS:`${session},${other}`, HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_STATE_DIR:output},
  });
  const exit = once(child, 'exit');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  function dispatch(...commands) {
    for (const command of commands) child.stdin.write(`${command}\n`);
  }
  async function inspect() {
    dispatch('inspect-chart');
    for (;;) {
      const {value, done} = await lines.next();
      assert(!done, 'native replay exited before reporting chart state');
      if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
      console.log(value);
    }
  }
  async function waitFor(test, description) {
    const deadline = Date.now()+15_000;
    let state;
    do {
      state = await inspect();
      if (test(state)) return state;
      await delay(120);
    } while (Date.now() < deadline);
    assert.fail(`${description}: ${JSON.stringify(state)}`);
  }
  try {
    await work({dispatch, inspect, waitFor, frames});
    child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
  } finally {
    child.kill();
  }
}

const clean = state => state.chart?.user_marks === 0 && state.chart.attachments === 0;
const adjust = process.argv.includes('--adjustments');
const shapes = process.argv.includes('--shapes');
const pairOnly = process.argv.includes('--pair');
if (shapes) {
  drawings[0].annotation = {kind:'trend_line', start_ms:cutoff - 41*hour, end_ms:cutoff - 32*hour,
    start_price:'49500', end_price:'49869'};
  drawings[0].label = '上升趋势线';
  drawings[1].annotation = {kind:'rectangle', start_ms:cutoff - 21*hour, end_ms:cutoff - 6*hour,
    start_price:'49340', end_price:'49500'};
  drawings[1].label = '回踩区间';
}
const origin = drawings[0].annotation;
const references = [{annotation_index:0, drawing_ref:support, revision:1}];
let draft;

function assertAdjustment(state) {
  const {chart} = state;
  assert.equal(chart.user_marks, 1);
  assert.equal(chart.attachments, 1);
  assert.deepEqual(chart.agent_annotations.find(mark => mark.kind === 'horizontal_line'), origin);
  assert.deepEqual(chart.discussion.adjustments, references);
  const [mark] = chart.annotations;
  assert.deepEqual(mark, {...origin, price:mark.price});
  assert.notEqual(mark.price, origin.price);
  assert.deepEqual(chart.discussion.annotations, [mark]);
  return chart.discussion;
}

async function dragSupport(dispatch, inspect, waitFor) {
  dispatch('down,1220,329', 'drag,1220,294', 'up,1220,294', 'shot,02-direct-position');
  const positionDraft = (await inspect()).chart.discussion;
  assert.deepEqual(positionDraft.adjustments, [{annotation_index:0, drawing_ref:position, revision:1}]);
  const [changed] = positionDraft.annotations;
  assert.notEqual(changed.take_profit, drawings[1].annotation.take_profit);
  assert.deepEqual(changed, {...drawings[1].annotation, take_profit:changed.take_profit});
  dispatch('button,version-mine', 'shot,02-hidden');
  const hidden = await inspect();
  assert(hidden.chart.hide_adjusted);
  assert.deepEqual(hidden.chart.discussion, positionDraft);
  dispatch('click,1000,410', 'stroke,cmd-z', 'stroke,cmd-shift-z');
  const restoredHidden = await inspect();
  assert(restoredHidden.chart.hide_adjusted);
  assert.equal(restoredHidden.chart.user_selection, null);
  assert.deepEqual(restoredHidden.chart.discussion, positionDraft);
  dispatch('button,version-mine', 'click,1000,410', 'stroke,cmd-z');
  assert(clean(await inspect()));
  // The support spans the plot at y=571. Use the line itself, away from both badges.
  dispatch('click,1010,571', 'shot,02-click');
  const clicked = await inspect();
  assert(clean(clicked) && !clicked.chart.can_undo);
  dispatch('down,1010,571', 'drag,1010,555', 'drag,1010,530', 'shot,03-preview');
  assert(clean(await inspect()));
  dispatch('stroke,escape', 'up,1010,530', 'shot,04-cancelled');
  assert(clean(await inspect()));
  dispatch('down,1010,571', 'drag,1010,550', 'drag,1010,530', 'up,1010,530', 'shot,05-adjusted');
  const first = assertAdjustment(await inspect());
  dispatch('down,1010,571', 'drag,1010,495', 'shot,06-moving', 'up,1010,495', 'shot,06-redrag');
  const second = assertAdjustment(await inspect());
  assert.notDeepEqual(first, second);
  dispatch('stroke,cmd-z');
  assert.deepEqual(assertAdjustment(await inspect()), first);
  dispatch('stroke,cmd-z', 'shot,07-undo');
  assert(clean(await inspect()));
  dispatch('stroke,cmd-shift-z', 'stroke,cmd-shift-z', 'button,chart-interval-trigger', 'button,chart-interval-4h');
  const guarded = await inspect();
  assert.equal(guarded.chart.interval_ms,hour);
  assert.deepEqual(assertAdjustment(guarded), second);
  dispatch('button,session-open-1');
  await waitFor(s => s.ready && s.index === 1 && clean(s) && !s.chart.discussion, 'other session has no draft');
  dispatch('shot,08-other', 'button,session-open-0');
  const restored = await waitFor(s => s.ready && s.index === 0 && s.chart?.agent_marks.length === 2, 'return to draft');
  assert.deepEqual(assertAdjustment(restored), second);
  dispatch('scroll,1010,470,50', 'shot,09-zoom');
  const zoomed = await inspect();
  assert.notDeepEqual(zoomed.chart.visible, restored.chart.visible);
  draft = assertAdjustment(zoomed);
  assert.deepEqual(draft, second);
  assert.equal(posted.length, 1);
}

async function openOriginalSnapshot({dispatch, inspect}) {
  for (let step = 0; step < 16; step++) {
    if ((await inspect()).snapshot_controls.includes('snapshot-8')) {
      dispatch('button,snapshot-8');
      return;
    }
    dispatch('scroll,500,360,160', 'wait,140');
  }
  assert.fail('The original adjustment must be reachable by scrolling the conversation');
}
async function checkNarrowComparison(dispatch, inspect, state) {
  const mode = state.history ? 'history' : 'live';
  const span = s => s.chart.visible[1] - s.chart.visible[0];
  dispatch('resize,912,624', 'wait,430', `shot,${mode}-small`);
  const initial = await inspect();
  dispatch('button,chart-zoom-in', `shot,${mode}-small-zoom`);
  const zoomed = await inspect();
  assert(span(zoomed) < span(initial), `${mode}: zoom in`);
  dispatch('button,chart-pan-left');
  const left = await inspect();
  assert(left.chart.visible[0] < zoomed.chart.visible[0], `${mode}: pan left`);
  dispatch('button,chart-pan-right');
  const right = await inspect();
  assert(right.chart.visible[0] > left.chart.visible[0], `${mode}: pan right`);
  dispatch('button,chart-zoom-out');
  assert(span(await inspect()) > span(right), `${mode}: zoom out`);
  const versions = [['version-mine', 'hide_adjusted']];
  if (state.history) versions.push(['version-agent', 'hide_original']);
  else dispatch('no-button,version-agent'); // Live originals belong to the Agent layer.
  for (const [button, field] of versions) {
    dispatch(`button,${button}`);
    assert.equal((await inspect()).chart[field], !initial.chart[field], `${mode}: ${button}`);
    dispatch(`button,${button}`);
    assert.equal((await inspect()).chart[field], initial.chart[field]);
  }
  if (!state.history) {
    dispatch('button,detach-0', 'wait,300', 'shot,live-detached');
    const detached = await inspect();
    assert.equal(detached.chart.attachments, 0, 'the remove button must fit the narrow composer');
    assert.deepEqual(detached.chart.annotations, state.chart.annotations);
    // The blue adjusted support is at y=356 in the 912 × 624 detached view.
    dispatch('right,600,356', 'shot,live-reattach-menu', 'button,drawing-control-加入对话草稿', 'wait,300', 'shot,live-reattached');
    assert.deepEqual(assertAdjustment(await inspect()), draft);
  }
  dispatch('resize,1350,860', 'wait,430');
  const back = await inspect();
  assert.equal(back.chart.as_of_ms, state.chart.as_of_ms);
  if (state.history) {
    assert.deepEqual(back.chart.history_original, state.chart.history_original);
    assert.deepEqual(back.chart.history_mark, state.chart.history_mark);
  } else assert.deepEqual(assertAdjustment(back), draft);
}
async function sendAdjustment({dispatch, inspect, waitFor}) {
  dispatch('resize,1350,860');
  const restored = await waitFor(s => s.ready && s.chart?.agent_marks.length === 2, 'reopen draft');
  assert.deepEqual(assertAdjustment(restored), draft);
  await checkNarrowComparison(dispatch, inspect, restored);
  dispatch('shot,10-reopened', 'key,cmd-l', 'commit,我按实体下沿看支撑', 'key,enter');
  await waitFor(s => posted.length === 2 && s.chart?.attachments === 0, 'receipt');
  assert.deepEqual(posted[1].discussion, draft);
  dispatch('click,1010,360', 'stroke,cmd-z', 'stroke,cmd-shift-z', 'shot,11-sent');
  assert.equal((await inspect()).chart.discussion, null);
  await openOriginalSnapshot({dispatch, inspect});
  const history = await waitFor(s => s.history && s.chart?.history_mark, 'open original comparison');
  assert.deepEqual(history.chart.history_original, origin);
  assert.deepEqual(history.chart.history_mark, draft.annotations[0]);
  dispatch('shot,12-history', 'button,chart-zoom-in', 'shot,12-zoom');
  const zoom = await inspect();
  const span = s => s.chart.visible[1] - s.chart.visible[0];
  assert(span(zoom) < span(history), 'version controls must leave zoom in reachable');
  dispatch('button,chart-pan-left');
  const earlier = await inspect();
  assert(earlier.chart.visible[0] < zoom.chart.visible[0], 'history pan left');
  dispatch('button,chart-pan-right');
  const later = await inspect();
  assert(later.chart.visible[0] > earlier.chart.visible[0], 'history pan right');
  dispatch('button,chart-zoom-out');
  const restoredView = await inspect();
  assert(span(restoredView) > span(later), 'history zoom out');
  assert.deepEqual(restoredView.chart.history_original, origin);
  assert.deepEqual(restoredView.chart.history_mark, draft.annotations[0]);
  assert.equal(restoredView.chart.as_of_ms, history.chart.as_of_ms);
  await checkNarrowComparison(dispatch, inspect, restoredView);
  dispatch('button,version-agent', 'shot,12-mine');
  assert((await inspect()).chart.hide_original);
  dispatch('button,version-agent', 'button,version-mine', 'shot,12-agent');
  assert((await inspect()).chart.hide_adjusted);
  dispatch('button,version-chart');
  await waitFor(s => s.history && s.chart?.history_mark?.price === origin.price && !s.chart.history_original, 'published chart');
  dispatch('button,focus-chart');
  assert((await inspect()).workspace.chart_focused);
  dispatch('button,version-message', 'shot,12-source');
  const source = await inspect();
  assert.equal(source.workspace.chart_focused, false);
  assert.equal(source.workspace.chat_hidden, false);
  assert.deepEqual(source.chart.history_mark, origin);
  dispatch('button,restore');
  await waitFor(s => !s.history && s.chart?.agent_marks.length === 2, 'return to live');
  dispatch('click,320,770', 'commit,普通追问', 'key,enter');
  await waitFor(s => posted.length === 3 && s.messages === 3, 'plain follow-up');
  assert(!('discussion' in posted[2]));
  dispatch('button,chart-interval-trigger', 'button,chart-interval-4h');
  await waitFor(s => s.chart?.interval_ms === 4*hour && clean(s) && !s.chart.agent_marks.length, 'other interval is clean');
  dispatch('button,chart-interval-trigger', 'button,chart-interval-1h');
  await waitFor(s => s.chart?.interval_ms === hour && s.chart.agent_marks.length === 2, 'original interval');
  dispatch('button,chart-instrument', 'button,ETH');
  await waitFor(s => s.chart?.instrument === 'ETH' && clean(s) && !s.chart.agent_marks.length && !s.chart.discussion, 'no BTC marks on ETH');
  dispatch('shot,12-eth', 'button,chart-instrument', 'button,BTC');
  await waitFor(s => s.chart?.instrument === 'BTC' && s.chart.agent_marks.length === 2 && !s.chart.discussion, 'return to BTC without resending');
  dispatch(`button,agent-locate-BTC-1h-${support}`, 'button,agent-adopt');
  const copy = await waitFor(s => s.chart?.attachments === 1, 're-adopt original');
  assert.equal(copy.chart.user_marks, 1);
  assert.deepEqual(copy.chart.discussion.annotations, [origin]);
  assert(!('adjustments' in copy.chart.discussion));
  // At the located scale the adopted horizontal is at y=558.
  dispatch('shot,13-adopted', 'down,1000,558', 'drag,1000,515', 'up,1000,515', 'shot,14-revised');
  const revised = assertAdjustment(await inspect());
  assert.notDeepEqual(revised, draft);
  dispatch('click,320,770', 'commit,再比较这条线', 'key,enter');
  await waitFor(s => posted.length === 4 && s.chart?.attachments === 0, 'second adjustment accepted');
  assert.deepEqual(posted[3].discussion, revised);
  assert.equal(new Set(rows.map(row => row.request_id)).size, 4);
  dispatch('shot,15-resent');
  await inspect();
}
let failWarmup = false;
try {
  if (adjust) {
    failWarmup = true;
    await replay('warmup', async ({dispatch, inspect, waitFor}) => {
      dispatch('resize,1350,860');
      await waitFor(s => s.ready && s.chart?.bars === 100, 'latest candles without EMA history');
      dispatch('button,矩形 · 拖动标记区间', 'down,1122,472', 'drag,1202,639', 'up,1202,639', 'shot,warning');
      const {chart} = await inspect();
      assert.equal(chart.discussion.annotations[0].kind, 'rectangle');
      dispatch('stroke,cmd-z');
      assert(clean(await inspect()));
      dispatch('button,趋势线 · 拖动两个端点', 'down,980,460', 'drag,1130,355', 'up,1130,355', 'shot,trend');
      const trend = (await inspect()).chart.annotations[0];
      assert.equal(trend.kind, 'trend_line');
      dispatch('button,parallel-channel', 'shot,channel');
      const [channel, ...extra] = (await inspect()).chart.discussion.annotations;
      assert.equal(extra.length, 0);
      assert.equal(channel.kind, 'parallel_channel');
      assert.equal(channel.start_ms, trend.start_ms);
      assert.equal(channel.end_ms, trend.end_ms);
      assert([channel.lower_start_price, channel.upper_start_price].includes(trend.start_price));
      assert([channel.lower_end_price, channel.upper_end_price].includes(trend.end_price));
      const width = BigInt(channel.upper_start_price) - BigInt(channel.lower_start_price);
      assert(width > 0n);
      dispatch('button,extend-trend', 'shot,extended');
      const [extended] = (await inspect()).chart.annotations;
      assert(extended.end_ms > trend.end_ms);
      assert.equal(BigInt(extended.upper_end_price) - BigInt(extended.lower_end_price), width);
      dispatch('stroke,cmd-z');
      assert.deepEqual((await inspect()).chart.annotations, [channel]);
      dispatch('stroke,cmd-z', 'stroke,cmd-z');
      assert(clean(await inspect()));
    });
    failWarmup = false;
  }
  await replay('1350x860', async ({dispatch, inspect, waitFor, frames}) => {
    dispatch('resize,1350,860');
    const before = await waitFor(s => s.ready && clean(s), 'ready with empty chart');
    dispatch('shot,00-empty', 'click,320,770', 'commit,给当前图加两笔理由', 'key,enter');
    await waitFor(s => posted.length === 1 && s.messages === 1 && resultReads > 0, 'received the POST and polled');
    const [visible_from_ms, visible_to_ms] = before.chart.visible;
    assert.deepEqual(posted[0], {text:'给当前图加两笔理由', chart_context:{instrument:'BTC', interval:'1h',
      as_of_ms:cutoff, visible_from_ms, visible_to_ms}});
    published = true;
    const reply = await waitFor(s => s.chart?.agent_marks.length === 2, 'result poll paints both marks');
    assert(clean(reply));
    dispatch('shot,01-agent-visible');
    await inspect();
    assert.notDeepEqual(await readFile(resolve(frames, '00-empty.png')), await readFile(resolve(frames, '01-agent-visible.png')));
    if (pairOnly) {
      dispatch('button,chart-pair');
      await waitFor(s => s.pair?.companion.points.length > 0, 'load the second period');
      dispatch(locatePosition);
      const start = drawings[1].annotation.start_ms;
      const pair = await waitFor(s => s.pair?.companion.located_ms === start, 'locate the Agent annotation in both periods');
      assert.equal(pair.pair.active.located_ms,start);
      assert.equal(pair.pair.companion.cursor.time_ms,start);
      assert(clean(pair));
      dispatch('shot,09-agent-pair');
      await inspect();
      assert((await readFile(resolve(frames, '09-agent-pair.png'))).length>10000);
      return;
    }
    if (shapes) {
      dispatch('down,1003,329', 'drag,1030,300', 'up,1030,300', 'shot,02-trend');
      const first = (await inspect()).chart.discussion;
      assert.deepEqual(first.adjustments, references);
      assert.equal(first.annotations[0].start_price, origin.start_price);
      assert.notEqual(first.annotations[0].end_price, origin.end_price);
      dispatch('down,1075,571', 'drag,1050,610', 'up,1050,610', 'shot,03-rectangle');
      const both = (await inspect()).chart.discussion;
      assert.deepEqual(both.adjustments, [...references, {annotation_index:1, drawing_ref:position, revision:1}]);
      assert.equal(both.annotations[1].end_price, drawings[1].annotation.end_price);
      assert.notEqual(both.annotations[1].start_price, drawings[1].annotation.start_price);
      dispatch('click,320,770', 'commit,比较趋势和区间', 'key,enter');
      await waitFor(s => posted.length === 2 && s.chart?.attachments === 0, 'both accepted');
      assert.deepEqual(posted[1].discussion, both);
      dispatch('button,snapshot-9');
      const snapshot = await waitFor(s => s.history && s.chart?.history_mark, 'rectangle history');
      assert.deepEqual(snapshot.chart.history_original, drawings[1].annotation);
      assert.deepEqual(snapshot.chart.history_mark, both.annotations[1]);
      dispatch('shot,04-history');
      await inspect();
      return;
    }
    if (adjust) return dragSupport(dispatch, inspect, waitFor);
    dispatch('button,agent-layer-toggle');
    assert(clean(await waitFor(s => s.chart?.agent_marks.length === 0, 'hide Agent layer')));
    dispatch('shot,02-agent-hidden', 'button,agent-layer-toggle');
    await waitFor(s => s.chart?.agent_marks.length === 2, 'show Agent layer');
    dispatch(supportBadge);
    await waitFor(s => s.chart?.agent_marks.some(([id, , selected]) => id === support && selected), 'click support badge');
    const positionSelected = s => s.chart?.agent_marks.some(([id, revision, selected]) => id === position && revision === 1 && selected);
    dispatch('shot,03-support-reason', positionBadge);
    await waitFor(positionSelected, 'click same-price position badge');
    dispatch('shot,04-position-reason', locatePosition);
    const located = await waitFor(s => s.chart?.visible[0] !== before.chart.visible[0], 'locate from the reply');
    assert(clean(located));
    assert.equal(located.history, false);
    dispatch('shot,05-located', 'button,focus-chart', 'assert,layout,0,focused', 'shot,05-focused');
    await inspect();
    dispatch('button,agent-source', 'assert,layout,0,480', 'shot,06-returned-to-source');
    await inspect();
    dispatch('button,agent-adopt');
    const adopted = await waitFor(s => s.chart?.user_marks === 1 && s.chart.attachments === 1, 'explicit adoption into the draft');
    assert.equal(adopted.chart.agent_marks.length, 2);
    assert.equal(posted.length, 1);
    assert.equal(adopted.chart.user_selection, 0);
    dispatch('shot,07-adopted', positionBadge);
    const badge = await waitFor(positionSelected, 'view the Agent reason over an adopted position');
    assert.equal(badge.chart.user_selection, null);
    assert.equal(badge.chart.attachments, 1);
    assert.deepEqual(badge.chart.discussion, adopted.chart.discussion);
    dispatch('shot,07-badge', 'click,1090,440');
    const user = await waitFor(s => s.chart.user_selection === 0, 'select the editable copy again');
    assert(!user.chart.agent_marks.some(([, , selected]) => selected));
    dispatch('shot,07-copy', locatePosition);
    const link = await waitFor(positionSelected, 'locate from the reply while the copy is selected');
    assert.equal(link.chart.user_selection, null);
    assert.deepEqual(link.chart.annotations, adopted.chart.annotations);
    assert.equal(link.chart.attachments, 1);
    // Preserve the exact price even when the toolbar changes the plot bounds.
    const {price:[lo,hi], y:[bottom,top]} = link.chart.axes;
    const yForPrice = price => bottom + (price - lo) / (hi - lo) * (top - bottom);
    const from = yForPrice(Number(drawings[1].annotation.take_profit));
    const to = yForPrice(49912);
    dispatch('shot,07-link', 'click,975,435', 'down,1090,'+from, 'drag,1090,'+to, 'up,1090,'+to,
      'shot,08-edited', 'click,320,770', 'commit,调整止盈后继续讨论', 'key,enter');
    const sent = await waitFor(s => posted.length === 2 && s.chart?.attachments === 0, 'edited copy sent');
    assert.equal(sent.chart.user_marks, 1);
    assert.equal(sent.chart.agent_marks.length, 2);
    assert.equal(posted[1].text, '调整止盈后继续讨论');
    assert.equal(posted[1].discussion.annotations.length, 1);
    assert.deepEqual(posted[1].discussion.adjustments, [{annotation_index:0, drawing_ref:position, revision:1}]);
    const edited = posted[1].discussion.annotations[0];
    assert.notEqual(edited.take_profit, drawings[1].annotation.take_profit);
    assert.equal(edited.take_profit, '49912');
    assert.deepEqual(edited, {...drawings[1].annotation, take_profit:edited.take_profit});
  });
  archive = true;
  if (pairOnly) {
    assert.equal(posted.length, 1);
  } else if (shapes) {
    assert.equal(posted.length, 2);
  } else if (adjust) {
    readingArchivedResults = true;
    await replay('send', sendAdjustment);
    await replay('history', async ({dispatch, inspect, waitFor}) => {
      dispatch('resize,1350,860');
      await waitFor(s => s.ready && s.messages === 4 && s.chart?.agent_marks.length === 2, 'reopen sent adjustments');
      assert.equal((await inspect()).chart.discussion, null);
      await openOriginalSnapshot({dispatch, inspect});
      const history = await waitFor(s => s.history && s.chart?.history_mark, 'reopen earlier adjustment');
      assert.deepEqual(history.chart.history_original, origin);
      assert.deepEqual(history.chart.history_mark, draft.annotations[0]);
      dispatch('shot,16-history-after-resend');
      await inspect();
      assert.equal(posted.length, 4);
    });
  } else await replay('1008x660', async ({dispatch, inspect, waitFor}) => {
    dispatch('resize,1008,660', 'wait,380', 'nav,sidebar,hidden', 'button,toggle-sidebar', 'wait,380', 'nav,sidebar,visible');
    const reopened = await waitFor(s => s.chart?.agent_marks.length === 2, 'history restores marks');
    assert.equal(reopened.chart.user_marks, 1);
    assert.equal(reopened.chart.attachments, 0);
    dispatch('shot,01-history-restored', locatePosition);
    await waitFor(s => s.chart?.agent_marks.some(([id, , selected]) => id === position && selected), 'read full reason at 416 px');
    dispatch('shot,02-full-reason', 'button,chart-interval-trigger', 'button,chart-interval-4h');
    const different = await waitFor(s => s.chart?.interval_ms === 4*hour, 'change interval');
    assert.deepEqual(different.chart.agent_marks, []);
    dispatch('button,chart-interval-trigger', 'button,chart-interval-1h');
    await waitFor(s => s.chart?.interval_ms === hour && s.chart.agent_marks.length === 2, 'return to original interval');
    dispatch('button,session-open-1');
    const otherSession = await waitFor(s => s.index === 1 && s.ready && clean(s), 'switch to a separate session');
    assert.deepEqual(otherSession.chart.agent_marks, []);
    dispatch('shot,03-other-session');
    redactedResult = true;
    readingArchivedResults = true;
    dispatch('button,session-open-0');
    const redacted = await waitFor(s => s.index === 0 && s.ready && s.chart?.agent_marks.length === 0, 'result without chart drawings removes them');
    assert.equal(redacted.chart.user_marks, 1);
    assert.equal(redacted.chart.attachments, 0);
    dispatch('shot,04-result-redacted');
    // The archive still contains the original revision. Its periodic refresh must stay hidden.
    await delay(6500);
    assert.deepEqual((await inspect()).chart.agent_marks, []);
    revoked = true;
    await waitFor(s => !s.ready && s.messages === 0 && !s.chart?.agent_marks.length, 'session access revoked');
    dispatch('shot,05-access-revoked');
    await inspect();
  });
  assert.equal(unexpectedWrites, 0);
  assert.equal(unauthorized, 0);
  console.log(pairOnly ? 'PASS native Agent annotation locates both UTC charts'
    : shapes ? 'PASS native trend and rectangle drag, ordered adjustment references, send and history' : adjust
    ? `PASS native drag, cancel, undo/redo, zoom, isolation, reopen, adoption, receipt, resend and history: ${JSON.stringify(posted.map(body => body.discussion ?? null))}`
    : 'PASS native Agent drawings, adoption and editing, reopen, interval and session isolation, and revoked access');
} finally {
  server.closeAllConnections();
  server.close();
}
