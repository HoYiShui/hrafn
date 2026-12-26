import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { simulator_collateral_per_unit, type SimulatorAccount } from "../../src/adapters/exchanges/simulator/protocol.js";
import { Finance } from "../../src/adapters/exchanges/wire.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { episode_operations } from "../../src/trading/episodes.js";
import { execution_operations as execution } from "../../src/trading/execution.js";
import { reconciliation_operations as reconciliation } from "../../src/trading/reconciliation.js";

type Positions = SimulatorAccount["positions"];
type Market = Positions[number]["market"];
type Impact = NonNullable<SimulatorAccount["execution"]["order_impacts"]>[number];
const account_ref = "demo-empty";
const short = (market: Market, quantity: string) => ({ market, side: "short" as const, quantity });

function setup_for_tests(t: TestContext, storage: "memory" | "disk" | { db: DatabaseSync; account_ref: "demo-open" } = "memory") {
  const shared = typeof storage === "object";
  const account_ref = shared ? storage.account_ref : "demo-empty";
  const account_id = `sim-${account_ref}`;
  const directory = storage === "disk" ? mkdtempSync(join(tmpdir(), "episode-")) : null;
  const path = directory ? join(directory, "facts.db") : ":memory:";
  const db = shared ? storage.db : new DatabaseSync(path);
  let worker = db;
  function restart() {
    assert.ok(directory);
    if (worker !== db) worker.close();
    worker = new DatabaseSync(path);
  }
  if (!shared) {
    t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
    t.after(() => {
      if (worker !== db) worker.close();
      db.close();
      if (directory) rmSync(directory, { recursive: true });
    });
    db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  }
  const write = <T>(run: () => T) => run_transaction(db, "write", 1, undefined, run);
  function tick(ms = 1) {
    t.mock.timers.tick(ms);
    return Date.now();
  }
  function record(operation: object) {
    const result = write(() => session_operations.record_session_command.run(db, {
      origin: { channel: "http" }, operation, request_id: randomUUID(), now: tick(), simulate: true,
    }));
    assert.equal(result.kind, "receipt");
    return z.looseObject({ state: z.string(), session_ref: z.uuid() }).parse(JSON.parse(result.json).result);
  }
  const { session_ref } = record({ kind: "create", args: { name: "episode" } });
  function approve(draft: object) {
    const send = (command: unknown) => record({ kind: "command", session_ref, command });
    const view = send(draft);
    assert.equal(view.state, "presented", String(view.reason));
    return send(view.approve);
  }
  const version_ref = z.uuid().parse(approve({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }).version_ref);
  const binding_ref = z.uuid().parse(approve({ kind: "account_bind", account_ref }).binding_ref);
  const binding = { account_ref, session_ref, binding_ref, generation: 1 };
  const impacts: Impact[] = [];
  let positions: Positions = [];
  function account(): SimulatorAccount {
    const available = impacts.reduce((total, impact) => impact.trade.position_effect === "increase"
      ? total.minus(impact.collateral) : total.plus(impact.collateral), new Finance("50000"));
    return { account_id, observed_at_ms: tick(), positions, open_orders: [],
      margin: { kind: "known", value: { asset: "USDC", available: available.toFixed() } },
      execution: { frozen: false, combination: "independent", reducible: positions, order_impacts: impacts,
        accounted_attempt_refs: impacts.map(i => i.client_order_id.slice("synthetic-".length)) } };
  }
  function refresh(next: Positions) {
    positions = next;
    assert.equal(write(() => execution.record_simulated_account.run(db, { binding, account: account() })), true);
  }
  refresh([]);
  function submit(market: Market, quantity: string, position_effect: "increase" | "reduce" = "increase", version = version_ref) {
    const trade: Impact["trade"] = { market, side: position_effect === "increase" ? "sell" : "buy", position_effect };
    const approval = approve({ kind: "order", items: [{ action: "place", ...trade, account_ref, binding_ref,
      system_version_ref: version, quantity: { kind: "absolute", unit: "base", quantity },
      method: { kind: "market" }, protections: [], account_impact: "synthetic" }] });
    assert.equal(approval.state, "approved");
    const [item_ref] = z.tuple([z.uuid()]).parse(approval.item_refs);
    const prepared = write(() => execution.prepare_submission.run(db, {
      item_ref, owner: randomUUID(), binding, account: account(), fault: "normal",
    }));
    assert.equal(prepared?.kind, "prepared");
    const { attempt_ref } = prepared.claim;
    const dispatch = write(() => execution.start_submission.run(db, prepared.claim));
    assert.equal(dispatch?.kind, "dispatch");
    const { client_order_id } = dispatch.request;
    const collateral = (amount: string) => new Finance(amount).times(simulator_collateral_per_unit[market].toString()).toFixed();
    const impact: Impact = { trade, client_order_id, accepted_at_ms: tick(), cumulative_filled: "0",
      remaining_quantity: quantity, collateral: position_effect === "increase" ? collateral(quantity) : "0" };
    const order_id = impacts.push(impact);
    write(() => execution.record_submission_result.run(db, { attempt_ref, result: { kind: "accepted", order_id, duplicate: false } }));
    const fills: { fill_id: string; quantity: string; price: string; executed_at_ms: number }[] = [];
    function defer_fill(amount = quantity, executed_at_ms = tick(), history: "pending" | "unknown" = "pending") {
      const fill_id = `fill-${order_id}-${fills.length + 1}`;
      fills.push({ fill_id, quantity: amount, price: "99.00000000000000000001", executed_at_ms });
      impact.cumulative_filled = new Finance(impact.cumulative_filled).plus(amount).toFixed();
      impact.remaining_quantity = new Finance(quantity).minus(impact.cumulative_filled).toFixed();
      if (position_effect === "reduce") impact.collateral = collateral(impact.cumulative_filled);
      const owner = "reconciler";
      function claim() {
        const job = write(() => reconciliation.claim_reconciliation.run(db, { now: tick(), owner }));
        assert.equal(job?.attempt_ref, attempt_ref);
        return job.generation;
      }
      const first = claim();
      if (history === "unknown") {
        const now = tick();
        write(() => reconciliation.apply_reconciliation.run(db, { attempt_ref, generation: first, now, owner,
          history: { kind: "unknown", observed_at_ms: now } }));
      }
      return () => {
        const generation = history === "unknown" ? claim() : first;
        const now = tick();
        write(() => reconciliation.apply_reconciliation.run(db, { attempt_ref, generation, now, owner, history: {
          kind: "found", observed_at_ms: now, visible_at_ms: now, fills,
          order: { account_id, order_id, client_order_id, quantity, accepted_at_ms: impact.accepted_at_ms,
            cumulative_filled: impact.cumulative_filled, remaining_quantity: impact.remaining_quantity,
            status: impact.remaining_quantity === "0" ? "filled" : "partially_filled", protection: "not_requested" },
        } }));
        assert.ok(db.prepare("SELECT 1 FROM fills WHERE exchange_fill_id=?").get(fill_id));
        return executed_at_ms;
      };
    }
    const fill = (amount?: string, at?: number) => defer_fill(amount, at)();
    return { fill, defer_fill, attempt_ref };
  }
  const episodes = () => db.prepare("SELECT * FROM trading_episodes ORDER BY started_at").all().map(row => z.object({
    id: z.uuid(), status: z.string(), started_at: z.int(), finished_at: z.int().nullable(), pinned_version_id: z.uuid(),
    attribution_record_id: z.uuid(), closure_record_id: z.uuid().nullable(),
  }).parse(row));
  const jobs = () => db.prepare("SELECT * FROM jobs WHERE kind='recap'").all();
  // Reproduce record_fact_attribution's persisted user decision on the submission-only base.
  function attribute(kind: "fill" | "order", attempt: string, episode_ref: string | null) {
    const table = kind === "fill" ? "fills" : "orders";
    const from = kind === "fill" ? "fills f JOIN orders o ON o.id=f.order_id" : "orders f";
    const source = kind === "fill" ? "f.observation_id" : "f.last_observation_id";
    const owner = kind === "fill" ? "o" : "f";
    return write(() => {
      const row = z.object({ id: z.uuid(), revision: z.int(), episode_id: z.uuid().nullable(),
        attribution_record_id: z.uuid().nullable(), record_ref: z.uuid(), observation_revision: z.int(), scope_ref: z.uuid() })
        .parse(db.prepare(`SELECT f.id,f.revision,f.episode_id,f.attribution_record_id,r.id record_ref,
          r.revision observation_revision,c.id scope_ref FROM ${from} JOIN context_records r ON r.id=${source}
          JOIN conversation_scopes c ON c.session_id=f.origin_session_id WHERE ${owner}.attempt_id=?`).get(attempt));
      const fact = kind === "fill" ? { kind, fill_ref: row.id } : { kind, order_ref: row.id };
      const target = episode_ref ? { kind: "episode", episode_ref, disposition: "existing" } : { kind: "unresolved" };
      const prior = { episode_ref: row.episode_id, attribution_record_ref: row.attribution_record_id, revision: row.revision };
      const observation = { record_ref: row.record_ref, revision: row.observation_revision };
      const record = randomUUID(), now = tick();
      db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,schema_version,created_at)
        VALUES (?,'attribution',?,?,?,'user',1,?,1,?)`).run(record, session_ref, account_ref,
        JSON.stringify({ scope_ref: row.scope_ref, binding_ref, generation: 1 }), JSON.stringify({ fact, target, prior,
          revision: row.revision + 1, observation, input_ref: randomUUID(), tool_call_ref: randomUUID(), basis: "manual review" }), now);
      db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
        VALUES (?,?,'derived_from',?,?)`).run(randomUUID(), record, row.record_ref, now);
      assert.equal(db.prepare(`UPDATE ${table} SET episode_id=?,attribution_record_id=?,revision=revision+1
        WHERE id=? AND revision=? AND attribution_source='submission'`).run(episode_ref, record, row.id, row.revision).changes, 1);
      return record;
    });
  }
  const has_work = () => run_transaction(worker, "read", 1, undefined, () => episode_operations.has_episode_work.run(worker, Date.now()));
  const advance = () => run_transaction(worker, "write", 1, undefined, () => episode_operations.advance_episodes.run(worker, undefined));
  function drain() {
    for (let i = 0; i < 20 && has_work(); i++) advance();
    assert.equal(has_work(), false);
  }
  return { db, write, tick, refresh, account, approve, submit, episodes, jobs, version_ref, session_ref, binding_ref,
    binding, drain, advance, has_work, restart, attribute };
}

