import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { answer_telegram_callback, parse_proposal_button } from "../../src/adapters/telegram/proposal-callback.js";
import { parse_topic_command } from "../../src/adapters/telegram/session.js";
import { order_publication } from "../../src/contracts/order-proposals.js";
import { run_outbox } from "../../src/delivery/outbox-worker.js";
import { open_database } from "../../src/store/db.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";

const target = { channel: "telegram", chat_id: "-123", topic: { kind: "topic", topic_id: "12" } } as const;
const origin = { channel: "telegram", source: "telegram:789", user_id: "42", target, raw: "synthetic" } as const;
const keyboard = z.object({ inline_keyboard: z.array(z.array(z.object({ text: z.string(), callback_data: z.string() }))) });

test("callback acknowledgement carries no authorization or success claim", async () => {
  const signal = new AbortController().signal;
  const requests: object[] = [];
  const client = { async request(method: string, args: object) {
    requests.push({ method, args });
    throw new Error("offline");
  } };
  await answer_telegram_callback(client, { id: "synthetic-query" }, signal);
  await answer_telegram_callback(client, {}, signal);
  assert.deepEqual(requests, [{ method: "answerCallbackQuery", args: { callback_query_id: "synthetic-query" } }]);
  const session = randomUUID();
  const data = `session:approve:${randomUUID()}`;
  const callback = { message: { message_id: 7 } };
  assert.equal(parse_proposal_button(data, session, callback)?.ordinal, undefined);
  for (const suffix of [":0", ":9", ":1:2", ":"]) assert.equal(parse_proposal_button(data + suffix, session, callback), undefined);
});

