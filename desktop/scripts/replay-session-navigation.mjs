// Build with cargo build --locked --example window --features replay-gpu in desktop/.
// Run with mise exec -- node desktop/scripts/replay-session-navigation.mjs [output-directory].
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const window = process.env.HRAFN_REPLAY_WINDOW ?? join(desktop, 'target/debug/examples/window');
const output = process.argv[2]
  ? resolve(process.argv[2])
  : await mkdtemp(join(desktop, 'target', 'session-navigation.'));
await mkdir(output, { recursive: true });
const state = await mkdtemp(join(output, 'state.'));
const env = { ...process.env, HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: state };
delete env.API_AUTH_TOKEN;
delete env.API_PORT;
delete env.HRAFN_DESKTOP_SESSIONS;

async function replay(name, commands, online, observe = () => {}) {
  const path = join(output, name);
  console.log(`Replay ${name}`);
  const child = spawn(window, [...(online ? ['--watch'] : []), '--gpu', path, ...commands], {
    env: { ...env, ...online }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  createInterface({ input: child.stdout }).on('line', line => {
    console.log(line);
    observe(line);
  });
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 0, `${name} exited with ${code ?? signal}`);
}

async function readMetadata() {
  const data = JSON.parse(await readFile(join(state, 'session-navigation.json'), 'utf8'));
  return data.sessions;
}

await replay('01-wide', [
  'nav,rows,BTC 复盘/趋势讨论', 'shot,wide',
  'click,325,703', 'commit,BTC 草稿保留', 'key,cmd-k', 'nav,focus,search',
  'commit,趋势', 'nav,rows,趋势讨论', 'shot,search', 'key,enter',
  'nav,active,趋势讨论', 'click,325,703', 'commit,趋势草稿保留',
  'click,90,116', 'assert,draft,0,committed,BTC 草稿保留',
  'move,92,162', 'wait,150', 'shot,hover',
  'click,189,158', 'wait,180', 'shot,action-menu', 'key,escape', 'nav,focus,composer',
  'right,90,162', 'wait,180', 'shot,context-menu', 'click,135,181',
  'nav,rows,趋势讨论/BTC 复盘', 'nav,focus,composer',
  'right,90,115', 'wait,180', 'click,135,162', 'nav,focus,rename',
  'shot,rename', 'commit,趋势跟踪', 'key,enter', 'nav,rows,趋势跟踪/BTC 复盘',
  'nav,focus,composer', 'click,90,115', 'assert,draft,1,committed,趋势草稿保留',
  'right,90,115', 'wait,180', 'click,135,198',
  'nav,rows,BTC 复盘', 'nav,active,BTC 复盘', 'nav,focus,composer',
  'click,60,755', 'nav,rows,趋势跟踪', 'shot,archived',
]);
assert.deepEqual((await readMetadata())['offline:trend-discussion'], {
  name: '趋势跟踪', pinned: true, archived: true, latest_activity_ms: null,
});

await replay('02-restart', [
  'nav,rows,BTC 复盘', 'click,60,755', 'nav,rows,趋势跟踪',
  'right,90,115', 'wait,180', 'click,135,198', 'nav,rows,趋势跟踪/BTC 复盘',
  'nav,active,BTC 复盘', 'nav,draft,BTC 草稿保留',
  'right,90,115', 'stroke,up', 'stroke,right', 'shot,group-menu', 'stroke,down', 'stroke,enter',
  'nav,focus,rename', 'commit,研究', 'key,enter', 'nav,group,趋势跟踪,研究',
  'button,session-filter', 'stroke,up', 'stroke,enter', 'nav,rows,趋势跟踪',
  'button,session-filter', 'stroke,down', 'stroke,enter',
  'right,90,160', 'stroke,up', 'stroke,right', 'stroke,enter', 'nav,group,BTC 复盘,研究',
  'right,90,160', 'stroke,up', 'stroke,right', 'stroke,up', 'stroke,enter', 'nav,group,BTC 复盘,',
  'right,90,160', 'stroke,up', 'stroke,right', 'stroke,enter',
  'nav,group,BTC 复盘,研究', 'button,session-filter', 'stroke,up', 'stroke,enter',
  'nav,rows,趋势跟踪/BTC 复盘', 'shot,group-filter',
  'button,session-filter', 'stroke,down', 'stroke,enter',
  'shot,restored', 'resize,912,650', 'shot,narrow',
  'click,248,30', 'nav,sidebar,hidden', 'resize,760,650', 'shot,compact',
  'key,cmd-l', 'nav,focus,composer',
  'click,150,30', 'nav,focus,search', 'shot,compact-picker',
  'key,down', 'key,down', 'key,enter', 'nav,active,BTC 复盘', 'nav,focus,composer',
  'key,cmd-k', 'commit,趋势跟踪', 'nav,rows,趋势跟踪', 'key,enter',
  'nav,active,趋势跟踪', 'nav,sidebar,hidden', 'key,cmd-l', 'nav,focus,composer',
  'click,620,30', 'nav,chart-focus,on', 'shot,narrow-chart-focus',
  'key,cmd-k', 'nav,focus,search', 'key,escape', 'nav,chart-focus,on',
  'key,cmd-l', 'nav,chart-focus,off', 'nav,sidebar,hidden', 'nav,focus,composer',
  'shot,narrow-conversation',
]);
assert.equal((await readMetadata())['offline:trend-discussion'].archived, false);

// The fixture accepts only loopback reads and changes state after the opening frame.
const sessionA = randomUUID();
const sessionB = randomUUID();
const token = randomUUID();
const extra = Array.from({ length: 22 }, (_, i) => [randomUUID(), '样本 ' + (i + 1)]);
const unread = {
  seq: 1, input_ref: randomUUID(), message_ref: randomUUID(), received_at_ms: 1_735_689_602_000,
  queued_at_ms: 1_735_689_602_000, delivery: 'sent', semantic_status: 'processed', text: '复查提醒',
  event: { kind: 'discussion_timer', watch_ref: randomUUID(), due_at_ms: 1_735_689_602_000 },
};
let mode = 'base';
const names = new Map([[sessionA, '隔离复盘'], [sessionB, '隔离确认']]);
let settled = false;
let settledReads = 0;
const unexpectedWrites = [];
const fixture = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const send = (code, data) => {
    response.writeHead(code, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(data));
  };
  if (request.headers.authorization !== `Bearer ${token}`) return send(401, {});
  if (request.method !== 'GET') {
    unexpectedWrites.push(request.method);
    return send(405, {});
  }
  if (url.pathname === '/v1/sessions' && url.searchParams.get('navigation') === '1') {
    if (mode === 'denied') return send(403, {});
    if (settled) settledReads++;
    return send(200, { schema_version: 1, sessions: [
      { session_ref: sessionA, name: names.get(sessionA), activity: {
        latest_activity_ms: settled ? 1_735_689_603_000 : 1_735_689_601_000,
        running: !settled || mode === 'long', awaiting_confirmation: false,
      } },
      { session_ref: sessionB, name: names.get(sessionB), activity: {
        latest_activity_ms: 1_735_689_602_000, running: false, awaiting_confirmation: !settled,
      } },
      ...((mode === 'long' || mode === 'withdrawn') ? extra.map(([session_ref, name], i) => ({
        session_ref, name, activity: { latest_activity_ms: 1_735_689_600_000 - i, running: false, awaiting_confirmation: false },
      })) : []),
    ].filter(item => mode !== 'withdrawn' || item.session_ref !== sessionA) });
  }
  const scope = /^\/v1\/sessions\/([^/]+)$/.exec(url.pathname)?.[1];
  if (scope && names.has(scope)) {
    if (mode === 'denied' || (scope === sessionA && mode === 'withdrawn')) return send(403, {});
    return send(200, { schema_version: 1, kind: 'session_history_page', session_ref: scope,
      next_cursor: null, watches: [], follow_up: scope === sessionB && mode === 'long' ? [unread] : [] });
  }
  const messages = /^\/v1\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
  if (messages) {
    const session_ref = messages[1];
    if (mode === 'denied' || (session_ref === sessionA && mode === 'withdrawn')) return send(403, {});
    const name = names.get(session_ref) ?? extra.find(([id]) => id === session_ref)?.[1];
    if (name) return send(200, { schema_version: 1, session_ref, name, messages: [], next_before: null });
  }
  send(404, {});
});
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');
const online = {
  API_AUTH_TOKEN: token, API_PORT: String(fixture.address().port),
  HRAFN_DESKTOP_SESSIONS: `${sessionA},${sessionB}`,
};
try {
  await replay('03-status', [
    'wait,700', 'nav,status,0,true,false,0', 'nav,status,1,false,true,0',
    'click,945,30', 'shot,status-active', 'nav,rows,趋势跟踪/隔离确认/隔离复盘/BTC 复盘',
    'wait,7000', 'nav,status,0,false,false,0', 'nav,status,1,false,false,0',
    'nav,rows,趋势跟踪/隔离复盘/隔离确认/BTC 复盘', 'shot,status-settled',
    'right,90,159', 'wait,180', 'click,135,242',
    'nav,rows,趋势跟踪/隔离确认/BTC 复盘',
  ], online, line => {
    if (line === 'nav,rows,趋势跟踪/隔离确认/隔离复盘/BTC 复盘: ok') settled = true;
  });
  assert.ok(settledReads > 0);
  assert.equal((await readMetadata())[`session:${sessionA}`].archived, true);
  await replay('04-session-identity', [
    'wait,700', 'nav,active,隔离确认', 'nav,rows,趋势跟踪/隔离确认/BTC 复盘',
    'click,60,755', 'nav,rows,隔离复盘',
    'right,90,115', 'wait,180', 'click,135,198',
    'nav,rows,趋势跟踪/隔离复盘/隔离确认/BTC 复盘', 'shot,restored-online',
  ], { ...online, HRAFN_DESKTOP_SESSIONS: `${sessionB},${sessionA}` });
  assert.equal((await readMetadata())[`session:${sessionA}`].archived, false);
  await replay('05-discovery', [
    'wait,700', 'nav,active,隔离复盘', 'nav,rows,趋势跟踪/隔离复盘/隔离确认/BTC 复盘',
    'key,cmd-k', 'commit,隔离确认', 'nav,rows,隔离确认', 'key,enter', 'nav,active,隔离确认',
  ], { API_AUTH_TOKEN: token, API_PORT: online.API_PORT });
  const discovered = { API_AUTH_TOKEN: token, API_PORT: online.API_PORT };
  mode = 'long';
  await replay('06-scroll-and-revoke', [
    'wait,1000', 'nav,active,隔离确认', 'nav,status,2,true,false,0', 'nav,status,3,false,false,1',
    'button,session-filter', ...Array(4).fill('stroke,down'), 'stroke,enter', 'nav,rows,隔离确认', 'shot,unread',
    'button,session-filter', ...Array(5).fill('stroke,down'), 'stroke,enter', 'nav,rows,隔离复盘', 'shot,running',
    'key,cmd-k', 'key,enter', 'nav,active,隔离复盘', 'nav,focus,composer', 'commit,隔离草稿',
    'button,session-filter', 'stroke,down', 'stroke,enter', 'nav,offscreen,样本 22',
    'key,cmd-k', 'commit,样本', 'stroke,cmd-down', 'nav,shown,样本 22', 'shot,keyboard-scroll',
    'key,enter', 'nav,active,样本 22', 'nav,shown,样本 22', 'nav,offscreen,隔离复盘',
    'stroke,ctrl-tab', 'nav,active,隔离复盘', 'nav,shown,隔离复盘',
    'nav,draft,隔离草稿', 'shot,before-revoke',
    'button,refresh-navigation', 'wait,500', 'nav,active,趋势跟踪',
    'key,cmd-k', 'commit,隔离复盘', 'nav,rows,', 'key,escape', 'nav,draft,趋势草稿保留', 'shot,withdrawn',
  ], discovered, line => { if (line === 'nav,draft,隔离草稿: ok') mode = 'withdrawn'; });
  mode = 'denied';
  await replay('07-denied', ['wait,700', 'nav,rows,趋势跟踪/BTC 复盘', 'nav,draft,BTC 草稿保留', 'shot,denied'], discovered);
  mode = 'long';
  await replay('08-reopened', [
    'wait,700', 'nav,group,BTC 复盘,研究', 'nav,group,趋势跟踪,研究',
    'key,cmd-k', 'commit,隔离复盘', 'key,enter', 'nav,active,隔离复盘', 'nav,draft,隔离草稿',
    'click,248,30', 'resize,760,650', 'nav,sidebar,hidden', 'key,cmd-k', 'nav,focus,search',
    'commit,研究', 'nav,rows,趋势跟踪/BTC 复盘', 'shot,narrow-groups', 'key,down', 'key,enter',
    'nav,active,趋势跟踪', 'nav,focus,composer', 'nav,draft,趋势草稿保留',
  ], discovered);
  assert.equal((await readMetadata())['offline:trend-discussion'].group, '研究');
  assert.equal((await readMetadata())['offline:btc-review'].group, '研究');
  assert.deepEqual(unexpectedWrites, []);
} finally {
  fixture.close();
  fixture.closeAllConnections();
}

console.log(`Metal frames and isolated metadata in ${output}`);