for (const mode of ["online", "recovery"]) {
  test(`${mode} attributes a reduction recorded before its earlier opening fill`, t => {
    const f = setup_for_tests(t, "disk");
    const publish = f.submit("BTC", "0.02").defer_fill();
    f.refresh([short("BTC", "0.02")]);
    const closed = f.submit("BTC", "0.02", "reduce").fill();
    f.refresh([]);
    f.restart();
    f.write(() => {
      for (let i = 0; i < 10; i++) assert.equal(f.has_work(), false);
    });
    assert.deepEqual(f.episodes(), []);
    const opened = publish();
    if (mode === "recovery") f.restart();
    f.drain();
    assert.deepEqual(f.episodes().map(e => [e.started_at, e.finished_at, e.status]), [[opened, closed, "ended"]]);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills WHERE episode_id=?").get(f.episodes()[0]!.id)?.n, 2);
    f.restart();
    assert.equal(f.has_work(), false);
    assert.equal(f.jobs().length, 1);
  });
}

for (const kind of ["fill", "order"] as const) {
  test(`a user-unresolved ${kind} survives a stale plan and restart`, t => {
    const f = setup_for_tests(t, "disk");
    const open = f.submit("BTC", "0.02");
    open.fill();
    f.refresh([short("BTC", "0.02")]);
    f.restart();
    assert.ok(f.has_work());
    const record = f.attribute(kind, open.attempt_ref, null);
    f.advance();
    assert.deepEqual(f.episodes(), []);
    f.restart();
    f.drain();
    assert.deepEqual(f.episodes(), []);
    assert.ok(f.db.prepare(`SELECT 1 FROM ${kind === "fill" ? "fills" : "orders"} WHERE episode_id IS NULL
      AND attribution_source='submission' AND attribution_record_id=?`).get(record));
  });

  test(`reaffirming the ${kind} preserves native participation and wakes closure`, t => {
    const f = setup_for_tests(t, "disk");
    const opening = f.submit("BTC", "0.02");
    opening.fill();
    f.refresh([short("BTC", "0.02")]);
    const closing = f.submit("BTC", "0.02", "reduce");
    closing.fill();
    f.drain();
    const episode = f.episodes()[0]!;
    const unresolved = f.attribute(kind, closing.attempt_ref, null);
    f.refresh([]);
    f.restart();
    f.drain();
    assert.deepEqual(f.episodes(), [episode]);
    assert.deepEqual(f.jobs(), []);
    assert.ok(f.db.prepare(`SELECT 1 FROM ${kind === "fill" ? "fills" : "orders"} WHERE attribution_record_id=?`).get(unresolved));
    f.attribute(kind, closing.attempt_ref, episode.id);
    f.attribute(kind, closing.attempt_ref, episode.id);
    f.drain();
    assert.equal(f.episodes()[0]?.status, "ended");
    assert.equal(f.jobs().length, 1);
    const evidence = f.db.prepare(`SELECT r.source,r.id FROM jobs j,json_each(j.payload_json,'$.authorized.sources') s
      JOIN context_records r ON r.id=s.value->>'record_ref' WHERE j.kind='recap' ORDER BY s.key`).all();
    assert.deepEqual(evidence.map(row => row.source), ["episode:closure", "episode:participation", "episode:participation"]);
    assert.equal(evidence[1]?.id, episode.attribution_record_id);
  });
}

