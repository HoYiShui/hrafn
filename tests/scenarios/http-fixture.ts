import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";

// Node skips later after hooks when an earlier assertion throws. Close on
// test cancellation as well so a failed fixture never keeps the worker alive.
export function register_http_cleanup_for_tests(t: TestContext, server: ReturnType<typeof createServer>, errors: unknown[]) {
  const closed = new Promise<void>(resolve => server.once("close", resolve));
  function close() {
    if (!server.listening) return;
    server.close();
    server.closeAllConnections();
  }
  t.signal.addEventListener("abort", close, { once: true });
  t.after(async () => {
    close();
    await closed;
    assert.deepEqual(errors, []);
  });
}

export async function start_http_fixture_for_tests(t: TestContext,
  respond: (body: string, request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
  const errors: unknown[] = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      await respond(Buffer.concat(chunks).toString(), request, response);
    } catch (error) {
      errors.push(error);
      response.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  register_http_cleanup_for_tests(t, server, errors);
  return String(address.port);
}
