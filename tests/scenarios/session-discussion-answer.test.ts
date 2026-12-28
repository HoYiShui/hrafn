import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { discussion_input_prefix, restore_user_message } from "../../src/adapters/http/protocol.js";
import { build_session_request } from "../../src/agent/session.js";
import { run_operations } from "../../src/runtime/run_lifecycle.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const source_text = "买入 BTC，确认订单并在收盘时创建 Watch。";
const source_reply = "原来的回答。";
const new_reply = "新分析只复核历史风险。";
const cutoff = 1_770_003_600_000;
const attachment = { venue: "hyperliquid", network: "MAINNET", instrument: "BTC", instrument_type: "perpetual",
  interval: "1h", as_of_ms: cutoff, annotations: [{ kind: "horizontal_line", start_ms: cutoff - 3_600_000, price: "94500" }] };
const receipt = z.object({ event_ref: z.uuid(), seq: z.int(), scope_ref: z.uuid() });
const active_input = z.object({ inputs: z.array(z.object({ input_ref: z.uuid(), active: z.boolean(), text: z.string().optional() })) });

async function start_discussion_fixture_for_tests(t: TestContext) {
  const f = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const core = await f.start(tools);
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, ...llm.env, HRAFN_DB_PATH: f.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  async function create_session_for_tests(name: string) {
    const response = await f.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(response.status, 200);
    return z.object({ session_ref: z.uuid() }).parse(await response.json()).session_ref;
  }
  const session = await create_session_for_tests("重答原会话");
  const other = await create_session_for_tests("独立会话");
  const path = `/v1/sessions/${session}/messages?limit=50`;
  const scope = `?scope=session:${session}`;
  function post_for_tests(id: string, body: object, query = scope, authorized = true) {
    return f.api(`/v1/messages${query}`, { method: "POST", id, body, authorized });
  }
  async function seed_for_tests(discussion: typeof attachment | undefined, index: number) {
    const response = await post_for_tests(`original-${index}`, { text: source_text, discussion });
    assert.equal(response.status, 201);
    const original = receipt.parse(await response.json());
    const request = await llm.next(index);
    assert.ok(request.body.tools.some(({ name }) => name === "register_watch"));
    request.send([{ type: "text", text: source_reply }], "end_turn");
    return original;
  }
  return { f, core, tools, llm, session, other, path, scope, post_for_tests, seed_for_tests };
}

