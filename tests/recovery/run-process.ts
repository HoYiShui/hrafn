import assert from "node:assert/strict";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { record_inbound_event } from "../../src/runtime/ingress.js";
import { open_database } from "../../src/store/db.js";
import { event, general } from "./ingress-fixtures.js";
import { commit_tool_for_tests, model, reply } from "./run-fixtures.js";

const [, , path, mode] = process.argv;
assert.ok(path && process.send);
const db = await open_database(path);
if (mode === "interrupt") {
  const sql = new DatabaseSync(path);
  sql.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA synchronous=FULL");
  const claim = await db.execute("claim_scope_work", { scope_ref: "scope", lease_owner: "agent", lease_ms: 500 });
  assert.ok(claim);
  const step = await db.execute("prepare_run_step", { claim, model });
  assert.equal(step.kind, "model");
  const batch = await db.execute("record_model_reply", { claim, model_call_ref: step.model_call_ref, reply: {
    response_json: '{"tools":["complete","read"]}',
    tools: [...reply.tools, { tool_use_id: "read", tool_name: "get_account_facts", args_json: "{}" }],
  } });
  assert.ok(batch);
  commit_tool_for_tests(sql, claim, batch, 0);
  process.send(claim);
} else {
  assert.equal(mode, "receive");
  const work = once(process, "message");
  process.send("ready");
  const scopes = z.array(z.string()).parse((await work)[0]);
  const receipts = await Promise.all(scopes.map(scope_ref => record_inbound_event(db, { ...general, scope_ref },
    { ...event, source_event_id: `next-${scope_ref}` })));
  for (const receipt of receipts) {
    assert.equal(receipt.kind, "accepted");
    assert.equal(receipt.seq, 2);
  }
  process.send(receipts.length);
  await db.close();
}