function insert_unverified_fills(f: ReturnType<typeof setup_for_tests>, count: number) {
  const unverified = f.db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,
    origin_session_id,attribution_source,price,quantity,observation_id,executed_at,recorded_at)
    SELECT ?,account_id,exchange_namespace,?,order_id,origin_session_id,attribution_source,price,quantity,
      observation_id,?,? FROM fills WHERE exchange_fill_id='fill-1-1'`);
  const at = f.tick();
  f.write(() => {
    for (let i = 0; i < count; i++) unverified.run(randomUUID(), `absent-${at}-${i}`, at, at);
  });
}

test("new unverified rows cannot keep a complete flat interval waiting indefinitely", t => {
  const f = setup_for_tests(t, "disk");
  f.submit("BTC", "0.02").fill();
  f.refresh([short("BTC", "0.02")]);
  const closed = f.submit("BTC", "0.02", "reduce").fill();
  f.refresh([]);
  f.restart();
  for (let i = 0; i < 2; i++) {
    assert.ok(f.has_work());
    f.advance();
  }
  for (let i = 0; i < 5 && !f.jobs().length; i++) {
    insert_unverified_fills(f, 40);
    if (f.has_work()) f.advance();
  }
  assert.equal(f.episodes()[0]?.finished_at, closed);
  assert.equal(f.jobs().length, 1);
});

test("the worker reaches later verified fills under concurrent writes and leaves idle polls read-only", t => {
  const f = setup_for_tests(t, "disk");
  f.submit("BTC", "0.02").fill();
  insert_unverified_fills(f, 65);
  f.refresh([short("BTC", "0.02")]);
  f.submit("ETH", "0.2").fill();
  f.restart();
  for (let i = 0; i < 8; i++) {
    f.refresh([short("BTC", "0.02"), short("ETH", "0.2")]);
    if (f.has_work()) f.advance();
  }
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills WHERE episode_id IS NOT NULL").get()?.n, 2);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills WHERE episode_id IS NULL").get()?.n, 65);
  f.write(() => {
    for (let i = 0; i < 8; i++) assert.equal(f.has_work(), false);
  });
});

test("a later order revision can corroborate a fill without appending a new fill or snapshot", t => {
  const f = setup_for_tests(t, "disk");
  const at = f.submit("BTC", "0.02").fill();
  const revise = f.db.prepare("UPDATE orders SET status=?,revision=revision+1");
  revise.run("unknown");
  f.restart();
  assert.equal(f.has_work(), false);
  revise.run("filled");
  f.drain();
  assert.equal(f.episodes()[0]?.started_at, at);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills WHERE episode_id IS NOT NULL").get()?.n, 1);
});

for (const invalid of ["order total", "recording time"]) {
  test(`an invalid ${invalid} cannot stop another Session's episode work`, t => {
    const f = setup_for_tests(t);
    const other = setup_for_tests(t, { db: f.db, account_ref: "demo-open" });
    f.submit("BTC", "0.02").fill();
    f.refresh([short("BTC", "0.02")]);
    f.submit("BTC", "0.02", "reduce").fill();
    if (invalid === "order total") {
      f.drain();
      f.db.exec("UPDATE orders SET filled_quantity='invalid',revision=revision+1");
    } else {
      f.db.exec("UPDATE fills SET recorded_at=9223372036854775807,revision=revision+1");
    }
    f.refresh([]);
    other.submit("ETH", "0.2").fill();
    other.refresh([short("ETH", "0.2")]);
    const closed = other.submit("ETH", "0.2", "reduce").fill();
    other.refresh([]);
    f.drain();
    const ended = f.episodes().filter(e => e.status === "ended");
    assert.deepEqual(ended.map(e => e.finished_at), [closed]);
    assert.deepEqual(f.jobs().map(j => j.dedupe_key), [`recap:${ended[0]!.id}`]);
  });
}