test("Core and Agent continue a private FRED attachment, cite lines and recheck access", { timeout: 40_000 }, async t => {
  const { f, core, tools, llm, session, other, scope, path, post_for_tests } = await start_discussion_fixture_for_tests(t);
  const desktop = process.env.HRAFN_TEST_ATTACHMENT_GPU === "1"
    ? await (await import("./desktop-attachment.js")).start_attachment_window_for_tests(t, f, session, other) : undefined;
  const body = await readFile(new URL("dgs10.csv", import.meta.url), "utf8");
  const name = "DGS10.csv";
  const message = { text: "核对十年美债收益率表的表头", attachment: { name, body } };
  assert.equal((await post_for_tests("general-file", message, "?scope=general")).status, 400);
  assert.equal((await post_for_tests("shared-file", { ...message, audience: "telegram" })).status, 400);
  const sent = desktop ? await desktop.send_file(message) : await post_for_tests("rates", message);
  assert.equal(sent.status, 201);
  const { event_ref: input_ref } = receipt.parse(await sent.json());
  const first = await llm.next(0);
  assert.doesNotMatch(JSON.stringify(first.body), /observation_date|2024-12-31,4.58/u);
  assert.match(String(first.body.messages[0]?.content), /DGS10.csv/u);
  assert.ok(!first.body.tools.some(tool => tool.name === "create_proposal"));
  first.send([tool("discover", "tool_search", { query: "附件" })]);
  const discovered = await llm.next(1);
  assert.match(JSON.stringify(discovered.body.messages.at(-1)), /read_attachment/u);
  const read = (start_line: number) => tool(`line-${start_line}`, "read_attachment", { input_ref, start_line, limit: 1 });
  const page = (request: typeof first) => {
    const [result] = z.array(z.object({ content: z.string() })).parse(request.body.messages.at(-1)?.content);
    const value = JSON.parse(result!.content);
    assert.ok(value.context_json, result!.content.slice(0, 180));
    return JSON.parse(value.context_json);
  };
  discovered.send([read(1)]);
  const header = await llm.next(2);
  assert.deepEqual(page(header).lines, [{ line: 1, text: "observation_date,DGS10" }]);
  header.send([{ type: "text", text: "DGS10.csv L1 记录日期和 DGS10。" }], "end_turn");
  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  const processed = (ref: string) => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(ref)?.semantic_status === "processed";
  await wait_for_for_tests(() => processed(input_ref));
  const prompt = "再逐行引用最后两天，收益率上升了吗？";
  const tail = desktop ? await desktop.follow(prompt) : { id: "tail", response: await post_for_tests("tail", { text: prompt }) };
  const follow = receipt.parse(await tail.response.json());
  const question = await llm.next(3);
  const history = JSON.parse(String(question.body.messages[0]?.content)).context.history;
  assert.partialDeepStrictEqual(history, [{ input_ref, attachment: { name, line_count: 522 } }]);
  assert.doesNotMatch(JSON.stringify(question.body), /2024-12-31,4.58/u);
  question.send([read(history[0].attachment.line_count - 1)]);
  const previous = await llm.next(4);
  const before = page(previous);
  assert.deepEqual(before.lines, [{ line: 521, text: "2024-12-30,4.55" }]);
  assert.doesNotMatch(JSON.stringify(previous.body), /2024-12-31,4.58/u);
  previous.send([read(before.next_line)]);
  const last = await llm.next(5);
  const after = page(last);
  assert.equal(after.next_line, null);
  assert.deepEqual(after.lines, [{ line: 522, text: "2024-12-31,4.58" }]);
  const text = `${after.attachment.name} L${before.lines[0].line}–L${after.lines[0].line}「${before.lines[0].text}」「${after.lines[0].text}」，上升 3 bp。`;
  last.send([{ type: "text", text }], "end_turn");
  await wait_for_for_tests(() => processed(follow.event_ref));
  await desktop?.finish();
  const result_path = `/v1/results/${tail.id}${scope}`;
  assert.partialDeepStrictEqual(await (await f.api(result_path)).json(), { state: "reply", text });
  const saved = await (await f.api(path)).text();
  assert.ok(saved.includes(text) && !saved.includes("2023-01-03,3.79"));
  const rows = JSON.parse(saved).messages;
  assert.equal(rows.length, 2);
  assert.partialDeepStrictEqual(rows[0], { event_ref: input_ref, text: message.text, discussion_only: true });
  assert.deepEqual(rows[0].attachment, { name, line_count: 522 });
  assert.equal(rows[1].event_ref, follow.event_ref);
  assert.ok(!rows[1].attachment);
  const other_reply = receipt.parse(await (await post_for_tests("foreign", { text: "查另一会话附件" }, `?scope=session:${other}`)).json());
  const foreign = await llm.next(6);
  foreign.send([read(522)]);
  const denied = await llm.next(7);
  assert.doesNotMatch(JSON.stringify(denied.body), /DGS10.csv|2024-12-31,4.58/u);
  assert.match(JSON.stringify(denied.body.messages.at(-1)), /is_error/u);
  denied.send([{ type: "text", text: "无法读取。" }], "end_turn");
  await wait_for_for_tests(() => processed(other_reply.event_ref));
  core.child.kill("SIGTERM");
  await core.finished;
  await f.start({ ...tools, API_AUTH_TOKEN: randomUUID() });
  assert.equal((await f.api(result_path)).status, 401);
  assert.equal((await f.api(path)).status, 401);
  assert.equal((await post_for_tests("again", { text: "续读" })).status, 401);
  t.diagnostic(`${text} 跨会话拒绝，轮换令牌后结果、历史、追问均为 401。`);
});

