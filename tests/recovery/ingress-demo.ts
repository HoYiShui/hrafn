import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { get_inbound_receipt, record_inbound_event } from "../../src/runtime/ingress.js";
import { open_database } from "../../src/store/db.js";
import { event, general } from "./ingress-fixtures.js";

if (process.argv.length !== 2) throw new Error("The Inbox demo takes no arguments");
process.umask(0o077);
const directory = await mkdtemp(join(tmpdir(), "hrafn-inbox-demo-"));
const path = join(directory, "inbox.sqlite");
try {
  const db = await open_database(path);
  try {
    {
      using sql = new DatabaseSync(path);
      sql.prepare("INSERT INTO conversation_scopes VALUES (?, 'general', NULL, 0)").run(general.scope_ref);
    }
    const first = await record_inbound_event(db, general, event);
    assert.equal(first.kind, "accepted");
    assert.equal(first.seq, 1);
    assert.deepEqual(await record_inbound_event(db, general, event), first);

    const second_event = { ...event, source_event_id: "second" };
    const second = await record_inbound_event(db, general, second_event);
    assert.equal(second.kind, "accepted");
    assert.equal(second.seq, 2);
    assert.deepEqual(await get_inbound_receipt(db, general, second_event.source_event_id), second);
  } finally {
    await db.close();
  }
  process.stdout.write(`${path}\n`);
} catch (error) {
  await rm(directory, { recursive: true, force: true });
  throw error;
}
