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
    if (settled) settledReads++;
    return send(200, { schema_version: 1, sessions: [
      { session_ref: sessionA, name: names.get(sessionA), activity: {
        latest_activity_ms: settled ? 1_735_689_603_000 : 1_735_689_601_000,
        running: !settled, awaiting_confirmation: false,
      } },
      { session_ref: sessionB, name: names.get(sessionB), activity: {
        latest_activity_ms: 1_735_689_602_000, running: false, awaiting_confirmation: !settled,
      } },
    ] });
  }
  const messages = /^\/v1\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
  if (messages && names.has(messages[1])) {
    const session_ref = messages[1];
    return send(200, { schema_version: 1, session_ref, name: names.get(session_ref), messages: [], next_before: null });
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
  assert.deepEqual(unexpectedWrites, []);
} finally {
  fixture.close();
  fixture.closeAllConnections();
}

console.log(`Metal frames and isolated metadata in ${output}`);
