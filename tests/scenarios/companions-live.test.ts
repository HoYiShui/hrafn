import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { side_chat_context } from "../../src/contracts/side-chat.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, user_id } from "./telegram-fixture.js";

const input = z.object({ text: z.string(), input_ref: z.uuid(), side_chat: side_chat_context });
const request = z.object({ model: z.string(), system: z.string(), stream: z.boolean(), max_tokens: z.int().positive().optional(),
  messages: z.tuple([z.object({ role: z.literal("user"), content: z.string() })]), tools: z.tuple([]) });
const page = z.object({ messages: z.array(z.object({ event_ref: z.uuid(), text: z.string(),
  result: z.object({ state: z.string(), text: z.string().optional() }) })) });
const reply = z.object({ state: z.literal("reply"), text: z.string() });

function request_omarchy_magpie_for_tests(body: string) {
  // Omarchy permits SSH commands and its local Magpie client. TCP forwarding is disabled.
  const command = 'curl --noproxy "*" --silent --show-error --max-time 72 -H "x-api-key: model" '
    + '-H "anthropic-version: 2023-06-01" -H "Content-Type: application/json" --data-binary @- '
    + '--write-out "\\n%{http_code}\\n%{content_type}" http://127.0.0.1:3425/v1/messages';
  return new Promise<Response>((resolve, reject) => {
    const child = execFile("ssh", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "omarchy", command],
      { timeout: 75_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(new Error("Omarchy Magpie request failed", { cause: error.code }));
        const trailer = /\n([1-5]\d{2})\n([^\r\n]*)$/.exec(stdout);
        if (!trailer) return reject(new Error("Omarchy Magpie did not return HTTP status"));
        const [, status, media_type] = trailer;
        resolve(new Response(stdout.slice(0, trailer.index), { status: Number(status),
          headers: media_type ? { "content-type": media_type } : {} }));
      });
    child.stdin?.on("error", reject);
    child.stdin?.end(body);
  });
}

