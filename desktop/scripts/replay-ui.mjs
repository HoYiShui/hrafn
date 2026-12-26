// Run in desktop/. The native example and the signed app both talk only to this fixture.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';

const [folder, app] = process.argv.slice(2);
assert(folder, 'node scripts/replay-ui.mjs <new directory> [Hrafn.app/Contents/MacOS/Hrafn]');
const output = resolve(folder);
await mkdir(output);
const [sid, other, event_ref, tool_call_ref, watch_ref] = Array.from({length:5}, () => randomUUID());
const ts = Date.UTC(2026, 11, 25, 3), hour = 3_600_000;
const session = {session_ref:sid, name:'BTC 回撤观察'};
const market = {
  venue:'hyperliquid', network:'MAINNET', instrument:'BTC', instrument_type:'perpetual', interval:'1h', as_of_ms:ts,
};
const discussion = {...market, annotations:[{
  direction:'long', start_ms:ts-19*hour, end_ms:ts-10*hour, entry:'49227', take_profit:'50323', stop_loss:'48679',
}]};
const reply = {state:'reply', text:[
  '按图中的三个价格计算，0.5 BTC 的计划亏损是 **274 美元**，目标盈利是 **548 美元**。',
  '入场 49,227，止损 48,679。每枚相差 548 美元，乘以 0.5 后是 274 美元。',
  '止盈 50,323，对应的盈亏比为 **2∶1**。以上没有计入手续费和滑点。',
].join('\n\n')};
const points = [
  '48990','49111','48920','48883','49080','49139','49378','49495','49413','49293','49340','49487','49650',
  '49545','49529','49432','49379','49310','49222','49259','49450','49378','49330','49504','49353','49348',
];
const candles = {
  ...market, kind:'candles', basis:'perpetual_trade_ohlcv', observed_at_ms:ts, requested_count:100,
  status:'current', source_time_ms:ts, forming_excluded:false, missing_count:0,
  candles:Array.from({length:100}, (_, i) => {
    const open = BigInt(points[(i+3)%points.length]), close = BigInt(points[(i+4)%points.length]);
    return {open_time_ms:ts-(100-i)*hour, close_time_ms:ts-(99-i)*hour, open:String(open), close:String(close),
      high:String((open>close ? open : close)+79n), low:String((open<close ? open : close)-98n), volume:'10'};
  }),
};
const page = {
  schema_version:1, kind:'session_history_page', session_ref:sid, next_cursor:null,
  watches:[{watch_ref, revision:1, kind:'discussion_timer', purpose:'BTC 收盘复盘', due_at_ms:ts+hour, status:'active'}],
  follow_up:['sent','response_lost'].map((delivery,i) => ({
    input_ref:randomUUID(), message_ref:randomUUID(), seq:2-i, received_at_ms:ts-i*hour,
    queued_at_ms:ts-i*hour, semantic_status:'processed', delivery,
    text:i ? '观察一小时收盘价是否回到标注区间。' : '收盘后复核 BTC 的回撤幅度，核对止损是否仍符合计划。',
    event:{kind:'discussion_timer', watch_ref, due_at_ms:ts-i*hour},
  })),
};

async function run(name, steps, expectedWatches) {
  const state = resolve(output, name);
  await mkdir(state);
  const reads = new Set();
  let writes = 0, watches = 0;
  const result = name === 'status' ? {state:'failed', notice:'处理失败，请稍后再试。'} : reply;
  const message = {
    session_ref:sid, seq:1, event_ref, request_id:'ui-sample', received_at_ms:ts,
    text:'按图上的计划，如果只做 0.5 BTC，止损时会亏多少？也帮我核对一下盈亏比。', discussion, result,
  };
  const fixture = createServer((req,res) => {
    const path = req.url.split('?')[0];
    const send = (code, data) => {
      res.writeHead(code, {'Content-Type':'application/json'});
      res.end(JSON.stringify(data));
    };
    if (req.method !== 'GET') { ++writes; return send(405, {}); }
    if (path === '/v1/sessions') {
      reads.add('sessions');
      return send(200, {schema_version:1, sessions:[session, {session_ref:other, name:'周线结构讨论'}]});
    }
    if (path === '/v1/market/candles') { reads.add('chart'); return send(200, candles); }
    if (path === `/v1/sessions/${sid}/messages`) {
      reads.add('messages');
      return send(200, {schema_version:1, ...session, messages:[message], next_before:null});
    }
    if (path === `/v1/sessions/${other}/messages`) {
      return send(200, {schema_version:1, session_ref:other, name:'周线结构讨论', messages:[], next_before:null});
    }
    if (path === '/v1/results/ui-sample') {
      reads.add('result');
      const progress = name === 'status' ? undefined : {stage:'completed', tools:[{
        tool_call_ref, tool_name:'get_candles', label:'查询 K 线', status:'succeeded', started_at_ms:ts, finished_at_ms:ts+495,
      }]};
      return send(200, {schema_version:1, kind:'result', event_ref, ...result, progress});
    }
    if (path === `/v1/sessions/${sid}`) {
      ++watches;
      if (name === 'access' && watches === 3) return send(503, {});
      if (name === 'access' && watches === 4) return send(403, {});
      return send(200, page);
    }
    return send(404, {});
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const args = app ? [] : ['--watch','--gpu',resolve(state,'frames'),'wait,1300',...steps];
  const child = spawn(app || 'target/debug/examples/window', args, {
    stdio:'inherit', env:{...process.env, API_AUTH_TOKEN:randomUUID(), API_PORT:String(fixture.address().port),
      HRAFN_DESKTOP_SESSIONS:app ? undefined : [sid,other].join(','),
      HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_STATE_DIR:state},
  });
  let stopped = false;
  const timer = setTimeout(() => { stopped = child.kill('SIGTERM'); }, app ? 6500 : 45000);
  try {
    const [code, signal] = await once(child, 'exit');
    if (app) assert(stopped && signal === 'SIGTERM', `app exited early ${code} ${signal}`);
    else assert.equal(code, 0, `${name} ${signal}`);
    assert.equal(writes, 0);
    assert.equal(watches, 1 + expectedWatches, 'one automatic Watch read plus the requested panel reads');
    for (const item of [...(app ? ['sessions'] : []),'messages','chart','result']) assert(reads.has(item), item);
    let previous;
    for (const step of steps.filter(step => step.startsWith('shot,'))) {
      const image = await readFile(resolve(state, 'frames', step.slice(5)+'.png'));
      assert.equal(image.readUInt32BE(16), 2368);
      assert.equal(image.readUInt32BE(20), 1568);
      assert(!previous?.equals(image), step);
      previous = image;
    }
    console.log(name, {reads:[...reads], watches, writes, code, signal});
  } finally {
    clearTimeout(timer);
    fixture.close();
    fixture.closeAllConnections();
  }
}

if (app) await run('signed', [], 0);
else {
  await run('service', [
    'shot,conversation','click,325,266','shot,tools','click,1120,32','wait,520','shot,follow',
    'click,800,222','shot,details','click,1070,85','wait,530','shot,refreshed','click,1123,85',
    'shot,closed','click,317,266','click,247,32','shot,split','click,946,32','shot,reading',
  ], 2);
  await run('access', [
    'click,1120,32','wait,500','click,800,222','shot,open','click,1070,85','wait,600','shot,outage',
    'click,1070,85','wait,600','shot,revoked',
  ], 3);
  await run('status', ['shot,failed'], 0);
}
