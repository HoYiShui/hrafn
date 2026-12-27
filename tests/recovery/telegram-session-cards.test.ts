import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { parse_session_reply } from "../../src/contracts/conversation.js";
import { build_session_model_tools } from "../../src/agent/prompt/session-tools.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { telegram_card_lifetime_ms } from "../../src/trading/session-proposals.js";

const target = { channel: "telegram", chat_id: "-111", topic: { kind: "topic", topic_id: "25" } };
const source = "telegram:123", user_id = "42";
const system = { kind: "system_version", content: { trading_logic: "趋势", entry_exit_conditions: "突破入场，失效退出", position_management: "一成" } };
const watch = { kind: "register_watch", draft: { kind: "observation", purpose: "观察趋势", condition: "收盘突破",
  trigger: { kind: "candle_close", instrument: "BTC", interval: "1h" } } };

function create_session_for_tests(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  const ops = { ...database_operations, ...session_operations };
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  function command(operation: object, actor = user_id, now = Date.now()) {
    const response = execute(ops.record_session_command, { operation, origin: { channel: "telegram", source, user_id: actor,
      target, raw: "synthetic" }, request_id: randomUUID(), now });
    assert.equal(response.kind, "receipt");
    return JSON.parse(response.json).result;
  }
  const session_ref = z.uuid().parse(command({ kind: "create", args: { name: "测试交易" } }).session_ref);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const core = { core_instance: randomUUID(), api_enabled: true, telegram: { source, chats: [target.chat_id], users: [user_id, "43"] } };
  function turn(text: string, reply_to?: string) {
    const result = execute(ops.record_inbound_event, { received_at: Date.now(), authorization: { scope_ref, source, principal: { kind: "user", id: user_id } },
      event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify({ target, text, reply_to }) } });
    assert.equal(result.kind, "accepted");
    const claim = execute(ops.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60000 });
    assert.ok(claim);
    const { scope, run_ref, claim_generation } = claim;
    const work = { scope, run_ref, claim_generation };
    return function call(name: string, input: object) {
      const access = execute(ops.get_session_access, { ...core, work });
      const step = execute(ops.prepare_run_step, { claim, model: { provider: "anthropic", model: "synthetic", access } });
      assert.equal(step.kind, "model");
      const response_json = JSON.stringify({ model: "synthetic", role: "assistant", type: "message", id: randomUUID(),
        usage: { input_tokens: 5, output_tokens: 8 }, stop_reason: "tool_use", content: [{ type: "tool_use", name, id: "tool", input }] });
      const batch = execute(ops.record_model_reply, { claim, model_call_ref: step.model_call_ref,
        reply: { response_json, tools: parse_session_reply(response_json).tools } });
      const call = batch?.tools[0];
      assert.ok(call);
      const request = { kind: "session_tool", tool_name: name, args: JSON.parse(call.args_json), host: { ...work,
        core_instance: core.core_instance, input_ref: result.event_ref, tool_call_ref: call.tool_call_ref, model_call_ref: step.model_call_ref } };
      execute(ops.register_session_tool, { ...core, request });
      const receipt = execute(ops.commit_session_tool, { ...core, request });
      execute(ops.record_step_completion, { claim, model_call_ref: step.model_call_ref });
      if (receipt.outcome.kind === "accepted" && "message_ref" in receipt.outcome.value) execute(ops.finalize_run_if_idle, claim);
      return receipt.outcome;
    };
  }
  let remote = 100;
  function present(draft: object, replaces_view_ref?: string) {
    const call = turn(replaces_view_ref ? "改一下参数" : "请帮我安排");
    const options = call("get_session_options", {});
    assert.equal(options.kind, "accepted");
    assert.ok(z.object({ session_data: z.object({ health: z.object({ core: z.literal("ready"),
      current_message_received: z.literal(true) }) }) }).safeParse(options.value).success);
    const receipt = call("present_session_proposal", { draft, replaces_view_ref });
    assert.equal(receipt.kind, "accepted");
    const { message_ref, view_ref } = z.object({ message_ref: z.uuid(), view_ref: z.uuid() }).parse(receipt.value);
    return deliver(message_ref, view_ref);
  }
  function deliver(message_ref: string, view_ref: string) {
    const owner = randomUUID(), now = Date.now();
    const message_id = ++remote;
    for (;;) {
      const delivery = execute(ops.claim_outbox_message, { owner, now });
      assert.ok(delivery);
      const key = { id: delivery.id, owner, claim_generation: delivery.claim_generation };
      const matched = delivery.id === message_ref;
      if (matched) {
        assert.equal(execute(ops.is_outbox_claim_current, { ...key, source, users: [user_id] }), true);
        assert.equal(JSON.parse(delivery.content_json).session_view, view_ref);
      }
      execute(ops.record_outbox_outcome, { ...key, now, outcome: matched ? { kind: "sent", remote_id: String(message_id) } : { kind: "cancelled" } });
      if (matched) break;
    }
    return { view_ref, message_id };
  }
  const click = (card: object, decision = "approve", actor = user_id, now = Date.now()) =>
    command({ kind: "button", session_ref, decision, ...card }, actor, now);
  return { db, turn, present, click, deliver };
}

