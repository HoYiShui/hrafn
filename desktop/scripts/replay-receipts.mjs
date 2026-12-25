// Run from desktop/ with a freshly built --example window. A loopback-only
// fixture orders history and receipts independently. No user Core is contacted.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';

const output = await mkdtemp(resolve('target/receipt-order-'));
const session = randomUUID();
const hour = 3_600_000;
const cutoff = 499_000 * hour;
const candles = {
  kind:'candles', venue:'hyperliquid', network:'MAINNET', instrument:'BTC',
  instrument_type:'perpetual', basis:'perpetual_trade_ohlcv', interval:'1h',
  as_of_ms:cutoff, observed_at_ms:cutoff, requested_count:100, status:'current',
  source_time_ms:cutoff, forming_excluded:false, missing_count:0,
  candles:Array.from({length:100}, (_,i)=>({
    open_time_ms:cutoff-(100-i)*hour, close_time_ms:cutoff-(99-i)*hour,
    open:'90000', high:'90400', low:'89700', close:'90100', volume:'12',
  })),
};
const rows = [];
// Keep the first accepted row off the history endpoint until the first client
// has exited. A slow screenshot must not turn the lost-reply case into a
// successful background reconciliation before we can verify the pending send.
let historyVisible = false;
let receiptFirst = false;
let receiptReads = 0;
let historyReads = 0;
const fixture = createServer(async (req, res) => {
  const send = (code, data) => {
    res.writeHead(code,{'Content-Type':'application/json'});
    res.end(JSON.stringify(data));
  };
  const url = new URL(req.url,'http://localhost');
  if(url.pathname === '/v1/market/candles') return send(200,candles);
  if(url.pathname === `/v1/sessions/${session}/messages`) {
    ++historyReads;
    // In the reopen case let the chart restore the saved drawing before history.
    const page = {schema_version:1, session_ref:session, name:'收件核对', messages:historyVisible ? [...rows] : [], next_before:null};
    if (rows.length === 1) return setTimeout(()=>send(200,page), 300);
    return send(200, page);
  }
  if(req.method === 'POST' && url.pathname === '/v1/messages') {
    assert.equal(url.searchParams.get('scope'),`session:${session}`);
    let bytes='';
    for await(const part of req) bytes+=part;
    const body=JSON.parse(bytes);
    assert.equal(body.discussion.annotations.length,1);
    const event_ref = randomUUID();
    const seq = rows.length+1;
    rows.push({...body, seq, session_ref:session, event_ref, request_id:req.headers['idempotency-key'],
      result:{state:'reply',text:'已收件'}});
    if(!receiptFirst) return req.socket.destroy();
    return send(201,{schema_version:1,kind:'accepted',scope_ref:`session:${session}`,seq,event_ref});
  }
  if(url.pathname.startsWith('/v1/receipts/')) ++receiptReads;
  if(url.pathname.startsWith('/v1/results/')) {
    const row=rows.find(r=>r.request_id===url.pathname.split('/').pop());
    if(row) return send(200,{schema_version:1,kind:'result',event_ref:row.event_ref,...row.result});
  }
  send(404,{});
});
fixture.listen(0,'127.0.0.1');
await once(fixture,'listening');
const port=fixture.address().port;
const disk=async()=>JSON.parse(await readFile(`${output}/127.0.0.1-${port}/${session}.json`,'utf8'));
const draw=['click,740,305','down,785,344','drag,891,220','up,891,220','up,891,220','click,322,675'];
const run=async(name,...actions)=>{
  const capture = process.argv.includes('--gpu') ? ['--gpu'] : [];
  const child=spawn('target/debug/examples/window',['--watch',...capture,`${output}/${name}`,'wait,900',...actions],{
    stdio:'inherit',env:{...process.env,API_AUTH_TOKEN:randomUUID(),API_PORT:String(port),
      HRAFN_DESKTOP_SESSIONS:session,HRAFN_DESKTOP_BACKGROUND:'1',HRAFN_DESKTOP_STATE_DIR:output},
  });
  const [code,signal]=await once(child,'exit');
  assert.equal(code,0,`${name} ${signal}`);
  console.log(name,{posts:rows.length,historyReads,receiptReads});
};
console.log(output);
try {
  await run('lost',...draw,'commit,历史确认','assert,counts,0,1,1,0,0','key,enter','wait,450','shot,pending');
  assert.equal(rows.length,1);
  assert.equal((await disk()).pending.length,1);
  historyVisible = true;
  await run('reopened','shot,history-first','assert,counts,0,1,0,1,1');
  assert.equal((await disk()).pending.length,0);
  assert.equal((await disk()).draft.text,'');
  assert.equal(rows.length,1);
  await run('running',...draw,'commit,定时刷新','key,enter','wait,6700','shot,confirmed','assert,counts,0,1,0,2,1');
  assert.equal((await disk()).pending.length,0);
  assert.equal(rows.length,2);
  receiptFirst=true;
  await run('immediate',...draw,'commit,回执确认','key,enter','wait,650','assert,counts,0,1,0,3,1','shot,receipt-first');
  assert.equal(rows.length,3);
  assert.equal((await disk()).pending.length,0);
  assert.ok(receiptReads>0);
} finally {
  fixture.close();
  fixture.closeAllConnections();
}