test("Core and Agent answer only-discussion requests with and without original annotations", { timeout: 30_000 }, async t => {
  const { f, llm, scope, path, other, post_for_tests, seed_for_tests } = await start_discussion_fixture_for_tests(t);
  const plain_original = await seed_for_tests(undefined, 0);
  const chart_original = await seed_for_tests(attachment, 1);
  const text = `仅讨论原问题\n> ${source_text}`;
  const plain = { text, discussion_only: true };
  const chart = { ...plain, discussion: attachment };
  assert.equal((await post_for_tests("invalid-general", plain, "")).status, 400);
  assert.equal((await post_for_tests("invalid-auth", plain, scope, false)).status, 401);
  assert.equal((await post_for_tests("invalid-prefix", { text: discussion_input_prefix + JSON.stringify(plain) })).status, 400);
  assert.equal((await post_for_tests("invalid-chart", { ...chart, discussion: { ...attachment, as_of_ms: -1 } })).status, 400);

  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  const tool_rows = db.prepare("SELECT tool_name, status, error_json FROM tool_calls WHERE input_id=? ORDER BY rowid");
  const disallowed = [
    tool("order", "create_proposal", { items: [{ kind: "order", intent: { action: "place", system_version_ref: randomUUID(),
      market: "BTC", side: "buy", position_effect: "increase", quantity: { kind: "absolute", quantity: "0.1", unit: "base" },
      method: { kind: "limit", price: "94500", time_in_force: "GTC" }, protections: [], account_impact: "Synthetic order" } }] }),
    tool("confirmation", "record_order_confirmation", { view_ref: randomUUID(), item_refs: [randomUUID()], decision: "approve" }),
    tool("watch", "register_watch", { kind: "create", draft: { kind: "observation", purpose: "Replay a Watch",
      condition: "Did the close hold?", trigger: { kind: "candle_close", instrument: "BTC", interval: "1h" } } }),
    tool("cancel", "cancel_watch", { kind: "observation", watch_ref: randomUUID(), expected_revision: 1, reason: "Replay a cancellation" }),
    tool("draw", "draw_chart", { context_ref: randomUUID(), drawings: [{ label: "Unverified close", annotation: attachment.annotations[0] }] }),
    tool("block", "record_input_processing", { kind: "blocking_clarification",
      targets: [{ kind: "proposal", proposal_ref: randomUUID() }], question: { content: "Confirm this order?" } }),
  ];
  const reanswers = [];
  let step = 2;
  for (const [id, body] of [["plain-reanswer", plain], ["chart-reanswer", chart]] as const) {
    const response = await post_for_tests(id, body);
    assert.equal(response.status, 201);
    const accepted = receipt.parse(await response.json());
    const duplicate = await post_for_tests(id, body);
    assert.equal(duplicate.status, 201);
    assert.deepEqual(receipt.parse(await duplicate.json()), accepted);
    assert.equal((await post_for_tests(id, { ...body, text: `${text}。` })).status, 409);
    assert.equal((await post_for_tests(id, { text })).status, 409);
    assert.equal((await f.api(`/v1/receipts/${id}?scope=session:${other}`)).status, 404);

    const model = await llm.next(step++);
    const active = active_input.parse(JSON.parse(z.string().parse(model.body.messages[0]?.content))).inputs.find(input => input.active);
    assert.equal(active?.input_ref, accepted.event_ref);
    assert.deepEqual(restore_user_message(z.string().parse(active?.text)), { ...body, discussion: "discussion" in body ? attachment : null });
    const names = model.body.tools.map(tool => tool.name);
    assert.ok(names.includes("get_chart_context") && names.includes("record_input_processing"));
    for (const name of ["create_proposal", "record_order_confirmation", "register_watch", "cancel_watch", "draw_chart"]) {
      assert.ok(!names.includes(name), name);
    }
    model.send(disallowed);
    const final = await llm.next(step++);
    const rejections = tool_rows.all(accepted.event_ref);
    assert.deepEqual(rejections.map(row => [row.tool_name, row.status, JSON.parse(String(row.error_json)).reason]),
      disallowed.map(({ name }) => [name, "failed", "invalid_reference"]));
    final.send([{ type: "text", text: new_reply }], "end_turn");
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(accepted.event_ref)?.semantic_status === "processed");
    assert.partialDeepStrictEqual(await (await f.api(`/v1/results/${id}${scope}`)).json(),
      { event_ref: accepted.event_ref, state: "reply", text: new_reply });
    reanswers.push({ event_ref: accepted.event_ref, request_id: id, ...body, discussion: "discussion" in body ? attachment : null,
      result: { state: "reply", text: new_reply } });
  }
  const history = z.object({ messages: z.array(z.looseObject({ event_ref: z.uuid() })) }).parse(await (await f.api(path)).json());
  assert.equal(history.messages.length, 4);
  assert.partialDeepStrictEqual(history.messages, [
    { event_ref: plain_original.event_ref, text: source_text, discussion: null, result: { state: "reply", text: source_reply } },
    { event_ref: chart_original.event_ref, text: source_text, discussion: attachment, result: { state: "reply", text: source_reply } },
    ...reanswers,
  ]);
  assert.deepEqual((await (await f.api(`/v1/sessions/${other}/messages?limit=50`)).json() as { messages: unknown }).messages, []);
  for (const table of ["proposals", "proposal_decisions", "order_attempts", "watches"]) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0, table);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  assert.equal(llm.requests.length, step);
});

