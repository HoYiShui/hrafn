// Use node --import tsx from desktop/ with an isolated bid-followup JSONL and a fresh frame directory.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {create_market_candles_route} from '../../src/adapters/http/market.ts';
import {create_hyperliquid_market} from '../../src/adapters/exchanges/hyperliquid/public-market.ts';

const rows = (await readFile(process.argv[2], 'utf8')).trim().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
const {reply, external, order_attempts, successful_astra_calls} = rows.find(r => r.reply);
const {event, hit} = rows.find(r => r.hit);
const attached = rows.find(r => r.discussion);
assert.equal(event, reply.input_ref);
assert.equal(reply.delivery, 'sent');
assert.equal(external + order_attempts, 0);
assert(successful_astra_calls > 0 && hit.observation_mode === 'live_bbo');
const [drawing] = reply.chart_drawings;
assert.equal(drawing.interval, '15m');
assert.equal(drawing.instrument, 'BTC');
if (attached) {
  assert.equal(hit.trigger.line.event_ref, attached.event_ref);
  assert.deepEqual(drawing.annotation, attached.discussion.annotations[hit.trigger.line.annotation_index]);
  assert.equal(drawing.as_of_ms, hit.sample.source_time_ms);
  assert(attached.discussion.as_of_ms <= hit.previous.source_time_ms);
  assert.equal(reply.chart_drawings.length,1);
} else assert.equal(Number(drawing.annotation.price), Number(hit.sample.price));
const dir = resolve(process.argv[3]);
await mkdir(dir, {recursive:true});
const control = new AbortController();
const read = create_market_candles_route(create_hyperliquid_market(true), control.signal);
const session = randomUUID(), other = randomUUID(), local = randomUUID();
const pages = [], transitions = [];
let writes = 0, reads = 0;
const server = createServer(async (req, res) => {
  const send = (body, code=200) => {res.writeHead(code, {'Content-Type':'application/json'}); res.end(JSON.stringify(body))};
  if (req.headers.authorization !== 'Bearer '+local) return send({},401);
  if (req.method !== 'GET') {writes++;return send({},405)}
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/v1/market/candles') {
    try {
      const page = await read({method:'GET', search_params:url.searchParams, signal:control.signal});
      pages.push({query:url.search, status:page.status, body:page.body});
      return send(page.body, page.status);
    } catch {return send({},503)}
  }
  for (const id of [session, other]) {
    const path = `/v1/sessions/${id}`;
    if (url.pathname === path+'/messages') return send({schema_version:1, session_ref:id, name:'主网买一回看', messages:[], next_before:null});
    if (url.pathname === path) {
      reads++;
      return send({kind:'session_history_page',schema_version:1,session_ref:id,next_cursor:null,watches:[],follow_up:id===session?[reply]:[]});
    }
  }
  send({},404);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const child = spawn(process.env.HRAFN_NATIVE_WINDOW ?? 'target/debug/examples/window', ['--watch','--gpu',resolve(dir,'frames'),'--stdin'], {
  stdio:['pipe','pipe','inherit'],timeout:90000,
  env:{...process.env,API_PORT:String(server.address().port),API_AUTH_TOKEN:local,HRAFN_DESKTOP_SESSIONS:`${session},${other}`,
       HRAFN_DESKTOP_STATE_DIR:dir,HRAFN_DESKTOP_BACKGROUND:'1'},
});
const done = once(child,'exit');
const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
async function inspect(...commands) {
  child.stdin.write([...commands,'inspect-chart',''].join('\n'));
  for (;;) {
    const next = await lines.next();
    assert(!next.done);
    if (next.value.startsWith('CHART ')) {
      const state = JSON.parse(next.value.slice(6));
      transitions.push({commands,state});
      return state;
    }
  }
}
try {
  for (let n=0; n<70; n++) {
    const state = await inspect('wait,250');
    if (state.ready && reads && state.chart?.interval_ms) break;
  }
  await inspect('wait,500','shot,01-arrival',`button,watch-locate-${reply.message_ref}-BTC-15m-${drawing.drawing_ref}`);
  for (let n=0;n<70;n++) {
    const state = await inspect('wait,250');
    if (state.chart?.interval_ms===900000 && state.chart.agent_marks.some(([id,,selected])=>selected && id===drawing.drawing_ref)) break;
  }
  const {chart} = await inspect('shot,02-located');
  assert.equal(chart.interval_ms,900000);
  assert.deepEqual(chart.agent_marks,[[drawing.drawing_ref,drawing.revision,true]]);
  assert.deepEqual(chart.agent_annotations,[drawing.annotation]);
  assert(pages.some(p=>p.body.interval==='15m' && p.body.candles?.length>0 && p.body.status==='current'));
  const beforeHistory = pages.length;
  await inspect('button,watch-trigger-view');
  for(let n=0;n<70;n++) {
    const state = await inspect('wait,250');
    if(state.history && state.chart?.history_mark) break;
  }
  const past = await inspect('shot,02a-at-trigger');
  assert(past.history);
  assert.equal(past.chart.as_of_ms,hit.sample.source_time_ms);
  assert.deepEqual(past.chart.history_mark,drawing.annotation);
  const historyPages = pages.slice(beforeHistory).filter(p=>p.body.interval==='15m');
  assert(historyPages.length>0);
  const lastClosed = Math.floor(hit.sample.source_time_ms/900000)*900000;
  assert.equal(historyPages[0].body.candles.at(-1).close_time_ms,lastClosed);
  for(const {query,body} of historyPages) {
    const cutoff = new URLSearchParams(query).get('as_of_ms');
    assert(cutoff && Number(cutoff)<=hit.sample.source_time_ms);
    assert(body.candles.every(c=>c.close_time_ms<=lastClosed));
  }
  const restored=await inspect('button,restore','wait,350','shot,02b-latest');
  assert(!restored.history);
  assert.equal(restored.chart.interval_ms,chart.interval_ms);
  assert.deepEqual(restored.chart.agent_marks,chart.agent_marks);
  await inspect('button,focus-chart','shot,03-focused','button,agent-source','wait,450','shot,04-source');
  assert.equal(writes,0);
  child.stdin.end();
  assert.deepEqual(await done,[0,null]);
  console.log({reads,writes,threshold:hit.trigger.price,bid:hit.sample.price,marked:drawing.annotation.price,submitted:!!attached});
} finally {
  child.kill();control.abort();server.close();server.closeAllConnections();
  await writeFile(resolve(dir,'evidence.json'),JSON.stringify({reads,writes,pages,transitions},null,2));
}
