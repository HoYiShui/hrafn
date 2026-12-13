import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { allocate_replay_nonce } from "../../src/adapters/exchanges/hyperliquid/nonce.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { clock, other_address, signer_address } from "./hyperliquid-replay.js";

test("Hyperliquid nonce follows the signer across connections, clock rollback and restart", async t => {
  const dir = mkdtempSync(resolve(".hyperliquid-nonce-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = resolve(dir, "replay.db");
  const next = (db: DatabaseSync, signer: string, now_ms: number) => run_transaction(db, "write", 1, undefined,
    () => allocate_replay_nonce(db, signer, now_ms));
  {
    using first = new DatabaseSync(path);
    using second = new DatabaseSync(path);
    await initialize_connection(first, 500);
    await initialize_connection(second, 500);
    assert.throws(() => allocate_replay_nonce(first, signer_address, clock));
    assert.equal(next(first, signer_address, clock), clock);
    assert.equal(next(second, `0x${"EF".repeat(20)}`, clock), clock + 1);
    assert.equal(next(first, other_address, clock), clock);
    assert.throws(() => run_transaction(second, "write", 1, undefined, () => {
      assert.equal(allocate_replay_nonce(second, signer_address, clock), clock + 2);
      throw new Error("attempt rolled back");
    }), /attempt rolled back/);
  }
  using reopened = new DatabaseSync(path);
  await initialize_connection(reopened, 500);
  assert.equal(next(reopened, signer_address, clock - 1), clock + 2);
  assert.throws(() => next(reopened, signer_address, clock - 1000), /window/);
  const rows = reopened.prepare(`SELECT network,signer_identity,last_nonce,updated_at FROM signer_nonces
    WHERE exchange='hyperliquid' ORDER BY last_nonce`).all();
  assert.deepEqual(rows.map(row => ({ ...row })), [
    { network: "replay", signer_identity: other_address, last_nonce: clock, updated_at: clock },
    { network: "replay", signer_identity: signer_address, last_nonce: clock + 2, updated_at: clock },
  ]);
});
