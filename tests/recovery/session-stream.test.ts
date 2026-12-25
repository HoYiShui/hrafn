import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { read_messages_stream } from "../../src/adapters/llm/messages-stream.js";
import { SessionPreviews, session_preview_binding } from "../../src/runtime/session-preview.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const model = "synthetic-messages-sse";
const reply = z.object({ state: z.string(), event_ref: z.uuid(), text: z.string().optional(),
  progress: z.object({ stage: z.string(), tools: z.array(z.unknown()), preview: z.strictObject({
    attempt: z.uuid(), revision: z.int().positive(), text: z.string(),
  }).optional() }) });
type Snapshot = z.infer<typeof reply>;

function event(type: string, data: object = {}) {
  return `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`;
}
const message_start = () => event("message_start", { message: { type: "message", role: "assistant", id: randomUUID(),
  model, content: [], stop_reason: null, usage: { input_tokens: 42, output_tokens: 0 } } });
const block_start = (index: number, content_block: object) => event("content_block_start", { index, content_block });
const block_delta = (index: number, delta: object) => event("content_block_delta", { index, delta });
const block_stop = (index: number) => event("content_block_stop", { index });
const text_delta = (index: number, text: string) => block_delta(index, { type: "text_delta", text });
const stop = (reason = "end_turn") => event("message_delta", { delta: { stop_reason: reason, stop_sequence: null },
  usage: { output_tokens: 12 } }) + event("message_stop");
const start_text = () => message_start() + block_start(0, { type: "text", text: "" });

async function setup(t: TestContext, stream = true, entry = "src/bootstrap/main.ts") {
  const app = await create_core_fixture_for_tests(t);
  const key = randomUUID();
  const requests: { response: ServerResponse; stream: unknown; received_at: number }[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, response) => {
    try {
      assert.equal(req.url, "/v1/messages");
      assert.equal(req.headers["x-api-key"], key);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const request = Buffer.concat(chunks).toString();
      assert.ok(!request.includes(key));
      const { stream } = z.object({ stream: z.unknown() }).parse(JSON.parse(request));
      requests.push({ response, stream, received_at: performance.now() });
    } catch (error) { errors.push(error); response.destroy(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.deepEqual(errors, []);
  });
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const core_env = { ...tools, HRAFN_SESSION_MESSAGES_STREAM: String(stream) };
  let core = await app.start(core_env, entry);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  const agent = run_entry_for_tests(entry, ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    TEST_MODEL_KEY: key, TEST_MODEL: model, TEST_MODEL_URL: `http://127.0.0.1:${address.port}`, TEST_MODEL_TIMEOUT: "6500" });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  async function next(index: number) {
    await wait_for_for_tests(() => requests.length > index, 10000);
    const request = requests[index]!;
    assert.equal(request.stream, stream);
    return request.response;
  }
  async function create(name: string, id: string) {
    const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(created.status, 200);
    const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
    const scope = `session:${session_ref}`;
    const input = await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id, body: { text: `普通文本 ${id}` } });
    assert.equal(input.status, 201);
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await input.json());
    const legacy = `/v1/results/${id}?scope=${scope}`;
    const url = legacy + "&progress=1";
    async function read() {
      const response = await app.api(url);
      assert.equal(response.status, 200);
      const result = reply.parse(await response.json());
      assert.equal(result.event_ref, event_ref);
      return result;
    }
    return { session_ref, scope, event_ref, legacy, url, read };
  }
  async function restart(signal: NodeJS.Signals = "SIGKILL") {
    core.child.kill(signal);
    await core.finished;
    core = await app.start(core_env, entry);
  }
  return { app, db, key, create, next, requests, restart };
}

async function wait_for_snapshot(read: () => Promise<Snapshot>, accept: (snapshot: Snapshot) => boolean, interval = 20) {
  const deadline = performance.now() + 12000;
  for (;;) {
    const snapshot = await read();
    if (accept(snapshot)) return snapshot;
    assert.ok(performance.now() < deadline, `snapshot did not reach the expected state: ${JSON.stringify(snapshot)}`);
    await delay(interval);
  }
}

function begin(response: ServerResponse) {
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
}

test("Messages SSE rejects out-of-order and repeated boundaries and duplicate tool keys", async () => {
  const check = async (frames: string, error: RegExp) => {
    await assert.rejects(read_messages_stream(new Response(frames).body!, () => {}, () => {}), error);
  };
  await check(start_text() + text_delta(1, "错序"), /Unexpected Messages block delta/);
  await check(start_text() + block_stop(0) + block_stop(0), /Unexpected Messages block stop/);
  await check(message_start() + message_start(), /Repeated Messages start/);
  await check(message_start() + block_start(0, { type: "tool_use", id: "t", name: "get_candles", input: {} })
    + block_delta(0, { type: "input_json_delta", partial_json: '{"instrument":"BTC",' })
    + block_delta(0, { type: "input_json_delta", partial_json: '"instrument":"ETH"}' }) + block_stop(0), /duplicate/i);
});

