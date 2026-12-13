import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { read_grant_view } from "../../src/contracts/account-read.js";
import { session_facts } from "../../src/contracts/facts.js";
import { session_confirmation } from "../../src/contracts/session.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const three_shorts = [["BTC", "-1"], ["ETH", "-2"], ["SOL", "-3"]];

test("read-only position review requires complete fresh observations in the same binding and grant", async t => {
  let time = Date.now();
  let positions = three_shorts;
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/info");
    let body = "";
    for await (const chunk of req) body += chunk;
    const { type, user } = z.object({ type: z.string(), user: z.string().optional() }).parse(JSON.parse(body));
    if (type === "l2Book") { res.end('{"coin":"BTC","time":1,"levels":[[],[]]}'); return; }
    assert.equal(user, "synthetic-0");
    if (type === "openOrders") { res.end("[]"); return; }
    assert.equal(type, "clearinghouseState");
    res.end(JSON.stringify({ time, assetPositions: positions.map(([coin, szi]) => ({ position: { coin, szi } })) }));
  });
  const wss = new WebSocketServer({ server });
  t.after(() => { for (const peer of wss.clients) peer.terminate(); wss.close(); server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const app = await create_core_fixture_for_tests(t);
  const account_ref = randomUUID();
  await app.start({ REPLAY_PORT: String(address.port), FIRST_REF: account_ref, SECOND_REF: randomUUID() }, "tests/contracts/facts-core.ts");
  using audit = new DatabaseSync(app.db, { readOnly: true });
  const root = "/v1/sessions";
  const posted = async (path: string, body: object) => {
    const reply = await app.api(path, { method: "POST", id: randomUUID(), body });
    assert.equal(reply.status, 200);
    return reply.json();
  };
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await posted(root, { name: "Read-only review" }));
  const path = `${root}/${session_ref}`;
  const confirm = async (draft: object) => {
    const view = z.object({ approve: session_confirmation }).parse(await posted(path, draft));
    return posted(path, view.approve);
  };
  const grant_path = `/v1/accounts/${account_ref}/read-authorization`;
  async function change_grant(action: "grant" | "revoke", expected_revision: number) {
    const result = read_grant_view.extend({ schema_version: z.literal(1) })
      .parse(await posted(grant_path, { action, expected_revision, confirmed: true }));
    assert.equal(result.revision, expected_revision + 1);
    assert.equal(result.account_facts, action === "grant");
  }
  async function sample(next: string[][], at = Date.now()) {
    positions = next;
    time = at;
    const reply = await app.api(`${path}/facts?refresh=1`);
    assert.equal(reply.status, 200);
    return session_facts.extend({ schema_version: z.literal(1) }).parse(await reply.json()).account;
  }
  const count = () => audit.prepare("SELECT count(*) n FROM context_records WHERE session_id=? AND source='position_review'")
    .get(session_ref)?.n;

  await change_grant("grant", 0);
  const binding = z.object({ binding_ref: z.uuid(), generation: z.literal(1) }).parse(await confirm({ kind: "account_bind", account_ref }));
  assert.equal((await sample([], Date.now() - 31_000)).status, "stale");
  assert.equal(count(), 0);
  assert.equal((await sample(three_shorts)).status, "current");
  assert.equal(count(), 0);
  assert.equal((await sample([["SOL", "-3.0"], ["ETH", "-2.000"], ["BTC", "-1.00"]])).status, "current");
  assert.equal(count(), 0);
  const partial = await sample([["BTC", "-0.5"], ["ETH", "invalid"]]);
  assert.ok("positions" in partial && partial.positions.kind === "partial");
  assert.equal(count(), 0);

  const smaller = [["BTC", "-0.5"], ["ETH", "-2"], ["SOL", "-1.5"]];
  const cached = await sample(smaller);
  assert.equal(cached.status, "current");
  assert.equal(count(), 0);
  assert.equal((await sample([], time)).reason, "source_conflict");
  assert.equal(count(), 0);
  assert.equal((await sample([], Date.now() + 10_000)).status, "unknown");
  assert.equal((await sample([], time - 50_000)).status, "unknown");
  assert.equal(count(), 0);
  assert.equal((await sample(three_shorts)).status, "current");
  assert.equal(count(), 0);
  const changed = await sample(smaller.slice(0, 2));
  assert.equal(changed.status, "current");
  assert.ok("positions" in changed && changed.positions.kind === "known");
  assert.deepEqual(changed.positions.value.map(({ market, side, quantity }) => ({ market, side, quantity })),
    [{ market: "BTC", side: "short", quantity: "0.5" }, { market: "ETH", side: "short", quantity: "2" }]);
  assert.equal(count(), 1);
  const same_time = time;
  assert.deepEqual(await sample(smaller.slice(0, 2), same_time), changed);
  assert.equal(count(), 1);

  await change_grant("revoke", 1);
  assert.equal((await sample([])).reason, "no_read_authorization");
  await change_grant("grant", 2);
  assert.equal((await sample([])).status, "current");
  assert.equal(count(), 1);

  assert.equal(z.object({ state: z.string() }).parse(await confirm({ kind: "account_unbind", binding_ref: binding.binding_ref })).state,
    "closing");
  await wait_for_for_tests(() => audit.prepare("SELECT status FROM account_bindings WHERE id=?").get(binding.binding_ref)?.status === "closed");
  assert.equal(z.object({ generation: z.number() }).parse(await confirm({ kind: "account_bind", account_ref })).generation, 2);
  assert.equal((await sample(three_shorts)).status, "current");
  assert.equal(count(), 1);
  assert.equal(audit.prepare(`SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE 'position-review:%'`).get()?.n, 1);
});
