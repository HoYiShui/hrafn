// From desktop/ with the window example built with replay-gpu. All data is local.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const root = await mkdtemp(resolve('target/inbox-'));
console.log(root);
const [session, other, auth, watch_ref] = Array.from({length:4}, () => randomUUID());
const cursor = 'inbox.' + 'b'.repeat(43);
const ts = Date.UTC(2026, 11, 25, 3);
const messages = [1,4].map((seq,i) => ({seq, session_ref:session, event_ref:randomUUID(),
  received_at_ms:ts+seq*60000, request_id:'replay-inbox-'+seq,
  text:i ? '第二轮，继续观察。' : '第一轮，等收盘。',
  result:{state:'reply', text:i ? '继续按原计划复查。' : '收盘时再一起看。'}}));
const notices = [2,3,5].map(seq => ({seq, input_ref:randomUUID(), message_ref:randomUUID(),
  received_at_ms:ts+seq*60000, queued_at_ms:ts+seq*60000+1000, delivery:'sent',
  semantic_status:'processed', event:{kind:'discussion_timer', watch_ref, due_at_ms:ts+seq*60000},
  text:seq===5 ? '第二轮之后的提醒' : '第一轮之后的提醒 '+seq}));
const review = {message_ref:randomUUID(), item_ref:randomUUID(), kind:'manual_review', acceptance:'unknown',
  created_at_ms:ts+3000, text:'核对证据不足，需要人工复核。'};
const partial = {message_ref:randomUUID(), item_ref:randomUUID(), kind:'order_update', acceptance:'accepted',
  created_at_ms:ts+2000, order_status:'partially_filled', filled_quantity:'0.125', remaining_quantity:'0.375', text:''};
const testnet = {message_ref:randomUUID(), item_ref:randomUUID(), kind:'protection_failed', acceptance:'unknown',
  created_at_ms:ts+1000, network:'TESTNET', protection:'failed', text:'测试网保护单未确认。'};
let phase = 'normal', pages = 0, writes = 0;
const server = createServer((req, res) => {
  const {pathname, searchParams} = new URL(req.url, 'http://127.0.0.1');
  const send = (value, status=200) => res.writeHead(status, {'Content-Type':'application/json'}).end(JSON.stringify(value));
  assert.equal(req.headers.authorization, 'Bearer '+auth);
  if (req.method !== 'GET') { ++writes; return send({},405); }
  if (pathname==='/v1/sessions') return send({schema_version:1, sessions:[
    {session_ref:session,name:'收盘回顾'}, {session_ref:other,name:'独立会话'}]});
  for (const message of messages) if (pathname==='/v1/results/'+message.request_id)
    return send({schema_version:1,kind:'result',event_ref:message.event_ref,...message.result});
  for (const id of [session,other]) {
    const path = '/v1/sessions/'+id;
    if (pathname===path+'/messages') return send({schema_version:1,session_ref:id,next_before:null,
      name:id===session?'收盘回顾':'独立会话',messages:id===session?messages:[]});
    if (pathname===path) {
      const page = {schema_version:1,kind:'session_history_page',session_ref:id,next_cursor:null,watches:[],follow_up:[]};
      if (id===other) return send(page);
      assert.equal(searchParams.get('limit'),'100');
      if (phase==='revoked') return send({},403);
      if (phase==='outage') return send({},503);
      if (searchParams.has('cursor')) {
        assert.equal(searchParams.get('cursor'),cursor);
        ++pages;
        return send({...page,execution_notifications:phase==='normal'?[review,partial,testnet]:[review,partial]});
      }
      return send({...page,follow_up:[notices[0],notices[2],notices[1]],execution_notifications:[review],next_cursor:cursor});
    }
  }
  return send({},404);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const env = {...process.env, API_PORT:String(server.address().port),API_AUTH_TOKEN:auth,
  HRAFN_DESKTOP_SESSIONS:[session,other].join(','),HRAFN_DESKTOP_BACKGROUND:'1',HRAFN_DESKTOP_STATE_DIR:root};
async function run(name, scenario) {
  const dir = resolve(root,name);
  const child = spawn('target/debug/examples/window',['--watch','--gpu',dir,'--stdin'],{
    env,timeout:90000,stdio:['pipe','pipe','inherit']});
  const exit = once(child,'exit');
  const rows = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  async function inspect(...steps) {
    child.stdin.write([...steps,'inspect-chart',''].join('\n'));
    for (;;) {
      const {value,done} = await rows.next();
      assert(!done,'native window closed during '+steps.join(' '));
      if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
    }
  }
  try {
    const start=pages;
    const deadline=Date.now()+15000;
    for (;;) {
      const state=await inspect();
      if (pages>start && state.ready && state.messages===2) break;
      assert(Date.now()<deadline,'first foreground history page');
      await delay(150);
    }
    await inspect('wait,400');
    await scenario(inspect);
    child.stdin.end();
    assert.deepEqual(await exit,[0,null]);
    return dir;
  } finally { child.kill(); }
}
try {
  const toggle = index=>'button,watch-toggle-'+notices[index].message_ref;
  await run('first', async inspect=>{
    const first=await inspect('stroke,cmd-l','commit,继续编辑','shot,01-timeline');
    assert.deepEqual(first.watch_unread.slice(0,2),[3,0]);
    const folded=await inspect(toggle(2),'nav,focus,composer','commit,草稿','shot,02-folded');
    assert.equal(folded.draft,'继续编辑草稿');
    assert.equal(folded.watch_unread[0],2);
    const older=await inspect(toggle(1),'shot,03-older');
    assert.equal(older.watch_unread[0],1);
    const original=await inspect('button,watch-open-'+notices[1].message_ref,'wait,350','shot,04-source');
    assert(original.watch_open);
    const read=await inspect('button,read-follow-ups','button,close-watch','wait,450','shot,05-read');
    assert.equal(read.watch_unread[0],0);
  });
  const dir=await run('restart',async inspect=>{
    const resumed=await inspect('shot,06-reopened');
    assert.equal(resumed.watch_unread[0],0);
    assert.equal(resumed.draft,'继续编辑草稿');
    await inspect('button,toggle-watch','wait,550','shot,07-light','button,close-watch',
      'stroke,cmd-,','button,appearance-dark','stroke,escape','resize,912,624','wait,250',
      'button,toggle-watch','wait,550','shot,08-dark');
    phase='account-removed';
    await inspect('button,refresh-watch','wait,550','shot,09-account-removed');
    phase='outage';
    await inspect('button,refresh-watch','wait,550','shot,10-offline');
    phase='normal';
    await inspect('button,refresh-watch','wait,550','shot,11-restored','button,close-watch',
      'key,cmd-k','commit,独立会话','key,enter','nav,active,独立会话','button,toggle-watch','wait,500','shot,12-empty');
    phase='revoked';
    const denied=await inspect('button,close-watch','key,cmd-k','commit,收盘回顾','key,enter','nav,active,收盘回顾',
      'button,toggle-watch','wait,550','shot,13-revoked');
    assert.equal(denied.watch_unread[0],0);
    assert.equal(denied.draft,'继续编辑草稿');
  });
  const captures=await Promise.all(['08-dark','09-account-removed','10-offline','11-restored','12-empty','13-revoked']
    .map(id=>readFile(resolve(dir,id+'.png'))));
  for (let i=1;i<captures.length;i++) assert(!captures[i].equals(captures[i-1]));
  assert.equal(writes,0);
  assert(pages>=6);
  console.log({pages,writes,unread:[3,2,1,0,0]});
} finally { server.close(); server.closeAllConnections(); }
