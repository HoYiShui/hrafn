import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { wait_for_for_tests } from "../../../tests/scenarios/core-fixture.ts";

const conflict = { exit: 10, code: "IDEMPOTENCY_CONFLICT" };
const not_found = { exit: 9, code: "NOT_FOUND" };
const invalid_arguments = { exit: 2, code: "INVALID_ARGUMENTS" };
const uuid = (value) => z.uuid().parse(value);
const hour = 3_600_000;
const midnight = Date.UTC(2026, 0, 2);
const cutoff = midnight + hour;

function mark_input(as_of_ms) {
  const bar = (open_at_ms, low, close) => ({
    symbol: "BTC_USDC_PERP", interval: "1h", open_at_ms, observed_at_ms: open_at_ms + hour,
    open: close, high: close, low, close,
  });
  const bars = Array.from({ length: 24 }, (_, i) => bar(midnight - (24 - i) * hour, "100", "100"));
  bars.push(bar(midnight, "90", "110"));
  return { kind: "replay_mark", as_of_ms, text: JSON.stringify({ exchange: "backpack", price_type: "Mark", source: "synthetic", bars }) };
}

async function verify_discussion_timer(write, read, db, due_at_ms) {
  const arrangement = await write({ kind: "arrangement", arrangement: {
    judgment: "Review the synthetic setup", capital: "No change", risk: "Unknown",
  } });
  const deferred = await write({ ...arrangement.approve, args: { ...arrangement.approve.args, decision: "defer" } });
  assert.equal(deferred.state, "deferred");
  const proposal_ref = uuid(deferred.proposal_ref);
  const timer = await write({ kind: "discussion_timer", proposal_ref, due_at_ms, time_zone: "UTC", purpose: "Revisit the arrangement" });
  assert.partialDeepStrictEqual(timer, { state: "presented", approve: { kind: "record_timer_confirmation" } });
  assert.deepEqual((await read()).watches, []);
  const scheduled = await write(timer.approve);
  assert.partialDeepStrictEqual(scheduled, { state: "scheduled", revision: 1 });
  const watch_ref = uuid(scheduled.watch_ref);
  assert.partialDeepStrictEqual((await read()).watches, [{
    kind: "discussion_timer", watch_ref, status: "active", due_at_ms, time_zone: "UTC",
  }]);
  const cancelled = await write({ kind: "cancel_discussion_timer", args: {
    kind: "discussion_timer", watch_ref, expected_revision: scheduled.revision, reason: "Keep the arrangement deferred",
  } });
  assert.partialDeepStrictEqual(cancelled, { state: "cancelled", watch_ref, revision: 2 });
  assert.partialDeepStrictEqual(await read(), { watches: [{ watch_ref, status: "cancelled", trigger_generation: 0 }], follow_up: [] });
  assert.equal(db.prepare("SELECT status FROM proposals WHERE id=?").get(proposal_ref)?.status, "deferred");
}

