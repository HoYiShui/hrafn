// Run in desktop/ after building window with replay-gpu,progress-replay.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const root = await mkdtemp(resolve('target/personal-'));
const session = randomUUID();
const token = randomUUID();
const trade = randomUUID();
const secondTrade = randomUUID();
const epoch = randomUUID();
const today = process.env.HRAFN_REPLAY_TODAY === '1'
  ? (await import('./replay-today.mjs')).createToday(trade) : null;
let advertised = true;
const firstNavigation = Promise.withResolvers();
const firstHistory = Promise.withResolvers();
let offline = false;
let receipts = 0;
let results = 0;
let olderReads = 0;
let watchReads = 0;
let overviewReads = 0;
let showTrade = true;
let overview = 404;
let holdOverview = false;
let releaseOverview;
function risk(age = 0, kind = 'known', value = [{ market: 'SOL', side: 'short' }, { market: 'ETH', side: 'long' }]) {
  const observed_at_ms = Date.now();
  return { session_ref: trade, status: 'current', exchange: 'hyperliquid', network: 'replay',
    observed_at_ms, source_time_us: `${observed_at_ms - age}000`, positions: { kind, value } };
}
const alert = { input_ref: randomUUID(), message_ref: randomUUID(), seq: 8, received_at_ms: Date.now(),
  queued_at_ms: Date.now(), semantic_status: 'processed', delivery: 'sent',
  text: 'BTC 买一价穿过观察线，请回看原图。', event: { kind: 'market_observation', slot_ms: Date.now() } };
