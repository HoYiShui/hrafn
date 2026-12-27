import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { z } from "zod";
import { order_publication, order_receipt } from "../../src/contracts/order-proposals.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

type Core = Awaited<ReturnType<typeof create_core_fixture_for_tests>>;
type Publication = z.output<typeof order_publication> & { input_ref: string };
const desktop = resolve(import.meta.dirname, "../../desktop");
const home_session = "历史截断回放（合成会话）";
const other_session = "独立切换验证";
const object = z.looseObject({});
const sealed = z.looseObject({ text: z.string(), actionable_item_refs: z.array(z.uuid()), revocable_item_refs: z.array(z.uuid()),
  items: z.array(z.looseObject({ status: z.string(), intent: z.looseObject({ market: z.string() }) })),
  decision_receipts: z.array(order_receipt),
});

export async function replay_order_card_for_tests(t: TestContext, app: Core, out: string, session: string,
  scope: string, publication: Publication, restart_core: () => Promise<void>) {
  const { view_ref, item_refs } = publication.approve.args;
  const [btc, eth, sol] = z.tuple([z.uuid(), z.uuid(), z.uuid()]).parse(item_refs);
  const evidence = resolve(out);
  await mkdir(evidence, { recursive: true });
  const state = await mkdtemp(join(tmpdir(), "hrafn-order-card-desktop-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const base = `/v1/sessions/${session}`;
  const get = async (path: string) => {
    const response = await app.api(path);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const post = async (path: string, body: object, id: string = randomUUID()) => {
    const response = await app.api(path, { method: "POST", id, body });
    assert.equal(response.status, 200, await response.clone().text());
    return object.parse(await response.json());
  };
  const other = z.uuid().parse((await post("/v1/sessions", { name: other_session })).session_ref);
  assert.equal((await app.api(`/v1/sessions/${other}/views/${view_ref}`)).status, 404);
  const path = `${base}/views/${view_ref}`;
  assert.equal((await app.api(path, { authorized: false })).status, 401);
  const wrong_session = await app.api(`/v1/sessions/${other}`, { method: "POST", id: randomUUID(), body: {
    ...publication.approve, args: { ...publication.approve.args, item_refs: [btc] },
  } });
  assert.equal(wrong_session.status, 400);
  assert.partialDeepStrictEqual(await wrong_session.json(), { state: "refused", reason: "invalid_selection" });
  const original = sealed.parse(await get(path));
  assert.deepEqual(original.actionable_item_refs, item_refs);
  assert.deepEqual(original.items.map(item => item.intent.market), ["BTC", "ETH", "SOL"]);
  assert.equal(original.text, publication.text);
  const list = z.object({ messages: z.array(z.looseObject({ event_ref: z.uuid() })) });
  const messages = `${base}/messages?limit=50`;
  assert.equal(list.parse(await get(messages)).messages.some(m => m.event_ref === publication.input_ref), false);
  const response = await app.api(messages, { order_cards: true });
  assert.equal(response.status, 200);
  const history = list.parse(await response.json());
  assert.partialDeepStrictEqual(history.messages.find(m => m.event_ref === publication.input_ref), {
    session_ref: session, event_ref: publication.input_ref, result: { state: "reply", order_view_ref: view_ref, text: publication.text },
  });

  using db = new DatabaseSync(app.db, { readOnly: true });
  const decisions = () => db.prepare(`SELECT d.id decision_ref,d.action,d.outcome,d.selection_count,m.item_id,e.source,e.kind,
    d.result_json->>'$.reason' reason FROM proposal_decisions d JOIN proposal_decision_items m ON m.decision_id=d.id
    JOIN inbox_events e ON e.id=d.input_id WHERE d.view_id=? ORDER BY d.rowid`).all(view_ref).map(row => ({ ...row }));
  const jobs = () => db.prepare(`SELECT item_id,status FROM jobs WHERE scope_id=? AND kind='submit_order' ORDER BY rowid`)
    .all(scope).map(row => ({ ...row }));
  const attempts = () => db.prepare("SELECT count(*) n FROM order_attempts").get()?.n;
  const checkpoints: object[] = [];
  function checkpoint(step: string) {
    checkpoints.push({ step, decisions: decisions(), jobs: jobs(), attempts: attempts() });
  }

  function launch(label: string) {
    const frames = join(evidence, label);
    const child = spawn(join(desktop, "target/debug/examples/window"), ["--watch", "--gpu", frames, "--stdin"], {
      cwd: desktop, stdio: ["pipe", "inherit", "inherit"],
      env: { HOME: state, PATH: process.env.PATH, API_PORT: String(app.port), API_AUTH_TOKEN: app.token,
        HRAFN_DESKTOP_SESSIONS: `${session},${other}`, HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: state },
    });
    const ended = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    t.after(async () => { child.kill(); await ended; });
    child.stdin.on("error", () => {});
    async function shot(name: string, ...commands: string[]) {
      child.stdin.write([...commands, "wait,500", `shot,${name}`, ""].join("\n"));
      await wait_for_for_tests(() => child.exitCode !== null || child.signalCode !== null || existsSync(join(frames, `${name}.png`)), 12000);
      assert.equal(child.exitCode, null, name);
      assert.equal(child.signalCode, null, name);
    }
    async function close() {
      child.stdin.end();
      assert.equal(await ended, 0);
    }
    return { shot, close };
  }
  const open = `button,order-view-${view_ref}`;
  const one = launch("01-original-window");
  await one.shot("01-original-reply", "wait,1400", `nav,active,${home_session}`);
  await one.shot("02-three-items", open, "no-button,order-submit");
  await one.shot("03-btc-staged", "button,order-1-approve");
  assert.deepEqual(decisions(), []);
  assert.deepEqual(jobs(), []);
  checkpoint("selection only");
  await one.shot("04-other-session", "button,order-close", "key,cmd-k", `commit,${other_session}`, "key,enter",
    `nav,active,${other_session}`, `no-button,order-view-${view_ref}`, "no-button,order-submit");
  await one.shot("05-returned", "key,cmd-k", "commit,历史截断回放", "key,enter", `nav,active,${home_session}`, "wait,800", open, "no-button,order-submit");
  await one.shot("06-staged-before-restart", "button,order-1-approve");
  assert.deepEqual(decisions(), []);
  assert.deepEqual(jobs(), []);
  await one.close();
  await restart_core();

  const two = launch("02-restarted-window");
  await two.shot("01-reopened", "wait,1400", open, "no-button,order-submit");
  assert.deepEqual(decisions(), []);
  assert.deepEqual(jobs(), []);
  checkpoint("session switch and both restarts");
  await two.shot("02-btc-approved", "button,order-1-approve", "repeat-button,order-submit");
  assert.partialDeepStrictEqual(decisions(), [{ action: "approve", outcome: "accepted", selection_count: 1, item_id: btc, source: "http", kind: "user_callback" }]);
  assert.equal(decisions().length, 1);
  assert.deepEqual(jobs(), [{ item_id: btc, status: "queued" }]);
  const approved = z.uuid().parse(decisions()[0]?.decision_ref);
  const id = z.uuid().parse(db.prepare(`SELECT e.source_event_id FROM inbox_events e JOIN proposal_decisions d ON d.input_id=e.id WHERE d.id=?`)
    .get(approved)?.source_event_id);
  const retry = await post(base, { ...publication.approve, args: { ...publication.approve.args, item_refs: [btc] } }, id);
  assert.equal(retry.decision_ref, approved);
  assert.equal(decisions().length, 1);
  assert.deepEqual(jobs(), [{ item_id: btc, status: "queued" }]);
  checkpoint("two clicks and same idempotency key");

  await two.shot("03-eth-rejected", "button,order-2-reject", "button,order-submit");
  await two.shot("04-sol-deferred", "button,order-3-defer", "button,order-submit");
  const mixed = sealed.parse(await get(path));
  assert.deepEqual(mixed.decision_receipts.map(receipt => [receipt.state, receipt.item_refs]),
    [["approved", [btc]], ["rejected", [eth]], ["deferred", [sol]]]);
  assert.deepEqual(mixed.items.map(item => item.status), ["approved", "rejected", "deferred"]);
  assert.deepEqual(jobs(), [{ item_id: btc, status: "queued" }]);
  assert.equal(attempts(), 0);
  checkpoint("three independent choices");

  await two.shot("05-btc-withdrawn", "button,order-1-reject", "button,order-submit");
  assert.partialDeepStrictEqual(decisions().at(-1), { action: "reject", outcome: "accepted", item_id: btc });
  assert.deepEqual(jobs(), [{ item_id: btc, status: "cancelled" }]);
  assert.equal(attempts(), 0);
  checkpoint("withdrawal cancels the unsent job");

  await two.shot("06-sol-staged-before-version-change", "button,order-3-approve");
  const episode = randomUUID();
  const opened = randomUUID();
  const closed = randomUUID();
  const started_at = Date.now();
  using writer = new DatabaseSync(app.db, { timeout: 2000 });
  const add_record = writer.prepare(`INSERT INTO context_records
    (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at) VALUES (?,?,?,'{}','synthetic',1,'{}',1,?)`);
  add_record.run(opened, "attribution", session, started_at);
  add_record.run(closed, "receipt", session, started_at);
  assert.equal(writer.prepare(`INSERT INTO trading_episodes
    (id,session_id,system_id,pinned_version_id,status,attribution_record_id,closure_record_id,started_at,finished_at)
    SELECT ?,id,system_id,default_version_id,'ended',?,?,?,? FROM trading_sessions WHERE id=?`)
    .run(episode, opened, closed, started_at, started_at, session).changes, 1);
  const prior_version = db.prepare("SELECT default_version_id FROM trading_sessions WHERE id=?").get(session)?.default_version_id;
  const draft = await post(base, { kind: "system_version", completed_episode_refs: [episode], content: {
    trading_logic: "隔离回放的后续版本", entry_exit_conditions: "复核后再决策", position_management: "重新审议减仓",
  } });
  assert.equal(draft.state, "presented", JSON.stringify(draft));
  const upgrade = await post(base, object.parse(draft.approve));
  assert.equal(upgrade.state, "confirmed", JSON.stringify(upgrade));
  assert.notEqual(z.uuid().parse(upgrade.version_ref), prior_version);
  assert.equal(db.prepare("SELECT default_version_id FROM trading_sessions WHERE id=?").get(session)?.default_version_id, upgrade.version_ref);
  await two.shot("07-expired-approval-refused", "button,order-submit", "wait,600", "no-button,order-3-approve");
  assert.partialDeepStrictEqual(decisions().at(-1), { action: "approve", outcome: "rejected", item_id: sol, reason: "binding_or_basis_changed" });
  assert.deepEqual(jobs(), [{ item_id: btc, status: "cancelled" }]);
  assert.equal(attempts(), 0);
  checkpoint("system version changed while selection was staged");
  await two.close();

  const three = launch("03-receipts-after-restart");
  await three.shot("01-receipts", "wait,1400", open, "wait,600", "no-button,order-submit", "button,order-receipts");
  await three.close();
  assert.equal(decisions().filter(row => row.outcome === "accepted" && row.action === "approve").length, 1);
  assert.equal(attempts(), 0);
  const final = sealed.parse(await get(path));
  assert.deepEqual(final.actionable_item_refs, []);
  assert.deepEqual(final.revocable_item_refs, []);
  assert.deepEqual(final.decision_receipts.map(receipt => [receipt.state, receipt.item_refs]),
    [["approved", [btc]], ["rejected", [eth]], ["deferred", [sol]], ["rejected", [btc]]]);
  checkpoint("persisted receipts after the final window restart");
  await writeFile(join(evidence, "evidence.json"), JSON.stringify({
    session, scope, view_ref, versions: { before: prior_version, after: upgrade.version_ref },
    original, mixed, final, checkpoints,
  }, null, 2));
  console.log(`A11 Metal order card evidence written to ${evidence}`);
}
