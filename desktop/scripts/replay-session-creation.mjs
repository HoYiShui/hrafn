// From the repository root: mise exec -- node --import tsx desktop/scripts/replay-session-creation.mjs
// Use --core-only to verify the HTTP contract without a desktop binary.
// The full replay uses the shared window build with --example window --features replay-gpu.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parse_role_config } from '../../src/bootstrap/config.ts';
import { start_core } from '../../src/bootstrap/core.ts';

const desktop = fileURLToPath(new URL('../', import.meta.url));
const window = process.env.HRAFN_REPLAY_WINDOW ?? join(desktop, 'target/debug/examples/window');
const args = process.argv.slice(2);
assert.ok(args.length <= 1 && (!args.length || args[0] === '--core-only'), 'usage: replay-session-creation.mjs [--core-only]');
const core_only = args[0] === '--core-only';
const title = '新会话';
const old_title = '隔离旧会话';
const route = '/v1/sessions';
const navigation = `${route}?navigation=1`;
const token = randomUUID();
const root = await mkdtemp(join(tmpdir(), 'hrafn-session-creation-'));
const authorization = `Bearer ${token}`;

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function close(server) {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

async function wait_for(probe, description) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const result = await probe();
    if (result) return result;
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await delay(50);
  }
}

function request_core(port, path, options = {}) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    ...options, signal: AbortSignal.timeout(5000),
    headers: { Authorization: authorization, ...options.headers },
  });
}

async function read_json(response, status = 200) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

function create_request(name, key) {
  return {
    method: 'POST', body: JSON.stringify({ name }),
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
  };
}

function check_receipt(receipt) {
  assert.equal(receipt.state, 'created');
  assert.match(receipt.session_ref, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
  return receipt.session_ref;
}

async function read_navigation(port) {
  return read_json(await request_core(port, navigation));
}

async function check_core(port) {
  const before = await read_navigation(port);
  assert.ok(before.personal?.session_ref, 'isolated Core must expose its personal main');
  const key = randomUUID();
  const create = create_request(old_title, key);
  await read_json(await request_core(port, route, { ...create, headers: { ...create.headers, Authorization: 'Bearer invalid' } }), 401);
  await read_json(await request_core(port, route, { ...create, headers: { 'Content-Type': 'application/json' } }), 400);
  const submit = async () => read_json(await request_core(port, route, create));
  const [receipt, duplicate] = await Promise.all([submit(), submit()]);
  const old = check_receipt(receipt);
  assert.deepEqual(duplicate, receipt);
  assert.deepEqual(await submit(), receipt);
  await read_json(await request_core(port, route, create_request(title, key)), 409);
  await check_core_state(port, before, [old]);
  console.log('Core: 401 for invalid authorization, 400 without a request key, 200 created, same receipt on concurrent duplicate and retry, 409 on key conflict');
  console.log('Core: one ordinary Session in navigation, original personal main and archives, zero messages');
  return { before, old };
}

async function check_core_state(port, before, expected) {
  const after = await read_navigation(port);
  assert.deepEqual(after.personal, before.personal);
  assert.deepEqual(after.personal_archives, before.personal_archives);
  assert.deepEqual(after.sessions.map(session => session.session_ref).sort(), [...expected].sort());
  for (const id of expected) {
    const item = after.sessions.find(session => session.session_ref === id);
    assert.equal(item.name, id === expected[0] ? old_title : title);
    const messages = await read_json(await request_core(port, `${route}/${id}/messages?limit=10`));
    assert.equal(messages.session_ref, id);
    assert.deepEqual(messages.messages, []);
  }
  const personal = await read_json(await request_core(port, '/v1/personal/messages?limit=10'));
  assert.deepEqual(personal.messages, []);
}

// Only ordinary creation reaches Core as a write. Faults are applied to the response after Core accepts it.
function create_proxy(core_port) {
  const writes = [];
  const errors = [];
  let hold;
  let lose_receipt = false;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.headers.authorization, authorization);
      const path = new URL(request.url, 'http://127.0.0.1');
      const target = path.pathname + path.search;
      let upstream;
      if (request.method === 'GET') {
        upstream = await request_core(core_port, target);
      } else {
        assert.equal(request.method, 'POST', `Unexpected write ${request.method} ${target}`);
        assert.equal(target, route, `Unexpected write ${target}`);
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const key = request.headers['idempotency-key'];
        assert.deepEqual(body, { name: title });
        assert.match(key, /^[\da-f-]{36}$/i);
        const pending = hold;
        const fail = lose_receipt;
        hold = undefined;
        lose_receipt = false;
        upstream = await request_core(core_port, target, create_request(body.name, key));
        const receipt = await read_json(upstream.clone());
        writes.push({ key, id: check_receipt(receipt) });
        if (pending) await pending;
        if (fail) {
          response.writeHead(503).end();
          return;
        }
      }
      const body = Buffer.from(await upstream.arrayBuffer());
      response.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' });
      response.end(body);
    } catch (error) {
      errors.push(error);
      response.writeHead(500).end();
    }
  });
  return {
    server, writes, errors,
    hold_next_receipt() {
      const { promise, resolve } = Promise.withResolvers();
      hold = promise;
      return resolve;
    },
    lose_next_receipt() { lose_receipt = true; },
  };
}