test("delivered Telegram rows decide only their own order, including after revision", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-buttons-"));
  const path = join(dir, "core.sqlite");
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  const worker = await open_database(path);
  t.after(async () => { await worker.close(); db.close(); rmSync(dir, { recursive: true }); });
  function record(operation: object, sender: object, request_id: string = randomUUID()) {
    const receipt = run_transaction(db, "write", 1, undefined, () => session_operations.record_session_command.run(db,
      { operation, origin: sender, request_id, now: Date.now() }));
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({ session_ref: z.uuid(), state: z.string(), text: z.string() }).parse(JSON.parse(receipt.json).result);
  }
  const create = { kind: "create", args: { name: "Synthetic" } };
  const { session_ref } = record(create, origin);
  const other = { ...origin, target: { ...target, topic: { kind: "topic", topic_id: "13" } } } as const;
  const other_session = record(create, other).session_ref;
  const command = (command: unknown) => record({ kind: "command", session_ref, command }, { channel: "http" });
  const system = command({ kind: "system_version", content: { trading_logic: "synthetic", entry_exit_conditions: "synthetic",
    position_management: "synthetic" } });
  const version = command(system.approve).version_ref;
  const binding = command({ kind: "account_bind", account_ref: "demo-open" });
  const binding_ref = command(binding.approve).binding_ref;
  const item = (market: string, quantity: string) => ({ action: "place", market, account_ref: "demo-open", binding_ref,
    system_version_ref: version, side: "buy", position_effect: "reduce", quantity: { kind: "absolute", quantity, unit: "base" },
    method: { kind: "market" }, protections: [], account_impact: "未知" });
  const first = order_publication.strip().parse(command({ kind: "order", items: [item("BTC", "0.125"), item("ETH", "2"), item("SOL", "3")] }));
  assert.match(first.text, /BTC.*买入减仓[\s\S]*数量 0.125 base[\s\S]*保证金影响未知[\s\S]*ETH[\s\S]*SOL/u);
  assert.match(first.text, /回复这张卡/u);
  assert.doesNotMatch(first.text, /\/choose|view_ref|item_refs/u);
  let remote = 100;
  const sent: string[] = [];
  const recovery = new Map<string, string>();
  async function deliver(text: string) {
    const end = new AbortController();
    let markup: unknown;
    await run_outbox(worker, {
      async get_updates() { assert.fail(); },
      async request(method, args) {
        assert.equal(method, "sendMessage");
        const message = z.object({ message_thread_id: z.number(), text: z.string(), reply_markup: z.unknown().optional() }).parse(args);
        sent.push(message.text);
        if (message.text === text) { markup = message.reply_markup; end.abort(); }
        return { kind: "ok", value: { chat: { id: -123 }, message_thread_id: message.message_thread_id, message_id: ++remote } };
      },
    }, { source: origin.source, users: new Set([origin.user_id]), chats: new Set([target.chat_id]) },
    AbortSignal.any([end.signal, AbortSignal.timeout(3000)]));
    const buttons = keyboard.parse(markup).inline_keyboard.flat();
    assert.ok(buttons.every(button => Buffer.byteLength(button.callback_data) <= 64));
    if (recovery.has(text)) assert.deepEqual(buttons, [{ text, callback_data: recovery.get(text) }]);
    const message_id = remote;
    return (label: string, options: { id?: string; other_topic?: boolean; message_id?: number } = {}) => {
      const data = buttons.find(button => button.text === label)?.callback_data;
      assert.ok(data, label);
      const sender = options.other_topic ? other : origin;
      const callback = { message: { message_id: options.message_id ?? message_id } };
      const session = options.other_topic ? other_session : session_ref;
      const operation = parse_topic_command({ kind: "user_callback", user_id: sender.user_id, target: sender.target, data }, session, callback);
      assert.ok(operation);
      assert.deepEqual(operation, parse_proposal_button(data, session, callback));
      return record(operation, { ...sender, raw: data }, options.id);
    };
  }
  const click = await deliver(first.text);
  const jobs = () => db.prepare("SELECT item_id FROM jobs WHERE kind='submit_order' AND status='queued'").all().map(row => row.item_id);
  assert.equal(click("确认第 1 项", { other_topic: true }).reason, "invalid_display");
  assert.equal(click("确认第 1 项", { message_id: 999 }).reason, "invalid_display");
  assert.deepEqual(jobs(), []);
  const id = randomUUID();
  const approved = click("确认第 1 项", { id });
  assert.equal(approved.state, "approved");
  assert.match(approved.text, /第 1 版 · 第 1 项\n已批准/u);
  assert.deepEqual(click("确认第 1 项", { id }), approved);
  assert.equal(click("确认第 1 项").reason, "already_decided");
  assert.equal(click("拒绝第 2 项").state, "rejected");
  assert.equal(click("确认第 2 项").reason, "already_decided");
  assert.equal(click("暂缓第 3 项").state, "deferred");
  assert.equal(click("暂缓第 3 项").reason, "already_decided");
  const { item_refs, view_ref } = first.approve.args;
  assert.deepEqual(jobs(), [item_refs[0]]);
  const next = command({ kind: "replace_proposal_items", args: { proposal_ref: first.proposal_ref, expected_view_ref: view_ref,
    retained_item_refs: item_refs.slice(0, 2), replacements: [{ kind: "replace", old_item_refs: item_refs.slice(2), new_items: [item("SOL", "1")] }] } });
  assert.match(next.text, /旧卡已失效[\s\S]*已拒绝[\s\S]*SOL[\s\S]*数量 1 base/u);
  assert.equal(click("确认第 3 项").reason, "stale_view");
  const revised = await deliver(next.text);
  assert.equal(revised("撤回第 1 项").state, "rejected");
  assert.deepEqual(jobs(), []);
  assert.equal(revised("确认第 3 项").state, "approved");
  assert.deepEqual(jobs(), [order_publication.strip().parse(next).approve.args.item_refs[2]]);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  for (const [kind, text] of [["withdraw_text", "确认放弃这条消息"], ["finish_text", "保留记录并结束本次处理"]] as const) {
    const input_ref = randomUUID();
    recovery.set(text, `recover:${kind}:${input_ref}`);
    const content = JSON.stringify({ text, recovery: { kind, input_ref } });
    db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,status,next_attempt_at,created_at)
      SELECT ?,id,?,?,?,1,'queued',?,? FROM conversation_scopes WHERE session_id=?`)
      .run(randomUUID(), randomUUID(), JSON.stringify(target), content, Date.now(), Date.now(), session_ref);
    await deliver(text);
  }
  assert.ok(sent.includes(approved.text));
});