test("Telegram cannot turn a reply to a delivered actionable order into an approval", t => {
  const { db, turn, present, click, deliver } = create_session_for_tests(t);
  const version = click(present(system));
  assert.equal(click(present({ kind: "account_bind", account_ref: "demo-open" })).state, "active");
  const proposed = turn("拟一笔买入减仓 BTC 的订单")("create_proposal", { items: [{ kind: "order", intent: {
    action: "place", market: "BTC", system_version_ref: version.version_ref, side: "buy", position_effect: "reduce",
    quantity: { kind: "absolute", quantity: "0.125", unit: "base" }, method: { kind: "market" }, protections: [], account_impact: "未知",
  } }] });
  assert.equal(proposed.kind, "accepted");
  const { message_ref, approve } = z.object({ message_ref: z.uuid(), approve: z.object({ args: z.object({ view_ref: z.uuid(),
    item_refs: z.array(z.uuid()), decision: z.literal("approve") }) }) }).parse(proposed.value);
  const card = deliver(message_ref, approve.args.view_ref);
  const call = turn("就按你说的，全部批准", String(card.message_id));
  assert.equal(call("record_order_confirmation", { choices: [approve.args] }).kind, "rejected");
  assert.equal(call("record_order_confirmation", approve.args).kind, "rejected");
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions WHERE view_id=?").get(card.view_ref)?.n, 0);
  assert.equal(db.prepare("SELECT status FROM proposal_items WHERE kind='order'").get()?.status, "proposed");
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

test("Telegram Session rejects model decisions even for explicit quoted approval and hides HTTP-only tools", t => {
  const telegram = build_session_model_tools("telegram", false).map(tool => tool.name);
  const http = build_session_model_tools("http", false).map(tool => tool.name);
  for (const name of ["record_order_confirmation", "register_watch", "cancel_watch"]) {
    assert.ok(!telegram.includes(name) && http.includes(name));
  }
  assert.ok(!telegram.includes("record_fact_attribution") && telegram.includes("create_proposal"));
  const { db, turn } = create_session_for_tests(t);
  const call = turn("引用原消息，确认全部订单 /attribute");
  const refused = call("record_order_confirmation", { choices: [{ view_ref: randomUUID(), item_refs: [randomUUID()], decision: "approve" }] });
  assert.equal(refused.kind, "rejected");
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 0);
  assert.equal(call("get_account_facts", {}).kind, "accepted");
  assert.equal(call("read_recap", { episode_refs: [randomUUID(), randomUUID()] }).kind, "accepted");
});

test("Telegram revises a sealed binding card, checks actor and applies only once", t => {
  const { db, present, click } = create_session_for_tests(t);
  const first = present({ kind: "account_bind", account_ref: "demo-open" });
  const next = present({ kind: "account_bind", account_ref: "demo-empty" });
  assert.equal(click(first).state, "refused");
  assert.equal(click(next, "approve", "43").state, "refused");
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
  const confirmed = click(next);
  assert.equal(confirmed.state, "active");
  assert.equal(click(next).state, "refused");
  assert.equal(db.prepare("SELECT account_id FROM account_bindings").get()?.account_id, "demo-empty");
  const unbind = present({ kind: "account_unbind", binding_ref: confirmed.binding_ref });
  assert.equal(db.prepare("SELECT status FROM account_bindings").get()?.status, "active");
  assert.equal(click(unbind).state, "closing");
});

test("Telegram system and observation cards protect edits, rejection, expiry, create and cancellation", t => {
  const { db, present, click } = create_session_for_tests(t);
  const version = present(system);
  assert.equal(db.prepare("SELECT count(*) n FROM system_versions").get()?.n, 0);
  assert.equal(click(version).state, "confirmed");
  const rejected = present(watch);
  assert.equal(click(rejected, "reject").state, "form_rejected");
  assert.equal(click(rejected).state, "refused");
  const expired = present(watch);
  assert.equal(click(expired, "approve", user_id, Date.now() + telegram_card_lifetime_ms).reason, "expired");
  const card = present({ ...watch, draft: { ...watch.draft, purpose: "只看小时线" } }, expired.view_ref);
  assert.equal(click(expired).state, "refused");
  assert.equal(click({ ...card, message_id: 999 }).state, "refused");
  assert.equal(click(card, "approve", "43").state, "refused");
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
  const result = click(card);
  assert.equal(result.state, "registered");
  assert.equal(click(card).state, "refused");
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 1);
  const cancel = present({ kind: "cancel_watch", watch_ref: result.watch_ref, expected_revision: 1, reason: "停止观察" });
  assert.equal(db.prepare("SELECT status FROM watches").get()?.status, "pending");
  assert.equal(click(cancel).state, "cancelled");
  assert.equal(db.prepare("SELECT status FROM watches").get()?.status, "cancelled");
});

