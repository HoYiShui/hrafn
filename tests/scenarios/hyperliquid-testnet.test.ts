import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { computeAddress, getBytes, keccak256, verifyTypedData } from "ethers";
import { LosslessNumber, stringify } from "lossless-json";
import { prepare_cancel_action, prepare_place_action } from "../../src/adapters/exchanges/hyperliquid/actions.js";
import { build_agent_typed_data, encode_signing_input } from "../../src/adapters/exchanges/hyperliquid/signing.js";
import { positive_decimal } from "../../src/adapters/exchanges/hyperliquid/native.js";
import { testnet_request } from "../../src/trading/hl-testnet-records.js";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { build_role_env } from "../../src/bootstrap/config.js";
import { exchange_change, exchange_import_path, exchange_path, exchange_preview, exchange_receipt } from "../../src/contracts/exchange-connections.js";
import { testnet_job, type TestnetGrant } from "../../src/contracts/hl-testnet.js";
import { market_snapshot_result } from "../../src/contracts/market.js";
import { order_publication } from "../../src/contracts/order-proposals.js";
import { session_history_page } from "../../src/contracts/session-history.js";
import { testnet_execution_operations } from "../../src/trading/hl-testnet-execution.js";
import { get_testnet_execution_target } from "../../src/trading/hl-testnet-grant.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_testnet_credential_for_tests } from "./hyperliquid-testnet-credentials.js";

const display = z.object({ approve: z.looseObject({}) });
const publication = z.object(order_publication.shape);
const account_address = `0x${"a".repeat(40)}`;
const synthetic_key = `0x${createHash("sha256").update("Hrafn Testnet offline fixture").digest("hex")}`;
const signer_address = computeAddress(synthetic_key).toLowerCase();
const entry = "tests/scenarios/hyperliquid-testnet-process.ts";
const model = "synthetic-market-and-testnet";
const mainnet_mark = "62000.125";
const model_request = z.object({ model: z.literal(model), tools: z.array(z.object({ name: z.string() })),
  messages: z.array(z.object({ content: z.unknown() })) });
const model_results = z.array(z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(),
  is_error: z.boolean().optional() }));

test("official HTTP entry requires a separate Testnet grant and approves only the selected sealed items", async t => {
  const app = await create_core_fixture_for_tests(t);
  const account_ref = randomUUID();
  const grant: TestnetGrant = { grant_ref: randomUUID(), account_ref, account_address, signer_address,
    read_revision: 1, starts_at_ms: Date.now() - 1000, expires_at_ms: Date.now() + 60_000, market: "BTC",
    max_order_usdc: "100", max_total_usdc: "150", max_actions: 4, allow_cancel: true };
  const credential = create_testnet_credential_for_tests(app.db, synthetic_key);
  const env = { ...credential, HRAFN_HL_TESTNET_GRANT: JSON.stringify(grant), HRAFN_HL_READ_REF: account_ref,
    HYPERLIQUID_NETWORK: "TESTNET", HYPERLIQUID_ACCOUNT_ADDRESS: account_address };
  assert.equal(build_role_env("agent", env).HRAFN_HL_TESTNET_GRANT, undefined);
  assert.equal(build_role_env("reconciler", env).HRAFN_HL_TESTNET_GRANT, undefined);
  let core = await app.start(env);
  const post = async (path: string, body: object, id = randomUUID()) => z.looseObject({}).parse(await (await app.api(path,
    { method: "POST", body, id })).json());
  const authorization = `/v1/accounts/${account_ref}/read-authorization`;
  assert.equal((await post(authorization, { action: "grant", expected_revision: 0, confirmed: true })).revision, 1);
  const session_ref = z.uuid().parse((await post("/v1/sessions", { name: "Testnet fixture" })).session_ref);
  const path = `/v1/sessions/${session_ref}`;
  const system = display.parse(await post(path, { kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }));
  const version = z.uuid().parse((await post(path, system.approve)).version_ref);
  const binding = display.parse(await post(path, { kind: "account_bind", account_ref }));
  const binding_ref = z.uuid().parse((await post(path, binding.approve)).binding_ref);
  const intent = { action: "place", account_ref, binding_ref, system_version_ref: version, market: "BTC",
    side: "buy", position_effect: "increase", quantity: { kind: "absolute", quantity: "0.001", unit: "base" },
    method: { kind: "limit", price: "50000", time_in_force: "GTC" }, protections: [], account_impact: "synthetic" };
  assert.equal((await post(path, { kind: "order", items: [intent] })).state, "refused");
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  core = await app.start({ ...env, HRAFN_HL_TESTNET_EXECUTE: "true",
    HL_TESTNET_FIXTURE_URL: "http://127.0.0.1:1" }, entry);
  assert.equal((await post(path, { kind: "order", items: [{ ...intent, market: "ETH" }] })).state, "refused");
  assert.equal((await post(path, { kind: "order", items: [{ ...intent, method: { ...intent.method, price: "200000" } }] })).state, "refused");
  const proposal = publication.parse(await post(path, { kind: "order", items: [intent, intent] }));
  assert.match(proposal.text, /Hyperliquid Testnet/u);
  assert.match(proposal.text, /0\.001 base/u);
  const [item_ref] = proposal.approve.args.item_refs;
  const id = randomUUID();
  const choice = { ...proposal.approve, args: { ...proposal.approve.args, item_refs: [item_ref] } };
  assert.equal((await post(path, choice, id)).state, "approved");
  assert.equal((await post(path, choice, id)).state, "approved");
  using db = new DatabaseSync(app.db);
  const jobs = db.prepare("SELECT item_id,payload_json FROM jobs WHERE kind='submit_order'").all();
  assert.deepEqual(jobs.map(row => [row.item_id, row.payload_json]), [[item_ref, testnet_job]]);
  const stale = publication.parse(await post(path, { kind: "order", items: [intent] }));
  assert.equal((await post(authorization, { action: "revoke", expected_revision: 1, confirmed: true })).revision, 2);
  assert.equal((await post(path, stale.approve)).state, "refused");
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);

  assert.equal((await post(authorization, { action: "grant", expected_revision: 2, confirmed: true })).revision, 3);
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  const active_grant = { ...grant, grant_ref: randomUUID(), read_revision: 3, starts_at_ms: Date.now() - 1000,
    expires_at_ms: Date.now() + 60_000 };
  let submissions = 0;
  const exchange = createServer(async (request, response) => {
    if (request.url === "/exchange") submissions++;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const query = z.object({ type: z.string(), user: z.string() }).safeParse(JSON.parse(Buffer.concat(chunks).toString()));
    if (request.url === "/info" && query.success && query.data.user === account_address) {
      if (query.data.type === "userRole") return response.end(JSON.stringify({ role: "user" }));
      if (query.data.type === "subAccounts") return response.end("[]");
    }
    return response.writeHead(503).end();
  });
  exchange.listen(0, "127.0.0.1");
  await once(exchange, "listening");
  t.after(() => { exchange.closeAllConnections(); exchange.close(); });
  const address = exchange.address();
  assert.ok(address && typeof address !== "string");
  const management_token = randomUUID();
  const start = () => app.start({ ...env, CONFIG_AUTH_TOKEN: management_token, HL_C3_FIXTURE_CORE: "true",
    HL_TESTNET_FIXTURE_URL: `http://127.0.0.1:${address.port}`, HRAFN_HL_TESTNET_EXECUTE: "true",
    HRAFN_HL_TESTNET_GRANT: JSON.stringify(active_grant) }, entry);
  core = await start();
  const queued = publication.parse(await post(path, { kind: "order", items: [intent] }));
  assert.equal((await post(path, queued.approve)).state, "approved");
  const old_item = queued.approve.args.item_refs[0]!;
  assert.equal(get_testnet_execution_target(db, active_grant, Date.now())?.account.kind, "direct");

  async function change_connection(edit: z.infer<typeof exchange_change>["edit"]) {
    async function manage(route: string, body: object) {
      const response = await fetch(`http://127.0.0.1:${app.port}${route}`, { method: "POST", body: JSON.stringify(body),
        headers: { authorization: `Bearer ${management_token}`, "content-type": "application/json", "idempotency-key": randomUUID() },
        signal: AbortSignal.timeout(6000) });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    }
    const route = edit.action === "import" ? exchange_import_path : exchange_path;
    const versioned = { schema_version: z.literal(1) };
    const { expected_version, preview_id } = exchange_preview.extend(versioned).parse(await manage(`${route}/preview`, edit));
    const change = exchange_change.parse({ edit, expected_version, preview_id, confirmed: true });
    const receipt = exchange_receipt.extend(versioned).parse(await manage(route, change));
    assert.equal(receipt.apply_state, "applied");
    return receipt.connection_ref;
  }
  const connection_ref = await change_connection({ action: "import" });
  assert.equal(get_testnet_execution_target(db, active_grant, Date.now()), undefined);
  await change_connection({ action: "disable", connection_ref });
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await start();
  assert.equal((await post(path, { kind: "order", items: [intent] })).state, "refused");
  assert.equal(db.prepare("SELECT status FROM jobs WHERE kind='submit_order' AND item_id=?").get(old_item)?.status, "queued");
  assert.equal(testnet_execution_operations.get_next_testnet_submission.run(db, active_grant), undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM signer_nonces").get()?.n, 0);
  assert.equal(submissions, 0);
});