test("a superseded attempt cannot change or clear the current preview", () => {
  const binding = session_preview_binding.parse({ model_call_ref: randomUUID(), claim: { run_ref: randomUUID(),
    scope: { kind: "session", session_ref: randomUUID(), scope_ref: randomUUID() }, lease_owner: randomUUID(),
    claim_generation: 1, lease_expires_at_ms: Date.now() + 1000 } });
  const input_ref = randomUUID();
  const previews = new SessionPreviews();
  const previous = previews.start(input_ref, binding);
  previous.publish("旧正文");
  const older = previews.get(input_ref)?.preview;
  const current = previews.start(input_ref, { ...binding, model_call_ref: randomUUID() });
  assert.equal(previews.get(input_ref), undefined);
  current.publish("新正文");
  const first = previews.get(input_ref)?.preview;
  current.publish("新正文");
  previous.publish("迟到的旧正文");
  previous.close();
  assert.notEqual(first?.attempt, older?.attempt);
  assert.deepEqual(previews.get(input_ref)?.preview, first);
  current.publish("新正文两段");
  assert.partialDeepStrictEqual(previews.get(input_ref)?.preview, { revision: 2, text: "新正文两段" });
  current.close();
  assert.equal(previews.get(input_ref), undefined);
});

test("ordinary Session text grows before the Messages stop and reconnects to one authorized reply", async t => {
  const { app, create, next, requests, db } = await setup(t);
  const input = await create("Streaming text", "stream-plain");
  const response = await next(0);
  begin(response);
  response.write(message_start() + event("ping") + block_start(0, { type: "thinking", thinking: "", signature: "" })
    + block_delta(0, { type: "thinking_delta", thinking: "INTERNAL TRACE" })
    + block_delta(0, { type: "signature_delta", signature: "synthetic-signature" }) + block_stop(0)
    + block_start(1, { type: "text", text: "" }));
  const first_delta = Buffer.from(text_delta(1, "行情🕯"));
  const split = first_delta.indexOf(Buffer.from("🕯")) + 1;
  assert.ok(split > 1);
  response.write(first_delta.subarray(0, split));
  assert.equal((await input.read()).progress.preview, undefined);
  response.write(first_delta.subarray(split));
  const first = await wait_for_snapshot(input.read, s => s.progress.preview?.text === "行情🕯");
  assert.equal(first.state, "pending");
  assert.deepEqual(await input.read(), first);
  assert.equal((await app.api(input.url, { authorized: false })).status, 401);
  const encoded = JSON.stringify(first);
  assert.ok(!encoded.includes("INTERNAL TRACE") && !encoded.includes("synthetic-signature"));
  const other = await create("Other scope", "other-stream");
  assert.equal((await app.api(input.url.replace(input.scope, other.scope))).status, 404);

  const connection = new AbortController();
  const disconnected = fetch(`http://127.0.0.1:${app.port}${input.url}`, {
    headers: { Authorization: `Bearer ${app.token}` }, signal: connection.signal,
  });
  connection.abort();
  await assert.rejects(disconnected, { name: "AbortError" });
  response.write(text_delta(1, "还有更多。"));
  const second = await wait_for_snapshot(input.read, s => s.progress.preview?.text === "行情🕯还有更多。");
  assert.ok(first.progress.preview && second.progress.preview);
  assert.equal(second.progress.preview.attempt, first.progress.preview.attempt);
  assert.ok(second.progress.preview.revision > first.progress.preview.revision);
  assert.ok(!response.writableEnded);
  assert.equal((await (await app.api(input.legacy)).json() as Record<string, unknown>).progress, undefined);
  response.end(block_stop(1) + stop());
  const final = await wait_for_snapshot(input.read, s => s.state === "reply");
  assert.equal(final.text, "行情🕯还有更多。");
  assert.deepEqual(final.progress, { stage: "completed", tools: [] });
  const cli = await app.cli(["result", "--request-id", "stream-plain", "--scope", input.scope]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(z.object({ text: z.string() }).parse(JSON.parse(cli.stdout)).text, final.text);
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE input_id=? AND tool_name='record_input_processing'").get(input.event_ref)?.n, 1);
  assert.equal(requests.filter(r => r.response === response).length, 1);
  (await next(1)).writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: randomUUID(), type: "message",
    role: "assistant", model, content: [{ type: "text", text: "正常 JSON 回复" }], stop_reason: "end_turn",
    usage: { input_tokens: 8, output_tokens: 4 } }));
  const json = await wait_for_snapshot(other.read, s => s.state === "reply");
  assert.equal(json.text, "正常 JSON 回复");
  assert.equal(json.progress.preview, undefined);
});