async function replay(name, port, run) {
  const directory = join(root, name);
  await mkdir(directory);
  const child = spawn(window, [...(port ? ['--watch'] : []), '--gpu', join(directory, 'frames'), '--stdin'], {
    env: {
      PATH: process.env.PATH, HOME: directory, TMPDIR: directory,
      HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: directory,
      ...(port && { API_PORT: String(port), API_AUTH_TOKEN: token }),
    },
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 60_000,
  });
  const exit = once(child, 'close');
  void exit.catch(() => {});
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const dispatch = (...commands) => child.stdin.write(commands.join('\n') + '\n');
  async function read_line(prefix) {
    for (;;) {
      const { value, done } = await lines.next();
      if (done) {
        const [code, signal] = await exit;
        assert.fail(`${name} exited with ${code ?? signal} while waiting for ${prefix}`);
      }
      if (value.startsWith(prefix)) return value;
    }
  }
  async function inspect() {
    dispatch('inspect-chart');
    return JSON.parse((await read_line('CHART ')).slice(6));
  }
  async function expect_nav(...commands) {
    for (const command of commands) {
      dispatch(command);
      if (command.startsWith('nav,')) {
        assert.equal(await read_line('nav,'), `${command}: ok`);
      }
    }
  }
  try {
    await run({ dispatch, expect_nav, inspect });
    child.stdin.end();
    assert.deepEqual(await exit, [0, null], `${name} window exit`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  }
}

async function replay_creation(core_port, before, old) {
  const proxy = create_proxy(core_port);
  const port = await listen(proxy.server);
  const { writes } = proxy;
  try {
    await replay('online', port, async ({ dispatch, expect_nav, inspect }) => {
      const wait_for_active = id => wait_for(async () => (await inspect()).active_conversation === id, `active Session ${id}`);
      await wait_for_active(old);
      await expect_nav('key,cmd-l', 'nav,focus,composer', 'commit,旧会话草稿', 'nav,draft,旧会话草稿');

      const release = proxy.hold_next_receipt();
      let first;
      try {
        dispatch('repeat-button,new-session');
        first = (await wait_for(() => writes[0], 'first Core receipt')).id;
        await expect_nav('button,new-session', 'stroke,cmd-n', `nav,active,${old_title}`, 'nav,draft,旧会话草稿');
        assert.equal(writes.length, 1, 'repeated clicks and Cmd-N while pending');
      } finally {
        release();
      }
      await wait_for_active(first);
      await expect_nav(`nav,active,${title}`, 'nav,focus,composer', 'nav,draft,', 'commit,第一条新草稿', 'nav,draft,第一条新草稿',
        'button,session-back', `nav,active,${old_title}`, 'nav,draft,旧会话草稿',
        'button,session-forward', `nav,active,${title}`, 'nav,draft,第一条新草稿');
      assert.equal((await inspect()).active_conversation, first);

      proxy.lose_next_receipt();
      dispatch('stroke,cmd-n');
      const failed = await wait_for(() => writes[1], 'Core commit followed by a 503');
      await expect_nav(`nav,active,${title}`, 'nav,draft,第一条新草稿');
      assert.equal((await inspect()).active_conversation, first);
      const release_retry = proxy.hold_next_receipt();
      let retry;
      try {
        retry = await wait_for(async () => {
          if (writes[2]) return writes[2];
          dispatch('button,new-session');
          await inspect();
          return writes[2];
        }, 'clickable creation retry after 503');
        assert.deepEqual(retry, failed);
        assert.notEqual(retry.key, writes[0].key);
      } finally {
        release_retry();
      }
      await wait_for_active(retry.id);
      await expect_nav('nav,focus,composer', 'nav,draft,', 'button,session-back', 'nav,draft,第一条新草稿',
        'button,session-forward', 'nav,draft,');
      const before_late = await inspect();
      assert.equal(before_late.active_conversation, retry.id);

      const release_late = proxy.hold_next_receipt();
      let late;
      try {
        dispatch('button,new-session');
        late = (await wait_for(() => writes[3], 'late Core receipt')).id;
        await expect_nav('button,session-back', 'nav,draft,第一条新草稿');
        assert.equal((await inspect()).active_conversation, first);
      } finally {
        release_late();
      }
      await wait_for(async () => (await inspect()).watch_unread.length > before_late.watch_unread.length, 'late Session discovery');
      // Search through the actual sidebar. All three results have the default title.
      await expect_nav('key,cmd-k', `commit,${title}`, `nav,rows,${[title, title, title].join('/')}`, 'key,escape');
      assert.equal((await inspect()).active_conversation, first);
      assert.equal(writes.length, 4);
      assert.equal(new Set(writes.map(write => write.key)).size, 3);
      const before_search = await inspect();
      const release_search = proxy.hold_next_receipt();
      let during_search;
      try {
        dispatch('stroke,cmd-n');
        during_search = (await wait_for(() => writes[4], 'receipt held during search')).id;
        await expect_nav('key,cmd-k', 'nav,focus,search', `commit,${old_title}`, `nav,rows,${old_title}`);
      } finally {
        release_search();
      }
      await wait_for(async () => (await inspect()).watch_unread.length > before_search.watch_unread.length, 'Session discovered during search');
      await expect_nav('nav,focus,search', `nav,rows,${old_title}`, 'commit,无匹配', 'nav,rows,',
        'key,escape', 'nav,focus,composer', 'nav,draft,第一条新草稿');
      assert.equal((await inspect()).active_conversation, first);
      await check_core_state(core_port, before, [old, first, retry.id, late, during_search]);
      // Address the original session by ID even when several new titles are identical.
      await expect_nav('key,cmd-k', `commit,${old_title}`, 'key,enter', `nav,active,${old_title}`);
      const previous = await inspect();
      await expect_nav(`pointer-at,right,session-open-${previous.index}`, 'stroke,up', 'stroke,right',
        'stroke,down', 'stroke,enter', 'nav,focus,rename', 'commit,研究', 'key,enter', `nav,group,${old_title},研究`);
      dispatch('pointer-at,move,session-section-group:研究-', 'wait,250', 'button,new-session-group:研究');
      const grouped = (await wait_for(() => writes[5], 'group header creation receipt')).id;
      await wait_for_active(grouped);
      await expect_nav('nav,focus,composer', 'nav,draft,');
      const { readFile } = await import('node:fs/promises');
      const saved = JSON.parse(await readFile(join(root, 'online', 'session-navigation.json'), 'utf8'));
      assert.equal(saved.sessions[`session:${grouped}`].group, '研究');
      assert.equal(saved.sessions[`session:${old}`].group, '研究');
      assert.equal(writes.length, 6);
      await check_core_state(core_port, before, [old, first, retry.id, late, during_search, grouped]);
      console.log('Group header created one session in 研究, verified by persisted IDs');
    });
    assert.deepEqual(proxy.errors, []);
    await replay('offline', undefined, async ({ expect_nav, inspect }) => {
      const before_click = await inspect();
      await expect_nav('key,cmd-l', 'commit,离线草稿', 'button,new-session', 'stroke,cmd-n', 'nav,draft,离线草稿');
      assert.equal((await inspect()).index, before_click.index);
    });
    console.log('Desktop: button, Cmd-N, Back/Forward, draft isolation, repeated click, 503 retry, late response and offline passed');
  } finally {
    await close(proxy.server);
  }
}

const original_umask = process.umask();
let core;
try {
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  const config = parse_role_config('core', {
    HRAFN_DB_PATH: join(root, 'core.sqlite'), HRAFN_CONFIG_DIR: join(root, 'config'),
    API_PORT: String(port), API_AUTH_TOKEN: token, CONFIG_AUTH_TOKEN: randomUUID(),
  });
  assert.equal(config.kind, 'ok');
  let core_error;
  core = start_core(config.value, { accounts: [] });
  void core.catch(error => { core_error = error; });
  await wait_for(async () => {
    if (core_error) throw core_error;
    const ready = await request_core(port, '/v1/health').catch(() => null);
    return ready?.ok;
  }, 'isolated Core health');
  const { before, old } = await check_core(port);
  if (!core_only) await replay_creation(port, before, old);
} finally {
  try {
    if (core) {
      process.emit('disconnect');
      await core;
    }
  } finally {
    process.umask(original_umask);
    await rm(root, { recursive: true, force: true });
  }
}
