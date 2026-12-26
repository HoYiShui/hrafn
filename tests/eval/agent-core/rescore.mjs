import { readFileSync } from 'node:fs';
import { build_verdict } from './verdict.mjs';

const [path] = process.argv.slice(2);
if (!path) throw new Error('Usage: node rescore.mjs TRACE.jsonl');
const turns = new Map();
const trials = new Map();
let start;
let watch_ref;
for (const line of readFileSync(path, 'utf8').split('\n').filter(Boolean)) {
  const entry = JSON.parse(line);
  if (entry.kind === 'run_start') start = entry;
  if (entry.kind === 'setup_receipts') watch_ref = entry.watch_ref;
  if (entry.kind === 'input') turns.set(entry.turn, { requests: [], receipts: [] });
  const turn = turns.get(entry.turn);
  if (!turn) continue;
  if (entry.kind === 'request') turn.requests.push(entry.request);
  if (entry.kind === 'core_tool_attempt') trials.set(entry.request.host.tool_call_ref, entry.request.args);
  if (entry.kind === 'business_receipt') turn.receipts.push({ tool_name: entry.receipt.tool_name,
    args: trials.get(entry.receipt.tool_call_ref), receipt: entry.receipt });
  if (entry.kind === 'turn_result') Object.assign(turn, entry, { completed: entry.event?.semantic_status === 'processed' });
}
if (!start || !watch_ref) throw new Error('Trace did not reach Session setup');
// Preserve evidence from interrupted runs without presenting partial inputs as completed turns.
for (const [name, turn] of turns) if (!turn.event) turns.delete(name);
console.log(JSON.stringify({ revision: start.revision, mode: start.mode, case: start.case,
  ...build_verdict(start.case, turns, watch_ref) }, null, 2));
