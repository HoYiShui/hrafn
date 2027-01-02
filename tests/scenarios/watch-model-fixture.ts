import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import { z } from "zod";
import { wait_for_for_tests } from "./core-fixture.js";

const model = "synthetic-market-watch";
const request_schema = z.object({ system: z.string(), max_tokens: z.int().positive().exactOptional(), messages: z.array(z.object({ content: z.unknown() })),
  tools: z.array(z.object({ name: z.string(), description: z.string().optional(), input_schema: z.unknown().optional() })) });

export async function start_model_for_tests(t: TestContext) {
  const requests: { body: z.infer<typeof request_schema>; response: ServerResponse }[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/v1/messages");
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push({ body: request_schema.parse(JSON.parse(Buffer.concat(chunks).toString())), response });
    } catch (error) {
      errors.push(error);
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
    assert.deepEqual(errors, []);
  });
  return { requests, env: { TEST_MODEL_URL: `http://127.0.0.1:${address.port}`, TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model,
    TEST_MODEL_TIMEOUT: "12000" }, async next(index: number) {
    await wait_for_for_tests(() => requests.length > index, 7000);
    const request = requests[index];
    assert.ok(request);
    return { body: request.body, send(content: object[], stop_reason = "tool_use") {
      request.response.setHeader("content-type", "application/json");
      request.response.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model,
        content, stop_reason, usage: { input_tokens: 10, output_tokens: 8 } }));
    } };
  } };
}

export const tool = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
export const silence = tool("silent", "record_input_processing", { kind: "done", basis: "No new setup",
  outcome: { kind: "no_reply", reason: "no_action_required", explanation: "The close adds no new information." } });
