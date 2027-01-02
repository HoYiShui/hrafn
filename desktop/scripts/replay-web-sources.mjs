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
const data = JSON.parse(await readFile(historyPath, 'utf8'));
const bea = process.argv.includes('--bea');
const { full, partial, revoked } = bea ? { full: data } : data;
const output = resolve(outputPath);
const state = await mkdtemp(resolve('target/web-sources-state-'));
const token = randomUUID();
const { session_ref, name, messages: [message] } = full;
const { event_ref, evidence } = message;
const [search, fetch] = evidence.web_sources;
const last = evidence.web_sources.at(-1);
const session = { session_ref, name, activity: { latest_activity_ms: Date.now(), running: false, awaiting_confirmation: false } };
const legacy = structuredClone(full);
delete legacy.messages[0].evidence.web_sources;
const long = structuredClone(full);
long.messages[0].result.text = '## 分页核对\n\n' + '逐段核对公告内容及发布时间。\n\n'.repeat(60) + message.result.text;
const earlier = { ...structuredClone(message), seq: message.seq - 1, event_ref: randomUUID(), request_id: randomUUID(), evidence: undefined };
long.messages.unshift(earlier);
let history = bea ? full : long;
let reads = 0;
let originalReads = 0;
let earlierReads = 0;
let unavailableStudies = 0;
const server = createServer((req, res) => {
  assert.equal(req.method, 'GET');
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
  function send(value, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ schema_version: 1, ...value }));
  }
  if (pathname === '/v1/sessions') return send({ sessions: [session], market_studies: true });
  if (pathname === `/v1/sessions/${session_ref}/studies`) {
    unavailableStudies++;
    return send({ error: { code: 'UNAVAILABLE' } }, 503);
  }
  if (pathname === `/v1/sessions/${session_ref}/messages`) {
    reads++;
    if (searchParams.get('before') === String(earlier.seq + 1)) {
      earlierReads++;
      return send({ ...history, messages: history.messages.filter(m => m.seq <= earlier.seq) });
    }
    if (searchParams.get('before') === String(message.seq + 1)) originalReads++;
    return send(history);
  }
  const current = history.messages.find(item => pathname === `/v1/results/${item.request_id}`);
  if (current) {
    if (history === legacy && searchParams.has('progress')) return send({ error: { code: 'INVALID_SCOPE' } }, 400);
    return send({ kind: 'result', event_ref: current.event_ref, ...current.result,
      ...(searchParams.has('progress') && { progress: { stage: 'completed', tools: [] } }) });
  }
  if (pathname.endsWith('/chart-fills')) return send({ fills: [], truncated: false });
  return send({ error: { code: 'INVALID_SCOPE' } }, 404);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const child = spawn('target/debug/examples/window', ['--watch', '--gpu', output, '--stdin'], {
  stdio: ['pipe', 'pipe', 'inherit'], timeout: 120000,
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
    const { active_scope, ready, index } = await run();
    if (ready && active_scope === `session:${session_ref}` && reads > previous) {
      await delay(550);
      return index;
    }
    await delay(100);
  }
  assert.fail(`Session history was not loaded. Reads: ${reads}`);
}
const source = `reply-sources-${event_ref}`;
const tab = call => `button,source-tab-${call.tool_call_ref}`;
const link = call => `button,source-copy-${call.tool_call_ref}-0`;
const documentId = call => `research-web-${event_ref}-${call.tool_call_ref}`;
async function verifyResearchDocument(page, continuation, prefix = 'research') {
  const before = originalReads;
  await run('button,dock-research', 'wait,380', `shot,${prefix}-documents`,
    `no-button,${documentId(continuation)}`, `button,${documentId(page)}`);
  for (let i = 0; i < 50 && originalReads === before; ++i) await delay(100);
  assert.equal(originalReads, before + 1, 'research must read the original message before revealing the source');
  const reply = await run('wait,550', `shot,${prefix}-original`, link(page));
  assert.equal(reply.copied, page.receipt.item.url);
  await run(`button,${source}`, 'button,dock-chart');
}
async function verifyBEA() {
  const pages = evidence.web_sources.filter(call => call.receipt.coverage);
  const [pce, gdp, continuation] = pages;
  assert.equal(pages.length, 3);
  assert(pages.every(({receipt}) => receipt.source === 'bea'));
  assert.notEqual(pce.receipt.item.url, gdp.receipt.item.url);
  assert.equal(gdp.receipt.item.url, continuation.receipt.item.url);
  assert.equal(gdp.receipt.coverage.end, continuation.receipt.coverage.start);
  assert.equal(continuation.receipt.coverage.end, continuation.receipt.coverage.total);
  await run('resize,1340,940', 'shot,00-session', `button,${source}`);
  for (const [i, page] of pages.entries()) {
    await run(tab(page), `shot,0${i + 1}-bea`);
    assert.equal((await run(link(page))).copied, page.receipt.item.url);
  }
  await run(`button,${source}`, `no-button,source-copy-${continuation.tool_call_ref}-0`, 'shot,04-closed');
  await verifyResearchDocument(gdp, continuation);
  console.log('Metal BEA sources verified: PCE, GDP, continuation, exact links, collapse, research original');
}
async function verifyFivePages(index) {
  await run('resize,1340,940', `no-button,activity-${event_ref}`, `assert,scroll,${index},save`,
    'shot,long-end', `button,${source}`, 'shot,long-open');
  const pages = evidence.web_sources.filter(call => call.receipt.coverage);
  assert.equal(pages.length, 5);
  for (const page of pages) {
    await run(tab(page), tab(page));
    assert.equal((await run(link(page))).copied, page.receipt.item.url);
  }
  await run(`button,${source}`, `no-button,source-copy-${last.tool_call_ref}-0`, `assert,scroll,${index},same`, 'shot,long-closed');
  await run('scroll,410,350,6000', `no-button,${source}`, `button,activity-${event_ref}`,
    `button,tool-source-${search.tool_call_ref}`, 'shot,long-tool');
  assert.equal((await run(link(search))).copied, search.receipt.items[0].url);
  await run(`button,${source}`, 'button,follow-reply');
  const beforeShort = reads;
  history = full;
  await wait_for_history(beforeShort);
  await run(`no-button,reply-sources-${earlier.event_ref}`, 'shot,01-completed', `button,${source}`, 'shot,02-full');
  assert.equal((await run(link(fetch))).copied, fetch.receipt.item.url);
  await run(tab(last), 'shot,03-last-page');
  assert.equal((await run(link(last))).copied, last.receipt.item.url);
  await run(`button,${source}`, `button,activity-${event_ref}`, `button,tool-source-${search.tool_call_ref}`, 'shot,04-search-card');
  assert.equal((await run(link(search))).copied, search.receipt.items[0].url);
  await run(`button,${source}`, `button,activity-${event_ref}`);

  await verifyResearchDocument(fetch, last);
  let previous = reads;
  history = partial;
  await wait_for_history(previous);
  await run(`button,${source}`, `no-button,source-tab-${evidence.web_sources[2].tool_call_ref}`, 'shot,05-incomplete');
  await run('button,dock-research', 'wait,300', 'shot,research-before-revocation');
  previous = reads;
  history = revoked;
  await wait_for_history(previous);
  await run(`no-button,${source}`, `no-button,tool-source-${fetch.tool_call_ref}`,
    `no-button,source-tab-${fetch.tool_call_ref}`, `no-button,source-copy-${fetch.tool_call_ref}-0`,
    `no-button,${documentId(fetch)}`, 'shot,06-revoked','button,dock-chart');
  previous = reads;
  history = legacy;
  await wait_for_history(previous);
  await run(`no-button,${source}`, `button,dialogue-evidence-${event_ref}`, 'shot,07-legacy',
    'button,dock-research', 'wait,350', `no-button,${documentId(fetch)}`, 'shot,research-legacy');
  assert(unavailableStudies > 0, 'the research list was tested during a study service outage');
  const copy = structuredClone(fetch);
  copy.tool_call_ref = randomUUID();
  const prior = { ...earlier, evidence: { reply_ref: randomUUID(), web_sources: [copy] } };
  previous = reads;
  history = { ...full, messages: [prior, message] };
  await wait_for_history(previous);
  const before = earlierReads;
  await run('shot,research-two-replies', `button,research-web-${prior.event_ref}-${copy.tool_call_ref}`);
  for (let i = 0; i < 50 && earlierReads === before; ++i) await delay(100);
  assert.equal(earlierReads, before + 1);
  const older = await run('wait,650', 'shot,research-earlier', link(copy));
  assert.equal(older.copied, fetch.receipt.item.url);
  await run(`button,reply-sources-${prior.event_ref}`, 'button,dock-chart');
  await verifyResearchDocument(fetch, last, 'research-later');
  console.log('Metal Sources replay passed: long answer, five pages, collapse anchor, short answer, exact copy, tool card, incomplete, revoked, legacy, study outage, identical URL in separate replies');
}
try {
  const index = await wait_for_history();
  if (bea) await verifyBEA();
  else await verifyFivePages(index);
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
} finally {
  child.kill();
  server.close();
  server.closeAllConnections();
  await rm(state, { recursive: true, force: true });
}
