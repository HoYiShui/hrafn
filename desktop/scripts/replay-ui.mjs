// Run in desktop/. The native example and the signed app both talk only to this fixture.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';

const [folder, target] = process.argv.slice(2);
const appearance = target === '--appearance';
const app = appearance ? undefined : target;
assert(folder, 'node scripts/replay-ui.mjs <new directory> [--appearance | Hrafn.app/Contents/MacOS/Hrafn]');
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
function candlePage(params) {
  const asOf = Number(params.get('as_of_ms') ?? ts);
  const limit = Number(params.get('limit'));
  const end = asOf - asOf % hour;
  return {
    ...market, kind:'candles', basis:'perpetual_trade_ohlcv', as_of_ms:asOf, observed_at_ms:ts, requested_count:limit,
    status:'current', source_time_ms:end, forming_excluded:asOf !== end, missing_count:0,
    candles:Array.from({length:limit}, (_, i) => {
      const openTime = end - (limit - i) * hour;
      const index = (openTime / hour) % points.length;
      const open = BigInt(points[index]), close = BigInt(points[(index+1)%points.length]);
      return {open_time_ms:openTime, close_time_ms:openTime+hour, open:String(open), close:String(close),
        high:String((open>close ? open : close)+79n), low:String((open<close ? open : close)-98n), volume:'10'};
    }),
  };
}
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