async function verify_evidence(write, read) {
  const record = (args) => write({ kind: "record_evidence", args });
  const unknown = { kind: "unknown", reason: "Omitted from the synthetic fixture" };
  const content = {
    claim: "An initial observation", sources: [{ kind: "current_input" }],
    event_time: unknown, published_time: unknown, acquired_time: unknown,
    market: { kind: "not_applicable", reason: "Synthetic discussion" },
    verification: { kind: "unverified", limitations: "No external source" }, assessments: [], dependents: [],
  };
  const initial = await record({ kind: "evidence", content });
  const original_ref = uuid(initial.record_ref);
  assert.partialDeepStrictEqual(initial, { state: "recorded", revision: 1, affected_sessions: [] });
  const reason = "Clarify the synthetic observation";
  const edited = { ...content, claim: "A revised observation" };
  const correction = { kind: "correction", content: edited, reason,
    correction: { kind: "replace", record_ref: original_ref, expected_revision: 1 } };
  const revised = await record(correction);
  const revised_ref = uuid(revised.record_ref);
  assert.partialDeepStrictEqual(revised, { state: "recorded", revision: 2, affected_sessions: [] });
  assert.partialDeepStrictEqual(await record(correction), { state: "refused", reason: "revision_conflict" });
  const counter = await record({ ...correction, content: { ...content, claim: "An independent counterclaim" },
    correction: { kind: "counterevidence", against: { record_ref: original_ref, revision: 1 } } });
  const counter_ref = uuid(counter.record_ref);
  assert.partialDeepStrictEqual(counter, { state: "recorded", revision: 1, affected_sessions: [] });
  const { context } = await read();
  const records = context.records.filter(({ kind }) => kind === "evidence" || kind === "correction");
  assert.equal(records.length, 3);
  assert.partialDeepStrictEqual(records, [
    { record_ref: original_ref, revision: 1, successor_ref: revised_ref, content: { content } },
    { record_ref: revised_ref, revision: 2, supersedes_id: original_ref, content: { content: edited } },
    { record_ref: counter_ref, revision: 1, supersedes_id: null },
  ]);
  assert.partialDeepStrictEqual(context.links, [{ source_record_id: counter_ref, relation: "contradicts", target_record_id: original_ref }]);
  return { record_ref: revised_ref, revision: 2 };
}

function get_history_rows({ versions, bindings, events, watches, context: { records, links }, follow_up }) {
  return { versions, bindings, events, watches, records, links, follow_up };
}

function append_page(history, page) {
  for (const key of ["schema_version", "session_ref", "system_ref", "version_ref", "name"]) {
    assert.equal(page[key], history[key]);
  }
  const rows = get_history_rows(history);
  for (const [key, items] of Object.entries(get_history_rows(page))) rows[key].push(...items);
}

