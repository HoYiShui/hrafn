// Run from desktop/ with the native replay-gpu window example already built.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const hour = 3_600_000;
const cutoff = Math.floor(Date.now() / (4 * hour)) * (4 * hour);
const intervals = { '15m': hour / 4, '1h': hour, '4h': 4 * hour };
const prices = { '15m': '45000', '1h': '51000', '4h': '54000' };
const draft = '下一条草稿';

function build_candles_for_tests(interval, end, count) {
  const duration = intervals[interval];
  const price = prices[interval];
  assert(duration && count > 0 && count <= 100);
  return {
    kind: 'candles', venue: 'hyperliquid', network: 'MAINNET', instrument: 'BTC', instrument_type: 'perpetual',
    basis: 'perpetual_trade_ohlcv', interval, as_of_ms: end, observed_at_ms: cutoff, requested_count: count,
    status: 'current', source_time_ms: end, forming_excluded: false, missing_count: 0,
    candles: Array.from({ length: count }, (_, i) => ({
      open_time_ms: end - (count - i) * duration, close_time_ms: end - (count - i - 1) * duration,
      open: price, close: price, high: price, low: price, volume: '1',
    })),
  };
}

async function replay_workspace_follow_for_tests(manual_switch, record) {
  const [watch_ref, view_ref, episode_ref, system_ref, item_ref] = Array.from({ length: 5 }, randomUUID);
  const actions = {
    Watch: { kind: 'open_watch', watch_ref, expected_revision: 2 },
    Plans: { kind: 'open_plan', view_ref },
    Review: { kind: 'open_decision_review', episode_ref, as_of_ms: cutoff },
  };
  let release_record;
  let record_sent = false;
  const question = record ? `打开指定记录 ${record}` : '切换图表周期';
  const root = await mkdtemp(join(tmpdir(), 'hrafn-workspace-follow-'));
  const [session, event, token, epoch] = Array.from({ length: 4 }, randomUUID);
  const reply = { state: 'reply', text: '已完成。' };
  let message;
  let release_receipt;
  let release_candles;
  let progress_reads = 0;
  let four_hour_reads = 0;
  let four_hour_history_sent = false;
  const writes = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (body, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ schema_version: 1, ...body }));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send({}, 401);
    if (req.method === 'POST' && url.pathname === '/v1/messages') {
      writes.push(url.pathname);
      assert.equal(url.searchParams.get('scope'), `session:${session}`);
      let body = '';
      for await (const chunk of req) body += chunk;
      assert.equal(JSON.parse(body).text, question);
      message = { session_ref: session, event_ref: event, seq: 1, origin: 'http',
        request_id: req.headers['idempotency-key'], text: question, result: reply };
      release_receipt = () => send({ kind: 'accepted', scope_ref: session, event_ref: event, seq: 1, workspace_epoch: epoch }, 201);
      return;
    }
    if (req.method !== 'GET') {
      writes.push(url.pathname);
      return send({}, 405);
    }
    if (url.pathname === `/v1/sessions/${session}/messages`) {
      return send({ session_ref: session, name: '工作区跟随回放', messages: message ? [message] : [], next_before: null });
    }
    if (message && url.pathname === `/v1/results/${message.request_id}`) {
      const progress = url.searchParams.get('progress') === '1';
      if (progress) progress_reads++;
      return send({ kind: 'result', event_ref: event, ...reply, ...(progress && {
        progress: { stage: 'completed', tools: [], preview: null }, workspace_epoch: epoch,
        workspace_action: actions[record] ?? { kind: 'set_chart_interval', interval: '4h' },
      }) });
    }
    const base = `/v1/sessions/${session}`;
    function hold(body) {
      if (release_record) return send(body);
      release_record = () => {
        res.once('finish', () => { record_sent = true; });
        send(body);
      };
    }
    if (record && url.pathname === base) {
      const page = { kind: 'session_history_page', session_ref: session, system_ref, versions: [],
        watches: [randomUUID(), watch_ref].map(id => ({ watch_ref: id, revision: 2, kind: 'observation',
          status: 'completed', purpose: '历史盯盘' })), follow_up: [], next_cursor: null };
      return record === 'Watch' && message && progress_reads > 1 ? hold(page) : send(page);
    }
    if (record === 'Plans' && url.pathname === `${base}/plans`) {
      return send({ session_ref: session, system_ref, plans: [{ view_ref, kind: 'arrangement',
        created_at_ms: cutoff, status: 'completed' }] });
    }
    if (record === 'Plans' && url.pathname === `${base}/views/${view_ref}`) {
      const item = { kind: 'arrangement', item_ref };
      return hold({ view_ref, text: '指定计划', current: false, items: [{ ...item, status: 'completed', intent: {} }],
        approve: { kind: 'record_system_confirmation', args: { view_ref, decision: 'approve', items: [item] } } });
    }
    if (record === 'Review' && url.pathname === `${base}/review`) {
      assert.equal(url.searchParams.get('episode_ref'), episode_ref);
      assert.equal(url.searchParams.get('as_of_ms'), String(cutoff));
      return hold({ session_ref: session, as_of_ms: cutoff, timeline: [],
        episodes: [{ episode_ref, started_at_ms: cutoff - hour, known_at_ms: cutoff }] });
    }
    if (url.pathname === '/v1/market/candles') {
      const interval = url.searchParams.get('interval');
      const end = Number(url.searchParams.get('as_of_ms') ?? cutoff);
      const history = build_candles_for_tests(interval, end, Number(url.searchParams.get('limit')));
      if (interval === '4h' && end === cutoff - 300 * intervals[interval]) {
        res.once('finish', () => { four_hour_history_sent = true; });
      }
      if (interval === '4h' && !url.searchParams.has('as_of_ms')) {
        four_hour_reads++;
        if (four_hour_reads === 1) {
          release_candles = () => send(history);
          return;
        }
      }
      return send(history);
    }
    return send({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const binary = resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug/examples/window');
  const child = spawn(binary, ['--watch', '--gpu', join(root, 'frames'), '--stdin'], {
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 30_000,
    env: { ...process.env, API_AUTH_TOKEN: token, API_PORT: String(server.address().port),
      HRAFN_DESKTOP_SESSIONS: session, HRAFN_DESKTOP_BACKGROUND: '0', HRAFN_DESKTOP_STATE_DIR: root },
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function inspect(...commands) {
    child.stdin.write([...commands, 'inspect-chart', ''].join('\n'));
    for (;;) {
      const { done, value } = await lines.next();
      assert(!done, 'Window closed before reporting workspace state');
      if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
    }
  }
  async function wait_for(predicate, reason) {
    const limit = Date.now() + 5000;
    do {
      const state = await inspect('wait,75');
      if (predicate(state)) return state;
    } while (Date.now() < limit);
    assert.fail(reason);
  }

  try {
    await inspect('resize,1350,780');
    await wait_for(state => state.ready && state.chart?.interval_ms === hour, 'Initial chart must load');
    const start = await inspect('key,cmd-l', `commit,${question}`);
    assert.equal(start.workspace_follow, true, 'Following is enabled by default');
    const inactive = process.argv.includes('--inactive');
    assert.equal(start.window_active, !inactive, 'This scenario requires the requested native window activation state');
    assert.equal(start.workspace_eligible, !inactive, 'Only active windows are eligible to follow');
    await inspect('key,enter');
    await wait_for(state => release_receipt && progress_reads > 0 && state.messages === 1 && state.draft === '',
      'History and the first completed result must arrive before POST returns');
    assert.equal(four_hour_reads, 0, 'History and a result read alone cannot select a chart');
    const reads_before_receipt = progress_reads;
    release_receipt();
    if (record) {
      await inspect(`commit,${draft}`);
      if (!inactive) {
        await wait_for(() => release_record, `Expected a scoped ${record} detail read`);
        assert.equal((await inspect()).dock_tab, start.dock_tab);
        if (manual_switch) {
          await inspect('button,chart-interval-trigger', 'button,chart-interval-15m');
          await wait_for(state => state.chart?.interval_ms === hour / 4, 'Manual control before detail response');
        }
        release_record();
        await wait_for(() => record_sent, 'Delayed record response reached the client');
        if (!manual_switch) await wait_for(state => state.dock_tab === record, `Expected ${record}`);
      }
      const final = await inspect(inactive ? 'wait,2600' : 'wait,650');
      const applied = !inactive && !manual_switch;
      assert.equal(final.dock_tab, applied ? record : start.dock_tab);
      assert.deepEqual(final.expanded_watches, applied && record === 'Watch' ? [watch_ref] : []);
      assert.equal(final.plan_view, applied && record === 'Plans' ? view_ref : null);
      assert.equal(final.review_episode, applied && record === 'Review' ? episode_ref : null);
      assert.equal(final.draft, draft);
      assert.equal(final.pending_results, 0);
      assert.deepEqual(writes, ['/v1/messages']);
      child.stdin.end();
      assert.deepEqual(await exit, [0, null]);
      console.log('PASS', record, inactive ? 'inactive' : manual_switch ? 'manual takeover' : 'exact detail');
      return;
    }
    if (inactive) {
      const final = await inspect(`commit,${draft}`, 'wait,2600');
      assert.equal(final.window_active, false);
      assert.equal(final.draft, draft);
      assert.equal(final.pending_results, 0);
      assert.equal(final.messages, 1);
      assert.equal(final.chart.interval_ms, hour);
      assert.equal(four_hour_reads, 0);
      assert.deepEqual(writes, ['/v1/messages']);
      child.stdin.end();
      assert.deepEqual(await exit, [0, null]);
      console.log('PASS inactive window retains 1h and the draft after the completed action');
      return;
    }
    await wait_for(() => release_candles, 'The new receipt must elicit a progress read and a real 4h market read');
    assert(progress_reads > reads_before_receipt);
    const before = await inspect(`commit,${draft}`);
    assert.equal(before.chart.interval_ms, hour, 'Chart stays on 1h while 4h is loading');
    assert.equal(before.draft, draft);

    if (manual_switch) {
      await inspect('button,chart-interval-trigger', 'button,chart-interval-15m');
      await wait_for(state => state.chart?.interval_ms === hour / 4, 'Manual 15m selection must settle first');
    }
    release_candles();
    await wait_for(() => four_hour_history_sent, 'The final page of the delayed 4h history must reach the client');
    if (!manual_switch) {
      await wait_for(state => state.chart?.interval_ms === 4 * hour, '4h candles must replace the visible chart');
    }
    const final = await inspect('wait,650', ...(manual_switch ? [] : ['nav,focus,composer']));
    assert.equal(final.chart.interval_ms, manual_switch ? hour / 4 : 4 * hour);
    assert.equal(Number(final.chart.last_close.replaceAll(',', '')), manual_switch ? 45000 : 54000);
    assert.equal(final.draft, draft);
    assert.equal(four_hour_reads, 1, 'Completed reply stays single-use');
    assert.deepEqual(writes, ['/v1/messages']);
    child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
    console.log(manual_switch ? 'PASS late 4h read preserves manual 15m' : 'PASS current receipt applies 4h after history-first reconciliation');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    server.closeAllConnections();
    server.close();
    await exit.catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

for (const record of process.argv.includes('--records') ? ['Watch', 'Plans', 'Review'] : [undefined]) {
  await replay_workspace_follow_for_tests(false, record);
  if (!process.argv.includes('--inactive')) await replay_workspace_follow_for_tests(true, record);
}
