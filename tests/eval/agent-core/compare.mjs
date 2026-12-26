// Usage: node tests/eval/agent-core/compare.mjs RESULT_DIR ...
// Recompute checks from tool attempts, receipts and deliveries, without touching Core or a provider.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { build_verdict } from './verdict.mjs';

function summarize(dir) {
  const lines = readFileSync(join(dir, 'trace.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const start = lines[0];
  assert.equal(start.kind, 'run_start');
  assert.equal(start.mode, 'live');
  const turns = new Map();
  const calls = new Map();
  const attempts = [];
  const receipts = [];
  for (const line of lines) {
    if (line.kind === 'input') turns.set(line.turn, { ...line, requests: [], receipts: [] });
    if (line.kind === 'request') turns.get(line.turn).requests.push(line.request);
    if (line.kind === 'model_attempt') attempts.push(line);
    if (line.kind === 'core_tool_attempt') calls.set(line.request.host.tool_call_ref, line.request);
    if (line.kind === 'business_receipt') {
      const request = calls.get(line.receipt.tool_call_ref);
      assert.equal(request?.tool_name, line.receipt.tool_name, 'receipt has no corresponding attempt');
      turns.get(line.turn).receipts.push({ tool_name: request.tool_name, args: request.args, receipt: line.receipt });
      receipts.push(line.receipt);
    }
    if (line.kind === 'turn_result') Object.assign(turns.get(line.turn), line, { completed: line.event.semantic_status === 'processed' });
  }
  const labels = lines.filter(row => row.kind === 'verdict');
  const completed = labels.length === 1 && lines.at(-1).kind === 'verdict';
  const rescored = completed ? build_verdict(start.case, turns, lines.find(row => row.kind === 'setup_receipts')?.watch_ref,
    lines.find(row => row.kind === 'preference')?.preference) : null;
  const checks = rescored?.checks ?? [];
  const outcomes = Object.fromEntries([...turns].map(([id, turn]) => {
    const delivered = (turn.delivery ?? []).filter(row => {
      const result = JSON.parse(row.delivery_result_json ?? 'null');
      return row.status === 'sent' && (result?.kind === 'api_available' || result?.kind === 'sent' && result.remote_id === row.result_remote_message_id);
    });
    const outcome = JSON.parse(turn.event?.processing_json ?? 'null')?.outcome;
    return [id, { status: turn.event?.semantic_status, kind: outcome?.kind, count: delivered.length,
      ...(outcome?.kind === 'no_reply' && { reason: outcome.reason, explanation: outcome.explanation }) }];
  }));
  const usage = field => attempts.every(x => x.reply?.usage) ? attempts.reduce((n, x) => n + (x.reply.usage[field] ?? 0), 0) : null;
  return { label: start.label, directory: basename(dir), revision: start.revision, clean: start.product_status === '',
    scenario: start.case, channel: start.channel, model: start.model, budget: start.max_tokens,
    recordedVerdict: labels[0]?.verdict, recomputed: rescored?.verdict ?? 'incomplete',
    passed: checks.filter(x => x.status === 'pass').map(x => x.id), failed: checks.filter(x => x.status === 'fail').map(x => x.id),
    toReview: checks.filter(x => x.status === 'review').map(x => x.id), outcomes,
    missingEvents: lines.filter(x => x.kind === 'no_watch_event').map(x => x.turn),
    turns: [...turns.values()].filter(x => x.completed).length, attempts: attempts.length,
    returnedModels: [...new Set(attempts.map(x => x.reply?.model))], successfulRequests: attempts.filter(x => x.dispatched && x.http_status === 200).length,
    input: usage('input_tokens'), output: usage('output_tokens'), cacheRead: usage('cache_read_input_tokens'), cacheWrite: usage('cache_creation_input_tokens'),
    inferenceMs: attempts.reduce((n, x) => n + x.latency_ms, 0), cost: null,
    toolAttempts: calls.size, accepted: receipts.filter(x => x.outcome.kind === 'accepted').length,
    rejected: receipts.filter(x => x.outcome.kind === 'rejected').map(x => [x.tool_name, x.outcome.reason]),
    errors: lines.filter(x => ['error', 'tool_error', 'model_failure'].includes(x.kind)).map(x => [x.kind, x.turn]),
    orders: Math.max(0, ...[...turns.values()].filter(x => x.counters).map(x => x.counters.orders + x.counters.order_attempts)) };
}
const results = process.argv.slice(2).map(summarize);
assert.ok(results.length);
console.log(JSON.stringify(results, null, 2));
if (results.some(row => row.recomputed === 'incomplete')) process.exitCode = 2;