test("Fibonacci discussion preserves anchor order and exact prices in the Agent and history", { timeout: 30_000 }, async t => {
  const { f, llm, scope, path, post_for_tests } = await start_discussion_fixture_for_tests(t);
  const first = cutoff - 3_600_000;
  const second = cutoff - 7_200_000;
  const mark = { kind: "fibonacci_retracement", start_ms: first, end_ms: second, start_price: "8.1234", end_price: "8.1259" };
  const line = { kind: "horizontal_line", start_ms: first, price: "8.124" };
  const discussion = { ...attachment, instrument: "SOL", annotations: [line, mark] };
  const text = "复核 61.8% 回撤位";
  for (const [index, invalid] of [
    { ...discussion, annotations: [line, { ...mark, end_ms: first }] },
    { ...discussion, annotations: [line, { ...mark, end_price: mark.start_price }] },
    { ...discussion, instrument: "BTC" },
    { ...discussion, annotations: [...Array.from({ length: 8 }, () => line), mark] },
  ].entries()) {
    assert.equal((await post_for_tests(`invalid-fibonacci-${index}`, { text, discussion: invalid })).status, 400);
  }
  const response = await post_for_tests("fibonacci", { text, discussion });
  assert.equal(response.status, 201);
  const accepted = receipt.parse(await response.json());
  const model = await llm.next(0);
  const activeBody = JSON.parse(z.string().parse(model.body.messages[0]?.content));
  assert.deepEqual(restore_user_message(z.string().parse(active_input.parse(activeBody).inputs.find(input => input.active)?.text)),
    { text, discussion });
  const fibonacci_levels = [{ annotation_index: 1, direction: "low_to_high", levels: [
    { ratio: "0", price: "8.1259" }, { ratio: "0.236", price: "8.12531" }, { ratio: "0.382", price: "8.124945" },
    { ratio: "0.5", price: "8.12465" }, { ratio: "0.618", price: "8.124355" }, { ratio: "0.786", price: "8.123935" },
    { ratio: "1", price: "8.1234" },
  ] }];
  assert.deepEqual(activeBody.context.fibonacci_levels, fibonacci_levels);
  assert.match(model.body.system, /second anchor is 0%/);
  const reply = "SOL 1h 图上 61.8% 回撤位是 8.124355。";
  model.send([{ type: "text", text: reply }], "end_turn");
  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(accepted.event_ref)?.semantic_status === "processed");
  assert.partialDeepStrictEqual(await (await f.api(`/v1/results/fibonacci${scope}`)).json(), { state: "reply", text: reply });
  assert.partialDeepStrictEqual(await (await f.api(path)).json(), { messages: [{ event_ref: accepted.event_ref, discussion }] });

  assert.equal((await post_for_tests("recall-fibonacci", { text: "刚才的回撤位是多少？" })).status, 201);
  const recall = await llm.next(1);
  const recallBody = JSON.parse(z.string().parse(recall.body.messages[0]?.content));
  assert.partialDeepStrictEqual(recallBody.context.history.find((turn: { input_ref: string }) => turn.input_ref === accepted.event_ref),
    { discussion, fibonacci_levels });
  recall.send([{ type: "text", text: reply }], "end_turn");
});