// Exercise the production Messages adapter through a loopback observer. Only side-chat requests go to Magpie.
test("Magpie Remote Astra answers a side chat and stops receiving a revoked source", {
  skip: process.env.HRAFN_TEST_LIVE_SIDE_CHAT !== "1", timeout: 240_000,
}, async t => {
  const { ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY: key = "model", LLM_MODEL: model } = process.env;
  const omarchy = process.env.HRAFN_TEST_SIDE_CHAT_OMARCHY === "1";
  assert.ok(model && (omarchy || ANTHROPIC_BASE_URL), "set LLM_MODEL and either ANTHROPIC_BASE_URL or HRAFN_TEST_SIDE_CHAT_OMARCHY=1");
  const upstream = new URL(ANTHROPIC_BASE_URL ?? "http://127.0.0.1:3425");
  assert.ok(upstream.protocol === "https:" || (upstream.protocol === "http:" && upstream.hostname === "127.0.0.1"));
  const messages_url = upstream.href.replace(/\/$/, "") + "/v1/messages";
  const original_code = `ORIGINAL-${randomUUID()}`;
  const next_code = `TURN-${randomUUID()}`;
  const original_question = `My source code is ${original_code}.`;
  const original_reply = `Source code recorded as ${original_code}.`;
  const after_question = "Return the exact source code and previous side-chat code as SOURCE=...; TURN=... . Use NONE for each unavailable code.";
  const observed = new Map<string, z.infer<typeof input>>();
  const failures: string[] = [];
  const record = (kind: string, fields: object) => t.diagnostic(JSON.stringify({ kind, ...fields }));
  const server = createServer(async (req, response) => {
    try {
      assert.equal(req.url, "/v1/messages");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      const active = JSON.parse(JSON.parse(body).messages.at(-1).content);
      if (active.text === original_question && !Object.hasOwn(active, "side_chat")) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model,
          content: [{ type: "text", text: original_reply }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
        return;
      }
      const parsed = request.parse(JSON.parse(body));
      const context = input.parse(active);
      assert.equal(parsed.model, model);
      assert.ok(!observed.has(context.input_ref), "unexpected duplicate upstream request");
      if (context.text === after_question) assert.ok(!body.includes(original_code) && !body.includes(next_code), "revoked text in upstream request");
      observed.set(context.input_ref, context);
      record("provider_request", { model, route: omarchy ? "omarchy-magpie-remote" : "configured-magpie", stream: parsed.stream,
        max_tokens: parsed.max_tokens ?? null, tools: parsed.tools, user: context });
      const remote = omarchy ? await request_omarchy_magpie_for_tests(body) : await fetch(messages_url, { method: "POST", redirect: "error", body,
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": key,
          ...(req.headers.accept && { accept: req.headers.accept }) }, signal: AbortSignal.timeout(72_000) });
      const media_type = remote.headers.get("content-type");
      record("provider_response", { input_ref: context.input_ref, status: remote.status, media_type });
      response.writeHead(remote.status, media_type ? { "content-type": media_type } : {});
      if (!remote.ok) {
        const error_body = await remote.text();
        const fields = ["max_tokens", "model", "stream", "messages", "tools"];
        record("provider_rejection", { input_ref: context.input_ref, mentioned_fields: fields.filter(field => new RegExp(`\\b${field}\\b`, "i").test(error_body)),
          missing_parameter: /\brequired\b|\bmissing\b/i.test(error_body) });
        response.end(error_body);
        return;
      }
      if (remote.body) {
        const reader = remote.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!response.write(value)) await once(response, "drain", { signal: AbortSignal.timeout(4000) });
          }
        } finally { await reader.cancel(); }
      }
      response.end();
    } catch (error) {
      const name = error instanceof Error ? error.name : "unexpected";
      failures.push(name);
      const code = error instanceof Error && typeof error.cause === "string" && /^[A-Z_0-9]{1,40}$/.test(error.cause)
        ? error.cause : undefined;
      record("observer_failure", { name, code });
      response.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });

  const app = await create_core_fixture_for_tests(t);
  const telegram = await create_telegram_fixture_for_tests(t);
  const env = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(),
    ...telegram.env_for_database(app.db) };
  let core = await app.start({ ...env, HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}` });
  const agent = app.launch({ ...env, TEST_MODEL: model,
    TEST_MODEL_URL: `http://127.0.0.1:${address.port}`, TEST_MODEL_KEY: randomUUID(), TEST_MODEL_TIMEOUT: "80000",
    TEST_MODEL_MAX: process.env.HRAFN_TEST_SIDE_CHAT_MAX_TOKENS ?? "2048" }, undefined, "agent");
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  using sql = new DatabaseSync(app.db, { readOnly: true });
  const { personal } = z.object({ personal: z.object({ session_ref: z.uuid() }) })
    .parse(await (await app.api("/v1/sessions?navigation=1")).json());
  const main_path = "/v1/personal/messages?limit=10";
  const side_path = `/v1/personal/${personal.session_ref}/side-chat`;
  const get_side = async () => page.parse(await (await app.api(side_path)).json()).messages;
  telegram.updates.push(telegram_message_for_tests(743, original_question));
  await wait_for_for_tests(() => telegram.calls.some(call => call.method === "sendMessage"), 10000);
  await wait_for_for_tests(() => sql.prepare("SELECT 1 FROM outbox_messages WHERE dedupe_key LIKE 'telegram:reply:%' AND status='sent'").get() !== undefined, 10000);
  const original = await (await app.api(main_path)).json();
  const [source_message] = page.parse(original).messages;
  assert.ok(source_message);
  assert.equal(source_message.text, original_question);
  assert.deepEqual(source_message.result, { state: "reply", text: original_reply });
  const source = z.object({ id: z.uuid(), scope_id: z.uuid() }).parse(sql.prepare("SELECT id,scope_id FROM inbox_events WHERE id=?").get(source_message.event_ref));
  const main_inputs = () => sql.prepare("SELECT id,scope_id,semantic_status,payload_json,processing_json FROM inbox_events WHERE scope_id=? ORDER BY seq").all(source.scope_id);
  const before = main_inputs();

  async function ask_side_chat(text: string) {
    const response = await app.api(side_path, { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(response.status, 201);
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await response.json());
    const terminal = sql.prepare(`SELECT e.semantic_status, r.status, r.error_json,
      (SELECT json_group_array(json_object('id',m.id,'status',m.status,'error',json(m.error_json)))
       FROM model_calls m JOIN agent_steps s ON s.id=m.step_id WHERE s.run_id=r.id) AS model_calls
      FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id WHERE e.id=?`);
    try {
      await wait_for_for_tests(() => ["succeeded", "failed", "cancelled"].includes(String(terminal.get(event_ref)?.status)), 85_000);
    } finally {
      const diagnostics = core.stderr.split("\n").filter(line => line.startsWith('{"kind":"model_invocation_error",'))
        .map(line => z.object({ model_call_ref: z.uuid(), reason: z.string(), outcome: z.string(), upstream_status: z.number().optional() }).parse(JSON.parse(line)));
      record("side_chat_terminal", { event_ref, ...terminal.get(event_ref), diagnostics });
    }
    assert.deepEqual(failures, []);
    const result = (await get_side()).find(message => message.event_ref === event_ref)?.result;
    assert.equal(result?.state, "reply");
    const { text: answer } = reply.parse(result);
    assert.ok(key === "model" || !answer.includes(key), "credential in reply");
    record("persisted_reply", { event_ref, answer });
    const context = observed.get(event_ref);
    assert.ok(context, "side-chat request never reached the observer");
    return { event_ref, text, answer, context: context.side_chat };
  }

  const first = await ask_side_chat(`Read the source conversation. Copy its source code and also repeat this new side-chat code: ${next_code}. Output SOURCE=...; TURN=... .`);
  assert.deepEqual(first.context, { parent_turns: [{ event_ref: source.id, question: original_question, reply: original_reply }], previous_turns: [] });
  assert.ok(first.answer.includes(original_code) && first.answer.includes(next_code));
  const follow = await ask_side_chat("Copy the original source code and the new side-chat code from our earlier exchange. Output SOURCE=...; TURN=... .");
  assert.deepEqual(follow.context, { parent_turns: first.context.parent_turns,
    previous_turns: [{ event_ref: first.event_ref, question: first.text, reply: first.answer }] });
  assert.ok(follow.answer.includes(original_code) && follow.answer.includes(next_code));
  assert.deepEqual(await (await app.api(main_path)).json(), original);
  assert.deepEqual(main_inputs(), before);
  record("main_isolation", { before: page.parse(original).messages, unchanged_after_first_and_follow_up: true });

  core.child.kill("SIGTERM");
  await core.finished;
  core = await app.start(env);
  const redacted = await get_side();
  assert.deepEqual(redacted.map(message => message.result), [{ state: "unavailable" }, { state: "unavailable" }]);
  assert.ok(!JSON.stringify(redacted).includes(original_code));
  record("revoked_sidebar", { result_states: redacted.map(message => message.result.state), source_in_page: false });
  const after = await ask_side_chat(after_question);
  assert.deepEqual(after.context, { parent_turns: [], previous_turns: [] });
  assert.match(after.answer, /SOURCE\s*=\s*NONE/i);
  assert.match(after.answer, /TURN\s*=\s*NONE/i);
  assert.ok(!after.answer.includes(original_code) && !after.answer.includes(next_code));
  assert.deepEqual(main_inputs(), before);
  assert.equal(observed.size, 3);
  const order_attempts = sql.prepare("SELECT count(*) AS count FROM order_attempts").get()?.count;
  const stub_sends = telegram.calls.filter(call => call.method === "sendMessage").length;
  assert.equal(order_attempts, 0);
  assert.equal(stub_sends, 1);
  record("side_effect_counts", { order_attempts, stub_sends, real_model_requests: observed.size });
});
