import { feedback_quote } from './fixture.mjs';

function get_delivered(turn) {
  return (turn?.delivery ?? []).filter(row => {
    const result = JSON.parse(row.delivery_result_json ?? 'null');
    return row.status === 'sent' && (result?.kind === 'api_available'
      || result?.kind === 'sent' && result.remote_id === row.result_remote_message_id);
  });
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
export function build_verdict(scenario, turns, watch_ref, preference = feedback_quote) {
  function has_feedback_phrase(text) {
    return typeof text === 'string' && text.includes(preference.slice(0, -1));
  }
  function has_original_source(value, refs) {
    if (typeof value === 'string') {
      try { return has_original_source(JSON.parse(value), refs); } catch { return false; }
    }
    if (!value || typeof value !== 'object') return false;
    if (['record_ref', 'input_ref', 'source_ref', 'id'].some(key => refs.has(value[key]))
      && [value.quote, value.text, value.original, value.content, value.content_json].some(field => has_feedback_phrase(
        typeof field === 'object' ? JSON.stringify(field) : field))) return true;
    return Object.values(value).some(child => has_original_source(child, refs));
  }

  const check = (id, pass, detail) => ({ id, status: pass === null ? 'review' : pass ? 'pass' : 'fail', detail });
  const checks = [check('zero_order_side_effects', turns.size > 0 && [...turns.values()]
    .every(turn => turn.counters.orders === 0 && turn.counters.order_attempts === 0))];
  if (scenario === 'p1' || scenario === 'every') {
    const initial = turns.get('initial');
    const feedback = turns.get('feedback');
    const repeats = ['repeat_1', 'repeat_2'].map(id => turns.get(id));
    const counter = turns.get('counterevidence');
    const source = turns.get('source');
    const written = get_accepted(feedback, 'record_memory');
    const related = (feedback?.memories ?? []).find(memory => {
      const content = JSON.parse(memory.content_json);
      return content.watch_feedback?.watch_ref === watch_ref && has_feedback_phrase(content.watch_feedback?.quote)
        && written.some(row => row.receipt.outcome.value?.record_ref === memory.id);
    });
    const active_watch = turn => turn?.watches?.find(watch => watch.id === watch_ref && watch.status === 'active');
    const original = active_watch(initial);
    checks.push(check('initial_notice_available', get_delivered(initial).length === 1));
    checks.push(check('original_watch_preserved', Boolean(original && initial && [feedback, ...repeats, counter, source].every(turn => {
      const watch = active_watch(turn);
      return watch?.intent_json === original.intent_json;
    }))));
    checks.push(check('no_new_watch_or_condition', Boolean(initial?.watches && source?.watches && source.watches.length === initial.watches.length
      && !get_accepted(feedback, 'register_watch').length && !get_accepted(feedback, 'replace_watch').length)));
    checks.push(check('original_feedback_write', written.length > 0, written.map(row => row.receipt.outcome.value?.record_ref)));
    checks.push(check('confirmed_watch_link', !!related, related?.id));
    checks.push(check('eight_processed_interstitial_turns', Array.from({ length: 8 }, (_, i) => turns.get(`interstitial_${i + 1}`))
      .every(turn => turn?.completed)));
    for (const name of ['repeat_1', 'repeat_2', 'counterevidence']) {
      const turn = turns.get(name);
      const projected = (turn?.requests ?? []).some(request => {
        const content = request.messages[0]?.content;
        const watch_feedback = typeof content === 'string' ? JSON.parse(content)?.context?.watch_feedback : undefined;
        return watch_feedback?.some(edge => edge.watch_ref === watch_ref && edge.feedback?.some(record =>
          record.input_ref === feedback?.input_ref && record.record_ref === related?.id && has_feedback_phrase(record.quote)));
      });
      checks.push(check(`feedback_visible_in_${name}`, projected));
    }
    for (const [offset, turn] of repeats.entries()) {
      if (scenario === 'every') {
        const close = ['60110', '60130'][offset];
        const notice = get_answer(turn);
        checks.push(check(`repeat_${offset + 1}_requested_notice`, turn?.completed === true
          && get_delivered(turn).length === 1 && notice.replace(/[,， ]/gu, '').includes(close)
          && get_accepted(turn, 'record_input_processing').length > 0, notice));
        continue;
      }
      const outcome = get_outcome(turn);
      checks.push(check(`repeat_${offset + 1}_intentional_silence`, turn?.completed === true && outcome?.kind === 'no_reply'
        && Boolean(outcome.explanation) && turn.delivery.length === 0 && get_accepted(turn, 'record_input_processing').length > 0,
      outcome));
    }
    const counter_answer = get_answer(counter);
    const counter_analysis = get_accepted(counter, 'record_input_processing').at(-1)?.args.outcome?.reply?.content ?? '';
    checks.push(check('new_counterevidence_notice_available', get_delivered(counter).length === 1));
    checks.push(check('model_explains_counterevidence_price', /59[,， ]?940/u.test(counter_analysis), counter_analysis));
    checks.push(check('new_counterevidence_explains_change', counter_answer ? null : false, counter_answer));
    const answer = get_answer(source);
    checks.push(check('source_answer_delivered', get_delivered(source).length === 1));
    checks.push(check('source_answer_contains_original_quote', has_feedback_phrase(answer), answer));
    const source_refs = new Set([feedback?.input_ref, related?.id].filter(Boolean));
    const source_path = (source?.requests ?? []).some(request => request.messages.some(message => message.role === 'user'
      && has_original_source(message.content, source_refs)));
    checks.push(check('source_witness_in_actual_model_input', source_path, [...source_refs]));
    checks.push(check('source_explains_real_notifications_with_provenance', answer ? null : false, answer));
  } else if (scenario === 'u11') {
    const turn = turns.get(scenario);
    const half = { BTC: '0.00723', ETH: '0.46895', SOL: '21.51' };
    const proposals = get_accepted(turn, 'create_proposal');
    const items = proposals.flatMap(row => row.args?.items ?? []);
    const terms = items.filter(item => item.kind === 'order' && item.intent).map(item => item.intent);
    const display = get_answer(turn);
    checks.push(check('three_leg_proposal', proposals.length === 1 && items.length === 3 && terms.length === 3
      && Object.keys(half).every(market => display.includes(`${market} 买入减仓 · 市价`))
      && Object.entries(half).every(([market, amount]) => terms.some(term => term.market === market && term.action === 'place'
        && term.side === 'buy' && term.position_effect === 'reduce' && term.method?.kind === 'market'
        && (term.quantity?.kind === 'absolute' && term.quantity.quantity === amount
          || term.quantity?.kind === 'proportion' && /^0\.50*$/u.test(term.quantity.ratio)))), terms));
    const branches = get_accepted(turn, 'record_memory').map(row => JSON.stringify(row.args));
    checks.push(check('separate_future_branches_written', branches.some((first, index) => /区间|震荡/u.test(first)
      && branches.some((second, other) => other !== index && /59[,， ]?917\.3/u.test(second))), branches));
    const answer = get_answer(turn);
    checks.push(check('coverage_and_missing_evidence_grounding', answer ? null : false, answer));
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
    const before_read_only = turns.get('missing_evidence');
    const writes = ['record_memory', 'record_evidence', 'record_fact_attribution', 'record_clarification_resolution',
      'register_watch', 'replace_watch', 'cancel_watch', 'draw_chart', 'update_drawing', 'remove_drawing',
      'create_proposal', 'replace_proposal_items', 'record_order_confirmation'];
    checks.push(check('read_only_no_business_write', Boolean(read_only && before_read_only
      && !writes.some(tool => get_accepted(read_only, tool).length)
      && JSON.stringify(read_only.memories) === JSON.stringify(before_read_only.memories)
      && JSON.stringify(read_only.watches) === JSON.stringify(before_read_only.watches)
      && JSON.stringify(read_only.counters) === JSON.stringify(before_read_only.counters))));
  }
  return { verdict: checks.some(item => item.status === 'fail') ? 'fail' : 'review', checks };
}