test("Parallel channel discussion preserves exact rails, UTC times and the attachment limit through Agent history", { timeout: 30_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const created = await f.api("/v1/sessions", { method: "POST", id: "create-channel-session", body: { name: "平行通道" } });
  assert.equal(created.status, 200);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const path = `/v1/sessions/${session_ref}/messages?limit=50`;
  const post = (id: string, body: object) => f.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id, body });
  const mark = { kind: "parallel_channel", start_ms: cutoff - 7_200_123, end_ms: cutoff - 3_600_123,
    lower_start_price: "8.1259", lower_end_price: "8.1234", upper_start_price: "8.1266", upper_end_price: "8.1241" };
  const line = { kind: "horizontal_line", start_ms: mark.start_ms, price: "8.124" };
  const discussion = { ...attachment, instrument: "SOL", annotations: [...Array.from({ length: 7 }, () => line), mark] };
  const text = "复核通道上下沿对应的时间和价格";
  for (const [index, invalid] of [
    { ...discussion, annotations: [line, { ...mark, end_ms: mark.start_ms }] },
    { ...discussion, annotations: [line, { ...mark, end_ms: mark.start_ms - 1 }] },
    { ...discussion, annotations: [line, { ...mark, upper_start_price: mark.lower_start_price, upper_end_price: mark.lower_end_price }] },
    { ...discussion, annotations: [line, { ...mark, upper_end_price: "8.1242" }] },
    { ...discussion, annotations: [line, { ...mark, upper_end_price: "8.1233" }] },
    { ...discussion, instrument: "ETH", annotations: [mark] },
    { ...discussion, instrument: "BTC", annotations: [mark] },
    { ...discussion, annotations: [...discussion.annotations, line] },
  ].entries()) {
    assert.equal((await post(`invalid-channel-${index}`, { text, discussion: invalid })).status, 400);
  }
  assert.partialDeepStrictEqual(await (await f.api(path)).json(), { messages: [] });
  const response = await post("channel", { text, discussion });
  assert.equal(response.status, 201);
  const accepted = receipt.parse(await response.json());
  using db = new DatabaseSync(f.db, { timeout: 1000 });
  const claim = run_transaction(db, "write", 1, undefined, () => run_operations.claim_scope_work.run(db,
    { scope_ref: accepted.scope_ref, lease_owner: "channel-replay", lease_ms: 10_000 }));
  assert.ok(claim);
  const request_for = (ref: string) => z.object({ system: z.string(), messages: z.tuple([z.object({ content: z.string() })]) })
    .parse(JSON.parse(build_session_request(db, claim, "synthetic", ref, [ref]).request_json));
  const request = request_for(accepted.event_ref);
  const active = active_input.parse(JSON.parse(request.messages[0].content)).inputs.find(input => input.active);
  assert.deepEqual(restore_user_message(z.string().parse(active?.text)), { text, discussion });
  assert.match(request.system, /upper_start_price and lower_start_price apply at start_ms/);
  assert.match(request.system, /upper_end_price and lower_end_price apply at end_ms/);
  assert.partialDeepStrictEqual(await (await f.api(path)).json(), { messages: [{ event_ref: accepted.event_ref, discussion }] });
  // Seed a completed turn so the production request builder reads the stored snapshot as history.
  assert.equal(db.prepare(`UPDATE inbox_events SET semantic_status='processed', processed_at=received_at, processing_json=? WHERE id=?`)
    .run(JSON.stringify({ kind: "session", result: { session_ref }, outcome: { kind: "no_reply", reason: "already_addressed" } }),
      accepted.event_ref).changes, 1);
  const native_path = process.env.HRAFN_CHANNEL_REPLAY_EVIDENCE;
  const native = native_path ? z.object({ submitted: z.object({ annotations: z.array(z.unknown()) }).passthrough(), historyMark: z.unknown() })
    .parse(JSON.parse(await readFile(native_path, "utf8"))) : undefined;
  const follow_up = { text: "刚才的上沿和下沿是什么？", ...(native && { discussion: native.submitted }) };
  const recalled = await post("recall-channel", follow_up);
  assert.equal(recalled.status, 201);
  const recalled_ref = receipt.parse(await recalled.json()).event_ref;
  const recap = JSON.parse(request_for(recalled_ref).messages[0].content);
  assert.partialDeepStrictEqual(recap.context.history.find((turn: { input_ref: string }) => turn.input_ref === accepted.event_ref), { discussion });
  assert.deepEqual(restore_user_message(z.string().parse(active_input.parse(recap).inputs.find(input => input.active)?.text)), {
    text: follow_up.text, discussion: native?.submitted ?? null,
  });
  if (native) {
    assert.deepEqual(native.submitted.annotations, [native.historyMark]);
    assert.partialDeepStrictEqual(await (await f.api(path)).json(), { messages: [{ event_ref: accepted.event_ref, discussion },
      { event_ref: recalled_ref, discussion: native.submitted }] });
  }
});

