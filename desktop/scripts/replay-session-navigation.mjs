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

await replay('00-toolbar', [
  'wait,260', 'shot,toolbar', 'key,cmd-k', 'nav,focus,search', 'key,cmd-k', 'nav,sidebar,visible', 'button,session-back', 'nav,active,BTC 复盘',
  'button,session-open-1', 'nav,active,趋势讨论',
  'move,148,22', 'wait,800', 'shot,back-hint',
  'button,session-back', 'nav,active,BTC 复盘', 'stroke,cmd-]', 'nav,active,趋势讨论',
  'stroke,cmd-[', 'nav,active,BTC 复盘', 'button,session-forward', 'nav,active,趋势讨论',
  'button,toggle-sidebar', 'nav,sidebar,hidden', 'wait,125', 'shot,collapse-mid', 'wait,360', 'shot,collapsed',
  'stroke,cmd-b', 'wait,125', 'shot,expand-mid', 'wait,360', 'nav,sidebar,visible',
  'stroke,cmd-b', 'wait,105', 'stroke,cmd-b', 'wait,380', 'nav,sidebar,visible', 'shot,reversed',
  'resize,1057,650', 'wait,380', 'nav,sidebar,hidden', 'shot,auto-hidden',
  'resize,1058,650', 'wait,380', 'nav,sidebar,visible', 'shot,auto-restored',
  'stroke,cmd-b', 'wait,380', 'resize,912,650', 'resize,1184,784', 'wait,380', 'nav,sidebar,hidden',
  'stroke,cmd-b', 'wait,380', 'nav,sidebar,visible', 'button,session-back', 'nav,active,BTC 复盘',
  'button,session-open-1', 'button,session-forward', 'nav,active,趋势讨论',
  'stroke,cmd-[', 'nav,active,BTC 复盘', 'nav,rows,BTC 复盘/趋势讨论',
  'click,74,128', 'nav,rows,BTC 复盘', 'shot,folded-current',
  'down,265,270', 'drag,313,270', 'up,313,270', 'shot,expanded',
]);
assert.equal(JSON.parse(await readFile(join(state, 'session-navigation.json'), 'utf8')).sidebar_width, 304);
await replay('00-width', [
  'wait,240', 'nav,rows,BTC 复盘', 'shot,restored-width', 'click,74,128', 'nav,rows,BTC 复盘/趋势讨论',
  'resize,912,624', 'wait,380', 'nav,sidebar,hidden', 'stroke,cmd-b', 'wait,380', 'nav,sidebar,visible', 'down,313,270', 'drag,610,270', 'up,610,270', 'shot,max-width',
]);
assert.equal(JSON.parse(await readFile(join(state, 'session-navigation.json'), 'utf8')).sidebar_width, 500);
await replay('00-width-min', [
  'resize,1350,784', 'wait,380', 'nav,sidebar,visible', 'down,509,270', 'drag,150,270', 'up,150,270', 'shot,min-width',
]);
assert.equal(JSON.parse(await readFile(join(state, 'session-navigation.json'), 'utf8')).sidebar_width, 248);
await replay('00-width-reset', [
  'wait,240', 'double,257,270', 'shot,default-width',
]);
assert.equal(JSON.parse(await readFile(join(state, 'session-navigation.json'), 'utf8')).sidebar_width, 256);