test("tool input fragments never become preview or visible tool progress for internal completion", async t => {
  const { create, next } = await setup(t);
  const input = await create("Streaming tools", "stream-tools");
  const response = await next(0);
  begin(response);
  response.write(start_text() + text_delta(0, "正在查看。"));
  await wait_for_snapshot(input.read, s => s.progress.preview?.text === "正在查看。");
  response.write(block_stop(0) + block_start(1, { type: "tool_use", name: "record_input_processing", id: "tool-finish", input: {} })
    + block_delta(1, { type: "input_json_delta", partial_json: '{"kind":"done","basis":"PRIVATE TOOL' }));
  await wait_for_snapshot(input.read, s => !s.progress.preview);
  response.end(block_delta(1, { type: "input_json_delta", partial_json: ' PARAMETER","outcome":{"kind":"no_reply","reason":"no_action_required","explanation":"No change"}}' })
    + block_stop(1) + stop("tool_use"));
  const final = await wait_for_snapshot(input.read, s => s.state === "no_reply");
  assert.deepEqual(final.progress, { stage: "completed", tools: [] });
  assert.equal(final.text, undefined);
});

test("a cross-fragment credential echo is held back and the complete reply is rejected", async t => {
  const { create, next, key, db } = await setup(t);
  const input = await create("Streaming credential guard", "stream-credential");
  const response = await next(0);
  begin(response);
  const middle = Math.floor(key.length / 2);
  response.write(start_text() + text_delta(0, "可见前文。" + key.slice(0, middle)));
  const first = await wait_for_snapshot(input.read, s => !!s.progress.preview);
  assert.equal(first.progress.preview?.text, "可见前文。");
  response.end(text_delta(0, key.slice(middle)) + block_stop(0) + stop());
  const failed = await wait_for_snapshot(input.read, s => s.state === "failed");
  assert.deepEqual(failed.progress, { stage: "failed", tools: [] });
  assert.equal(failed.text, undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM model_calls WHERE response_json IS NOT NULL").get()?.n, 0);
});

test("a stream missing message_stop cannot finish the input or retain a preview", async t => {
  const { create, next, db } = await setup(t);
  const input = await create("Streaming truncated reply", "stream-truncated");
  const response = await next(0);
  begin(response);
  response.write(start_text() + text_delta(0, "回复仍在生成。"));
  await wait_for_snapshot(input.read, s => !!s.progress.preview);
  response.end(block_stop(0) + event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } }));
  const failed = await wait_for_snapshot(input.read, s => s.state === "failed");
  assert.deepEqual(failed.progress, { stage: "failed", tools: [] });
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE input_id=?").get(input.event_ref)?.n, 0);
});

test("a running preview becomes unreadable when Session authorization is removed", async t => {
  const { app, create, next, db } = await setup(t);
  const input = await create("Streaming authorization", "stream-revoke");
  const response = await next(0);
  begin(response);
  response.write(start_text() + text_delta(0, "正在处理。"));
  await wait_for_snapshot(input.read, s => !!s.progress.preview);
  db.prepare("UPDATE trading_sessions SET status='archived',archived_at=max(created_at,?) WHERE id=?").run(Date.now(), input.session_ref);
  response.write(text_delta(0, "后来的片段。"));
  assert.equal((await app.api(input.url)).status, 404);
  response.end(block_stop(0) + stop());
});

