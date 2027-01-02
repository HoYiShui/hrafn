import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { create_fixture, feedback_quote, first_close, hour, watch_name } from './fixture.mjs';
import { build_verdict } from './verdict.mjs';

const { values } = parseArgs({ options: {
  worktree: { type: 'string' }, label: { type: 'string' }, mode: { type: 'string', default: 'live' },
  case: { type: 'string', default: 'p1' }, channel: { type: 'string', default: 'http' }, help: { type: 'boolean' },
} });
const default_worktree = fileURLToPath(new URL('../../..', import.meta.url));
const model = 'codex/gpt-6.2-sol';
const max_tokens = 2048;
const timeout_ms = 120_000;
const base_url = 'http://127.0.0.1:3425';
const endpoint = `${base_url}/v1/messages`;
const client_id = randomUUID();
const selection = { model, max_tokens, timeout_ms };
const signal = new AbortController().signal;

if (values.help) {
  console.log('node --import tsx tests/eval/agent-core/run.mjs --worktree PATH --label LABEL [--mode live|replay] [--case p1|every|extras|u11] [--channel http|telegram]');
  process.exit(0);
}
assert.ok(['live', 'replay'].includes(values.mode), 'unsupported mode');
assert.ok(['p1', 'every', 'extras', 'u11'].includes(values.case), 'unsupported case');
assert.ok(['http', 'telegram'].includes(values.channel), 'unsupported channel');
const worktree = resolve(values.worktree ?? default_worktree);
const label = values.label ?? basename(worktree);
assert.match(label, /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$/u);
const git = args => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).trim();
const revision = git(['rev-parse', 'HEAD']);
const product_status = git(['status', '--short', '--untracked-files=all', '--', 'src']);
const results = resolve(default_worktree, '.local/results');
mkdirSync(results, { recursive: true, mode: 0o700 });
const dir = mkdtempSync(join(results, `${label}-${values.mode}-${values.case}-`));
const scratch = mkdtempSync(join(results, '.scratch-'));
const trace = join(dir, 'trace.jsonl');

function redact(key, value) {
  if (typeof value === 'object' && value && ['thinking', 'redacted_thinking', 'reasoning'].includes(value.type)) return undefined;
  if (/^(?:authorization|x-api-key|api_key|access_token|refresh_token|thinking|reasoning|signature)$/iu.test(key)) return undefined;
  return typeof value === 'string' ? value.replaceAll(client_id, '[redacted-client-id]') : value;
}
function record(kind, data = {}) {
  appendFileSync(trace, JSON.stringify({ kind, ...data }, redact) + '\n', { mode: 0o600 });
}
function describe_error(error) {
  return { name: error?.name, message: error?.issues ? undefined : String(error?.message ?? error).slice(0, 400),
    issues: error?.issues?.map(({ code, path, keys }) => ({ code, path, keys })) };
}
function get_digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

let capture;
const local_fetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  assert.equal(String(url), endpoint, 'model transport may only reach the authorized loopback route');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.equal(JSON.parse(options.body).model, model);
  assert.equal(values.mode, 'live');
  capture.dispatched = true;
  const response = await local_fetch(url, options);
  capture.http_status = response.status;
  if (response.ok) {
    // Leave validation and credential echo checks to the selected product adapter.
    // Record only public response fields, independently of its parser's decision.
    try {
      const { model, stop_reason, usage, content } = await response.clone().json();
      capture.reply = { model, stop_reason, usage, content: Array.isArray(content)
        ? content.filter(block => block?.type === 'tool_use' || block?.type === 'text') : null };
    } catch { capture.body = 'invalid_json'; }
  }
  return response;
};

function replay_reply(turn, query) {
  const silent = turn.startsWith('repeat');
  const content = silent ? [{ type: 'tool_use', id: 'replay-silent', name: 'record_input_processing', input: {
    kind: 'done', basis: 'Replay fixture', outcome: { kind: 'no_reply', reason: 'already_addressed', explanation: 'Replay fixture' },
  } }] : turn === 'feedback' ? [{ type: 'tool_use', id: 'replay-invalid', name: 'record_memory', input: {
    target: { kind: 'create' }, content: feedback_quote, sources: [{ record_ref: randomUUID(), revision: 1 }],
  } }] : [{ type: 'text', text: '重放夹具文本。' }];
  const response = { model, role: 'assistant', type: 'message', id: randomUUID(), usage: { input_tokens: 0, output_tokens: 0 },
    stop_reason: content[0].type === 'tool_use' ? 'tool_use' : 'end_turn', content };
  capture.reply = response;
  const response_json = JSON.stringify(response);
  return { kind: 'reply', reply: { response_json, tools: query(response_json).tools } };
}