await replay('01-wide', [
  'nav,rows,BTC 复盘/趋势讨论', 'shot,wide',
  'click,325,703', 'commit,BTC 草稿保留',
  'key,cmd-k', 'stroke,cmd-shift-r', 'nav,focus,rename', 'key,cmd-k', 'nav,focus,rename',
  'key,escape', 'nav,focus,search', 'key,escape', 'nav,focus,composer', 'nav,draft,BTC 草稿保留',
  'move,84,758', 'wait,1000', 'shot,archive-zero', 'move,206,22', 'wait,1000', 'shot,search-hint',
  'button,search-sessions', 'nav,focus,search', 'commit,趋势', 'nav,rows,趋势讨论',
  'button,search-sessions', 'nav,focus,composer', 'nav,rows,BTC 复盘/趋势讨论', 'nav,draft,BTC 草稿保留',
  'key,cmd-k', 'nav,focus,search',
  'commit,趋势', 'nav,rows,趋势讨论', 'shot,search', 'key,enter',
  'nav,active,趋势讨论', 'click,325,703', 'commit,趋势草稿保留',
  'key,cmd-k', 'stroke,cmd-shift-backspace', 'nav,focus,search', 'key,escape',
  'nav,active,趋势讨论', 'stroke,cmd-shift-backspace', 'nav,rows,BTC 复盘',
  'nav,active,BTC 复盘', 'nav,draft,BTC 草稿保留', 'shot,undo-archive',
  // Center of the upper toast in the 1184 pt window. Hover pauses its four-second timer.
  'move,592,52', 'wait,4250', 'has-button,undo-archive', 'shot,undo-hover',
  'button,undo-archive', 'no-button,undo-archive', 'nav,rows,BTC 复盘/趋势讨论', 'nav,active,BTC 复盘',
  'button,session-open-1', 'nav,draft,趋势草稿保留', 'stroke,cmd-shift-backspace',
  'button,session-archive-list', 'nav,rows,趋势讨论', 'button,session-open-1',
  'nav,active,趋势讨论', 'stroke,cmd-shift-backspace', 'nav,rows,BTC 复盘/趋势讨论',
  'nav,draft,趋势草稿保留',
  'button,session-open-0', 'assert,draft,0,committed,BTC 草稿保留',
  // Cross the bottom of Favorites inside the aim triangle even after the submenu
  // finishes sliding into place. A premature close makes the final click miss the editor.
  'nav,focus,composer', 'right,90,159', 'wait,230', 'move,158,309', 'shot,group-enter',
  'wait,250', 'shot,group-open', 'move,135,249', 'wait,400', 'shot,group-away',
  'move,158,309', 'wait,240',
  'move,290,293', 'move,312,302', 'move,350,309', 'wait,365', 'shot,group-aim',
  'click,350,309', 'nav,focus,rename', 'key,escape', 'nav,focus,composer',
  'nav,draft,BTC 草稿保留', 'nav,group,BTC 复盘,',
  'move,92,188', 'wait,150', 'shot,hover',
  'click,233,188', 'wait,180', 'shot,action-menu', 'key,escape', 'nav,focus,composer',
  'right,90,188', 'wait,180', 'shot,context-menu', 'click,135,207',
  'nav,rows,趋势讨论/BTC 复盘', 'nav,focus,composer',
  'has-button,session-open-1', 'has-button,pinned-open-1', 'shot,pinned',
  'right,90,150', 'wait,180', 'click,135,197', 'nav,focus,rename',
  'shot,rename', 'commit,趋势跟踪', 'key,enter', 'nav,rows,趋势跟踪/BTC 复盘',
  'nav,focus,composer', 'click,90,150', 'assert,draft,1,committed,趋势草稿保留',
  'right,90,150', 'wait,180', 'click,135,233',
  'nav,rows,BTC 复盘', 'nav,active,BTC 复盘', 'nav,focus,composer',
  'move,84,758', 'wait,1000', 'shot,archive-one', 'wait,3250', 'no-button,undo-archive',
  'button,session-archive-list', 'nav,rows,趋势跟踪', 'shot,archived',
  'button,session-archive-list', 'nav,rows,BTC 复盘',
]);
assert.deepEqual((await readMetadata())['offline:trend-discussion'], {
  name: '趋势跟踪', pinned: true, archived: true, latest_activity_ms: null,
});

await replay('02-restart', [
  'nav,rows,BTC 复盘', 'button,session-archive-list', 'nav,rows,趋势跟踪',
  'right,90,127', 'wait,180', 'click,135,210', 'nav,rows,趋势跟踪/BTC 复盘',
  'nav,active,BTC 复盘', 'nav,draft,BTC 草稿保留',
  'move,84,758', 'wait,1000', 'shot,archive-restored',
  'right,90,150', 'stroke,up', 'stroke,right', 'shot,group-menu', 'stroke,down', 'stroke,enter',
  'nav,focus,rename', 'commit,研究', 'key,enter', 'nav,group,趋势跟踪,研究',
  'button,session-filter', 'stroke,up', 'stroke,enter', 'nav,rows,趋势跟踪',
  'button,session-filter', 'stroke,down', 'stroke,enter',
  'pointer-at,right,session-open-0', 'stroke,up', 'stroke,right', 'stroke,enter', 'nav,group,BTC 复盘,研究',
  'pointer-at,right,session-open-0', 'stroke,up', 'stroke,right', 'stroke,up', 'stroke,enter', 'nav,group,BTC 复盘,',
  'pointer-at,right,session-open-0', 'stroke,up', 'stroke,right', 'stroke,enter',
  'nav,group,BTC 复盘,研究', 'button,session-filter', 'stroke,up', 'stroke,enter',
  'nav,rows,趋势跟踪/BTC 复盘', 'shot,group-filter',
  'button,session-filter', 'stroke,down', 'stroke,enter',
  'shot,restored', 'resize,912,650', 'wait,380', 'nav,sidebar,hidden', 'stroke,cmd-b', 'wait,380', 'shot,narrow',
  'button,toggle-sidebar', 'nav,sidebar,hidden', 'resize,760,650', 'wait,380', 'shot,compact',
  'key,cmd-l', 'nav,focus,composer',
  'button,search-sessions', 'nav,focus,search', 'shot,compact-picker',
  'key,down', 'key,enter', 'nav,active,BTC 复盘', 'nav,focus,composer',
  'key,cmd-k', 'commit,趋势跟踪', 'nav,rows,趋势跟踪', 'key,enter',
  'nav,active,趋势跟踪', 'nav,sidebar,hidden', 'key,cmd-l', 'nav,focus,composer',
  'button,dock-chart', 'button,focus-chart', 'nav,chart-focus,on', 'shot,narrow-chart-focus',
  'key,cmd-k', 'nav,focus,search', 'key,escape', 'nav,chart-focus,on',
  'key,cmd-l', 'nav,chart-focus,off', 'nav,sidebar,hidden', 'nav,focus,composer',
  'shot,narrow-conversation',
]);
assert.equal((await readMetadata())['offline:trend-discussion'].archived, false);

