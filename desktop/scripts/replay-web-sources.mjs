// Capture the history fixture with the slow five-page test and HRAFN_TEST_WEB_SOURCES_HISTORY.
// From desktop: mise exec -- node scripts/replay-web-sources.mjs target/web-sources-history.json target/web-sources-frames
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const [historyPath, outputPath] = process.argv.slice(2);
assert(historyPath && outputPath, 'Expected a history fixture and a frame output directory');
const { full, partial, revoked } = JSON.parse(await readFile(historyPath, 'utf8'));
const output = resolve(outputPath);
const state = await mkdtemp(resolve('target/web-sources-state-'));
const token = randomUUID();
const { session_ref, name, messages: [message] } = full;
const { event_ref, request_id, evidence } = message;
const [search, fetch] = evidence.web_sources;
const last = evidence.web_sources.at(-1);
const session = { session_ref, name, activity: { latest_activity_ms: Date.now(), running: false, awaiting_confirmation: false } };
const legacy = structuredClone(full);
delete legacy.messages[0].evidence.web_sources;
let history = full;
let reads = 0;
const server = createServer((req, res) => {
  assert.equal(req.method, 'GET');
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
  function send(value, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ schema_version: 1, ...value }));
  }
  if (pathname === '/v1/sessions') return send({ sessions: [session] });
  if (pathname === `/v1/sessions/${session_ref}/messages`) {
    reads++;
    return send(history);
  }
  if (pathname === `/v1/results/${request_id}`) {
    if (history === legacy && searchParams.has('progress')) return send({ error: { code: 'INVALID_SCOPE' } }, 400);
    return send({ kind: 'result', event_ref, ...history.messages[0].result,
      ...(searchParams.has('progress') && { progress: { stage: 'completed', tools: [] } }) });
  }
  if (pathname.endsWith('/chart-fills')) return send({ fills: [], truncated: false });
  return send({ error: { code: 'INVALID_SCOPE' } }, 404);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const child = spawn('target/debug/examples/window', ['--watch', '--gpu', output, '--stdin'], {
  stdio: ['pipe', 'pipe', 'inherit'], timeout: 50000,
  env: { ...process.env, API_PORT: String(server.address().port), API_AUTH_TOKEN: token,
    HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_SESSIONS: undefined, HRAFN_DESKTOP_STATE_DIR: state },
});
const exit = once(child, 'exit');
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function run(...commands) {
  child.stdin.write([...commands, 'inspect-chart', ''].join('\n'));
  for (;;) {
    const { value, done } = await lines.next();
    assert(!done, `window closed during ${commands.join(' ')}`);
    if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
  }
}
async function wait_for_history(previous = 0) {
  for (let i = 0; i < 60; i++) {
    const { active_scope, ready } = await run();
    if (ready && active_scope === `session:${session_ref}` && reads > previous) {
      await delay(550);
      return;
    }
    await delay(100);
  }
  assert.fail(`Session history was not loaded. Reads: ${reads}`);
}
const source = `reply-sources-${event_ref}`;
const tab = call => `button,source-tab-${call.tool_call_ref}`;
const link = call => `button,source-copy-${call.tool_call_ref}-0`;
try {
  await wait_for_history();
  await run('resize,1340,940', 'shot,01-completed', `button,${source}`, 'shot,02-full');
  assert.equal((await run(link(fetch))).copied, fetch.receipt.item.url);
  await run(tab(last), 'shot,03-last-page');
  assert.equal((await run(link(last))).copied, last.receipt.item.url);
  await run(`button,${source}`, `button,activity-${event_ref}`, `button,tool-source-${search.tool_call_ref}`, 'shot,04-search-card');
  assert.equal((await run(link(search))).copied, search.receipt.items[0].url);
  await run(`button,${source}`, `button,activity-${event_ref}`);

  let previous = reads;
  history = partial;
  await wait_for_history(previous);
  await run(`button,${source}`, `no-button,source-tab-${evidence.web_sources[2].tool_call_ref}`, 'shot,05-incomplete');
  previous = reads;
  history = revoked;
  await wait_for_history(previous);
  await run(`no-button,${source}`, `no-button,source-copy-${fetch.tool_call_ref}-0`, 'shot,06-revoked');
  previous = reads;
  history = legacy;
  await wait_for_history(previous);
  await run(`no-button,${source}`, `button,dialogue-evidence-${event_ref}`, 'shot,07-legacy');
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  console.log('Metal Sources replay passed: answer, exact copy, continuation, tool card, incomplete, revoked, legacy');
} finally {
  child.kill();
  server.close();
  server.closeAllConnections();
  await rm(state, { recursive: true, force: true });
}
