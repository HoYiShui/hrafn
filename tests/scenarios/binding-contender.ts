import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";

const operation = session_operations.record_session_command;
const path = process.argv[2];
if (!process.send) throw new Error("Expected a test IPC channel");
if (path) {
  const db = new DatabaseSync(path, { timeout: 500 });
  await initialize_connection(db, 500);
  process.on("disconnect", () => db.close());
  process.on("message", (message: unknown) => {
    const request = operation.input.parse(message);
    const start = process.hrtime.bigint();
    const result = run_transaction(db, operation.mode, 3, undefined, () => operation.run(db, request));
    const end = process.hrtime.bigint();
    assert.equal(result.kind, "receipt");
    process.send?.({ start: String(start), end: String(end), result: JSON.parse(result.json).result });
  });
} else {
  const port = z.coerce.number().int().positive().parse(process.env.API_PORT);
  const token = z.uuid().parse(process.env.API_AUTH_TOKEN);
  process.on("message", async (message: unknown) => {
    const { operation: action, request_id } = operation.input.parse(message);
    assert.equal(action.kind, "command");
    const start = process.hrtime.bigint();
    const reply = await fetch(`http://127.0.0.1:${port}/v1/sessions/${action.session_ref}`, {
      method: "POST", body: JSON.stringify(action.command), redirect: "error", signal: AbortSignal.timeout(6000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": request_id },
    });
    assert.equal(reply.status, 200);
    const { schema_version, ...result } = z.looseObject({ schema_version: z.literal(1) }).parse(await reply.json());
    const end = process.hrtime.bigint();
    process.send?.({ start: String(start), end: String(end), result });
  });
}
process.send("ready");
