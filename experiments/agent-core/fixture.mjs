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
const target = { channel: 'http' };
const principal = { kind: 'user', id: 'api-operator' };

export async function create_fixture(worktree, database) {
  const load = path => import(pathToFileURL(resolve(worktree, 'src', path)).href);
  const [{ database_operations }, { session_operations }, { market_watch_operations }, { run_transaction },
    { send_messages }, { market_watch_source, market_watch_reply }, http] = await Promise.all([
    load('store/db-operations.ts'), load('tool_runtime/session.ts'), load('watch/market.ts'),
    load('store/db-connection.ts'), load('adapters/llm/messages.ts'), load('contracts/watch.ts'), load('adapters/http/protocol.ts'),
  ]);
  const operations = { ...database_operations, ...session_operations, ...market_watch_operations };
  let db = new DatabaseSync(database);
  db.exec(readFileSync(resolve(worktree, 'src/store/schema.sql'), 'utf8'));
  let core = { api_enabled: true, core_instance: randomUUID(), telegram: null };
  let tick = first_close - 120_000;
  const execute = (name, args) => {
    const op = operations[name];
    return run_transaction(db, op.mode, 1, undefined, () => op.run(db, args));
  };
  function record_command(operation) {
    const receipt = execute('record_session_command', { operation, origin: target, request_id: randomUUID(), now: tick++, simulate: true });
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
  const activated = execute('record_registration', { ...ticket, now: tick++, market_watch: true });
  assert.ok(activated, 'fixture did not activate the Watch');
  setup.push(system, approved, registered, { activated });

  function record_user_input(text, discussion_only = false) {
    const payload = discussion_only ? http.post_user_message?.safeParse({ text, discussion_only: true }) : { success: true, data: { text } };
    if (!payload?.success) return null;
    const result = execute('record_inbound_event', { received_at: tick++, authorization: { scope_ref, source: 'http', principal },
      event: { kind: 'user_message', source_event_id: randomUUID(), payload_json: JSON.stringify(payload.data) } });
    assert.equal(result.kind, 'accepted');
    return result.event_ref;
  }

  function record_candle(slot, candle, prior) {
    const checked_at_ms = slot + 12_000;
    tick = checked_at_ms + 1;
    const tickets = execute('list_due_market_watches', { slot });
    assert.equal(tickets.length, 1, 'fixture expected one due Watch');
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
    return { event_ref: event?.id ?? null, event, checks, readings, slot };
  }

  function reopen() {
    db.close();
    db = new DatabaseSync(database);
    core = { ...core, core_instance: randomUUID() };
    return db.prepare('SELECT id,revision,status FROM watches WHERE id=?').get(registered.watch_ref);
  }

  function get_turn(input_ref) {
    const event = db.prepare('SELECT semantic_status,processing_json FROM inbox_events WHERE id=?').get(input_ref);
    const delivery = db.prepare(`SELECT id,status,dedupe_key,content_json,attempts,finished_at,delivery_result_json FROM outbox_messages
      WHERE scope_id=? AND dedupe_key IN (?,?) ORDER BY created_at,id`).all(scope_ref, `${market_watch_reply}${input_ref}`, `http:reply:${input_ref}`);
    const memories = db.prepare(`SELECT id,revision,source,content_json FROM context_records WHERE session_id=? AND kind='memory' ORDER BY created_at,id`)
      .all(session_ref);
    const counters = Object.fromEntries(['orders', 'order_attempts', 'proposals', 'proposal_items'].map(table => [table,
      db.prepare(`SELECT count(*) n FROM ${table}`).get().n]));
    return { event, delivery, memories, counters };
  }

  return { setup, watch_ref: registered.watch_ref, send_messages, record_user_input, record_candle, reopen, execute, get_turn,
    get core() { return core; }, scope_ref, close: () => db.close(),
    get_run: claim => db.prepare('SELECT status,error_json FROM agent_runs WHERE id=?').get(claim.run_ref) };
}