const tests = [
  ["place", "anonymous mainnet tools coexist with separately approved Testnet placement and cancel across restart"],
  ["lost-place", "Testnet recovers a lost GTC reply with core offline, ignores stale partials and books each fill once"],
  ["registered", "Testnet never sends after SIGKILL between registration and the HTTP request"],
  ["in-flight", "Testnet never resends after SIGKILL while the exchange request awaits acceptance"],
  ["fill-conflict", "Testnet rolls back a conflicting new fill and publishes one manual review across restart and replay"],
  ["grouped", "Testnet independently reconciles a parent and two protection cloids without implying coverage"],
  ["slot-echo", "Testnet detects a conflicting resting parent cloid echoed in the child slot"],
  ["slot-filled-echo", "Testnet detects a conflicting filled parent cloid echoed in the child slot"],
  ["slot-without-echo", "Testnet leaves a child slot OID unbound without a cloid echo"],
  ["reduce", "Testnet blocks excess reduction and signs the newly approved supported reduction as reduce-only"],
  ["rejected", "Testnet completes an independently rejected placement without any fills"],
  ["filled", "Testnet fails a cancel overtaken by a fill and waits for complete fill history"],
  ["venue-cancel", "Testnet distinguishes an exchange cancellation from the acknowledged user cancel"],
  ["cancel-rejected", "Testnet records a rejected cancel while the verified target remains open"],
  ["lost-cancel", "Testnet leaves an unattributed cancellation unknown after losing the reply"],
  ["expiry", "Testnet rechecks an expiring grant after preflight before reserving a nonce or sending"],
  ["signer-window", "Testnet defers an expired signer and bounds the signed request by the renewed signer expiry"],
] as const;
for (const [scenario, title] of tests) test(title, { timeout: 45_000 }, async t => {
  const echoed_parent = scenario === "slot-echo" || scenario === "slot-filled-echo";
  const slot_response = echoed_parent || scenario === "slot-without-echo";
  const grouped = scenario === "grouped" || slot_response;
  const reducing = scenario === "reduce";
  const mainnet = scenario === "place";
  const before_request = scenario === "registered";
  const before_acceptance = scenario === "in-flight";
  const fill_conflict = scenario === "fill-conflict";
  const lost_place = scenario === "lost-place";
  let history: "partial" | "filled" | "stale" | "complete" = "partial";
  const crash = lost_place || mainnet || before_request || before_acceptance || fill_conflict;
  const app = await create_core_fixture_for_tests(t);
  const account_ref = randomUUID();
  const grant: TestnetGrant = { grant_ref: randomUUID(), account_ref, account_address, signer_address, read_revision: 1,
    starts_at_ms: Date.now() - 1000, expires_at_ms: Date.now() + (scenario === "expiry" ? 10_000 : 60_000),
    market: "BTC", max_order_usdc: "100", max_total_usdc: grouped ? "153" : "100", max_actions: 2, allow_cancel: true, allow_protection: grouped };
  const credential = create_testnet_credential_for_tests(app.db, synthetic_key);
  const key_env = { HRAFN_HL_TESTNET_EXECUTE: "true", HRAFN_HL_TESTNET_GRANT: JSON.stringify(grant) };
  const writes: string[] = [];
  let exchange_requests = 0;
  const reads: string[] = [];
  const mainnet_queries: string[] = [];
  const model_token = randomUUID();
  const requests: { body: z.infer<typeof model_request>; response: ServerResponse }[] = [];
  const failures: unknown[] = [];
  const oid = slot_response ? "43" : "9007199254740993";
  let created_at = 0;
  let changed_at = 0;
  let cloid = "";
  let visible = false;
  let child_first = false;
  let hide_take_profit = false;
  let hide_parent = false;
  let conflict = false;
  let cancelled = false;
  let late_fill = false;
  let position = reducing ? "0.002" : "0";
  let mark = grouped ? "46000" : "50000";
  let signer_expired = scenario === "signer-window";
  let signer_valid_until = 0;
  let preflight_at: number | undefined;
  const child_cloids = new Map<string, { oid: string; price: string; trigger: string; role: string }>();
  const child_prices = [{ purpose: "take_profit", trigger_price: "55000", limit_price: "54900" },
    { purpose: "stop_loss", trigger_price: "47000", limit_price: "46900" }] as const;
  const child_intents = (slot_response ? child_prices.slice(1) : grouped ? child_prices : [])
    .map(child => ({ ...child, trigger_basis: "mark" as const }));
  const asset = { network: "testnet", dex: "", coin: "BTC", index: 0, szDecimals: 4 } as const;
  const mock = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      if (req.url === "/exchange") exchange_requests++;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString("utf8");
      const query = z.looseObject({ type: z.string().optional() }).parse(JSON.parse(text));
      function respond(body: unknown) { res.end(stringify(body)); }
      if (req.url === "/v1/messages") {
        assert.ok(mainnet);
        assert.equal(req.headers["x-api-key"], model_token);
        requests.push({ body: model_request.parse(query), response: res });
        return;
      }
      if (req.url === "/mainnet/info") {
        assert.ok(mainnet);
        for (const header of ["authorization", "cookie", "x-api-key"]) assert.equal(req.headers[header], undefined);
        if (query.type === "candleSnapshot") {
          z.strictObject({ type: z.literal("candleSnapshot"), req: z.strictObject({ coin: z.literal("BTC"),
            interval: z.literal("1h"), startTime: z.int(), endTime: z.int() }) }).parse(query);
          respond([]);
          return;
        }
        assert.ok(query.type === "metaAndAssetCtxs" || query.type === "l2Book");
        if (query.type === "metaAndAssetCtxs") {
          assert.deepEqual(query, { type: "metaAndAssetCtxs" });
          respond([{ universe: [{ name: "BTC" }] }, [{ markPx: mainnet_mark }]]);
        } else {
          assert.deepEqual(query, { type: "l2Book", coin: "BTC" });
          respond({ time: Date.now(), coin: "BTC", levels: [[{ px: "62000", sz: "1" }], [{ px: "62001", sz: "1" }]] });
        }
        mainnet_queries.push(query.type);
        return;
      }
      if (req.url === "/exchange") {
        using db = new DatabaseSync(app.db, { readOnly: true });
        const row = db.prepare(`SELECT a.item_id,a.status,a.sent_at,a.request_json,j.status job_status,n.last_nonce FROM order_attempts a
          JOIN jobs j ON j.attempt_id=a.id AND j.kind='reconcile_order'
          JOIN signer_nonces n ON n.signer_identity=? AND n.network='testnet' ORDER BY a.rowid DESC LIMIT 1`).get(signer_address);
        const persisted = testnet_request.parse(JSON.parse(z.string().parse(row?.request_json)));
        const item_ref = z.uuid().parse(row?.item_id);
        const now_ms = z.int().parse(row?.sent_at);
        assert.equal(row?.status, "running");
        assert.equal(row?.job_status, "queued");
        assert.equal(row?.last_nonce, persisted.nonce);
        const account = { kind: "direct", scope: persisted.scope, signer_address } as const;
        const prepared = persisted.operation_key === "place"
          ? prepare_place_action({ account, asset, identity: { item_ref, operation_key: "place" }, order: { market: "BTC", side: "buy",
            position_effect: reducing ? "reduce" : "increase", quantity: positive_decimal.parse("0.001"), limit_price: positive_decimal.parse("50000"),
            time_in_force: "GTC", protections: child_intents.map(child => ({ ...child, quantity: positive_decimal.parse("0.001"),
              trigger_price: positive_decimal.parse(child.trigger_price), limit_price: positive_decimal.parse(child.limit_price) })) } })
          : prepare_cancel_action({ account, asset, identity: { item_ref, operation_key: "cancel" },
            order: { scope: account.scope, market: "BTC", target: { kind: "oid", value: oid } } });
        const input = encode_signing_input({ prepared, nonce: persisted.nonce, expires_after: persisted.expires_at_ms, now_ms });
        const { signature, nonce, expiresAfter, vaultAddress } = z.object({ signature: z.object({ r: z.string(), s: z.string(), v: z.int() }),
          nonce: z.int(), expiresAfter: z.int(), vaultAddress: z.null() }).parse(query);
        assert.equal(vaultAddress, null);
        assert.equal(nonce, persisted.nonce);
        assert.equal(expiresAfter, persisted.expires_at_ms);
        assert.ok(expiresAfter <= grant.expires_at_ms && expiresAfter <= signer_valid_until);
        if (scenario === "signer-window") assert.equal(expiresAfter, signer_valid_until);
        assert.ok(text.includes(`"action":${input.action_json}`), text);
        const typed = build_agent_typed_data(input, bytes => getBytes(keccak256(bytes)));
        const types = { Agent: [...typed.types.Agent] };
        assert.equal(typed.message.source, "b");
        assert.equal(verifyTypedData(typed.domain, types, typed.message, signature).toLowerCase(), signer_address);
        assert.notEqual(verifyTypedData(typed.domain, types, { ...typed.message, source: "a" }, signature).toLowerCase(), signer_address);
        writes.push(persisted.operation_key);
        if (persisted.operation_key === "place") {
          if (before_acceptance) return;
          cloid = persisted.client_order_id;
          for (const [index, child] of persisted.orders.slice(1).entries()) {
            child_cloids.set(child.cloid, { oid: slot_response ? "42" : String(700 + index),
              price: child.price, trigger: child.trigger_price ?? "0", role: child.role });
          }
          created_at = Date.now();
          changed_at = created_at;
          if (slot_response) {
            const child_slot = scenario === "slot-filled-echo" ? { filled: { oid: 42, cloid, totalSz: "0.0003", avgPx: "50000" } }
              : { resting: { oid: 42, ...(echoed_parent && { cloid }) } };
            respond({ status: "ok", response: { type: "order", data: { statuses: [{ resting: { oid: 44 } }, child_slot] } } });
          } else if (grouped) respond({ status: "ok", response: { type: "order", data: { statuses: [
            { resting: { oid: new LosslessNumber(oid), cloid } }, { resting: { oid: new LosslessNumber(oid) } }, "waitingForFill",
          ] } } });
          else if (!crash) req.socket.destroy();
        } else {
          cancelled = scenario !== "cancel-rejected";
          if (cancelled && scenario !== "filled") changed_at = Date.now();
          if (scenario === "lost-cancel") req.socket.destroy();
          else respond({ status: "ok", response: { type: "cancel", data: {
            statuses: [cancelled ? "success" : { error: "Synthetic cancel refusal" }],
          } } });
        }
        return;
      }
      assert.equal(req.url, "/info");
      reads.push(query.type ?? "invalid");
      if (query.type !== "metaAndAssetCtxs" && query.type !== "l2Book") assert.equal(query.user, account_address);
      if (query.type === "metaAndAssetCtxs") respond([{ universe: [{ name: "BTC", szDecimals: 4 },
        { name: "DELISTED", szDecimals: 1, isDelisted: true }] }, [{ markPx: mark }, { markPx: "0" }]]);
      else if (query.type === "userAbstraction") {
        assert.equal(reducing, false, "reduce-only must not depend on the new collateral endpoints");
        respond("default");
      }
      else if (query.type === "clearinghouseState") respond({ time: Date.now(), withdrawable: reducing ? "0" : "1000",
        assetPositions: position !== "0" ? [{ position: { coin: "BTC", szi: position } }] : [] });
      else if (query.type === "l2Book") respond({ time: Date.now(), coin: "BTC", levels: [[{ px: "50000", sz: "1" }], [{ px: "50001", sz: "1" }]] });
      else if (query.type === "openOrders") respond(visible && !cancelled ? [{ coin: "BTC" }] : []);
      else if (query.type === "extraAgents") {
        preflight_at = Date.now();
        if (scenario === "expiry") await setTimeout(Math.max(0, grant.expires_at_ms - preflight_at + 10));
        signer_valid_until = Date.now() + (signer_expired ? -1 : scenario === "signer-window" ? 3500 : 60_000);
        respond([{ address: signer_address, validUntil: signer_valid_until }]);
      }
      else if (query.type === "orderStatus") {
        if (lost_place) assert.equal(query.oid, cloid);
        const child = typeof query.oid === "string" ? child_cloids.get(query.oid) : undefined;
        if ((!visible && !(child_first && child?.role === "take_profit")) || (hide_take_profit && child?.role === "take_profit")
          || (hide_parent && !child)) { respond({ status: "unknownOid" }); return; }
        if (child) {
          respond({ status: "order", order: { status: child.role === "stop_loss" ? "rejected" : "open", statusTimestamp: changed_at,
            order: { coin: "BTC", side: "A", limitPx: child.price, sz: "0.001",
              oid: new LosslessNumber(conflict ? oid : child.oid), timestamp: created_at, origSz: "0.001", cloid: query.oid,
              isTrigger: true, triggerPx: child.trigger, reduceOnly: true, isPositionTpsl: false, children: [] } } });
        } else {
          assert.ok(query.oid === cloid || text.includes(`"oid":${oid}`));
          const terminal = history === "filled" || history === "complete";
          const status = terminal ? "filled" : scenario === "rejected" ? "perpMarginRejected" : !cancelled ? "open"
            : scenario === "filled" ? "filled" : scenario === "venue-cancel" ? "marginCanceled" : "canceled";
          respond({ status: "order", order: { status, statusTimestamp: terminal ? created_at + 1 : changed_at,
            order: { coin: "BTC", side: "B", limitPx: "50000", sz: status === "filled" ? "0" : "0.0007",
              oid: new LosslessNumber(oid), timestamp: created_at,
              origSz: "0.001", cloid, isTrigger: false, triggerPx: "0", reduceOnly: reducing, isPositionTpsl: false, children: [] } } });
        }
      } else {
        assert.equal(query.type, "userFillsByTime");
        assert.equal(query.aggregateByTime, false);
        const start_time = z.int().nonnegative().parse(query.startTime);
        if (created_at === 0) { respond([]); return; }
        assert.ok(start_time <= created_at);
        const fill = { coin: "BTC", side: "B", px: fill_conflict ? "50001" : "50000", sz: "0.0003", oid: new LosslessNumber(oid), time: created_at,
          tid: 7, hash: `0x${"7".repeat(64)}`, fee: "0.01", feeToken: "USDC" };
        if (history === "complete") {
          const last = { ...fill, time: created_at + 1, sz: "0.0007", tid: 8, hash: `0x${"8".repeat(64)}` };
          respond([last, fill, last]);
          return;
        }
        respond(visible && scenario !== "rejected" ? [fill, fill, ...(late_fill ? [{ ...fill,
          sz: scenario === "filled" ? "0.0007" : "0.0001", tid: 8, hash: `0x${"8".repeat(64)}` }] : [])] : []);
      }
    } catch (error) {
      failures.push(error);
      res.statusCode = 500;
      res.end();
    }
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => { mock.closeAllConnections(); mock.close(); assert.deepEqual(failures, []); });
  const addr = mock.address();
  assert.ok(addr && typeof addr !== "string");
  const fixture = { HL_TESTNET_FIXTURE_URL: `http://127.0.0.1:${addr.port}` };
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const env = { ...credential, ...key_env, ...fixture, HRAFN_HL_READ_REF: account_ref, HYPERLIQUID_NETWORK: "TESTNET", HYPERLIQUID_ACCOUNT_ADDRESS: account_address,
    ...(mainnet && { ...tools, HRAFN_MARKET: "hyperliquid" }) };
  let core = await app.start({ ...env, ...(before_request && { HL_TESTNET_FIXTURE_PAUSE_BEFORE_REQUEST: "true" }) }, entry);
  const post = async (path: string, body: object, id = randomUUID()) => z.looseObject({}).parse(await (await app.api(path,
    { method: "POST", body, id })).json());
  const authorization = `/v1/accounts/${account_ref}/read-authorization`;
  assert.equal((await post(authorization, { action: "grant", expected_revision: 0, confirmed: true })).revision, 1);
  const session_ref = z.uuid().parse((await post("/v1/sessions", { name: "Testnet official driver" })).session_ref);
  const path = `/v1/sessions/${session_ref}`;
  const system = display.parse(await post(path, { kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }));
  const system_version_ref = z.uuid().parse((await post(path, system.approve)).version_ref);
  const binding = display.parse(await post(path, { kind: "account_bind", account_ref }));
  const binding_ref = z.uuid().parse((await post(path, binding.approve)).binding_ref);
  const intent = { action: "place", account_ref, binding_ref, system_version_ref, market: "BTC", side: "buy",
    position_effect: reducing ? "reduce" : "increase",
    quantity: { kind: "absolute", quantity: "0.001", unit: "base" }, method: { kind: "limit", price: "50000", time_in_force: "GTC" },
    protections: child_intents.map(child => ({ ...child, quantity: { kind: "absolute", quantity: "0.001", unit: "base" } })),
    account_impact: "synthetic" };
  if (grouped) {
    const invalid = { ...intent, protections: [{ purpose: "stop_loss", trigger_basis: "mark", trigger_price: "47000", quantity: intent.quantity }] };
    assert.equal((await post(path, { kind: "order", items: [invalid] })).state, "refused");
  }
  using db = new DatabaseSync(app.db);
  const did_defer = (item_ref: string | undefined) => !!db.prepare(`SELECT 1 FROM jobs WHERE kind='submit_order'
    AND item_id=? AND available_at>created_at`).get(item_ref ?? null);
  const assert_unsent = () => {
    assert.deepEqual(writes, []);
    assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM signer_nonces WHERE network='testnet'").get()?.n, 0);
  };
  if (reducing) {
    for (const observed_position of ["0.002", "-0.0005"]) {
      position = observed_position;
      const blocked = publication.parse(await post(path, { kind: "order", items: [intent] }));
      assert.equal((await post(path, blocked.approve)).state, "approved");
      await wait_for_for_tests(() => did_defer(blocked.approve.args.item_refs[0]));
      assert_unsent();
      assert.equal((await post(path, { ...blocked.approve, args: { ...blocked.approve.args, decision: "reject" } })).state, "rejected");
    }
    position = "-0.001";
  }
  let proposal: z.infer<typeof publication>;
  if (mainnet) {
    const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, ...key_env,
      HRAFN_DB_PATH: app.db, TEST_MODEL_URL: `http://127.0.0.1:${addr.port}`, TEST_MODEL_KEY: model_token,
      TEST_MODEL: model, TEST_MODEL_TIMEOUT: "12000" });
    t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
    const message_path = `/v1/messages?scope=session:${session_ref}`;
    async function send_input_for_tests(text: string) {
      const response = await app.api(message_path, { method: "POST", id: randomUUID(), body: { text } });
      assert.equal(response.status, 201);
      return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
    }
    async function get_model_request_for_tests(index: number) {
      await wait_for_for_tests(() => requests.length > index || failures.length > 0 || agent.child.exitCode !== null, 7000);
      assert.deepEqual(failures, []);
      const request = requests[index];
      assert.ok(request);
      return { body: request.body, send(content: object[]) {
        request.response.setHeader("content-type", "application/json");
        request.response.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model, content,
          stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 8 } }));
      } };
    }
    const tool = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
    const previous_text = "Watch the BTC hourly close. Historical note: synthetic support level.";
    const previous_input = await send_input_for_tests(previous_text);
    const watch = await get_model_request_for_tests(0);
    assert.ok(watch.body.tools.some(({ name }) => name === "register_watch"));
    watch.send([tool("watch", "register_watch", { kind: "create", draft: { kind: "observation", purpose: "Review support",
      condition: "Did the close hold above support?", trigger: { kind: "candle_close", instrument: "BTC", interval: "1h" } } }),
    tool("done", "record_input_processing", { kind: "done", basis: "Watch registered", outcome: {
      kind: "no_reply", reason: "no_action_required", explanation: "The input only sets up an observation." } })]);
    using state = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
    await wait_for_for_tests(() => state.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(previous_input)
      ?.semantic_status === "processed" && !!state.prepare("SELECT 1 FROM watches WHERE session_id=? AND status='active'").get(session_ref));
    await send_input_for_tests("Read BTC public market data and the synthetic support level, then draft the requested Testnet order.");
    const read_tools = await get_model_request_for_tests(1);
    assert.ok(read_tools.body.tools.every(({ name }) => name !== "trading.submit_approved_item"));
    read_tools.send([tool("market", "get_market_snapshot", { instrument: "BTC" }),
      tool("history", "search_context", { query: "synthetic support level" })]);
    const draft = await get_model_request_for_tests(2);
    const [snapshot, history] = model_results.parse(draft.body.messages.at(-1)?.content);
    assert.ok(snapshot && history && !snapshot.is_error && !history.is_error);
    assert.equal(snapshot.tool_use_id, "market");
    assert.equal(history.tool_use_id, "history");
    const market = market_snapshot_result.parse(JSON.parse(snapshot.content));
    assert.equal(market.network, "MAINNET");
    assert.equal(market.status, "observed");
    assert.equal(market.asset_context.status, "source_time_unknown");
    assert.equal(market.asset_context.mark_price, mainnet_mark);
    assert.deepEqual(mainnet_queries.sort(), ["l2Book", "metaAndAssetCtxs"]);
    const context = z.object({ context_json: z.string() }).parse(JSON.parse(history.content));
    const matches = z.object({ matches: z.array(z.object({ kind: z.literal("discussion"), input_ref: z.uuid(), excerpt: z.string() })) })
      .parse(JSON.parse(context.context_json)).matches;
    assert.deepEqual(matches, [{ kind: "discussion", input_ref: previous_input, excerpt: previous_text }]);
    draft.send([tool("draft", "create_proposal", { items: [{ kind: "order", intent }] })]);
    const draft_result = () => state.prepare("SELECT result_json FROM tool_calls WHERE tool_name='create_proposal' AND status='succeeded'").get();
    await wait_for_for_tests(() => !!draft_result());
    proposal = publication.parse(JSON.parse(z.string().parse(draft_result()?.result_json)));
    assert.match(proposal.text, /Hyperliquid Testnet/u);
    await send_input_for_tests(`Approve item 1 from the display ${proposal.approve.args.view_ref}.`);
    const text_approval = await get_model_request_for_tests(3);
    text_approval.send([tool("text-approval", "record_order_confirmation", proposal.approve.args)]);
    const text_decision = () => state.prepare(`SELECT result_json FROM tool_calls
      WHERE tool_name='record_order_confirmation' AND status='succeeded'`).get();
    await wait_for_for_tests(() => !!text_decision());
    const refusal = z.object({ state: z.string(), reason: z.string(), text: z.string() })
      .parse(JSON.parse(z.string().parse(text_decision()?.result_json)));
    assert.equal(refusal.state, "refused");
    assert.equal(refusal.reason, "invalid_selection");
    assert.match(refusal.text, /文字不能批准.*HTTP.*record_order_confirmation.*item_refs/u);
    assert.doesNotMatch(refusal.text, /按钮|\/choose/u);
    assert.deepEqual(reads, []);
    assert.equal(state.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
    assert.equal(state.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
    agent.child.kill("SIGTERM");
    const stopped_agent = await agent.finished;
    assert.equal(stopped_agent.status, 0, stopped_agent.stderr);
  } else {
    proposal = publication.parse(await post(path, { kind: "order", items: [intent] }));
  }
  if (scenario === "grouped") assert.match(proposal.text, /限价 54900/u);
  assert.deepEqual(writes, []);
  const approval_id = randomUUID();
  if (scenario === "expiry") await setTimeout(Math.max(0, grant.expires_at_ms - Date.now() - 2500));
  const approval = await post(path, proposal.approve, approval_id);
  assert.equal(approval.state, "approved");
  if (scenario === "expiry" || scenario === "signer-window" || grouped) {
    await wait_for_for_tests(() => did_defer(proposal.approve.args.item_refs[0]));
    assert_unsent();
    if (scenario === "expiry") {
      assert.ok(preflight_at !== undefined && preflight_at < grant.expires_at_ms && Date.now() >= grant.expires_at_ms);
      assert.equal((await post(path, proposal.approve, approval_id)).state, "approved");
      assert.equal((await post(path, { kind: "order", items: [intent] })).state, "refused");
      assert_unsent();
      return;
    }
    signer_expired = false;
    mark = "50000";
  }
  await wait_for_for_tests(() => failures.length > 0 || (before_request
    ? core.stdout.includes("testnet_before_request\n") : writes.length > 0));
  assert.deepEqual(failures, []);
  if (slot_response) await wait_for_for_tests(() => !!db.prepare(`SELECT 1 FROM context_records
    WHERE source='hyperliquid:testnet:submission'`).get());
  core.child.kill(crash ? "SIGKILL" : "SIGTERM");
  const stopped = await core.finished;
  if (crash) assert.equal(stopped.signal, "SIGKILL");
  else assert.equal(stopped.status, 0);
  const placed_requests = before_request ? 0 : 1;
  assert.equal(exchange_requests, placed_requests);
  const count = (table: "orders" | "fills" | "order_attempts") => db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n;
  assert.equal(count("orders"), 0);
  const attempt = (operation_key: "place" | "cancel") => db.prepare(`SELECT status,reconciliation_outcome,receipt_record_id,revision
    FROM order_attempts WHERE operation_key=?`).get(operation_key);
  if (crash) {
    assert.equal(count("order_attempts"), 1);
    assert.equal(attempt("place")?.status, "running");
    assert.equal(attempt("place")?.receipt_record_id, null);
    assert.deepEqual(db.prepare("SELECT kind,status FROM jobs WHERE kind IN ('submit_order','reconcile_order') ORDER BY rowid")
      .all().map(row => [row.kind, row.status]), [["submit_order", "succeeded"], ["reconcile_order", "queued"]]);
    const dispatch = db.prepare("SELECT request_json FROM order_attempts").get();
    const request = testnet_request.parse(JSON.parse(z.string().parse(dispatch?.request_json)));
    assert.deepEqual(db.prepare("SELECT last_nonce FROM signer_nonces WHERE network='testnet'").all().map(row => row.last_nonce),
      [request.nonce]);
    if (before_request || before_acceptance) assert.equal(created_at, 0);
    else assert.ok(created_at > 0);
    cloid = request.client_order_id;
  }
  function assert_read_only_reconciliation_for_tests(since: number, exchange_count: number) {
    assert.deepEqual(new Set(reads.slice(since)), new Set(["orderStatus", "userFillsByTime"]));
    assert.equal(exchange_requests, exchange_count);
  }
  async function restart_core_and_replay_for_tests(operation_key: "place" | "cancel", replay: () => Promise<void>) {
    const since = reads.length;
    const exchange_count = exchange_requests;
    const revision = z.int().parse(attempt(operation_key)?.revision);
    const dispatches = () => db.prepare("SELECT id,request_json FROM order_attempts ORDER BY rowid").all();
    const nonces = () => db.prepare("SELECT last_nonce FROM signer_nonces WHERE network='testnet'").all();
    const prior_dispatches = dispatches();
    const prior_nonces = nonces();
    const restarted = await app.start(env, entry);
    await replay();
    await wait_for_for_tests(() => Number(attempt(operation_key)?.revision) > revision, 9000);
    assert_read_only_reconciliation_for_tests(since, exchange_count);
    assert.deepEqual(dispatches(), prior_dispatches);
    assert.deepEqual(nonces(), prior_nonces);
    return restarted;
  }
  const replay_placement = async () => { assert.deepEqual(await post(path, proposal.approve, approval_id), approval); };
  const summary = (view: typeof proposal) => z.looseObject({}).parse(JSON.parse(z.string().parse(db.prepare(
    "SELECT execution_json FROM proposal_items WHERE id=?").get(view.approve.args.item_refs[0] ?? null)?.execution_json)));
  if (fill_conflict || slot_response) visible = true;
  const since = reads.length;
  const read = run_entry_for_tests(entry, ["--roles=reconciler"], { ...fixture, HRAFN_DB_PATH: app.db,
    HRAFN_HL_TESTNET_READ: JSON.stringify({ account_ref, account_address, read_revision: 1 }) });
  t.after(async () => { read.child.kill("SIGTERM"); await read.finished; });
  await wait_for_for_tests(() => read.stdout.includes('"kind":"reconciler_ready"'));
  if (fill_conflict) {
    const review_records = () => db.prepare(`SELECT id,content_json->>'reason' reason FROM context_records
      WHERE source='hyperliquid:testnet:manual_review'`).all();
    const notices = () => db.prepare(`SELECT id,content_json->>'kind' kind FROM outbox_messages
      WHERE dedupe_key GLOB 'testnet:notice:*'`).all();
    await wait_for_for_tests(() => review_records().length > 0);
    const reviews = review_records();
    const outbox = notices();
    assert.deepEqual(reviews.map(row => row.reason), ["conflict"]);
    assert.deepEqual(outbox.map(row => row.kind), ["manual_review"]);
    function assert_no_trade_facts_for_tests() {
      const execution = summary(proposal);
      assert.equal(execution.state, "conflict");
      assert.equal(execution.history_complete, false);
      assert.deepEqual(execution.orders, []);
      assert.equal(attempt("place")?.status, "response_lost");
      assert.equal(attempt("place")?.reconciliation_outcome, "unknown");
      assert.equal(attempt("place")?.receipt_record_id, null);
      assert.equal(count("orders"), 0);
      assert.equal(count("fills"), 0);
      assert.equal(db.prepare(`SELECT count(*) n FROM context_records WHERE source IN
        ('hyperliquid:testnet:rest_order_status','hyperliquid:testnet:rest_fills','hyperliquid:testnet:reconciled')`).get()?.n, 0);
    }
    assert_no_trade_facts_for_tests();
    assert_read_only_reconciliation_for_tests(since, 1);
    read.child.kill("SIGTERM");
    assert.equal((await read.finished).status, 0);
    await restart_core_and_replay_for_tests("place", replay_placement);
    assert_no_trade_facts_for_tests();
    assert.deepEqual(review_records(), reviews);
    assert.deepEqual(notices(), outbox);
    const history = await app.api(`${path}?limit=100`);
    assert.equal(history.status, 200);
    const { execution_notifications } = session_history_page.parse(await history.json());
    assert.deepEqual(execution_notifications?.map(({ kind, delivery }) => [kind, delivery]), [["manual_review", "available"]]);
    t.diagnostic("1 exchange request total; 0 fill notices, 0 orders/fills/trade evidence, 1 manual review after restart and approval replay");
    return;
  }
  if (slot_response) {
    const settled = db.prepare(`SELECT 1 FROM proposal_items WHERE id=? AND execution_json->>'state' IN ('succeeded','conflict')`);
    await wait_for_for_tests(() => !!settled.get(proposal.approve.args.item_refs[0] ?? null));
    const { state, protection, history_complete } = summary(proposal);
    const notices = db.prepare(`SELECT content_json->>'kind' kind FROM outbox_messages
      WHERE dedupe_key GLOB 'testnet:notice:*'`).all().map(row => row.kind).sort();
    const outcome = { state, protection, history_complete, orders: count("orders"), fills: count("fills"), notices };
    t.diagnostic(JSON.stringify(outcome));
    assert.deepEqual(outcome, echoed_parent
      ? { state: "conflict", protection: "unknown", history_complete: false, orders: 0, fills: 0, notices: ["manual_review"] }
      : { state: "succeeded", protection: "insufficient", history_complete: false, orders: 2, fills: 1, notices: ["fill", "protection_failed"] });
    assert_read_only_reconciliation_for_tests(since, 1);
    return;
  }
  await wait_for_for_tests(() => attempt("place")?.reconciliation_outcome === "unknown");
  if (crash) assert_read_only_reconciliation_for_tests(since, placed_requests);
  if (before_request || before_acceptance) {
    read.child.kill("SIGTERM");
    assert.equal((await read.finished).status, 0);
    await restart_core_and_replay_for_tests("place", replay_placement);
    assert.equal(attempt("place")?.status, "response_lost");
    assert.equal(attempt("place")?.receipt_record_id, null);
    assert.equal(count("orders"), 0);
    assert.equal(count("fills"), 0);
    t.diagnostic(`${exchange_requests} exchange requests total, 0 accepted, 0 resends after restart and approval replay`);
    return;
  }
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  if (grouped) {
    child_first = true;
    await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM orders").get()?.n === 1);
    const child = db.prepare("SELECT parent_order_id,exchange_order_id FROM orders").get();
    assert.equal(child?.exchange_order_id, "700");
    assert.equal(child?.parent_order_id, null);
    hide_take_profit = true;
  }
  visible = true;
  const place_outcome = scenario === "rejected" ? "failed" : "succeeded";
  await wait_for_for_tests(() => attempt("place")?.status === place_outcome).catch(async error => {
    read.child.kill("SIGTERM");
    const result = await read.finished;
    throw new Error(JSON.stringify({ attempt: attempt("place"), reads, result, jobs: db.prepare(
      "SELECT attempts,error_json FROM jobs WHERE kind='reconcile_order'").all() }), { cause: error });
  });
  assert.ok(reads.includes("orderStatus") && reads.includes("userFillsByTime"));
  const group_rows = () => db.prepare(`SELECT id, parent_order_id, exchange_order_id, status, native_relationship_json->>'role' role
    FROM orders ORDER BY role`).all();
  if (scenario === "rejected") {
    assert.equal(summary(proposal).history_complete, true);
    assert.equal(db.prepare("SELECT status FROM jobs WHERE kind='reconcile_order'").get()?.status, "succeeded");
    assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    assert.equal(group_rows()[0]?.status, "rejected");
    assert.deepEqual(writes, ["place"]);
    return;
  }
  if (lost_place) {
    const order = () => db.prepare("SELECT status,filled_quantity FROM orders").get();
    assert.deepEqual({ ...order() }, { status: "partially_filled", filled_quantity: "0.0003" });
    assert.equal(count("fills"), 1);
    history = "filled";
    await wait_for_for_tests(() => order()?.status === "filled");
    assert.equal(summary(proposal).history_complete, false);
    assert.equal(count("fills"), 1);
    history = "stale";
    const revision = z.int().parse(attempt("place")?.revision);
    await wait_for_for_tests(() => Number(attempt("place")?.revision) > revision);
    assert.equal(order()?.status, "filled");
    history = "complete";
    await wait_for_for_tests(() => summary(proposal).history_complete === true);
    read.child.kill("SIGTERM");
    assert.equal((await read.finished).status, 0);
    assert_read_only_reconciliation_for_tests(since, 1);
    assert.deepEqual(summary(proposal).orders, [{ role: "parent", oid, status: "filled", verified_fill_quantity: "0.001" }]);
    assert.equal(db.prepare("SELECT status FROM jobs WHERE kind='reconcile_order'").get()?.status, "succeeded");
    assert.deepEqual(db.prepare(`SELECT f.exchange_fill_id,f.quantity,f.origin_session_id,r.source FROM fills f
      JOIN orders o ON f.order_id=o.id JOIN context_records r ON r.id=f.observation_id
      WHERE f.account_id=? AND o.exchange_order_id=? AND f.attribution_source='submission' ORDER BY f.executed_at`)
      .all(account_ref, oid).map(row => Object.values(row)), [
        [`BTC:${created_at}:7`, "0.0003", session_ref, "hyperliquid:testnet:rest_fills"],
        [`BTC:${created_at + 1}:8`, "0.0007", session_ref, "hyperliquid:testnet:rest_fills"],
      ]);
    await app.start(env, entry);
    await replay_placement();
    assert.equal(count("fills"), 2);
    assert.equal(count("order_attempts"), 1);
    assert.equal(exchange_requests, 1);
    assert.equal(db.prepare("SELECT last_nonce FROM signer_nonces WHERE network='testnet'").get()?.last_nonce,
      db.prepare("SELECT request_json->>'nonce' nonce FROM order_attempts").get()?.nonce);
    return;
  }
  if (grouped) {
    const orders = group_rows();
    assert.equal(orders.length, 3);
    const [parent, ...children] = orders;
    assert.equal(parent?.role, "parent");
    assert.deepEqual(children.map(order => [order.role, order.exchange_order_id, order.parent_order_id, order.status]),
      [["stop_loss", "701", parent?.id, "rejected"], ["take_profit", "700", parent?.id, "open"]]);
    const execution = async () => z.object({ items: z.array(z.object({ execution: z.looseObject({}) })) })
      .parse(await (await app.api(`${path}/views/${proposal.approve.args.view_ref}`)).json()).items[0]?.execution;
    assert.equal(summary(proposal).protection, "insufficient");
    assert.deepEqual(summary(proposal).orders, [
      { role: "parent", oid, status: "partially_filled", verified_fill_quantity: "0.0003" },
      { role: "take_profit", oid: "700", status: "open", verified_fill_quantity: "0" },
      { role: "stop_loss", oid: "701", status: "rejected", verified_fill_quantity: "0" },
    ]);
    assert.equal(db.prepare(`SELECT count(*) n FROM context_records WHERE source='hyperliquid:testnet:manual_review'
      AND content_json->>'reason'='conflict'`).get()?.n, 0);
    hide_take_profit = false;
    conflict = true;
    await wait_for_for_tests(() => summary(proposal).state === "conflict");
    assert.equal(db.prepare("SELECT count(*) n FROM order_attempts WHERE manual_review_requested_at IS NOT NULL").get()?.n, 1);
    assert.deepEqual(group_rows(), orders);
    read.child.kill("SIGTERM");
    assert.equal((await read.finished).status, 0);
    await app.start();
    assert.equal((await execution())?.state, "conflict");
    assert.equal((await execution())?.protection, "unknown");
    assert.deepEqual(writes, ["place"]);
    assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
    return;
  }
  read.child.kill("SIGTERM");
  assert.equal((await read.finished).status, 0);
  const order = db.prepare("SELECT id,status,exchange_order_id,filled_quantity FROM orders").get();
  assert.equal(order?.exchange_order_id, oid);
  assert.equal(order?.status, "partially_filled");
  assert.equal(order?.filled_quantity, "0.0003");
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  if (mainnet) {
    core = await restart_core_and_replay_for_tests("place", replay_placement);
    t.diagnostic(`${exchange_requests} accepted placement request, 0 resends after SIGKILL and approval replay`);
  } else {
    core = await app.start(env, entry);
    await replay_placement();
  }
  const cancel = publication.parse(await post(path, { kind: "order", items: [{ action: "cancel", account_ref, binding_ref,
    order_ref: order?.id, reason: "separate synthetic cancellation" }] }));
  assert.match(cancel.text, /9007199254740993/u);
  assert.deepEqual(writes, ["place"]);
  const cancel_id = randomUUID();
  const cancel_approval = await post(path, cancel.approve, cancel_id);
  assert.equal(cancel_approval.state, "approved");
  const cancel_outcome = scenario === "lost-cancel" ? "response_lost"
    : scenario === "filled" || scenario === "venue-cancel" || scenario === "cancel-rejected" ? "failed" : "succeeded";
  const final_order_status = scenario === "filled" ? "filled" : scenario === "cancel-rejected" ? "partially_filled" : "cancelled";
  const cancel_item = () => db.prepare("SELECT execution_json FROM proposal_items WHERE id=?").get(cancel.approve.args.item_refs[0] ?? null);
  await wait_for_for_tests(() => (attempt("cancel")?.status === cancel_outcome && !!cancel_item()?.execution_json
    && db.prepare("SELECT status FROM orders").get()?.status === final_order_status) || failures.length > 0);
  assert.deepEqual(failures, []);
  assert.deepEqual(writes, ["place", "cancel"]);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.equal(summary(cancel).history_complete, false);
  if (scenario === "lost-cancel") {
    assert.equal(attempt("cancel")?.reconciliation_outcome, "unknown");
    const receipt = db.prepare("SELECT content_json FROM context_records WHERE id=?").get(attempt("cancel")?.receipt_record_id ?? null);
    assert.deepEqual(JSON.parse(z.string().parse(receipt?.content_json)), { kind: "unresolved" });
    core.child.kill("SIGTERM");
    assert.equal((await core.finished).status, 0);
    await restart_core_and_replay_for_tests("cancel", async () => {
      assert.deepEqual(await post(path, cancel.approve, cancel_id), cancel_approval);
    });
    assert.equal(attempt("cancel")?.status, "response_lost");
    assert.equal(attempt("cancel")?.reconciliation_outcome, "unknown");
    t.diagnostic(`${exchange_requests} exchange requests total (1 place, 1 cancel), 0 resends after disconnect and approval replay`);
  }
  hide_parent = true;
  late_fill = true;
  const total = scenario === "filled" ? "0.001" : "0.0004";
  await wait_for_for_tests(() => z.array(z.object({ verified_fill_quantity: z.string() })).safeParse(summary(proposal).orders)
    .data?.[0]?.verified_fill_quantity === total);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 2);
  const verified = await app.api(`${path}/views/${proposal.approve.args.view_ref}`);
  const item = z.object({ items: z.array(z.object({ execution: z.looseObject({}) })) }).parse(await verified.json()).items[0];
  assert.deepEqual(item?.execution.orders, [{ role: "parent", oid, status: final_order_status, verified_fill_quantity: total }]);
  assert.equal(item?.execution.history_complete, scenario === "filled");
  if (scenario === "filled") {
    await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM jobs WHERE kind='reconcile_order' AND status='succeeded'").get()?.n === 2);
    assert.equal(summary(cancel).history_complete, true);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 2);
  assert.equal(exchange_requests, 2);
});