test("idle polls and an unplanned write do not rescan episode evidence", t => {
  const f = setup_for_tests(t);
  f.submit("BTC", "0.02").fill();
  f.drain();
  f.db.setAuthorizer((action, table) => action === constants.SQLITE_READ
    && (table === "fills" || table === "trading_episodes" || table === "context_records")
    ? constants.SQLITE_DENY : constants.SQLITE_OK);
  for (let i = 0; i < 10; i++) assert.equal(f.has_work(), false);
  f.advance();
});

test("an earlier read clock cannot permanently hide an already recorded fill", t => {
  const f = setup_for_tests(t);
  const at = f.submit("BTC", "0.02").fill();
  assert.equal(episode_operations.has_episode_work.run(f.db, at - 1), false);
  f.drain();
  assert.equal(f.episodes()[0]?.started_at, at);
});

test("a flat snapshot committed after the poll timestamp is checked again without another write", t => {
  const f = setup_for_tests(t);
  f.submit("BTC", "0.02").fill();
  f.refresh([short("BTC", "0.02")]);
  f.submit("BTC", "0.02", "reduce").fill();
  f.drain();
  const before = Date.now();
  f.refresh([]);
  assert.equal(episode_operations.has_episode_work.run(f.db, before), false);
  f.drain();
  assert.equal(f.jobs().length, 1);
});

test("a reduction after a verified flat interval cannot attach to the ended participation on recovery", t => {
  const f = setup_for_tests(t, "disk");
  f.submit("BTC", "0.02").fill();
  f.refresh([short("BTC", "0.02")]);
  const closed = f.submit("BTC", "0.02", "reduce").fill();
  f.refresh([]);
  f.refresh([short("ETH", "0.2")]);
  const later = f.submit("ETH", "0.2", "reduce").fill();
  f.refresh([]);
  f.restart();
  f.drain();
  assert.equal(f.episodes()[0]?.finished_at, closed);
  assert.equal(f.jobs().length, 1);
  assert.equal(f.db.prepare("SELECT episode_id FROM fills WHERE executed_at=?").get(later)?.episode_id, null);
});

for (const unknown of ["order", "fill", "position"] as const) {
  test(`a new ${unknown} of uncertain attribution on another market blocks closure`, t => {
    const f = setup_for_tests(t);
    f.submit("BTC", "0.02").fill();
    f.refresh([short("BTC", "0.02")]);
    f.drain();
    if (unknown !== "position") {
      const eth = f.submit("ETH", "0.2");
      eth.fill();
      f.attribute(unknown, eth.attempt_ref, null);
    }
    f.refresh([short("BTC", "0.02"), short("ETH", "0.2")]);
    f.submit("BTC", "0.02", "reduce").fill();
    f.refresh([short("ETH", "0.2")]);
    f.drain();
    assert.equal(f.episodes()[0]?.status, "ongoing");
    assert.deepEqual(f.jobs(), []);
  });
}

for (const when of ["before", "after"]) {
  test(`an ETH fill ${when} BTC entry with unknown history keeps the episode open until ETH exits`, t => {
    const f = setup_for_tests(t, "disk");
    const btc = short("BTC", "0.02"), eth = short("ETH", "0.2"), external = short("SOL", "1");
    f.refresh([external]);
    function enter_btc() {
      const at = f.submit("BTC", "0.02").fill();
      f.refresh(when === "before" ? [external, eth, btc] : [external, btc]);
      return at;
    }
    const btc_at = when === "after" ? enter_btc() : null;
    const order = f.submit("ETH", "0.2");
    const eth_at = f.tick();
    const reconcile = order.defer_fill("0.2", eth_at, "unknown");
    f.refresh(when === "before" ? [external, eth] : [external, eth, btc]);
    const opened = btc_at ?? enter_btc();
    f.submit("BTC", "0.02", "reduce").fill();
    f.refresh([external, eth]);
    assert.equal(f.db.prepare("SELECT status FROM orders WHERE attempt_id=?").get(order.attempt_ref)?.status, "unknown");
    assert.ok(f.db.prepare(`SELECT 1 FROM context_records r,json_each(r.content_json,'$.execution.order_impacts') i
      WHERE r.source='synthetic' AND r.observed_at=? AND i.value->>'client_order_id'=?
        AND i.value->>'cumulative_filled'='0.2' AND i.value->>'collateral'='500'`).get(Date.now(), `synthetic-${order.attempt_ref}`));
    f.restart();
    f.drain();
    assert.deepEqual(f.jobs(), []);
    assert.deepEqual(f.episodes().map(e => [e.status, e.started_at]), [["ongoing", opened]]);
    const id = f.episodes()[0]!.id;
    f.tick(250);
    reconcile();
    f.drain();
    assert.deepEqual(f.jobs(), []);
    assert.deepEqual(f.episodes().map(e => [e.id, e.status, e.started_at]), [[id, "ongoing", Math.min(opened, eth_at)]]);
    const closed = f.submit("ETH", "0.2", "reduce").fill();
    f.refresh([external]);
    f.restart();
    f.drain();
    assert.deepEqual(f.episodes().map(e => [e.id, e.status, e.finished_at]), [[id, "ended", closed]]);
    assert.equal(f.db.prepare("SELECT count(*) n FROM fills WHERE episode_id=?").get(id)?.n, 4);
    assert.deepEqual(f.jobs().map(j => j.dedupe_key), [`recap:${id}`]);
  });
}

