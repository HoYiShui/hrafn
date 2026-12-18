import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import { z } from "zod";
import {
  account_directory, account_directory_path, exchange_change, exchange_config_status, exchange_path,
  exchange_preview, exchange_receipt, exchange_status_path,
} from "../../src/contracts/exchange-connections.js";
import { read_grant_view } from "../../src/contracts/account-read.js";
import { session_facts } from "../../src/contracts/facts.js";
import { session_confirmation } from "../../src/contracts/session.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const master_a = `0x${"a1".repeat(20)}`;
const master_b = `0x${"b1".repeat(20)}`;
const sub_a = `0x${"a2".repeat(20)}`;
const sub_b = `0x${"b2".repeat(20)}`;
const sub_c = `0x${"b3".repeat(20)}`;
const hidden_balance = "777777.123456789";
const sub_account = (master: string, subAccountUser: string, name: string) => ({
  master, subAccountUser, name, clearinghouseState: { withdrawable: hidden_balance },
});

async function start_exchange_fixture_for_tests(t: TestContext) {
  const rosters = new Map([
    [master_a, [sub_account(master_a, sub_a, "Shared"), sub_account(master_a, sub_a.toUpperCase().replace("0X", "0x"), "Shared")]],
    [master_b, [sub_account(master_b, sub_b, "Shared")]],
  ]);
  const calls: { type: string; user: string }[] = [];
  const quantities = new Map([[sub_a, "11.001"], [sub_b, "22.002"], [sub_c, "33.003"]]);
  const server = createServer(async (request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/info");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const query = z.object({ type: z.string(), user: z.string().optional() }).parse(JSON.parse(Buffer.concat(chunks).toString()));
    const { type, user } = query;
    const send = (value: unknown) => response.end(JSON.stringify(value));
    if (type === "l2Book") {
      send({ coin: "BTC", time: Date.now(), levels: [[{ px: "1", sz: "3" }], [{ px: "2", sz: "1" }]] });
      return;
    }
    assert.ok(user);
    calls.push({ type, user });
    if (type === "userRole") send({ role: rosters.has(user) ? "user" : "subAccount" });
    else if (type === "subAccounts") send(rosters.get(user) ?? null);
    else if (type === "openOrders") send([]);
    else {
      assert.equal(type, "clearinghouseState");
      const quantity = quantities.get(user);
      assert.ok(quantity, `unexpected account read for ${user}`);
      send({ time: Date.now(), assetPositions: [{ position: { coin: "SOL", szi: quantity } }] });
    }
  });
  const sockets = new WebSocketServer({ server });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = String(address.port);
  const core = await create_core_fixture_for_tests(t);
  const management_token = randomUUID();
  async function start(env: NodeJS.ProcessEnv = {}) {
    const process = core.launch({ CONFIG_AUTH_TOKEN: management_token,
      C2_MAINNET_PORT: port, C2_TESTNET_PORT: port, ...env }, "tests/scenarios/exchange-connection-core.ts");
    await wait_for_for_tests(() => process.stdout.includes('"kind":"core_ready"')
      || process.child.exitCode !== null || process.child.signalCode !== null, 25_000);
    if (!process.stdout.includes('"kind":"core_ready"')) assert.fail((await process.finished).stderr);
    return process;
  }
  return { core, start, rosters, calls, management_token };
}

const versioned = { schema_version: z.literal(1) };

