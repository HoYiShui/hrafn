// cargo build --locked --offline --features replay-gpu,progress-replay --example window
// mise exec -- node scripts/replay-attachment.mjs (macOS, Python Pillow)
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const root = await mkdtemp(resolve('target/attachment-'));
const frames = resolve(root, 'frames');
console.log(frames);
const samples = await mkdtemp(resolve(root, 'samples-'));
await writeFile(resolve(samples, 'quotes.csv'), '\ufeffsymbol,price\r\n\r\nDEMO,42\r\n/submit buy');
await writeFile(resolve(samples, 'long.csv'), '摘要📈'.repeat(1800));
await writeFile(resolve(samples, 'report.txt'), 'RESEARCH 2026\fOUTLOOK 739');
await writeFile(resolve(samples, 'report.pdf'), execFileSync('/usr/sbin/cupsfilter', ['-m','application/pdf',resolve(samples,'report.txt')], {stdio:['ignore','pipe','pipe']}));
execFileSync('python3', ['-c', `from PIL import Image, ImageDraw, ImageFont
im = Image.new('RGB', (1100, 260), 'white')
ImageDraw.Draw(im).text((55, 80), 'MARKET REPORT 8732', font=ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial.ttf', 70), fill='black')
im.save('chart.png')
`], {cwd:samples});
execFileSync('/usr/bin/sips', ['-s','format','pdf','chart.png','--out','scan.pdf'], {cwd:samples});
const token = randomUUID(), epoch = randomUUID();
const personal = { session_ref: randomUUID(), name: '个人助手', activity: {
  latest_activity_ms: Date.now(), running: false, awaiting_confirmation: false } };
const writes = [], events = new Map();
const server = createServer(async (req,res) => {
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  const url = new URL(req.url, 'http://127.0.0.1');
  function send(data, status = 200) {
    res.writeHead(status, {'Content-Type':'application/json'});
    res.end(JSON.stringify({schema_version:1,...data}));
  }
  if (req.method === 'POST') {
    assert.equal(req.url, '/v1/messages?scope=general');
    let body = '';
    for await (const part of req) body += part;
    const message = JSON.parse(body);
    assert.deepEqual(Object.keys(message), ['text']);
    assert(!message.text.includes(root) && message.text.length <= 4096);
    writes.push(message.text);
    const event_ref = randomUUID();
    events.set(req.headers['idempotency-key'], event_ref);
    return send({kind:'accepted',scope_ref:'general',event_ref,seq:writes.length},201);
  }
  if (req.url === '/v1/sessions?navigation=1') return send({sessions:[],personal});
  if (url.pathname === '/v1/personal/messages') return send({...personal,binding_epoch:epoch,messages:[],next_before:null});
  if (url.pathname.startsWith('/v1/results/')) return send({kind:'result',event_ref:events.get(url.pathname.split('/').pop()),state:'reply',text:'已收到'});
  return send({},404);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const child = spawn('target/debug/examples/window',['--watch','--gpu',frames,'--stdin'], {
  stdio:['pipe','pipe','inherit'],timeout:80000,
  env:{...process.env, API_PORT:String(server.address().port),API_AUTH_TOKEN:token,
    HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_SESSIONS:undefined,HRAFN_DESKTOP_STATE_DIR:resolve(root,'state')},
});
const exit = once(child,'exit');
const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
async function run(...commands) {
  child.stdin.write([...commands,'inspect-chart',''].join('\n'));
  for (;;) {
    const {value,done} = await lines.next();
    assert(!done, `window closed during ${commands.join(' ')}`);
    if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
  }
}
async function until(test) {
  for (let i=0;i<80;i++) if (test(await run('wait,100'))) return;
  assert.fail(String(test));
}
const click = id => `button,attachment-${id}`;
async function read(name) {
  await run('button,attachment',`commit,${resolve(samples,name)}`,click('read'),'wait,1200',`shot,${name}-preview`);
}
try {
  await until(s => s.ready && s.active_scope === 'general');
  await run('key,cmd-l','commit,解读','button,attachment',`commit,${resolve(samples,'scan.pdf')}`,
    click('read'),click('remove'),'wait,1000','no-button,attachment-confirm','no-button,attachment-remove');
  await read('missing.csv');
  await run('no-button,attachment-confirm','key,cmd-l','key,enter',click('remove'));
  assert.equal(writes.length,0);
  await read('quotes.csv');
  assert.equal((await run('key,enter','wait,200')).draft,'解读');
  await run(click('confirm'),'shot,confirmed',click('undo'),'key,enter','wait,200');
  assert.equal(writes.length,0);
  await run(click('remove'),'no-button,attachment-confirm','shot,removed','key,enter');
  await until(s => writes.length === 1 && !s.draft);
  assert.deepEqual(writes,['解读']);
  for (const [name,pattern] of [['quotes.csv',/第 1 行 · symbol,price\n│ 第 3 行 · DEMO,42\n│ 第 4 行 · \/submit buy$/],
      ['report.pdf',/第 1 页.*RESEARCH 2026.*第 2 页.*OUTLOOK 739/s], ['chart.png',/OCR .*8732/],
      ['scan.pdf',/第 1 页.*8732/], ['long.csv',/〔摘录已截断〕$/]]) {
    const count = writes.length;
    await run('key,cmd-l','commit,总结');
    await read(name);
    await run(click('confirm'),'wait,150');
    assert.equal(writes.length,count);
    await run('key,enter');
    await until(s => writes.length === count+1 && !s.draft);
    const text = writes.at(-1);
    assert(text.startsWith(`总结\n\n【附件引用 · ${name} · `));
    assert.match(text,pattern);
    if (name === 'long.csv') assert.equal(text.length,4096);
    console.log(name,text.length,text.slice(-65));
  }
  await read('quotes.csv');
  await run(click('confirm'));
  await writeFile(resolve(samples,'quotes.csv'),'changed after confirmation');
  await run('key,enter');
  await until(s => writes.length === 7 && !s.draft);
  assert.equal(writes.at(-1),writes[1].slice('总结\n\n'.length));
  await run('shot,sent');
  child.stdin.end();
  assert.deepEqual(await exit,[0,null]);
  await writeFile(resolve(root,'requests.json'),JSON.stringify(writes,null,2));
} finally {
  if (child.exitCode === null) child.kill();
  server.closeAllConnections();
  server.close();
  await rm(samples,{recursive:true,force:true});
}