let expectedText;
const sent = [];
function message(seq, telegram) {
  const event_ref = randomUUID();
  return { session_ref: session, seq, event_ref, text: '最近有哪些待办？',
    origin: telegram ? 'telegram' : undefined, request_id: telegram ? `tg-${event_ref}` : randomUUID(),
    result: { state: 'reply', text: '复查昨日的观察。', ...(telegram && { delivery: { status: 'sent' } }) } };
}
const telegram = message(1, true);
const http = message(2, false);
const personal = { session_ref: session, name: '个人助手',
  activity: { latest_activity_ms: Date.now(), running: false, awaiting_confirmation: false } };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (data, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ schema_version: 1, ...data }));
  };
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  assert(!req.url.includes(session), `General UUID used in a trading route ${req.url.replace(session, '<general>')}`);
  if (req.url === '/v1/personal/today') return today ? today.request(req, send) : send({}, 404);
  if (req.method === 'POST') {
    assert.equal(req.url, '/v1/messages?scope=general');
    let body = '';
    for await (const bytes of req) body += bytes;
    const reply_to = { event_ref: telegram.event_ref, part: 'reply' };
    assert.deepEqual(JSON.parse(body), { text: expectedText, reply_to });
    const request_id = req.headers['idempotency-key'];
    assert.match(request_id, /^[a-f0-9-]{36}$/);
    sent.push({ ...message(3, false), request_id, text: expectedText, reply_to,
      result: { state: 'reply', text: '昨日有一条观察等待复查。可以回到交易会话核对触发条件。' } });
    return res.destroy(); // Accepted, but the client must reconcile by receipt.
  }
  assert.equal(req.method, 'GET');
  if (req.url === '/v1/personal/overview') {
    overviewReads++;
    const result = overview;
    if (holdOverview) {
      holdOverview = false;
      await new Promise(resolve => { releaseOverview = resolve; });
    }
    return typeof result === 'number' ? send({}, result) : send(Array.isArray(result) ? { account_risk: result } : result);
  }
  if (req.url === '/v1/sessions?navigation=1') await firstNavigation.promise;
  if (req.url === '/v1/sessions?navigation=1') return send({
    sessions: !showTrade ? [] : [{ session_ref: trade, name: 'BTC 盘中观察',
      activity: { latest_activity_ms: Date.now(), running: false, awaiting_confirmation: true } },
      ...(!today ? [{ session_ref: secondTrade, name: '第二个账户',
        activity: { latest_activity_ms: Date.now() - 60000, running: false, awaiting_confirmation: false } }] : [])],
    personal: advertised ? personal : undefined,
  });
  if (url.pathname === '/v1/personal/messages') {
    const older = url.searchParams.has('before');
    assert.equal(url.search, older ? '?limit=50&before=2' : '?limit=50');
    if (older) olderReads++;
    if (offline) return send({}, 503);
    return send({ ...personal, binding_epoch: epoch, next_before: older ? null : 2,
      messages: older ? [telegram] : [http, ...(results ? sent : [])] });
  }
  if (url.pathname.startsWith('/v1/receipts/')) {
    const row = sent[0];
    assert.equal(req.url, `/v1/receipts/${row.request_id}?scope=general`);
    receipts++;
    return send({ kind: 'accepted', scope_ref: 'general', seq: row.seq, event_ref: row.event_ref });
  }
  if (url.pathname.startsWith('/v1/results/')) {
    if (url.search === '?scope=general&progress=1') return send({ error: { code: 'INVALID_SCOPE' } }, 400);
    const row = [http, ...sent].find(m => req.url === '/v1/results/' + m.request_id + '?scope=general');
    assert(row, req.url);
    if (row !== http) results++;
    return send({ kind: 'result', event_ref: row.event_ref, ...row.result });
  }
  if (url.pathname === `/v1/sessions/${secondTrade}/messages`) {
    return send({ session_ref: secondTrade, name: '第二个账户', messages: [], next_before: null });
  }
  if (url.pathname === `/v1/sessions/${secondTrade}`) {
    return send({ kind: 'session_history_page', session_ref: secondTrade, next_cursor: null, watches: [],
      follow_up: [], episodes: [] });
  }
  if (url.pathname === `/v1/sessions/${secondTrade}/chart-fills`) return send({}, 404);
  if (url.pathname === '/v1/sessions/' + trade + '/messages') {
    await firstHistory.promise;
    return send({ session_ref: trade, name: 'BTC 盘中观察', messages: [], next_before: null });
  }
  if (url.pathname === '/v1/sessions/' + trade) {
    watchReads++;
    return send({ kind: 'session_history_page', session_ref: trade, next_cursor: null, watches: [],
      follow_up: [alert], episodes: [] });
  }
  if (url.pathname === `/v1/sessions/${trade}/chart-fills`) return send({}, 404);
  if (url.pathname === '/v1/market/candles') {
    const interval = url.searchParams.get('interval');
    const duration = { '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 }[interval];
    const limit = Number(url.searchParams.get('limit'));
    const as_of_ms = Number(url.searchParams.get('as_of_ms') ?? Date.now());
    const end = as_of_ms - as_of_ms % duration;
    const candles = Array.from({ length: limit }, (_, i) => ({ open_time_ms: end - (limit-i)*duration,
      close_time_ms: end - (limit-i-1)*duration, open: '49321', high: '49441', low: '49233', close: '49340', volume: '32' }));
    return send({ kind: 'candles', venue: 'hyperliquid', network: 'MAINNET', instrument: url.searchParams.get('instrument'),
      instrument_type: 'perpetual', basis: 'perpetual_trade_ohlcv', interval, as_of_ms, observed_at_ms: Date.now(),
      requested_count: limit, status: 'current', source_time_ms: end, forming_excluded: end !== as_of_ms, missing_count: 0, candles });
  }
  assert(url.pathname.startsWith('/v1/market/'), req.url);
  send({}, 404);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const output = process.argv[2] ?? resolve(root, 'frames');
let child, exit, lines;
function launch(folder = output, configured) {
  child = spawn('target/debug/examples/window', ['--watch', '--gpu', folder, '--stdin'], {
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 100_000,
    env: { ...process.env, API_AUTH_TOKEN: token, API_PORT: String(server.address().port),
      HRAFN_DESKTOP_SESSIONS: configured, HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: root },
  });
  exit = once(child, 'exit');
  lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
}
async function restart(name, configured) {
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  launch(resolve(output, name), configured);
}
launch();
async function inspect(...commands) {
  child.stdin.write([...commands, 'inspect-chart', ''].join('\n'));
  for (;;) {
    const { done, value } = await lines.next();
    assert(!done, 'window closed');
    if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
  }
}
async function until(predicate, label) {
  const deadline = Date.now() + 15_000;
  let state;
  do {
    state = await inspect();
    if (predicate(state)) return state;
    await delay(180);
  } while (Date.now() < deadline);
  assert.fail(`${label} ${JSON.stringify(state)}`);
}
try {
  const trading = 'session:' + trade;
  const connecting = await inspect('shot,connecting', 'no-button,toggle-watch', 'no-button,focus-chart');
  assert.equal(connecting.initial_discovery, true);
  firstNavigation.resolve();
  await until(s => s.active_scope === trading && !s.ready, 'waiting for history');
  await inspect('shot,waiting-history', 'no-button,retry-market');
  firstHistory.resolve();
  await until(s => !s.initial_discovery && s.active_scope === trading && s.ready && s.personal != null, 'navigation');
  await inspect('button,personal-session');
  await until(s => s.active_scope === 'general' && s.ready && s.has_older && s.watch_unread.includes(1), 'General');
  if (today) {
    await today.run(inspect, until, trading);
    assert.equal(sent.length, 0);
  } else {
    await replayPersonal(trading);
  }
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  console.log(JSON.stringify({ olderReads, receipts, results, desktopPosts: sent.length }));
} finally {
  child.kill();
  server.close();
  server.closeAllConnections();
  await rm(root, { recursive: true, force: true });
}

async function replayPersonal(trading) {
  await inspect('shot,personal-overview', 'resize,740,635', 'wait,250', 'shot,personal-narrow');
  const before = watchReads;
  await inspect('button,personal-follow');
  const original = await until(s => s.active_scope === trading && s.watch_open && watchReads > before && s.watch_unread.includes(1), 'return to original alert');
  await inspect('shot,personal-follow-narrow', 'resize,1350,860', 'wait,300', 'shot,personal-follow',
    'button,toggle-watch', 'button,focus-chart', 'wait,400', 'shot,personal-maximized', `assert,layout,${original.index},focused`,
    'key,cmd-k', 'nav,focus,search', 'commit,个人助手', 'key,enter');
  await until(s => s.active_scope === 'general' && s.ready && !s.history_error, 'back to personal');
  await inspect('button,personal-confirm');
  await until(s => s.active_scope === trading && !s.watch_open && s.watch_unread.includes(1), 'confirmation stays in original session');
  await inspect('no-button,restore-layout', 'shot,personal-restored');
  assert.equal(sent.length, 0);
  await inspect('button,personal-session');
  const state = await until(s => s.active_scope === 'general' && s.ready && s.has_older, 'reopen General');
  assert.equal(state.chart, null);
  assert.equal(state.messages, 1);
  await inspect('no-button,dock-chart', 'no-button,hide-chat', 'button,older-messages');
  const id = telegram.event_ref;
  await until(s => s.messages === 2 && s.telegram[0] === id, 'General pagination');
  const quoted = await inspect('shot,personal-history', 'button,question-' + id,
    'button,question-actions-copy-' + id, 'button,reply-' + id,
    'no-button,reply-actions-regenerate-' + id, 'button,reply-actions-quote-' + id);
  assert.equal(quoted.draft, '');
  assert.deepEqual(quoted.reference.draft_reply_to, { event_ref: id, part: 'reply' });
  assert.equal(sent.length, 0);
  expectedText = (await inspect('key,cmd-l', 'commit,请继续总结。')).draft.trim();
  assert.match(expectedText, /请继续总结/);
  await inspect('key,enter');
  await until(s => receipts && results && s.messages === 3 && !s.draft && !s.pending_results, 'receipt and result');
  await inspect('shot,personal-reply', 'key,cmd-k', 'commit,BTC 盘中观察', 'key,enter');
  await until(s => s.active_scope === trading && !s.messages && !s.draft, 'back to trading');
  await inspect('button,personal-session');
  await until(s => s.active_scope === 'general' && s.messages === 3 && s.telegram[0] === id, 'reopen');
  offline = true;
  await until(s => s.history_error && !s.telegram.length && s.messages === 2, 'disconnect');
  offline = false;
  await inspect('shot,personal-disconnected', 'no-button,personal-confirm', 'no-button,personal-follow', 'button,retry-history');
  await until(s => !s.history_error && s.messages === 3 && s.telegram[0] === id, 'retry');
  await restart('configured', trade);
  await until(s => s.active_scope === trading && s.ready && s.personal != null, 'explicit list wins');
  await restart('restored');
  await until(s => s.active_scope === 'general' && s.ready && s.messages === 2 && !s.pending_results, 'restored personal');
  await inspect('shot,restored-personal');
  assert.equal(overviewReads, 0, 'overview is opt-in');
  const source = `button,overview-source-${trade}`;
  const shows = pattern => until(s => pattern.test(s.overview?.join(' ')), String(pattern));
  async function refresh(data, pattern, command = 'button,overview-refresh') {
    overview = data;
    const before = overviewReads;
    await inspect(command);
    return until(s => overviewReads > before && pattern.test(s.overview?.join(' ')), String(pattern));
  }
  await refresh(404, /Core 不支持/, 'button,personal-overview');
  await inspect('shot,overview-legacy', 'button,overview-close');
  assert.equal((await inspect()).overview, null);
  const expired = await refresh([risk(32000)], /已过期/, 'button,personal-overview');
  assert.doesNotMatch(expired.overview[0], /SOL|ETH|空仓/);
  await refresh([], /暂无已授权/);
  await inspect('shot,overview-empty');
  await refresh([{ session_ref: trade, status: 'unknown' }], /^持仓未确认$/);
  await refresh([risk(0, 'known', [])], /空仓/);
  await inspect('shot,overview-flat');
  const portfolioSnapshot = age => {
    const row = risk(age);
    return { account_risk: [row, { session_ref: secondTrade, status: 'unknown' }], portfolio: {
      accounts: 2, current: 1, stale: 0, unknown: 1, duplicates: 0,
      oldest_source_us: row.source_time_us, latest_observed_ms: row.observed_at_ms,
      gaps: { positions: 0, margin: 0, pnl: 1, liquidation: 1 },
      groups: [{ exchange: 'hyperliquid', network: 'replay', asset: 'USDC',
        net: [{ market: 'SOL', quantity: '-3.15' }, { market: 'ETH', quantity: '0.2' }],
        margin_used: '52.01', unrealized_pnl: '-1.22',
        distances: [{ session_ref: trade, market: 'SOL', percent: '12.5' }] }],
    } };
  };
  const unlisted = portfolioSnapshot(0);
  unlisted.account_risk[1].session_ref = randomUUID();
  const filtered = await refresh(unlisted, /SOL 空/);
  assert.doesNotMatch(filtered.overview.join(' '), /52\.01|-1\.22|净敞口/);
  await inspect('shot,overview-unlisted');
  const portfolio = await refresh(portfolioSnapshot(0), /净敞口/);
  assert.match(portfolio.overview[0], /SOL 空 · 距强平 12\.5%/);
  assert.match(portfolio.overview.at(-1), /USDC.*52\.01.*-1\.22.*SOL -3\.15.*盈亏 1 笔/s);
  await inspect('shot,overview-portfolio', 'resize,740,635', 'wait,250', 'shot,overview-portfolio-narrow', 'resize,1350,860');
  await refresh(403, /无权读取/);
  assert.doesNotMatch((await inspect()).overview.join(' '), /52\.01|12\.5%|净敞口/);
  await refresh(portfolioSnapshot(28000), /净敞口/);
  assert.doesNotMatch((await shows(/已过期/)).overview.join(' '), /52\.01|12\.5%|净敞口/);
  const stale = risk(35000);
  delete stale.positions;
  stale.status = 'stale';
  await refresh([stale], /已过期/);
  const mixed = await refresh([risk(0, 'partial'), { ...stale, session_ref: randomUUID() }],
    /部分可见.*SOL 空.*ETH 多.*\nhyperliquid · replay .* UTC/);
  assert.equal(mixed.overview.length, 2);
  assert.match(mixed.overview[1], /已过期/);
  assert.doesNotMatch(mixed.overview[1], /SOL|ETH/);
  await inspect('shot,overview-partial', 'resize,740,635', 'wait,250', 'shot,overview-narrow');
  await refresh([risk(32000)], /已过期/);
  await refresh([risk(28000)], /SOL 空/);
  const aged = await shows(/已过期/);
  assert.doesNotMatch(aged.overview[0], /SOL|ETH|空仓/);
  await inspect('shot,overview-expired', 'resize,1350,860');
  await refresh([risk()], /SOL 空/);
  overview = [];
  await shows(/暂无已授权/); // Automatic reread after account access disappears.
  await refresh([risk()], /SOL 空/);
  const failedJump = await refresh(503, /5 秒后重试/, source);
  assert.doesNotMatch(failedJump.overview[0], /SOL|ETH/);
  overview = [risk()];
  assert.equal((await shows(/SOL 空/)).active_scope, 'general');
  await inspect('shot,overview-recovered');
  await refresh([], /已失效/, source);
  assert.equal((await inspect()).active_scope, 'general');
  async function hold() {
    releaseOverview = undefined;
    holdOverview = true;
    await refresh([risk()], /正在读取/);
    assert(releaseOverview);
  }
  await hold();
  await refresh(403, /无权读取/);
  releaseOverview();
  const deniedReads = overviewReads;
  assert.match((await inspect('wait,5500')).overview[0], /无权读取/);
  assert.equal(overviewReads, deniedReads, 'permission denial stops automatic reads');
  await refresh([risk()], /SOL 空/);
  await inspect('shot,overview-current', source);
  await until(s => s.active_scope === trading && s.overview === null, 'authorized source');
  await inspect('button,personal-session');
  await until(s => s.active_scope === 'general' && s.overview === null && s.ready, 'closed on return');
  await refresh([risk()], /SOL 空/, 'button,personal-overview');
  await hold();
  await inspect('button,personal-confirm');
  await until(s => s.active_scope === trading, 'leave with pending read');
  await inspect('button,personal-session');
  await until(s => s.active_scope === 'general' && s.ready, 'return while pending');
  releaseOverview();
  assert.equal((await inspect('wait,400')).overview, null);
  await refresh([risk()], /SOL 空/, 'button,personal-overview');
  await hold();
  showTrade = false;
  await until(s => s.active_scope === 'general' && s.overview === null, 'source removed while reading');
  releaseOverview();
  assert.equal((await inspect('wait,400')).overview, null);
  showTrade = true;
  await refresh([], /暂无已授权/, 'button,personal-overview');
  await hold();
  advertised = false;
  await until(s => s.personal == null && s.active_scope === trading && !s.messages, 'legacy navigation');
  releaseOverview();
  assert.equal((await inspect('wait,400', 'no-button,personal-session')).overview, null);
  assert(overviewReads > 0);
  assert.equal(sent.length, 1);
}