async function wait_for_cli_batch(calls) {
  // Let every CLI finish its process-group cleanup before the caller can tear down core.
  const results = await Promise.allSettled(calls);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

async function verify_history_pages(cli, history, other_ref) {
  const args = ["session", history.session_ref];
  const counts = Object.fromEntries(Object.entries(get_history_rows(history)).map(([key, rows]) => [key, rows.length]));
  assert.ok(Object.values(counts).every((count) => count > 0));
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const limit = 10;
  const first = await cli([...args, "--limit", String(limit)]);
  const { kind, next_cursor: cursor, ...first_history } = first;
  assert.equal(kind, "session_history_page");
  assert.ok(typeof cursor === "string" && cursor.length > 0);
  const next_args = [...args, "--limit", String(limit), "--cursor", cursor];
  const second = await cli(next_args);
  const [retried] = await wait_for_cli_batch([
    cli(next_args),
    cli(["session", other_ref, "--limit", String(limit), "--cursor", cursor], {
      exit: 2, code: "INVALID_CURSOR", hint: /original Session reference.*without --cursor/,
    }),
    cli([...args, "--cursor", cursor], invalid_arguments),
  ]);
  assert.deepEqual(retried, second);

  const bad_limits = ["0", "101", "1.5"];
  await wait_for_cli_batch(bad_limits.map((value) => cli([...args, "--limit", value], invalid_arguments)));

  const joined = structuredClone(first_history);
  const count_rows = (page) => Object.values(get_history_rows(page)).reduce((sum, rows) => sum + rows.length, 0);
  assert.ok(count_rows(first) > 0 && count_rows(first) <= limit);
  let page = second;
  for (let pages = 2; pages <= total; pages++) {
    assert.equal(page.kind, "session_history_page");
    assert.ok(count_rows(page) > 0 && count_rows(page) <= limit);
    append_page(joined, page);
    if (page.next_cursor === null) {
      assert.deepEqual(joined, history);
      return { first_history, cursor, pages, counts, invalid_limit_cases: bad_limits.length };
    }
    if (pages < total) page = await cli([...args, "--limit", String(limit), "--cursor", page.next_cursor]);
  }
  assert.fail("Session history pagination did not terminate within its row count");
}

export async function verify_session(cli, database) {
  const post = (ref, command, id = randomUUID(), options) => cli(["session", ref, "--request-id", id], {
    input: JSON.stringify(command), ...options,
  });
  const create = { name: "Synthetic Session" };
  const create_id = randomUUID();
  await cli(["session", randomUUID()], not_found);
  const created = await post("new", create, create_id);
  const ref = uuid(created.session_ref);
  assert.equal(created.state, "created");
  assert.deepEqual(await post("new", create, create_id), created);
  await post("new", { name: "Changed Session" }, create_id, conflict);
  const other = await post("new", { name: "Other synthetic Session" });
  assert.equal(other.state, "created");
  const other_ref = uuid(other.session_ref);
  assert.notEqual(ref, other_ref);

  const read = () => cli(["session", ref]);
  const write = (command, id, options) => post(ref, command, id, options);
  assert.partialDeepStrictEqual(await read(), {
    session_ref: ref, name: create.name, version_ref: null, watches: [], follow_up: [], context: { records: [], links: [] },
  });
  const display = await post(ref, { kind: "system_version", content: {
    trading_logic: "Review the synthetic trend", entry_exit_conditions: "Review a reclaim", position_management: "Discuss only",
  } });
  assert.equal(display.state, "presented");
  const confirmed = await post(ref, display.approve);
  assert.equal(confirmed.state, "confirmed");
  const version_ref = uuid(confirmed.version_ref);
  const binding = await write({ kind: "account_bind", account_ref: "demo-empty" });
  assert.equal(binding.state, "presented");
  assert.equal((await write(binding.approve)).state, "active");

  using db = new DatabaseSync(database, { readOnly: true });
  const watch_status = db.prepare("SELECT status FROM watches WHERE id=? AND session_id=?");
  const wait_for_active = (watch_ref) => wait_for_for_tests(() => watch_status.get(watch_ref, ref)?.status === "active");
  const draft = { kind: "observation", system_version_ref: version_ref, scope: { kind: "session", session_ref: ref }, purpose: "Review the synthetic low" };
  const future = Date.now() + hour;
  await verify_discussion_timer(write, read, db, future);
  const review = { ...draft, condition: "Review later", trigger: { kind: "review", due_at_ms: future } };
  const registered = await post(ref, { kind: "register_watch", args: { kind: "create", draft: review } });
  assert.partialDeepStrictEqual(registered, { state: "registered", revision: 1, registration: "pending" });
  const old_watch = uuid(registered.watch_ref);
  await wait_for_active(old_watch);
  const active = (await read()).watches.find((watch) => watch.watch_ref === old_watch);
  assert.partialDeepStrictEqual(active, { status: "active", capability_status: "available", due_at_ms: future });
  const old_revision = active.revision;
  const existing = await post(ref, { kind: "register_watch", args: { kind: "existing", watch_ref: old_watch } });
  assert.partialDeepStrictEqual(existing, { state: "registered", registration: "registered", watch_ref: old_watch, revision: old_revision });

  const replace = { kind: "replace_watch", args: {
    kind: "observation", watch_ref: old_watch, expected_revision: old_revision, reason: "Use the synthetic replay",
    draft: { ...draft, trigger: { kind: "mark_replay", signal: "btc_hour_reclaim_previous_utc_day_low" } },
  } };
  const replace_id = randomUUID();
  const replacement = await post(ref, replace, replace_id);
  assert.partialDeepStrictEqual(replacement, {
    state: "registered", registration: "pending", previous_watch_ref: old_watch, previous_revision: old_revision + 1,
  });
  const watch_ref = uuid(replacement.watch_ref);
  assert.notEqual(watch_ref, old_watch);
  await wait_for_active(watch_ref);
  assert.deepEqual(await post(ref, replace, replace_id), replacement);
  await post(ref, { ...replace, args: { ...replace.args, reason: "Different reason" } }, replace_id, conflict);
  const listed = await post(ref, { kind: "list_watches" });
  assert.equal(listed.state, "watches");
  assert.ok(listed.text.includes(watch_ref));
  assert.deepEqual((await read()).follow_up, []);

  const early = await post(ref, mark_input(cutoff - 1));
  assert.partialDeepStrictEqual(early, { state: "replayed", triggered: 0, snapshot: { monitoring: false } });
  assert.deepEqual((await read()).follow_up, []);
  const mark = mark_input(cutoff);
  const mark_id = randomUUID();
  const triggered = await post(ref, mark, mark_id);
  assert.partialDeepStrictEqual(triggered, { state: "replayed", triggered: 1, snapshot: {
    monitoring: false, BTC: { hour: { kind: "known", value: { low: "90", close: "110" } },
      previous_utc_day_low: { kind: "known", value: { low: "100" } } },
  } });
  assert.deepEqual(await post(ref, mark, mark_id), triggered);
  assert.partialDeepStrictEqual(await post(ref, mark), { state: "replayed", triggered: 0, snapshot: triggered.snapshot });
  const { follow_up } = await read();
  assert.equal(follow_up.length, 1);
  const [reminder] = follow_up;
  const follow_up_ref = uuid(reminder.input_ref);
  assert.partialDeepStrictEqual(reminder, { semantic_status: "pending", delivery: "sent", event: {
    kind: "observation", watch_ref, system_version_ref: version_ref, trigger_generation: 1, as_of_ms: cutoff,
    source: { record_ref: uuid(triggered.record_ref), revision: 1 }, monitoring: false,
  } });
  assert.ok(reminder.text.includes(draft.purpose));

  const evidence = await verify_evidence(write, read);
  const send = (session_ref, input) => cli(["send", "--scope", `session:${session_ref}`, "--request-id", randomUUID()], { input });
  const sent = await send(ref, "Unstructured synthetic text");
  const other_sent = await send(other_ref, "Unstructured text in the other Session");
  const discussion = { kind: "discuss", follow_up_ref, text: "Review at the next close",
    sources: [evidence], branches: ["Higher close", "Lower close"],
  };
  const discussion_id = randomUUID();
  const discussed = await post(ref, discussion, discussion_id);
  assert.equal(discussed.state, "discussed");
  const receipt_ref = uuid(discussed.record_ref);
  const work_ref = uuid(discussed.work_ref);
  const job = db.prepare("SELECT status FROM jobs WHERE id=? AND kind='context_compaction'");
  await wait_for_for_tests(() => job.get(work_ref)?.status === "succeeded");
  assert.deepEqual(await post(ref, discussion, discussion_id), discussed);
  await post(ref, { ...discussion, branches: ["Changed branch"] }, discussion_id, conflict);
  const history = await read();
  assert.equal(history.version_ref, version_ref);
  assert.deepEqual(history.follow_up, [{ ...reminder, semantic_status: "processed" }]);
  const receipts = history.context.records.filter((record) => record.source === "discussion" && record.kind === "receipt");
  assert.equal(receipts.length, 1);
  assert.partialDeepStrictEqual(receipts, [{ record_ref: receipt_ref, revision: 1, content: discussion }]);
  assert.deepEqual(receipts[0].content.branches, discussion.branches);
  const memories = history.context.records.filter((record) => record.kind === "memory");
  assert.equal(memories.length, 1);
  assert.partialDeepStrictEqual(memories, [{ source: "discussion", revision: 1, content: {
    content: [discussion.text, ...discussion.branches].join("\n"), sources: [{ record_ref: receipt_ref, revision: 1 }],
  } }]);
  const memory_ref = uuid(memories[0].record_ref);
  const links = history.context.links.filter((link) => link.source_record_id === memory_ref || link.source_record_id === receipt_ref);
  assert.deepEqual(links.map(({ source_record_id, relation, target_record_id }) => [source_record_id, relation, target_record_id]), [
    [receipt_ref, "derived_from", evidence.record_ref], [memory_ref, "derived_from", receipt_ref],
  ]);
  assert.equal(history.context.records.filter((record) => record.source === "mark_replay").length, 3);
  const session_scope = db.prepare("SELECT id FROM conversation_scopes WHERE kind='session' AND session_id=?");
  const pending_text = db.prepare("SELECT id FROM inbox_events WHERE scope_id=? AND kind='user_message' AND semantic_status='pending'");
  for (const [session_ref, receipt] of [[ref, sent], [other_ref, other_sent]]) {
    const scope_id = uuid(session_scope.get(session_ref)?.id);
    assert.equal(receipt.scope_ref, scope_id);
    assert.deepEqual(pending_text.all(scope_id).map(({ id }) => id), [receipt.event_ref]);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM agent_runs").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM order_attempts").get().n, 0);
  const session_count = db.prepare("SELECT count(*) AS n FROM trading_sessions").get().n;
  assert.equal(session_count, 2);
  assert.equal(history.watches.length, 3);
  const [, previous, current] = history.watches;
  assert.partialDeepStrictEqual(previous, { watch_ref: old_watch, status: "superseded", trigger_generation: 0 });
  assert.partialDeepStrictEqual(current, { watch_ref, status: "active", trigger_generation: 1 });
  const { first_history, cursor, pages, counts, invalid_limit_cases } = await verify_history_pages(cli, history, other_ref);
  assert.equal(first_history.watches.some((watch) => watch.watch_ref === watch_ref), false,
    "The Watch to cancel must be outside the first page");
  const cancelled = await post(ref, { kind: "cancel_watch", args: {
    kind: "observation", watch_ref, expected_revision: current.revision, reason: "Review finished",
  } });
  assert.partialDeepStrictEqual(cancelled, { state: "cancelled", watch_ref, revision: current.revision + 1 });
  const [final, resumed, fresh] = await wait_for_cli_batch([
    read(),
    cli(["session", ref, "--limit", "100", "--cursor", cursor]),
    cli(["session", ref, "--limit", "100"]),
  ]);
  const cancelled_watch = { watch_ref, status: "cancelled", revision: cancelled.revision };
  assert.partialDeepStrictEqual(final.watches[2], cancelled_watch);
  assert.deepEqual(final.follow_up, history.follow_up);
  assert.deepEqual(final.context, history.context);
  assert.equal(final.events.length, history.events.length + 1);
  assert.deepEqual(final.events.slice(0, -1), history.events);
  assert.equal(resumed.kind, "session_history_page");
  assert.equal(resumed.next_cursor, null);
  assert.partialDeepStrictEqual(resumed.watches.find((watch) => watch.watch_ref === watch_ref), cancelled_watch);
  const frozen = structuredClone(first_history);
  append_page(frozen, resumed);
  const watches = [...first_history.watches, ...final.watches.slice(first_history.watches.length)];
  assert.deepEqual(frozen, { ...history, watches });
  assert.deepEqual(fresh, { ...final, kind: "session_history_page", next_cursor: null });

  console.log(`session exit=0 created=${session_count} missing_exit=9 same_id_replays=4 changed_args_exit=10 conflicts=3`);
  console.log("session watch registered=2 existing=1 replaced=1 cancelled=1 mark_before_cutoff=0 mark_at_cutoff=1 mark_new_id_duplicate=0 follow_up=1 delivery=sent");
  console.log("session timer presented=1 confirmed=1 cancelled=1 reminder=0 proposal=deferred evidence=1 revision=2 stale_revision_refused=1 counterevidence=1");
  console.log("session discussion=1 branches=2 processed_follow_up=1 memory=1 derived_from=2 pending_text=1 other_pending_text=1 agent_runs=0 order_attempts=0");
  const row_counts = Object.entries(counts).map(([key, count]) => `${key}=${count}`).join(" ");
  console.log(`session pages=${pages} ${row_counts} full_match=ok retry=1 cross_session_exit=2 invalid_limit_cases=${invalid_limit_cases} cursor_without_limit_exit=2 excluded_appends=1 live_watch_updates=1`);
}