test("an unresolved fill that contradicts a flat snapshot cannot be ignored", t => {
  const f = setup_for_tests(t);
  f.submit("BTC", "0.02").fill();
  f.refresh([short("BTC", "0.02")]);
  f.drain();
  const exit = f.submit("BTC", "0.02", "reduce");
  f.refresh([short("BTC", "0.02")]);
  const eth = f.submit("ETH", "0.2");
  const publish = exit.defer_fill();
  eth.fill();
  f.attribute("fill", eth.attempt_ref, null);
  publish();
  const account = f.account();
  account.positions = [];
  account.execution.reducible = [];
  account.execution.order_impacts = account.execution.order_impacts?.filter(i => i.trade.market !== "ETH") ?? [];
  assert.ok(execution.record_simulated_account.run(f.db, { binding: f.binding, account }));
  f.drain();
  assert.equal(f.episodes()[0]?.status, "ongoing");
  assert.deepEqual(f.jobs(), []);
});

test("an unresolved second market cannot disappear from an otherwise flat episode", t => {
  const f = setup_for_tests(t);
  f.submit("BTC", "0.02").fill();
  f.refresh([short("BTC", "0.02")]);
  const eth = f.submit("ETH", "0.2");
  eth.fill();
  f.refresh([short("BTC", "0.02"), short("ETH", "0.2")]);
  f.drain();
  f.attribute("fill", eth.attempt_ref, null);
  f.submit("BTC", "0.02", "reduce").fill();
  f.refresh([short("ETH", "0.2")]);
  f.drain();
  assert.equal(f.episodes()[0]?.status, "ongoing");
  assert.deepEqual(f.jobs(), []);
});

test("confirming an opening fill twice keeps its original recap evidence after restart", t => {
  const f = setup_for_tests(t, "disk");
  const open = f.submit("BTC", "0.02");
  open.fill();
  f.refresh([short("BTC", "0.02")]);
  f.drain();
  const episode = f.episodes()[0]!;
  f.attribute("fill", open.attempt_ref, episode.id);
  const decision = f.attribute("fill", open.attempt_ref, episode.id);
  f.submit("BTC", "0.02", "reduce").fill();
  f.refresh([]);
  f.restart();
  f.drain();
  assert.equal(f.episodes()[0]?.status, "ended");
  assert.ok(f.db.prepare("SELECT 1 FROM fills WHERE attribution_record_id=? AND episode_id=?").get(decision, episode.id));
  assert.ok(f.db.prepare(`SELECT 1 FROM jobs j,json_each(j.payload_json,'$.authorized.sources') s
    WHERE j.kind='recap' AND s.value->>'record_ref'=?`).get(episode.attribution_record_id));
});

test("an earlier reduction of external exposure cannot backdate a later episode", t => {
  const f = setup_for_tests(t, "disk");
  f.refresh([short("BTC", "0.02")]);
  f.submit("BTC", "0.02", "reduce").fill();
  f.refresh([]);
  const started = f.submit("ETH", "0.2").fill();
  f.drain();
  f.restart();
  f.drain();
  assert.equal(f.episodes()[0]?.started_at, started);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills WHERE episode_id IS NULL").get()?.n, 1);
});

for (const when of ["at release", "after replacement"]) {
  test(`old order executed ${when} retains its source and stays unassigned`, t => {
    const f = setup_for_tests(t, "disk");
    const order = f.submit("BTC", "0.02");
    assert.equal(f.approve({ kind: "account_unbind", binding_ref: f.binding_ref }).state, "closing");
    const released = f.tick();
    f.write(() => session_operations.release_binding.run(f.db, { binding: f.binding, exited: 1, instance: randomUUID(), now: released }));
    assert.equal(f.approve({ kind: "account_bind", account_ref }).generation, 2);
    const at = order.fill("0.02", when === "at release" ? released : f.tick());
    f.drain();
    f.restart();
    f.drain();
    assert.deepEqual(f.episodes(), []);
    assert.ok(f.db.prepare(`SELECT 1 FROM fills f JOIN orders o ON f.order_id=o.id JOIN order_attempts a ON a.id=o.attempt_id
      WHERE f.executed_at=? AND f.origin_session_id=? AND a.binding_id=? AND f.episode_id IS NULL AND o.episode_id IS NULL`)
      .get(at, f.session_ref, f.binding_ref));
  });
}

for (const conflict of ["native time", "recorded time"]) {
  test(`a conflicting ${conflict} cannot start an episode`, t => {
    const f = setup_for_tests(t);
    f.submit("BTC", "0.02").fill();
    const change = conflict === "native time" ? "executed_at=executed_at+1" : "recorded_at=executed_at-1";
    f.db.exec(`UPDATE fills SET ${change},revision=revision+1`);
    f.drain();
    assert.deepEqual(f.episodes(), []);
  });
}

test("only confirmed fills start participation and concurrent entries share the pinned episode", t => {
  const f = setup_for_tests(t);
  const btc = f.submit("BTC", "0.02");
  assert.equal(f.has_work(), false);
  assert.deepEqual(f.episodes(), []);
  const started_at = btc.fill();
  f.refresh([short("BTC", "0.02")]);
  f.submit("ETH", "0.2").fill();
  f.refresh([short("BTC", "0.02"), short("ETH", "0.2")]);
  assert.equal(f.has_work(), true);
  f.drain();
  assert.equal(f.episodes().length, 1);
  const [episode] = f.episodes();
  assert.ok(episode);
  assert.equal(episode.status, "ongoing");
  assert.equal(episode.started_at, started_at);
  assert.equal(episode.pinned_version_id, f.version_ref);
  for (const table of ["orders", "fills"]) {
    assert.equal(f.db.prepare(`SELECT count(*) n FROM ${table} WHERE episode_id=? AND attribution_source='submission'
      AND origin_session_id=? AND attribution_record_id IS NOT NULL`).get(episode.id, f.session_ref)?.n, 2);
  }
  assert.deepEqual(f.jobs(), []);
});