// The fixture accepts only loopback reads and changes state after the opening frame.
const sessionA = randomUUID();
const sessionB = randomUUID();
const token = randomUUID();
const extra = Array.from({ length: 36 }, (_, i) => [randomUUID(), '样本 ' + (i + 1)]);
// A hidden ID containing 36 must not let “样本 2” satisfy the title query “样本 36”.
extra[1][0] = '36000000-0000-4000-8000-000000000002';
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
    'button,toggle-chart', 'shot,status-active', 'nav,rows,趋势跟踪/隔离确认/隔离复盘/BTC 复盘',
    'wait,7000', 'nav,status,0,false,false,0', 'nav,status,1,false,false,0',
    'nav,rows,趋势跟踪/隔离复盘/隔离确认/BTC 复盘', 'shot,status-settled',
    'pointer-at,right,session-open-0', 'wait,180', 'shot,status-menu', 'stroke,down', 'stroke,down', 'stroke,down', 'stroke,enter',
    'nav,rows,趋势跟踪/隔离确认/BTC 复盘',
  ], online, line => {
    if (line === 'nav,rows,趋势跟踪/隔离确认/隔离复盘/BTC 复盘: ok') settled = true;
  });
  assert.ok(settledReads > 0);
  assert.equal((await readMetadata())[`session:${sessionA}`].archived, true);
  await replay('04-session-identity', [
    'wait,700', 'nav,active,隔离确认', 'nav,rows,趋势跟踪/隔离确认/BTC 复盘',
    'button,session-archive-list', 'nav,rows,隔离复盘',
    'right,90,127', 'wait,180', 'click,135,210',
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
    'stroke,cmd-shift-backspace', 'no-button,undo-archive', 'nav,active,隔离复盘',
    'nav,rows,隔离复盘', 'nav,draft,隔离草稿',
    'button,session-filter', 'stroke,down', 'stroke,enter',
    'nav,rows,趋势跟踪/隔离复盘/隔离确认/样本 1/样本 2/样本 3/BTC 复盘', 'shot,recent-five',
    'pointer-at,down,session-open-4', 'pointer-at,drag,session-open-5', 'pointer-at,drag,session-section-group:研究-', 'wait,150', 'shot,group-over', 'pointer-at,up,session-section-group:研究-',
    'nav,group,样本 1,研究', 'nav,active,隔离复盘', 'nav,draft,隔离草稿', 'shot,group-moved',
    'pointer-at,move,session-section-group:研究-', 'wait,850', 'shot,group-count',
    'pointer-at,down,session-open-4', 'pointer-at,drag,session-open-5', 'pointer-at,drag,session-section-ungrouped-', 'pointer-at,up,session-section-ungrouped-', 'nav,group,样本 1,',
    'pointer-at,down,session-open-4', 'pointer-at,drag,session-open-3', 'pointer-at,drag,session-section-ungrouped-', 'pointer-at,up,session-section-ungrouped-', 'nav,group,样本 1,',
    'pointer-at,down,session-open-4', 'pointer-at,drag,session-open-5', 'drag,85,546', 'up,85,546', 'nav,group,样本 1,',
    'nav,active,隔离复盘', 'nav,focus,composer', 'nav,draft,隔离草稿',
    'key,cmd-k', 'commit,样本 36', 'key,enter', 'nav,active,样本 36',
    'nav,rows,趋势跟踪/隔离复盘/隔离确认/样本 1/样本 2/样本 3/样本 36/BTC 复盘',
    'nav,shown,样本 36', 'shot,recent-current', 'stroke,cmd-[', 'nav,active,隔离复盘',
    'button,session-more-ungrouped', 'nav,offscreen,样本 36', 'shot,expanded-list',
    'key,cmd-k', 'commit,样本', 'stroke,cmd-down', 'nav,shown,样本 36', 'shot,keyboard-scroll',
    'key,enter', 'nav,active,样本 36', 'nav,shown,样本 36', 'nav,offscreen,隔离复盘',
    'wait,240', 'shot,sticky-end', 'scroll,112,352,-1100', 'wait,260', 'shot,sticky-bottom',
    'button,session-more-ungrouped', 'wait,240', 'nav,shown,样本 36',
    'nav,rows,趋势跟踪/隔离复盘/隔离确认/样本 1/样本 2/样本 3/样本 36/BTC 复盘',
    'shot,recent-again', 'button,session-more-ungrouped',
    'stroke,cmd-[', 'nav,active,隔离复盘', 'stroke,cmd-b', 'stroke,cmd-]', 'nav,sidebar,hidden',
    'nav,active,样本 36', 'key,cmd-k', 'nav,shown,趋势跟踪', 'nav,offscreen,样本 36', 'shot,first-after-history',
    'key,escape', 'stroke,cmd-b', 'wait,360', 'nav,shown,样本 36',
    'stroke,ctrl-tab', 'nav,active,隔离复盘', 'nav,draft,隔离草稿', 'shot,before-revoke',
    'nav,shown,隔离复盘',
    'button,refresh-navigation', 'wait,500', 'nav,active,趋势跟踪',
    'key,cmd-k', 'commit,隔离复盘', 'nav,rows,', 'key,escape', 'nav,draft,趋势草稿保留', 'shot,withdrawn',
  ], discovered, line => { if (line === 'nav,shown,隔离复盘: ok') mode = 'withdrawn'; });
  mode = 'denied';
  await replay('07-denied', ['wait,700', 'nav,rows,趋势跟踪/BTC 复盘', 'nav,draft,BTC 草稿保留', 'shot,denied'], discovered);
  mode = 'long';
  await replay('08-reopened', [
    'wait,700', 'nav,group,BTC 复盘,研究', 'nav,group,趋势跟踪,研究',
    'key,cmd-k', 'commit,隔离复盘', 'key,enter', 'nav,active,隔离复盘', 'nav,draft,隔离草稿',
    'button,toggle-sidebar', 'resize,760,650', 'nav,sidebar,hidden', 'key,cmd-k', 'nav,focus,search',
    'commit,研究', 'nav,rows,趋势跟踪/BTC 复盘', 'shot,narrow-groups', 'key,up', 'key,enter',
    'nav,active,趋势跟踪', 'nav,focus,composer', 'nav,draft,趋势草稿保留',
  ], discovered);
  assert.equal((await readMetadata())['offline:trend-discussion'].group, '研究');
  assert.equal((await readMetadata())['offline:btc-review'].group, '研究');
  const longTitle = 'CPI 公布后 ETH 与 BTC 的相关性变了吗？中英文混排 123.45%';
  names.set(sessionA, longTitle);
  await replay('09-history-branch', [
    'wait,700', 'resize,912,624', 'wait,380', 'nav,sidebar,hidden', 'stroke,cmd-b', 'wait,380', 'down,265,270', 'drag,257,270', 'up,257,270',
    'key,cmd-k', 'commit,CPI', `nav,rows,${longTitle}`, 'key,enter', `nav,active,${longTitle}`,
    'key,cmd-l', 'nav,draft,隔离草稿', 'commit,保留草稿', 'nav,draft,隔离草稿保留草稿', 'stroke,cmd-d', 'shot,long-status',
    'key,cmd-k', 'commit,隔离确认', 'key,enter', 'nav,active,隔离确认',
    'move,135,30', 'wait,250', 'shot,long-back', 'stroke,cmd-[', `nav,active,${longTitle}`,
    'key,cmd-k', `commit,${extra[1][0]}`, 'nav,rows,样本 2', 'key,escape',
    'key,cmd-k', 'commit,样本 36', 'nav,rows,样本 36', 'key,enter', 'nav,active,样本 36',
    'stroke,cmd-]', 'nav,active,样本 36', 'move,164,30', 'wait,750', 'shot,disabled-forward',
    'stroke,cmd-[', `nav,active,${longTitle}`, 'nav,draft,隔离草稿保留草稿',
    'key,cmd-k', 'commit,没有匹配', 'nav,rows,', 'click,18,460', 'nav,focus,composer', 'nav,draft,隔离草稿保留草稿',
  ], discovered);
  assert.deepEqual(unexpectedWrites, []);
} finally {
  fixture.close();
  fixture.closeAllConnections();
}

console.log(`Metal frames and isolated metadata in ${output}`);