async function run(name, steps, expectedWatches, stateName = name) {
  const directory = resolve(output, name);
  const state = resolve(output, stateName);
  await mkdir(directory);
  const reads = new Set();
  let writes = 0, watches = 0, watchContinuations = 0;
  // A paginated Watch snapshot uses the slower background refresh cadence.
  const watchCursor = name === 'appearance' ? `fixture.${'A'.repeat(43)}` : null;
  const appearanceFixture = name === 'appearance-workspace';
  const result = name === 'status' ? {state:'failed', notice:'处理失败，请稍后再试。'} : appearanceFixture
    ? {...reply, text:reply.text + '\n\n> 复盘依据为 \x60risk.limit\x60，详见 [图表说明](https://example.com/)。'}
    : reply;
  const message = {
    session_ref:sid, seq:1, event_ref, request_id:'ui-sample', received_at_ms:ts,
    text:'按图上的计划，如果只做 0.5 BTC，止损时会亏多少？也帮我核对一下盈亏比。', discussion, result,
  };
  const pending = {session_ref:sid, event_ref:randomUUID(), seq:3, received_at_ms:ts+1000,
    request_id:'ui-pending', text:'补充记录这笔虚构交易。', result:{state:'pending'}};
  const fill = {fill_ref:randomUUID(), executed_at_ms:ts-8*hour+hour/2, price:'49319', quantity:'0.5',
    side:'buy', fee:'1.25', fee_asset:'USDC', source:{record_ref:randomUUID(), revision:1}};
  const fixture = createServer((req,res) => {
    const {pathname:path, searchParams} = new URL(req.url, 'http://127.0.0.1');
    const send = (code, data) => {
      res.writeHead(code, {'Content-Type':'application/json'});
      res.end(JSON.stringify(data));
    };
    if (req.method !== 'GET') { ++writes; return send(405, {}); }
    if (path === '/v1/sessions') {
      reads.add('sessions');
      return send(200, {schema_version:1, sessions:[session, {session_ref:other, name:'周线结构讨论'}]});
    }
    if (path === '/v1/market/candles') {
      reads.add('chart');
      return send(200, candlePage(searchParams));
    }
    if (path === `/v1/sessions/${sid}/messages`) {
      reads.add('messages');
      return send(200, {schema_version:1, ...session, messages:appearanceFixture ? [message, pending] : [message], next_before:null});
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
    if (appearanceFixture && path === '/v1/results/ui-pending') {
      reads.add('pending');
      return send(200, {schema_version:1, kind:'result', event_ref:pending.event_ref, state:'pending',
        progress:{stage:'processing', tools:[], can_stop:true}});
    }
    if (appearanceFixture && path === `/v1/sessions/${sid}/chart-fills`) {
      reads.add('fills');
      const from = Number(searchParams.get('from_ms'));
      const through = Number(searchParams.get('through_ms'));
      return send(200, {fills:from <= fill.executed_at_ms && fill.executed_at_ms <= through ? [fill] : [],
        truncated:false});
    }
    if (path === `/v1/sessions/${sid}`) {
      if (watchCursor && searchParams.get('cursor') === watchCursor) {
        ++watchContinuations;
        return send(200, {...page, watches:[], follow_up:[]});
      }
      ++watches;
      if (name === 'access' && watches === 3) return send(503, {});
      if (name === 'access' && watches === 4) return send(403, {});
      return send(200, {...page, next_cursor:watchCursor});
    }
    return send(404, {});
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const args = app ? [] : ['--watch','--gpu',resolve(directory,'frames'),'wait,1300',...steps];
  const child = spawn(app || 'target/debug/examples/window', args, {
    stdio:'inherit', env:{...process.env, API_AUTH_TOKEN:randomUUID(), API_PORT:String(fixture.address().port),
      HRAFN_DESKTOP_SESSIONS:app ? undefined : [sid,other].join(','),
      HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_STATE_DIR:state},
  });
  let stopped = false;
  const timer = setTimeout(() => { stopped = child.kill('SIGTERM'); }, app ? 6500 : appearanceFixture ? 75000 : 45000);
  try {
    const [code, signal] = await once(child, 'exit');
    if (app) assert(stopped && signal === 'SIGTERM', `app exited early ${code} ${signal}`);
    else assert.equal(code, 0, `${name} ${signal}`);
    assert.equal(writes, 0);
    if (appearanceFixture) {
      assert(watches >= 1, 'the timeline loaded its Watch publications');
      assert(reads.has('pending') && reads.has('fills'), 'pending result and chart fills were read');
    } else {
      assert.equal(watches, 1 + expectedWatches, 'one automatic Watch read plus the requested panel reads');
      if (watchCursor) assert.equal(watchContinuations, watches, 'each Watch read fetched both pages');
    }
    for (const item of [...(app ? ['sessions'] : []),'messages','chart','result']) assert(reads.has(item), item);
    let previous;
    let size = [1184, 784];
    for (const step of steps) {
      const [action, ...args] = step.split(',');
      if (action === 'resize') size = args.map(Number);
      if (action !== 'shot') continue;
      const image = await readFile(resolve(directory, 'frames', `${args[0]}.png`));
      assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], size.map(points => points * 2), step);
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
else if (appearance) {
  await run('appearance', [
    'appearance,system,native,false',
    'native-appearance,dark','appearance,system,dark,false',
    'native-appearance,light','appearance,system,light,false',
    'native-appearance,system','appearance,system,native,false',
    'no-button,find-open','no-button,question-history','no-button,decision-review','shot,reading',
    'button,workspace-more','wait,220','shot,more','button,question-history','shot,history','button,close-history',
    'button,workspace-more','wait,220','button,find-open','shot,search','stroke,escape','no-button,find-close',
    'stroke,cmd-l','stroke,cmd-,','appearance,system,native,true',
    'button,appearance-light','appearance,light,light,true','wait,200','shot,light-dialog',
    'stroke,escape','appearance,light,light,false',
    // With an empty composer, the expand control comes before Attach. Send is disabled.
    'stroke,cmd-l','nav,focus,composer','stroke,tab','shot,expand-focus',
    'stroke,tab','shot,attachment-focus',
    'stroke,tab','shot,divider-focus','stroke,left','assert,layout,0,504',
    'stroke,right','assert,layout,0,480',
    'button,chart-settings-trigger','wait,220','click,996,126','stroke,escape',
    'button,indicator-trigger','wait,220','button,study-boll','button,study-rsi','button,study-macd',
    'shot,light-indicators','stroke,escape','shot,light-wide',
    'down,700,350','shot,light-divider','drag,676,350','up,676,350','assert,layout,0,504',
    'down,676,350','drag,700,350','up,700,350','assert,layout,0,480',
    'button,toggle-watch','wait,520','shot,light-watch',
    'stroke,escape','wait,160',
    'resize,912,624','wait,380','assert,sidebar,0,false,split','button,toggle-sidebar','wait,380','assert,sidebar,0,true,chat','shot,light-narrow',
    'button,dock-chart','assert,sidebar,0,true,chart','shot,light-narrow-chart','button,show-chat','assert,sidebar,0,true,chat',
    'resize,1184,784','wait,240','button,workspace-more','wait,220','button,appearance','appearance,light,light,true',
    'button,appearance-dark','appearance,dark,dark,true','wait,200','shot,dark-dialog',
    'stroke,escape','appearance,dark,dark,false','shot,dark-wide',
    'button,indicator-trigger','wait,220','shot,dark-indicators','stroke,escape',
    'button,toggle-watch','wait,520','shot,dark-watch',
    'stroke,escape','wait,160',
    'resize,912,624','wait,380','assert,sidebar,0,false,split','button,toggle-sidebar','wait,380','assert,sidebar,0,true,chat','shot,dark-narrow',
    'button,dock-chart','assert,sidebar,0,true,chart','shot,dark-narrow-chart',
  ], 2);
  await run('appearance-restart', [
    'appearance,dark,dark,false','shot,restarted-dark',
    'stroke,cmd-,','appearance,dark,dark,true',
    'button,appearance-system','appearance,system,native,true',
    'click,740,450','appearance,system,native,false',
  ], 0, 'appearance');
  await run('appearance-system-restart', [
    'appearance,system,native,false','shot,restarted-system',
  ], 0, 'appearance');
  const conversationShots = (mode) => [
    'stroke,cmd-k','stroke,cmd-a','commit,BTC',`shot,${mode}-session-search`,'stroke,escape',
    'stroke,cmd-f','stroke,cmd-a','commit,548',`shot,${mode}-conversation-find`,'stroke,escape',
  ];
  const replayShots = (mode) => [
    'button,fill-next',`shot,${mode}-fill-review`,'button,replay-from-fill',
    'stroke,cmd-,',`appearance,${mode},${mode},true`,`shot,${mode}-replay-appearance`,
    'stroke,escape',`appearance,${mode},${mode},false`,'button,replay-step',
    `shot,${mode}-trade-replay`,'button,replay-exit',
  ];
  await run('appearance-workspace', [
    'stroke,cmd-,','button,appearance-light','stroke,escape',
    ...conversationShots('light'), ...replayShots('light'),
    'button,水平线 · 单击标出支撑或阻力','click,891,329','shot,light-drawing',
    'button,图形管理 · L','shot,light-layers','button,图形管理 · L',
    'button,workspace-more','wait,220','button,appearance','button,appearance-dark','stroke,escape',
    ...conversationShots('dark'), ...replayShots('dark'),
    'button,图形管理 · L','shot,dark-layers','button,图形管理 · L',
  ]);
} else {
  await run('service', [
    'shot,conversation',`button,activity-${event_ref}`,'shot,tools','button,toggle-watch','wait,520','shot,follow',
    'click,800,222','shot,details','button,refresh-watch','wait,530','shot,refreshed','button,close-watch',
    'shot,closed',`button,activity-${event_ref}`,'button,toggle-sidebar','nav,sidebar,hidden','wait,380','shot,split','button,toggle-chart','shot,reading',
  ], 2);
  await run('access', [
    'button,toggle-watch','wait,500','click,800,222','shot,open','button,refresh-watch','wait,600','shot,outage',
    'button,refresh-watch','wait,600','shot,revoked',
  ], 3);
  await run('status', ['shot,failed'], 0);
}