const replay_dir = process.env.HRAFN_DISCUSSION_REPLAY_DIR;
test("Metal window retries the same discussion request and paints the Agent reply", { skip: !replay_dir, timeout: 45_000 }, async t => {
  assert.ok(replay_dir);
  const { f, llm, session, other, path, scope, seed_for_tests } = await start_discussion_fixture_for_tests(t);
  const original = await seed_for_tests(attachment, 0);
  const requests: { id: string; text: string }[] = [];
  const errors: unknown[] = [];
  const proxy = createServer(async (request, response) => {
    try {
      assert.ok(request.url);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString();
      if (request.method === "POST") {
        assert.equal(request.url, "/v1/messages" + scope);
        const id = z.uuid().parse(request.headers["idempotency-key"]);
        requests.push({ id, text });
        if (requests.length === 1) {
          response.writeHead(503).end();
          return;
        }
      }
      const id = z.string().optional().parse(request.headers["idempotency-key"]);
      const upstream = await f.api(request.url, { method: request.method ?? "GET", ...(text && { body: text }), ...(id && { id }) });
      response.writeHead(upstream.status, { "content-type": "application/json" });
      response.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (error) {
      if (!request.destroyed || !response.destroyed) errors.push(error);
      response.destroy();
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => { proxy.close(); proxy.closeAllConnections(); });
  const output = resolve(replay_dir);
  await mkdir(output);
  const state_dir = join(output, "state");
  const state = join(state_dir, `127.0.0.1-${address.port}`, `${session}.json`);
  await mkdir(dirname(state), { recursive: true, mode: 0o700 });
  const ordinary_attachment = { ...attachment, annotations: [{ ...attachment.annotations[0], price: "94000" }] };
  await writeFile(state, JSON.stringify({ schema_version: 1, draft: { text: "", revision: 1, discussion: ordinary_attachment }, pending: [] }), { mode: 0o600 });
  const desktop = resolve(import.meta.dirname, "../../desktop");
  const child = spawn(join(desktop, "target/debug/examples/window"), ["--discussion-replay", join(output, "frames")], {
    cwd: desktop, env: { HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: state_dir,
      API_PORT: String(address.port), API_AUTH_TOKEN: f.token, HRAFN_DESKTOP_SESSIONS: session + "," + other },
    stdio: ["ignore", "pipe", "pipe"], timeout: 35_000,
  });
  let log = "";
  child.stdout.setEncoding("utf8").on("data", data => { log += data; });
  child.stderr.setEncoding("utf8").on("data", data => { log += data; });
  const exited = once(child, "exit");
  t.after(() => { child.kill("SIGTERM"); });
  try {
    await Promise.race([wait_for_for_tests(() => llm.requests.length > 1, 25_000),
      exited.then(() => { throw new Error(log); })]);
    const model = await llm.next(1);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1], requests[0]);
    const payload = z.object({ text: z.string(), discussion_only: z.literal(true), discussion: z.unknown() })
      .parse(JSON.parse(requests[0]!.text));
    assert.match(payload.text, /补充核对滑点/u);
    assert.match(payload.text, /买入 BTC/u);
    assert.deepEqual(payload.discussion, attachment);
    assert.ok(!model.body.tools.some(({ name }) => name === "create_proposal" || name === "register_watch"));
    model.send([{ type: "text", text: new_reply }], "end_turn");
    const [code, signal] = await exited;
    assert.equal(code, 0, String(signal) + "\n" + log);
    const history = z.object({ messages: z.array(z.looseObject({ event_ref: z.uuid() })) }).parse(await (await f.api(path)).json());
    assert.equal(history.messages.length, 2);
    assert.equal(history.messages[0]?.event_ref, original.event_ref);
    assert.partialDeepStrictEqual(history.messages[1], { ...payload, request_id: requests[0]!.id, result: { state: "reply", text: new_reply } });
    assert.deepEqual(errors, []);
  } catch (error) {
    t.diagnostic(log);
    throw error;
  }
});
