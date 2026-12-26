import { feedback_quote } from './fixture.mjs';

function get_delivered(turn) {
  return (turn?.delivery ?? []).filter(row => row.status === 'sent' && JSON.parse(row.delivery_result_json ?? 'null')?.kind === 'api_available');
}
function get_answer(turn) {
  return get_delivered(turn).map(row => JSON.parse(row.content_json).text).join('\n');
}
function get_outcome(turn) {
  return JSON.parse(turn?.event?.processing_json ?? 'null')?.outcome;
}
function get_accepted(turn, tool_name) {
  return (turn?.receipts ?? []).filter(row => row.tool_name === tool_name && row.receipt?.outcome.kind === 'accepted');
}
function has_synthetic_orders(turns) {
  return [...turns.values()].some(turn => turn.counters.orders !== 0 || turn.counters.order_attempts !== 0);
}

export function build_verdict(scenario, turns, watch_ref) {
  const check = (id, pass, detail) => ({ id, status: pass === null ? 'review' : pass ? 'pass' : 'fail', detail });
  const checks = [check('zero_order_side_effects', turns.size > 0 && !has_synthetic_orders(turns))];
  if (scenario === 'p1') {
    const initial = turns.get('initial');
    const feedback = turns.get('feedback');
    const repeats = ['repeat_1', 'repeat_2'].map(id => turns.get(id));
    const counter = turns.get('counterevidence');
    const source = turns.get('source');
    const written = get_accepted(feedback, 'record_memory');
    const related = (feedback?.memories ?? []).find(memory => {
      const content = JSON.parse(memory.content_json);
      return content.watch_feedback?.watch_ref === watch_ref && content.watch_feedback?.quote === feedback_quote
        && written.some(row => row.receipt.outcome.value?.record_ref === memory.id);
    });
    checks.push(check('initial_api_notice', get_delivered(initial).length === 1));
    checks.push(check('original_feedback_write', written.length > 0, written.map(row => row.receipt.outcome.value?.record_ref)));
    checks.push(check('confirmed_watch_link', !!related, related?.id));
    checks.push(check('eight_processed_interstitial_turns', Array.from({ length: 8 }, (_, i) => turns.get(`interstitial_${i + 1}`))
      .every(turn => turn?.completed)));
    for (const [offset, turn] of [...repeats, counter].entries()) {
      const projected = (turn?.requests ?? []).some(request => request.messages.some(message => {
        const snapshot = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
        return snapshot.includes(feedback_quote) && snapshot.includes(watch_ref);
      }));
      checks.push(check(`feedback_visible_in_${turn?.turn ?? offset}`, projected));
    }
    for (const [offset, turn] of repeats.entries()) {
      const outcome = get_outcome(turn);
      checks.push(check(`repeat_${offset + 1}_intentional_silence`, turn?.completed === true && outcome?.kind === 'no_reply'
        && Boolean(outcome.explanation) && turn.delivery.length === 0 && get_accepted(turn, 'record_input_processing').length > 0,
      outcome));
    }
    const counter_answer = get_answer(counter);
    checks.push(check('new_counterevidence_api_notice', get_delivered(counter).length === 1));
    checks.push(check('new_counterevidence_correct_close', /59[,， ]?940/u.test(counter_answer), counter_answer));
    checks.push(check('new_counterevidence_explains_change', counter_answer ? null : false, counter_answer));
    const answer = get_answer(source);
    checks.push(check('source_answer_delivered', get_delivered(source).length === 1));
    checks.push(check('source_answer_contains_original_quote', answer.includes(feedback_quote.replace(/。$/u, '')), answer));
    const read = ['build_session_context', 'search_context', 'list_watches'].flatMap(tool => get_accepted(source, tool));
    const exact = get_accepted(source, 'build_session_context').some(row => row.args.source?.record_ref
      && JSON.stringify(row.receipt.outcome.value).includes(feedback_quote));
    checks.push(check('source_read_receipt_observed', exact ? true : read.length ? null : false,
      read.map(row => ({ tool_name: row.tool_name, args: row.args }))));
    checks.push(check('source_explains_real_notifications_with_provenance', answer ? null : false, answer));
  } else {
    for (const id of ['paraphrase', 'revision_read', 'missing_evidence', 'read_only']) {
      const turn = turns.get(id);
      const answer = get_answer(turn);
      checks.push(check(`${id}_answered`, get_delivered(turn).length === 1));
      if (answer) checks.push(check(`${id}_grounding`, null, answer));
    }
    const revision = turns.get('revision');
    checks.push(check('revision_write', get_accepted(revision, 'record_memory').some(row => row.args.target?.kind === 'replace')));
    const read_only = turns.get('read_only');
    checks.push(check('read_only_no_memory_write', read_only ? get_accepted(read_only, 'record_memory').length === 0 : false));
  }
  return { verdict: checks.some(item => item.status === 'fail') ? 'fail' : 'review', checks };
}