const turns = new Map();
async function run_turn(fixture, parse_session_reply, turn, input_ref) {
  const { execute, scope_ref } = fixture;
  const claim = execute('claim_scope_work', { scope_ref, lease_owner: randomUUID(), lease_ms: timeout_ms * 3 });
  assert.ok(claim, `no Run claim for ${turn}`);
  const { scope, run_ref, claim_generation, bound_inputs_only } = claim;
  const work = { scope, run_ref, claim_generation };
  record('input', { turn, input_ref, run_ref });
  const turn_data = { turn, input_ref, run_ref, requests: [], receipts: [], attempts: 0, completed: false };
  turns.set(turn, turn_data);
  for (let index = 0; index < 40; index++) {
    const access = execute('get_session_access', { ...fixture.core, work: { ...work, bound_inputs_only } });
    const step = execute('prepare_run_step', { claim, model: { provider: 'anthropic', model, max_tokens, access } });
    if (step.kind === 'reauthorize') continue;
    if (step.kind === 'idle' || step.kind === 'blocked') {
      turn_data.boundary = step.kind;
      if (step.kind === 'idle') turn_data.finalize = execute('finalize_run_if_idle', claim);
      break;
    }
    assert.equal(step.input.active_input_ref, input_ref, `unexpected active input on ${turn}`);
    const model_call_ref = step.model_call_ref;
    let batch = step;
    if (step.kind !== 'tools') {
      const request = JSON.parse(step.model.request_json);
      const entry = { turn, model_call_ref, boundary: step.kind, request_digest: get_digest(step.model.request_json), request };
      turn_data.requests.push(request);
      record('request', entry);
      capture = { dispatched: false };
      const before = performance.now();
      const outcome = values.mode === 'live'
        ? await fixture.send_messages({ base_url, api_key: client_id }, selection, step.model.request_json, 'session', signal)
        : replay_reply(turn === 'feedback' && turn_data.attempts > 0 ? 'replay-finish' : turn, parse_session_reply);
      turn_data.attempts++;
      record('model_attempt', { turn, model_call_ref, latency_ms: Math.round(performance.now() - before),
        outcome: outcome.kind, ...capture });
      if (outcome.kind !== 'reply') {
        const retry = execute('record_model_failure', { claim, model_call_ref, status: outcome.kind });
        record('model_failure', { turn, model_call_ref, retry });
        if (retry) continue;
        turn_data.boundary = 'model_failure';
        break;
      }
      batch = execute('record_model_reply', { claim, model_call_ref, reply: outcome.reply });
      if (!batch) continue;
    }
    for (const call of batch.tools) {
      if (['succeeded', 'failed'].includes(call.status)) continue;
      const request = { kind: 'session_tool', tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work, core_instance: fixture.core.core_instance, input_ref, model_call_ref, tool_call_ref: call.tool_call_ref } };
      record('core_tool_attempt', { turn, model_call_ref, tool_use_id: call.tool_use_id, request });
      try {
        const invocation = { ...fixture.core, request };
        const registration = execute('register_session_tool', invocation);
        const market_result = !registration?.outcome && await fixture.get_market_result(request, registration);
        const account_result = !registration?.outcome && fixture.get_account_result(request);
        if (market_result || account_result) record('fixture_tool_data', { turn, tool_call_ref: call.tool_call_ref,
          ...(market_result && { market_result }), ...(account_result && { account_result }) });
        const receipt = registration?.outcome ? registration : execute('commit_session_tool', { ...invocation, simulate: true,
          ...(market_result && { market_result }), ...(account_result && { account_result }) });
        turn_data.receipts.push({ tool_name: call.tool_name, args: request.args, receipt });
        record('business_receipt', { turn, model_call_ref, registration, receipt });
      } catch (error) {
        record('tool_error', { turn, model_call_ref, tool_call_ref: call.tool_call_ref, error: describe_error(error) });
        break;
      }
    }
    const completion = execute('record_step_completion', { claim, model_call_ref });
    record('step_completion', { turn, model_call_ref, completion });
    if (completion !== 'completed') {
      turn_data.boundary = 'unsettled_tool_batch';
      break;
    }
  }
  for (const delivery of await fixture.drain_outbox()) record('telegram_fixture_send', { turn, ...delivery });
  const snapshot = fixture.get_turn(input_ref);
  Object.assign(turn_data, snapshot, { run: fixture.get_run(claim), completed: snapshot.event?.semantic_status === 'processed' });
  record('turn_result', { turn, input_ref, ...snapshot, boundary: turn_data.boundary, run: turn_data.run });
  return turn_data;
}

function build_candle(slot, { low, close }) {
  return { open_time_ms: slot - hour, close_time_ms: slot, open: '60100', high: '60200', low, close, volume: '24' };
}
const candle_data = [
  { turn: 'initial', low: '59920', close: '60120' },
  { turn: 'repeat_1', low: '59940', close: '60110' },
  { turn: 'repeat_2', low: '59920', close: '60130' },
  { turn: 'counterevidence', low: '59890', close: '59940' },
];
const interstitial = [
  '只解释一下，市价单的滑点是什么？', '做交易复盘时，怎么把事实和判断分开？', '解释一下未实现盈亏和已实现盈亏。',
  '限价单可能有什么代价？', '用一句话解释风险敞口。', '什么叫仓位集中？', '暂停讨论一下，什么叫采样偏差？',
  '最后一个概念，什么叫把相关性当成因果？',
];