function get_exchange_test_client(core: Awaited<ReturnType<typeof create_core_fixture_for_tests>>, management_token: string) {
  function management(path: string, body?: object, id?: string) {
    return fetch(`http://127.0.0.1:${core.port}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${management_token}`, ...(id && { "Idempotency-Key": id }),
        ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(6000),
    });
  }
  async function cli<T>(schema: z.ZodType<T>, args: string[]) {
    const result = await core.cli(args, "", { CONFIG_AUTH_TOKEN: management_token });
    assert.ok(!(result.stdout + result.stderr).includes(management_token));
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    assert.ok(!result.stdout.includes(hidden_balance));
    return schema.parse(JSON.parse(result.stdout));
  }
  async function change(args: string[], id = randomUUID()) {
    const preview = await cli(exchange_preview.extend(versioned), [...args, "--dry-run"]);
    assert.deepEqual(preview.conflicts, []);
    const body = exchange_change.parse({ edit: preview.edit, expected_version: preview.expected_version,
      preview_id: preview.preview_id, confirmed: true });
    const receipt = await cli(exchange_receipt.extend(versioned), [...args, "--confirm", "--expected-version",
      String(body.expected_version), "--preview-id", body.preview_id, "--request-id", id]);
    return { receipt, body, id };
  }
  async function list_accounts() {
    const response = await management(account_directory_path);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes(hidden_balance));
    return account_directory.extend(versioned).parse(JSON.parse(text)).accounts;
  }
  async function post_session(path: string, body: object) {
    const response = await core.api(path, { method: "POST", id: randomUUID(), body });
    assert.equal(response.status, 200, await response.clone().text());
    return z.looseObject({ session_ref: z.uuid() }).parse(await response.json());
  }
  async function bind(session_ref: string, account_ref: string) {
    const path = `/v1/sessions/${session_ref}`;
    const draft = await post_session(path, { kind: "account_bind", account_ref });
    return draft.approve ? post_session(path, session_confirmation.parse(draft.approve)) : draft;
  }
  async function grant(account_ref: string, action: "grant" | "revoke", expected_revision: number) {
    const response = await core.api(`/v1/accounts/${account_ref}/read-authorization`, { method: "POST",
      body: { action, expected_revision, confirmed: true } });
    assert.equal(response.status, 200, await response.clone().text());
    return read_grant_view.extend(versioned).parse(await response.json());
  }
  async function facts(session_ref: string, refresh = false) {
    const response = await core.api(`/v1/sessions/${session_ref}/facts${refresh ? "?refresh=1" : ""}`);
    assert.equal(response.status, 200, await response.clone().text());
    const text = await response.text();
    assert.ok(!text.includes(sub_a) && !text.includes(sub_b) && !text.includes(sub_c));
    return session_facts.extend(versioned).parse(JSON.parse(text));
  }
  return { management, cli, change, list_accounts, post_session, bind, grant, facts };
}