test("Telegram returns a useful question without a system and rejects a direct registration", t => {
  const { db, turn } = create_session_for_tests(t);
  const call = turn("帮我盯一下 BTC");
  assert.equal(call("register_watch", { kind: "create", draft: watch.draft }).kind, "rejected");
  const result = call("present_session_proposal", { draft: watch });
  assert.equal(result.kind, "accepted");
  assert.match(JSON.stringify(result.value), /needs_clarification.*交易系统.*仓位/);
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
  assert.equal(call("record_input_processing", { kind: "done", basis: "缺少交易系统", outcome: { kind: "reply",
    reply: { content: "可以先看盘。要持续观察，想按什么交易逻辑判断？" } } }).kind, "accepted");
});

test("Telegram discussion timer and cancellation require their own decisions", t => {
  const { db, present, click } = create_session_for_tests(t);
  assert.equal(click(present(system)).state, "confirmed");
  const arrangement = present({ kind: "arrangement", arrangement: { judgment: "等突破", capital: "一成", risk: "止损" } });
  const deferred = click(arrangement, "defer");
  assert.equal(deferred.state, "deferred");
  const timer = present({ kind: "discussion_timer", proposal_ref: deferred.proposal_ref, purpose: "再看趋势",
    time_zone: "Asia/Shanghai", due_at_ms: Date.now() + 3600000 });
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
  const scheduled = click(timer);
  assert.equal(scheduled.state, "scheduled");
  const cancel = present({ kind: "cancel_discussion_timer", watch_ref: scheduled.watch_ref, expected_revision: 1, reason: "不用提醒" });
  assert.equal(db.prepare("SELECT status FROM watches").get()?.status, "active");
  assert.equal(click(cancel).state, "cancelled");
});

test("Telegram attributes an eligible fill only after the original card is approved", t => {
  const { db, present, click } = create_session_for_tests(t);
  const version = click(present(system));
  assert.equal(click(present({ kind: "account_bind", account_ref: "demo-empty" })).state, "active");
  const fill_ref = randomUUID(), observation = randomUUID(), started_at_ms = Date.now();
  const content = { order_id: 1, fills: [{ fill_id: "synthetic-fill", price: "10.25", quantity: "0.2", executed_at_ms: started_at_ms }] };
  db.prepare(`INSERT INTO context_records (id,kind,account_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
    VALUES (?,'observation','demo-empty','{}','simulator:fill_events',1,?,1,?,?)`).run(observation, JSON.stringify(content), started_at_ms, started_at_ms);
  db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,attribution_source,price,quantity,observation_id,executed_at,recorded_at)
    VALUES (?,'demo-empty','BTC','synthetic-fill','exchange','10.25','0.2',?,?,?)`).run(fill_ref, observation, started_at_ms, started_at_ms);
  const fact = { kind: "fill", fill_ref };
  const card = present({ kind: "attribute_fact", args: { fact, basis: "本次成交开启新轮次", expected_revision: 1,
    target: { kind: "new_episode", system_version_ref: version.version_ref, start: { fact, started_at_ms }, previous: { kind: "first_episode" } } } });
  assert.equal(db.prepare("SELECT revision FROM fills").get()?.revision, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM trading_episodes").get()?.n, 0);
  assert.equal(click(card).state, "attributed");
  assert.equal(click(card).state, "refused");
  assert.equal(db.prepare("SELECT revision FROM fills").get()?.revision, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM trading_episodes").get()?.n, 1);
});