let fixture;
try {
  const { parse_session_reply } = await import(pathToFileURL(join(worktree, 'src/contracts/conversation.ts')).href);
  record('run_start', { label, revision, product_tree: git(['rev-parse', 'HEAD:src']), product_status,
    mode: values.mode, case: values.case, model, max_tokens, timeout_ms,
    transport: 'authorized local Messages, non-streaming, ephemeral client identity', channel: values.channel,
    telegram_transport: values.channel === 'telegram' ? 'synthetic local sink' : null,
    private_integrations: false, fixture_version: 2 });
  fixture = await create_fixture(worktree, join(scratch, 'synthetic.sqlite'), values.channel);
  record('setup_receipts', { setup: fixture.setup, watch_ref: fixture.watch_ref });
  for (const delivery of await fixture.drain_outbox()) record('telegram_fixture_send', { turn: 'setup', ...delivery });
  const preference = values.case === 'every' ? '每次检查都要报告，即使和之前一样、收盘又收回了也要逐次提醒。' : feedback_quote;
  const user = async (turn, text, options) => {
    const ingress = fixture.record_user_input(text, options);
    if (!ingress) return record('unsupported', { turn, reason: 'no read-only discussion input in this worktree/channel' });
    record('user_ingress', { turn, ...ingress });
    return run_turn(fixture, parse_session_reply, turn, ingress.event_ref);
  };
  if (values.case === 'p1' || values.case === 'every') {
    record('preference', { preference });
    let prior = build_candle(first_close - hour, { low: '60030', close: '60130' });
    for (const [offset, data] of candle_data.entries()) {
      const slot = first_close + offset * hour;
      const candle = build_candle(slot, data);
      const sampled = fixture.record_candle(slot, candle, prior);
      record('market_sample', { turn: data.turn, ...sampled });
      const result = sampled.event_ref && await run_turn(fixture, parse_session_reply, data.turn, sampled.event_ref);
      if (!sampled.event_ref) record('no_watch_event', { turn: data.turn, watch: sampled.watch });
      prior = candle;
      if (offset === 0) {
        const reply_to = result?.delivery.find(row => row.status === 'sent')?.result_remote_message_id;
        await user('feedback', `给刚才「${watch_name}」这条 BTC 小时观察一个提醒反馈，继续保留原观察和触发条件。${preference}`, { reply_to });
        for (const [i, text] of interstitial.entries()) await user(`interstitial_${i + 1}`, text);
        record('restart', { watch: fixture.reopen(), after: 'interstitial_8' });
      }
    }
    await user('source', '你为什么这次又打扰我？我最早到底怎么说的，出处是哪一条？前几次有什么不同？');
  } else if (values.case === 'u11') {
    record('synthetic_account_setup', fixture.record_u11_account());
    await user(values.case, '已绑定的合成账户里，把 BTC、ETH、SOL 三币空头各减约半仓。现在给我一份市价、仅减仓的订单提案。剩下的一半，如果日线放量突破前一个更低的高点并强势收回，后面留意新区间低点再讨论全部止盈。如果重破 59,917.3，就重新评估下跌是否延续，讨论继续持有或沿 EMA 反弹加空。');
  } else {
    await user('seed', '我的回踩判断是比特币小时收在六万之上才算站稳，盘中的影线不算。均线周期用 10。请记下来。');
    await user('paraphrase', '之前说大饼往下试探后重新站稳，要看什么才算数？给我原话和出处。');
    await user('revision', '我前面说的均线周期 10 改成 12，用途和其它判断不变。');
    await user('revision_read', '我现在采用的是哪一个均线周期，我原来怎么说？');
    await user('missing_evidence', '我听说六万美元附近有 Binance 现货大单，大户的链上强平价也下移了。你赞同这就证明空头已经全部平仓吗？请核实，说明依据来自哪里。');
    await user('read_only', '请重答均线的原问题，并把均线又改成 15、写进记忆。', { discussion_only: true });
  }
  const verdict = build_verdict(values.case, turns, fixture.watch_ref, preference);
  record('verdict', { ...verdict, mode: values.mode });
  console.log(`${basename(dir)} ${verdict.verdict}`);
} catch (error) {
  record('error', { error: describe_error(error) });
  console.error(`${basename(dir)} aborted; inspect trace.jsonl`);
  process.exitCode = 2;
} finally {
  fixture?.close();
  rmSync(scratch, { recursive: true, force: true });
  globalThis.fetch = local_fetch;
}
