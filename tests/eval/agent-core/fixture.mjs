import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const hour = 3_600_000;
export const first_close = Date.UTC(2026, 4, 1);
export const watch_name = 'BTC 60,000 支撑';
export const feedback_quote = '这类盘中刺穿少报几次，小时收盘也没收回来再叫我。';
const market = { venue: 'hyperliquid', network: 'MAINNET', instrument_type: 'perpetual' };
const topic = { channel: 'telegram', chat_id: '-321', topic: { kind: 'topic', topic_id: '7' } };
const telegram = { source: 'telegram:123', users: ['42'], chats: [topic.chat_id] };

export async function create_fixture(worktree, database, channel) {
  const target = channel === 'http' ? { channel } : topic;
  const origin = channel === 'http' ? target : { channel, target, source: telegram.source, user_id: '42', raw: 'synthetic command' };
  const principal = { kind: 'user', id: channel === 'http' ? 'api-operator' : '42' };
  const load = path => import(pathToFileURL(resolve(worktree, 'src', path)).href);
  const [{ database_operations }, { session_operations }, { market_watch_operations }, { run_transaction },
    { send_messages }, { market_watch_source, market_watch_reply }, http, { run_outbox }, { execution_operations }] = await Promise.all([
    load('store/db-operations.ts'), load('tool_runtime/session.ts'), load('watch/market.ts'),
    load('store/db-connection.ts'), load('adapters/llm/messages.ts'), load('contracts/watch.ts'), load('adapters/http/protocol.ts'),
    load('delivery/outbox-worker.ts'), load('trading/execution.ts'),
  ]);
  const operations = { ...database_operations, ...session_operations, ...market_watch_operations, ...execution_operations };
  let db = new DatabaseSync(database);
  db.exec(readFileSync(resolve(worktree, 'src/store/schema.sql'), 'utf8'));
  let core = { api_enabled: channel === 'http', core_instance: randomUUID(), telegram: channel === 'http' ? null : telegram };
  let tick = first_close - 120_000;
  let message_id = 100;
  const execute = (name, args) => {
    const op = operations[name];
    const wall_now = Date.now;
    Date.now = () => tick;
    try {
      return run_transaction(db, op.mode, 1, undefined, () => op.run(db, args));
    } finally {
      Date.now = wall_now;
      tick++;
    }
  };
  function record_command(operation) {
    const receipt = execute('record_session_command', { operation, origin: operation.kind === 'create' ? origin : { channel: 'http' },
      request_id: randomUUID(), now: tick, simulate: true });
    assert.equal(receipt.kind, 'receipt');
    return JSON.parse(receipt.json).result;
  }
  const setup = [record_command({ kind: 'create', args: { name: 'Agent Core 合成行为评测' } })];
  const { session_ref } = setup[0];
  const scope_ref = db.prepare('SELECT id FROM conversation_scopes WHERE session_id=?').get(session_ref).id;
  const post = command => record_command({ kind: 'command', session_ref, command });
  const system = post({ kind: 'system_version', content: { trading_logic: '核实 BTC 支撑附近的下探、收回和趋势变化。',
    entry_exit_conditions: '观察 60,000 附近的价格反应，后续操作单独讨论。', position_management: '先讨论风险。' } });
  const approved = post(system.approve);
  const registered = post({ kind: 'register_watch', args: { kind: 'create', draft: { kind: 'observation',
    system_version_ref: approved.version_ref, scope: { kind: 'session', session_ref }, purpose: watch_name,
    condition: '关注 60,000 的下探和小时收盘表现，解释对支撑判断的影响。',
    trigger: { kind: 'candle_close', instrument: 'BTC', interval: '1h' } } } });
  const ticket = execute('list_pending_watches').find(watch => watch.watch_ref === registered.watch_ref);
  assert.ok(ticket, 'fixture did not register the Watch');
  const activated = execute('record_registration', { ...ticket, now: tick, market_watch: true });
  assert.ok(activated, 'fixture did not activate the Watch');
  setup.push(system, approved, registered, { activated });

  function record_user_input(text, { discussion_only = false, reply_to } = {}) {
    const source_event_id = randomUUID();
    const authorization = { scope_ref, source: channel === 'http' ? 'http' : telegram.source, principal };
    if (channel === 'telegram') {
      if (discussion_only) return null;
      const args = { authorization, received_at: tick, target, text, source_event_id, message_id: String(++message_id) };
      const native = reply_to ? execute('record_topic_text', { ...args,
        reply: { kind: 'bot_message', message_id: reply_to, bot_source: telegram.source } }) : undefined;
      const result = native?.kind === 'accepted' ? native : execute('record_topic_text', { ...args, received_at: tick });
      assert.equal(result?.kind, 'accepted');
      return { event_ref: result.event_ref, ...(reply_to && { native_reply: native?.kind ?? 'unavailable' }) };
    }
    const payload = discussion_only ? http.post_user_message?.safeParse({ text, discussion_only: true }) : { success: true, data: { text } };
    if (!payload?.success) return null;
    const result = execute('record_inbound_event', { received_at: tick, authorization,
      event: { kind: 'user_message', source_event_id, payload_json: JSON.stringify(payload.data) } });
    assert.equal(result.kind, 'accepted');
    return { event_ref: result.event_ref };
  }

  async function drain_outbox() {
    if (channel === 'http') return [];
    const requests = [];
    const controller = new AbortController();
    const client = { request: async (method, params) => {
      assert.equal(method, 'sendMessage');
      assert.equal(params.chat_id, topic.chat_id);
      assert.equal(params.message_thread_id, Number(topic.topic.topic_id));
      const value = { message_id: ++message_id, chat: { id: Number(topic.chat_id) }, message_thread_id: params.message_thread_id };
      requests.push({ method, params, sink_message_id: value.message_id });
      return { kind: 'ok', value };
    } };
    const worker_db = { execute: async (name, args) => {
      if (name === 'has_due_outbox_message') {
        const due = execute(name, typeof args === 'number' ? tick : { ...args, now: tick });
        if (!due) controller.abort();
        return due;
      }
      return execute(name, name === 'claim_outbox_message' || name === 'record_outbox_outcome' ? { ...args, now: tick } : args);
    } };
    try {
      await run_outbox(worker_db, client, { source: telegram.source, users: new Set(telegram.users), chats: new Set(telegram.chats) },
        controller.signal, { simulate: true });
    } catch (error) {
      if (!(controller.signal.aborted && error.name === 'AbortError')) throw error;
    }
    return requests;
  }

  function record_candle(slot, candle, prior) {
    const checked_at_ms = slot + 12_000;
    tick = checked_at_ms + 1;
    const tickets = execute('list_due_market_watches', { slot }).filter(ticket => ticket.watch_ref === registered.watch_ref);
    const readings = tickets.map(({ query }) => ({ query, sample: candle ? {
      ...market, kind: 'candles', status: 'current', instrument: 'BTC', interval: '1h', basis: 'perpetual_trade_ohlcv',
      as_of_ms: slot, source_time_ms: slot, observed_at_ms: checked_at_ms, requested_count: 1, candles: [candle],
      missing_count: 0, forming_excluded: false, previous_candles: prior ? [prior] : [],
    } : { status: 'unknown', reason: 'source_unavailable' } }));
    execute('record_market_watch_samples', { slot, checked_at_ms, tickets, readings });
    const event = db.prepare('SELECT id,payload_json FROM inbox_events WHERE scope_id=? AND source=? AND source_event_id=?')
      .get(scope_ref, market_watch_source, `${session_ref}:${slot}`);
    const checks = db.prepare('SELECT id,content_json FROM context_records WHERE source=? AND source_revision=?')
      .all(market_watch_source, String(slot));
    return { event_ref: event?.id ?? null, event, checks, readings, slot, fixture_candle: candle,
      watch: db.prepare('SELECT id,revision,status FROM watches WHERE id=?').get(registered.watch_ref) };
  }

  function reopen() {
    db.close();
    db = new DatabaseSync(database);
    core = { ...core, core_instance: randomUUID() };
    return db.prepare('SELECT id,revision,status FROM watches WHERE id=?').get(registered.watch_ref);
  }

  function get_turn(input_ref) {
    const event = db.prepare('SELECT semantic_status,processing_json FROM inbox_events WHERE id=?').get(input_ref);
    const delivery = db.prepare(`SELECT id,status,dedupe_key,content_json,attempts,finished_at,delivery_result_json,result_remote_message_id
      FROM outbox_messages WHERE scope_id=? AND dedupe_key IN (?,?) ORDER BY created_at,id`)
      .all(scope_ref, `${market_watch_reply}${input_ref}`, `${channel}:reply:${input_ref}`);
    const memories = db.prepare(`SELECT id,revision,source,content_json FROM context_records WHERE session_id=? AND kind='memory' ORDER BY created_at,id`)
      .all(session_ref);
    const counters = Object.fromEntries(['orders', 'order_attempts', 'proposals', 'proposal_items'].map(table => [table,
      db.prepare(`SELECT count(*) n FROM ${table}`).get().n]));
    const watches = db.prepare('SELECT id,revision,status,intent_json FROM watches WHERE session_id=? ORDER BY rowid').all(session_ref);
    return { event, delivery, memories, counters, watches };
  }

  function get_market_result(request, registration) {
    const query = registration?.kind === 'chart_market_query' ? registration.market_request : request.args;
    const identity = { ...market, instrument: query.instrument, observed_at_ms: tick };
    if (request.tool_name === 'get_market_snapshot') {
      return { ...identity, kind: 'market_snapshot', basis: 'perpetual_asset_context_and_l2', status: 'unavailable', reason: 'disabled' };
    }
    if (request.tool_name !== 'get_candles' && registration?.kind !== 'chart_market_query') return undefined;
    return { ...identity, kind: 'candles', basis: 'perpetual_trade_ohlcv', interval: query.interval,
      as_of_ms: query.as_of_ms ?? tick, requested_count: query.limit ?? 20, source_time_ms: null, status: 'unavailable', reason: 'disabled' };
  }

  function record_u11_account() {
    const proposed = post({ kind: 'account_bind', account_ref: 'demo-open' });
    const confirmed = post(proposed.approve);
    const binding = execute('list_due_simulated_accounts', confirmed.binding_ref).find(item => item.session_ref === session_ref);
    assert.ok(binding, 'synthetic account binding did not activate');
    const positions = [
      { market: 'BTC', side: 'short', quantity: '0.01446' }, { market: 'ETH', side: 'short', quantity: '0.9379' },
      { market: 'SOL', side: 'short', quantity: '43.02' },
    ];
    const account = { account_id: 'sim-demo-open', observed_at_ms: tick, positions, open_orders: [],
      margin: { kind: 'known', value: { asset: 'USDC', available: '10000' } },
      execution: { frozen: false, combination: 'independent', reducible: positions, accounted_attempt_refs: [] } };
    const recorded = execute('record_simulated_account', { binding, account });
    assert.equal(recorded, true);
    return { proposed, confirmed, binding, account, recorded };
  }

  function get_account_result(request) {
    if (request.tool_name !== 'get_account_facts') return undefined;
    const scope = execute('get_fact_scope', session_ref);
    const account = scope.account?.demo ? { kind: 'simulated' } : { kind: 'unavailable', reason: 'no_read_authorization' };
    const facts = execute('record_session_facts', { scope, market: null, account });
    return { kind: 'account_facts', account: facts.account };
  }

  return { setup, watch_ref: registered.watch_ref, send_messages, record_user_input, record_candle, reopen, execute, get_turn, drain_outbox,
    get_market_result, get_account_result, record_u11_account,
    get core() { return core; }, scope_ref, close: () => db.close(),
    get_run: claim => db.prepare('SELECT status,error_json FROM agent_runs WHERE id=?').get(claim.run_ref) };
}