test("a Core restart during streaming exposes failure without redispatching or repeating a tool", async t => {
  const { create, next, db, restart, requests } = await setup(t);
  const input = await create("Streaming interrupted Core", "stream-restart");
  const response = await next(0);
  begin(response);
  response.write(start_text() + text_delta(0, "旧尝试正文。"));
  await wait_for_snapshot(input.read, s => !!s.progress.preview);
  await restart();
  assert.equal((await input.read()).progress.preview, undefined);
  const failed = await wait_for_snapshot(input.read, s => s.state === "failed");
  assert.equal(failed.progress.preview, undefined);
  assert.equal(requests.length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE input_id=?").get(input.event_ref)?.n, 0);
});

test("30-round desktop progress replay", { skip: process.env.HRAFN_PROGRESS_REPLAY !== "1" }, async t => {
  const baseline = process.env.HRAFN_PROGRESS_BASELINE_ENTRY;
  assert.ok(baseline, "Pass an isolated baseline src/bootstrap/main.ts");
  const poll_ms = 90;
  const fragment_ms = 140;
  const warmup = 3;
  const rounds = 30;
  const first_text = "查询行情完成。";
  const last_text = "这是完整的回放正文。";
  const final_text = first_text + last_text;
  const tool_result = z.object({ tool_name: z.literal("get_candles"), status: z.literal("succeeded"), finished_at_ms: z.int() });
  const rounded = (value: number) => Math.round(value * 10) / 10;
  for (const stream of [false, true]) {
    await t.test(stream ? "candidate" : "baseline", async t => {
      const fixture = await setup(t, stream, stream ? undefined : baseline);
      const samples = [];
      for (let i = 0; i < warmup + rounds; i++) {
        const input = await fixture.create(`Replay ${i}`, `replay-${i}`);
        const received = performance.now();
        const get = async () => {
          const start = performance.now();
          if (stream) return { snapshot: await input.read(), roundtrip_ms: performance.now() - start };
          const res = await fixture.app.api(input.legacy);
          if (res.status === 404) return null;
          assert.equal(res.status, 200);
          const snapshot = z.object({ state: z.string(), text: z.string().optional() }).parse(await res.json());
          return { snapshot: { ...snapshot, progress: undefined }, roundtrip_ms: performance.now() - start };
        };
        const send_json = (response: ServerResponse, content: object[], stop_reason: string) => {
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: randomUUID(), role: "assistant",
            type: "message", model, content, stop_reason, usage: { input_tokens: 42, output_tokens: 12 } }));
        };
        const candle = { id: "candle", type: "tool_use", name: "get_candles", input: { instrument: "BTC", interval: "1h" } };
        let upstream_first_ms = 0;
        let upstream_end_ms = 0;
        const replay = async () => {
          const a = await fixture.next(i * 2);
          if (stream) {
            begin(a);
            a.end(message_start() + block_start(0, { ...candle, input: {} })
              + block_delta(0, { type: "input_json_delta", partial_json: JSON.stringify(candle.input) }) + block_stop(0) + stop("tool_use"));
          } else send_json(a, [candle], "tool_use");
          const b = await fixture.next(i * 2 + 1);
          upstream_first_ms = performance.now();
          if (stream) {
            begin(b);
            b.write(start_text() + text_delta(0, first_text));
          }
          await delay(fragment_ms);
          if (stream) b.write(text_delta(0, last_text));
          await delay(fragment_ms);
          upstream_end_ms = performance.now();
          if (stream) b.end(block_stop(0) + stop());
          else send_json(b, [{ type: "text", text: final_text }], "end_turn");
        };
        const observe = async () => {
          let tool_visible_ms: number | null = null;
          let preview_visible_ms: number | null = null;
          const revisions = new Set<number>();
          const http_ms: number[] = [];
          const deadline = performance.now() + 10000;
          for (;;) {
            const polled = await get();
            const seen = performance.now();
            if (polled) {
              const { snapshot, roundtrip_ms } = polled;
              http_ms.push(rounded(roundtrip_ms));
              for (const row of snapshot.progress?.tools ?? []) {
                const tool = tool_result.safeParse(row);
                if (tool.success) tool_visible_ms ??= Date.now() - tool.data.finished_at_ms;
              }
              if (snapshot.progress?.preview) {
                preview_visible_ms ??= rounded(seen - upstream_first_ms);
                revisions.add(snapshot.progress.preview.revision);
              }
              if (snapshot.state === "reply") {
                assert.equal(snapshot.text, final_text);
                return { tool_visible_ms, preview_visible_ms, preview_revisions: revisions.size, http_ms,
                  receipt_to_reply_ms: rounded(seen - received), provider_end_to_reply_ms: rounded(seen - upstream_end_ms) };
              }
              assert.equal(snapshot.state, "pending");
            }
            assert.ok(seen < deadline, "Replay did not reach its final reply");
            await delay(poll_ms);
          }
        };
        const [, sample] = await Promise.all([replay(), observe()]);
        if (i >= warmup) samples.push(sample);
      }
      assert.equal(samples.length, rounds);
      const p95 = (values: (number | null)[]) => {
        const sorted = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
        return sorted[Math.ceil(0.95 * sorted.length) - 1] ?? null;
      };
      t.diagnostic(JSON.stringify({ variant: stream ? "candidate" : "baseline", poll_ms, fragment_ms, warmup, rounds,
        p95_ms: { tool_visible: p95(samples.map(s => s.tool_visible_ms)), preview_visible: p95(samples.map(s => s.preview_visible_ms)),
          http: p95(samples.flatMap(s => s.http_ms)), receipt_to_reply: p95(samples.map(s => s.receipt_to_reply_ms)),
          provider_end_to_reply: p95(samples.map(s => s.provider_end_to_reply_ms)) },
        missing_tool: samples.filter(s => s.tool_visible_ms === null).length,
        fewer_than_two_previews: samples.filter(s => s.preview_revisions < 2).length,
        samples }));
    });
  }
});