test("partial exits, one flat market and stale snapshots wait, all flat commits one fixed recap despite remaining orders", t => {
  const f = setup_for_tests(t);
  const btc = short("BTC", "0.02"), eth = short("ETH", "0.2");
  f.submit("BTC", "0.04").fill("0.02");
  f.refresh([btc]);
  f.submit("ETH", "0.2").fill();
  f.refresh([btc, eth]);
  f.drain();
  const [episode] = f.episodes();
  assert.ok(episode);
  function ongoing() {
    f.drain();
    assert.deepEqual(f.episodes(), [episode]);
    assert.deepEqual(f.jobs(), []);
  }
  f.submit("BTC", "0.01", "reduce").fill();
  f.refresh([short("BTC", "0.01"), eth]);
  ongoing();
  f.submit("BTC", "0.01", "reduce").fill();
  f.refresh([eth]);
  ongoing();
  const closed_at = f.submit("ETH", "0.2", "reduce").fill();
  ongoing();
  f.refresh([]);
  f.tick(30_001);
  ongoing();
  f.refresh([]);
  assert.equal(f.has_work(), true);
  f.db.exec(`CREATE TEMP TRIGGER fail_recap BEFORE INSERT ON jobs WHEN NEW.kind='recap'
    BEGIN SELECT RAISE(ABORT,'forced rollback'); END`);
  assert.throws(f.advance, /forced rollback/);
  assert.deepEqual(f.episodes(), [episode]);
  assert.deepEqual(f.jobs(), []);
  assert.equal(f.db.prepare("SELECT count(*) n FROM context_records WHERE source='episode:closure'").get()?.n, 0);
  f.db.exec("DROP TRIGGER fail_recap");
  f.drain();
  f.advance();
  assert.equal(f.jobs().length, 1);
  const [ended] = f.episodes();
  assert.ok(ended?.closure_record_id);
  assert.equal(ended.id, episode.id);
  assert.equal(ended.status, "ended");
  assert.equal(ended.finished_at, closed_at);
  assert.equal(f.db.prepare("SELECT count(*) n FROM orders WHERE status='partially_filled' AND episode_id=?").get(ended.id)?.n, 1);
  const job = f.db.prepare(`SELECT j.payload_json FROM jobs j JOIN conversation_scopes c ON c.id=j.scope_id
    WHERE j.kind='recap' AND j.status='queued' AND j.dedupe_key=? AND c.session_id=?`).get(`recap:${episode.id}`, f.session_ref);
  const payload = JSON.parse(z.string().parse(job?.payload_json));
  const sources = z.array(z.object({ record_ref: z.uuid(), revision: z.int() })).parse(payload.authorized.sources);
  assert.deepEqual(payload, { job_kind: "recap", product_kind: "recap", format: "episode_review", authorized: {
    kind: "recap", episode_refs: [episode.id], target: { kind: "create" }, sources,
  } });
  const ids = new Set(sources.map(s => s.record_ref));
  assert.ok(ids.has(episode.attribution_record_id));
  assert.ok(ids.has(ended.closure_record_id));
  assert.equal(ids.size, sources.length);
  for (const source of sources) {
    assert.ok(f.db.prepare(`SELECT 1 FROM context_records r WHERE r.id=? AND r.revision=? AND r.session_id=?
      AND r.account_id IS NULL AND r.kind='attribution' AND NOT EXISTS (SELECT 1 FROM context_records WHERE supersedes_id=r.id)`)
      .get(source.record_ref, source.revision, f.session_ref));
  }
  assert.ok(f.db.prepare(`SELECT 1 FROM context_links l JOIN context_records r ON r.id=l.target_record_id
    WHERE l.source_record_id=? AND l.relation='derived_from' AND r.source='synthetic' AND r.account_id=?
      AND r.session_id=? AND r.observed_at>=?`).get(ended.closure_record_id, account_ref, f.session_ref, closed_at));
  assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("an observation in the closing millisecond can precede the final fill", t => {
  const f = setup_for_tests(t);
  const btc = short("BTC", "0.02");
  f.submit("BTC", "0.02").fill();
  f.refresh([btc]);
  const exit = f.submit("BTC", "0.02", "reduce");
  f.refresh([btc]);
  const closed = exit.fill("0.02", Date.now());
  f.drain();
  assert.deepEqual(f.episodes().map(e => e.status), ["ongoing"]);
  assert.deepEqual(f.jobs(), []);
  f.refresh([]);
  const flat = Date.now();
  f.drain();
  assert.equal(f.episodes()[0]?.finished_at, closed);
  assert.equal(f.jobs().length, 1);
  assert.equal(f.db.prepare(`SELECT r.observed_at FROM context_links l JOIN context_records r ON r.id=l.target_record_id
    WHERE l.source_record_id=?`).get(f.episodes()[0]!.closure_record_id)?.observed_at, flat);
});

for (const conflict of ["regression", "fraction of a fill"]) {
  test(`a same-millisecond ${conflict} in cumulative impact cannot prove closure`, t => {
    const f = setup_for_tests(t);
    const open = f.submit("BTC", "0.02");
    const at = open.fill();
    const account = f.account();
    const impact = account.execution.order_impacts![0]!;
    const record = (quantity: string) => {
      const positions = quantity === "0" ? [] : [short("BTC", quantity)];
      const remaining_quantity = new Finance("0.02").minus(quantity).toFixed();
      assert.ok(execution.record_simulated_account.run(f.db, { binding: f.binding, account: { ...account,
        observed_at_ms: at, positions, execution: { ...account.execution, reducible: positions,
          order_impacts: [{ ...impact, cumulative_filled: quantity, remaining_quantity }] } } }));
    };
    if (conflict === "regression") record("0.02");
    record(conflict === "regression" ? "0" : "0.01");
    f.refresh([short("BTC", "0.02")]);
    f.submit("BTC", "0.02", "reduce").fill();
    f.refresh([]);
    f.drain();
    assert.deepEqual(f.episodes().map(e => e.status), ["ongoing"]);
    assert.deepEqual(f.jobs(), []);
  });
}

for (const conflict of [false, true]) {
  test(`long history replay checks every intervening order impact (conflict=${conflict})`, t => {
    const f = setup_for_tests(t);
    f.submit("BTC", "0.02").fill();
    f.refresh([short("BTC", "0.02")]);
    const sample = f.db.prepare(`SELECT id FROM context_records WHERE source='synthetic' ORDER BY rowid DESC LIMIT 1`).get();
    const source = z.uuid().parse(sample?.id);
    const copy = f.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,
      content_json,schema_version,observed_at,created_at) SELECT ?,kind,session_id,account_id,scope_json,source,revision,
      CASE WHEN ? THEN json_set(content_json,'$.execution.order_impacts[0].remaining_quantity','0.02') ELSE content_json END,
      schema_version,?,? FROM context_records WHERE id=?`);
    const count = 1_000;
    f.write(() => {
      for (let i = 0; i < count; i++) {
        const at = f.tick();
        assert.equal(copy.run(randomUUID(), conflict && i === count / 2 ? 1 : 0, at, at, source).changes, 1);
      }
    });
    const closed = f.submit("BTC", "0.02", "reduce").fill();
    f.refresh([]);
    f.submit("ETH", "0.2").fill();
    f.tick(31_000);
    f.refresh([short("ETH", "0.2")]);
    const start = performance.now();
    f.drain();
    const elapsed = performance.now() - start;
    assert.deepEqual(f.episodes().map(e => e.finished_at), conflict ? [null] : [closed, null]);
    assert.equal(f.jobs().length, conflict ? 0 : 1);
    t.diagnostic(`Replay including attribution and closure over ${count} extra observations took ${elapsed.toFixed(2)} ms`);
  });
}

test("split fills reconcile once with the cumulative order and preserve an unrelated external position", t => {
  const f = setup_for_tests(t);
  const external = short("SOL", "1");
  f.refresh([external]);
  assert.equal(f.has_work(), false);
  const order = f.submit("BTC", "0.02");
  order.fill("0.00999999999999999999");
  f.refresh([external, short("BTC", "0.00999999999999999999")]);
  f.drain();
  f.tick(1000);
  order.fill("0.01000000000000000001");
  f.refresh([external, short("BTC", "0.02")]);
  f.submit("BTC", "0.02", "reduce").fill();
  f.refresh([external]);
  f.drain();
  assert.equal(f.episodes()[0]?.status, "ended");
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills WHERE episode_id IS NOT NULL").get()?.n, 3);
  assert.equal(f.jobs().length, 1);
});

for (const reason of ["external change", "preexisting same-side exposure", "missing order impacts", "uncorroborated flat"] as const) {
  test(`a flat snapshot cannot resolve ${reason}`, t => {
    const f = setup_for_tests(t);
    if (reason === "preexisting same-side exposure") f.refresh([short("BTC", "1")]);
    f.submit("BTC", "0.02").fill();
    f.refresh([short("BTC", reason === "preexisting same-side exposure" ? "1.02" : "0.02")]);
    f.drain();
    if (reason === "external change") {
      f.refresh([short("BTC", "0.02000000000000000001")]);
      f.refresh([short("BTC", "0.02")]);
    }
    if (reason !== "uncorroborated flat") f.submit("BTC", "0.02", "reduce").fill();
    if (reason === "missing order impacts") {
      const account = f.account();
      account.positions = [];
      account.execution.reducible = [];
      delete account.execution.order_impacts;
      assert.ok(execution.record_simulated_account.run(f.db, { binding: f.binding, account }));
    } else f.refresh([]);
    f.drain();
    assert.equal(f.episodes()[0]?.status, "ongoing");
    assert.deepEqual(f.jobs(), []);
    const before = f.db.prepare("SELECT total_changes() n").get()?.n;
    for (let i = 0; i < 10; i++) assert.equal(f.has_work(), false);
    f.advance();
    assert.equal(f.db.prepare("SELECT total_changes() n").get()?.n, before);
  });
}

test("a fill reported the next day uses its execution time and original generation, never the replacement's flat snapshot", t => {
  const f = setup_for_tests(t, "disk");
  const order = f.submit("BTC", "0.02");
  const at = f.tick();
  assert.equal(f.approve({ kind: "account_unbind", binding_ref: f.binding_ref }).state, "closing");
  f.write(() => session_operations.release_binding.run(f.db, { binding: f.binding, exited: 1, instance: randomUUID(), now: f.tick() }));
  const replacement = f.approve({ kind: "account_bind", account_ref });
  assert.equal(replacement.generation, 2);
  f.tick(86_400_000);
  order.fill("0.02", at);
  const binding = { ...f.binding, binding_ref: replacement.binding_ref, generation: 2 };
  assert.ok(execution.record_simulated_account.run(f.db, { binding, account: f.account() }));
  f.restart();
  f.drain();
  assert.ok(f.db.prepare(`SELECT 1 FROM fills f JOIN context_records r ON r.id=f.observation_id
    WHERE f.executed_at=? AND f.recorded_at>=? AND r.content_json->>'$.fills[0].executed_at_ms'=f.executed_at`)
    .get(at, at + 86_400_000));
  assert.equal(f.episodes()[0]?.started_at, at);
  assert.equal(f.episodes()[0]?.status, "ongoing");
  assert.equal(f.db.prepare(`SELECT json_extract(r.scope_json,'$.binding_ref') b FROM fills f
    JOIN context_records r ON r.id=f.attribution_record_id`).get()?.b, f.binding_ref);
  assert.deepEqual(f.jobs(), []);
});

test("later execution of an old remaining order keeps its original source and awaits review", t => {
  const f = setup_for_tests(t);
  const order = f.submit("BTC", "0.04");
  order.fill("0.02");
  f.refresh([short("BTC", "0.02")]);
  f.submit("BTC", "0.02", "reduce").fill();
  f.refresh([]);
  f.drain();
  const prior = f.episodes();
  assert.equal(prior[0]?.status, "ended");
  f.tick(1000);
  order.fill("0.02");
  f.refresh([short("BTC", "0.02")]);
  f.drain();
  assert.deepEqual(f.episodes(), prior);
  assert.equal(f.jobs().length, 1);
  const late = f.db.prepare(`SELECT f.episode_id,f.origin_session_id,o.episode_id original FROM fills f
    JOIN orders o ON f.order_id=o.id ORDER BY f.rowid DESC LIMIT 1`).get();
  assert.equal(late?.episode_id, null);
  assert.equal(late?.origin_session_id, f.session_ref);
  assert.equal(late?.original, prior[0]?.id);
});

test("pending recap does not block a new episode and a future-only upgrade cannot repin an in-flight trade", t => {
  const f = setup_for_tests(t);
  f.submit("BTC", "0.02").fill();
  f.refresh([short("BTC", "0.02")]);
  f.submit("BTC", "0.02", "reduce").fill();
  f.refresh([]);
  f.drain();
  const [ended] = f.episodes();
  assert.ok(ended);
  const order = f.submit("ETH", "0.2");
  const update = f.approve({ kind: "system_version", completed_episode_refs: [ended.id],
    content: { trading_logic: "new", entry_exit_conditions: "new", position_management: "new" } });
  const next = z.uuid().parse(update.version_ref);
  assert.notEqual(next, f.version_ref);
  order.fill();
  f.refresh([short("ETH", "0.2")]);
  f.drain();
  assert.equal(f.episodes()[1]?.pinned_version_id, f.version_ref);
  f.submit("ETH", "0.2", "reduce").fill();
  f.refresh([]);
  f.drain();
  f.submit("SOL", "1", "increase", next).fill();
  f.drain();
  assert.deepEqual(f.episodes()[0], ended);
  assert.deepEqual(f.episodes().map(e => e.pinned_version_id), [f.version_ref, f.version_ref, next]);
  assert.deepEqual(f.jobs().map(job => job.status), ["queued", "queued"]);
});

for (const delay of [31_000, 7 * 86_400_000]) {
  test(`recovery preserves the recorded flat boundary after ${delay} ms and a refresh`, t => {
    const f = setup_for_tests(t, "disk");
    const opened = f.submit("BTC", "0.02").fill();
    f.refresh([short("BTC", "0.02")]);
    const closed = f.submit("BTC", "0.02", "reduce").fill();
    f.refresh([]);
    const flat = Date.now();
    const next = f.submit("ETH", "0.2").fill();
    f.tick(delay);
    f.restart();
    f.refresh([short("ETH", "0.2")]);
    f.drain();
    f.restart();
    f.drain();
    const episodes = f.episodes();
    assert.deepEqual(episodes.map(e => [e.status, e.started_at, e.finished_at]),
      [["ended", opened, closed], ["ongoing", next, null]]);
    assert.deepEqual(f.db.prepare("SELECT episode_id FROM fills ORDER BY executed_at").all().map(r => r.episode_id),
      [episodes[0]!.id, episodes[0]!.id, episodes[1]!.id]);
    assert.deepEqual(f.jobs().map(j => j.dedupe_key), [`recap:${episodes[0]!.id}`]);
    assert.equal(f.db.prepare(`SELECT r.observed_at FROM context_links l JOIN context_records r ON r.id=l.target_record_id
      WHERE l.source_record_id=? AND l.relation='derived_from'`).get(episodes[0]!.closure_record_id)?.observed_at, flat);
  });
}

test("a flat observation already stale at insertion cannot establish a historical boundary", t => {
  const f = setup_for_tests(t);
  f.submit("BTC", "0.02").fill();
  f.refresh([short("BTC", "0.02")]);
  f.submit("BTC", "0.02", "reduce").fill();
  const { observed_at_ms, execution: impacts, margin, open_orders } = f.account();
  const now = f.tick(30_001);
  f.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
    schema_version,observed_at,created_at) VALUES (?,'observation',?,?,?,'synthetic',1,?,1,?,?)`)
    .run(randomUUID(), f.session_ref, account_ref, JSON.stringify({ binding_ref: f.binding_ref, generation: 1, simulator: true }),
      JSON.stringify({ positions: [], execution: { ...impacts, reducible: [] }, margin, open_orders }), observed_at_ms, now);
  f.refresh([]);
  f.submit("ETH", "0.2").fill();
  f.refresh([short("ETH", "0.2")]);
  f.drain();
  assert.deepEqual(f.episodes().map(e => e.status), ["ongoing"]);
  assert.deepEqual(f.jobs(), []);
});

test("recovery separates independently verified flat intervals before attributing later fills", t => {
  const f = setup_for_tests(t);
  f.submit("BTC", "0.02").fill();
  f.refresh([short("BTC", "0.02")]);
  const close = f.submit("BTC", "0.02", "reduce").fill();
  f.refresh([]);
  const next = f.submit("ETH", "0.2").fill();
  f.refresh([short("ETH", "0.2")]);
  f.drain();
  assert.deepEqual(f.episodes().map(e => e.status), ["ended", "ongoing"]);
  assert.equal(f.episodes()[0]?.finished_at, close);
  assert.equal(f.episodes()[1]?.started_at, next);
  assert.equal(f.jobs().length, 1);
});