test("CLI and Core isolate Hyperliquid wallets, Session reads and discovery failures", { timeout: 120_000 }, async t => {
  const { core, start, rosters, calls, management_token } = await start_exchange_fixture_for_tests(t);
  const core_process = await start();
  const { management, cli, change, list_accounts, post_session, bind, grant, facts } = get_exchange_test_client(core, management_token);
  assert.equal((await core.api(account_directory_path)).status, 401);
  assert.equal((await management("/v1/health")).status, 401);
  const connect = (address: string) => change(["exchange", "connect", "hyperliquid", "--network", "MAINNET", "--master", address]);
  const a = await connect(master_a);
  const b = await connect(master_b);
  assert.equal(a.receipt.apply_state, "applied");
  assert.equal(b.receipt.apply_state, "applied");
  const connection_a = a.receipt.connection_ref;
  const connection_b = b.receipt.connection_ref;
  assert.notEqual(connection_a, connection_b);
  assert.equal((await management(exchange_path, a.body, a.id)).status, 200);
  assert.equal(calls.filter(call => call.type === "userRole").length, 2);
  const sync = (ref: string) => change(["exchange", "sync", ref]);
  const sync_a = await sync(connection_a);
  assert.equal(sync_a.receipt.apply_state, "applied");
  assert.equal((await sync(connection_b)).receipt.apply_state, "applied");
  const listed = await cli(account_directory.extend(versioned), ["account", "list"]);
  assert.deepEqual(listed.accounts, await list_accounts());
  assert.equal(listed.accounts.length, 4);
  assert.ok(listed.accounts.every(row => !row.read_authorization.account_facts && !row.trading_enabled && row.binding === null));
  const first = listed.accounts.find(row => row.address === sub_a);
  const second = listed.accounts.find(row => row.address === sub_b);
  assert.ok(first && second);
  assert.equal(first.alias, second.alias);
  assert.equal(first.connection_ref, connection_a);
  assert.equal(second.connection_ref, connection_b);
  assert.notEqual(first.account_ref, second.account_ref);
  const session_a = (await post_session("/v1/sessions", { name: "Wallet A" })).session_ref;
  const session_b = (await post_session("/v1/sessions", { name: "Wallet B" })).session_ref;
  assert.equal((await bind(session_a, first.account_ref)).state, "refused");
  const unbound = await facts(session_a, true);
  assert.equal(unbound.account.status, "unknown");
  assert.equal(unbound.market.status, "current");
  assert.ok(calls.every(call => call.type === "userRole" || call.type === "subAccounts"));
  assert.equal((await grant(first.account_ref, "grant", 0)).revision, 1);
  assert.equal((await grant(second.account_ref, "grant", 0)).revision, 1);
  const binding_a = (await bind(session_a, first.account_ref)).binding_ref;
  const binding_b = (await bind(session_b, second.account_ref)).binding_ref;
  assert.ok(binding_a && binding_b);
  const check_quantity = async (session_ref: string, quantity: string) => {
    const account = (await facts(session_ref, true)).account;
    assert.equal(account.status, "current");
    assert.equal(account.positions.kind, "known");
    assert.equal(account.positions.value[0]?.quantity, quantity);
  };
  await check_quantity(session_a, "11.001");
  await check_quantity(session_b, "22.002");
  const read_count = calls.length;
  assert.equal((await core.api(`/v1/sessions/${session_a}/facts?account_ref=${second.account_ref}`)).status, 400);
  assert.equal(calls.length, read_count);
  rosters.set(master_a, [sub_account(master_a, sub_a, "Renamed")]);
  assert.equal((await sync(connection_a)).receipt.apply_state, "applied");
  const renamed = (await list_accounts()).find(row => row.address === sub_a);
  assert.equal(renamed?.alias, "Renamed");
  assert.equal(renamed?.account_ref, first.account_ref);
  assert.equal(renamed?.binding?.binding_ref, binding_a);
  assert.equal((await management(exchange_path, sync_a.body, randomUUID())).status, 409);
  const revoked = await grant(first.account_ref, "revoke", 1);
  assert.equal(revoked.account_facts, false);
  for (const refresh of [false, true]) assert.equal((await facts(session_a, refresh)).account.status, "unknown");
  assert.equal(calls.filter(call => call.user === sub_a && call.type === "clearinghouseState").length, 1);
  rosters.set(master_a, [sub_account(master_b, sub_c, "Wrong owner")]);
  const failed = (await sync(connection_a)).receipt;
  assert.equal(failed.failure_reason, "DISCOVERY_FAILED");
  const status = await cli(exchange_config_status.extend(versioned), ["config", "status", "exchange"]);
  const status_a = status.connections.find(row => row.connection_ref === connection_a);
  assert.equal(status_a?.state, "active");
  assert.equal(status_a?.desired_version, failed.version);
  assert.equal(status_a?.effective_version, failed.version - 1);
  assert.equal((await change(["exchange", "disable", connection_a])).receipt.apply_state, "applied");
  rosters.set(master_b, [sub_account(master_b, sub_b, "Shared"), sub_account(master_b, sub_c, "New")]);
  assert.equal((await sync(connection_b)).receipt.apply_state, "applied");
  const after = await list_accounts();
  const added = after.find(row => row.address === sub_c);
  assert.ok(added && added.available && !added.read_authorization.account_facts && added.binding === null);
  assert.equal(after.find(row => row.address === sub_b)?.binding?.binding_ref, binding_b);
  assert.equal(after.find(row => row.address === sub_a)?.available, false);
  await check_quantity(session_b, "22.002");
  assert.equal(core_process.child.exitCode, null);
  assert.ok(calls.every(call => call.user !== sub_c));
});
