import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { session_confirmation } from "../../src/contracts/session.js";
import type { SessionRequest } from "../../src/tool_runtime/session.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const response = z.object({ start: z.coerce.bigint(), end: z.coerce.bigint(), result: z.looseObject({
  session_ref: z.uuid(), state: z.enum(["active", "refused"]), input_ref: z.uuid(), text: z.string(), decision_ref: z.uuid(),
}) });

const http = process.argv.includes("--http");

async function start_contender_for_tests(t: TestContext, fixture: Awaited<ReturnType<typeof create_core_fixture_for_tests>>) {
  const home = dirname(fixture.db);
  const child = fork(new URL("./binding-contender.ts", import.meta.url), http ? [] : [fixture.db], {
    execArgv: ["--import", "tsx", "--disable-warning=ExperimentalWarning"],
    env: { HOME: home, TMPDIR: home, NODE_V8_COVERAGE: undefined,
      ...(http && { API_PORT: String(fixture.port), API_AUTH_TOKEN: fixture.token }) },
  });
  const finished = once(child, "exit");
  t.after(async () => {
    if (child.connected) child.disconnect();
    const [code] = await finished;
    assert.equal(code, 0);
  });
  const next = () => once(child, "message", { signal: AbortSignal.timeout(8000) });
  assert.equal((await next())[0], "ready");
  return async (request: SessionRequest) => {
    const receipt = next();
    child.send(request);
    return response.parse((await receipt)[0]);
  };
}

function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const low = sorted[Math.floor((sorted.length - 1) / 2)];
  const high = sorted[Math.floor(sorted.length / 2)];
  assert.ok(low !== undefined && high !== undefined);
  return (low + high) / 2;
}

test("two writer processes race for the same account and agree with authenticated results", { timeout: 120_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  using db = new DatabaseSync(f.db, { readOnly: true });
  async function post(session: string, body: object) {
    const r = await f.api(`/v1/sessions${session && `/${session}`}`, { body, id: randomUUID(), method: "POST" });
    assert.equal(r.status, 200);
    return z.looseObject({}).parse(await r.json());
  }
  async function contender(name: string) {
    const submit = await start_contender_for_tests(t, f);
    const session_ref = z.uuid().parse((await post("", { name })).session_ref);
    return async () => {
      const request_id = randomUUID();
      const command = session_confirmation.parse((await post(session_ref, { kind: "account_bind", account_ref: "demo-open" })).approve);
      return async () => ({ request_id, ...await submit({ request_id, now: Date.now(), origin: { channel: "http" },
        operation: { kind: "command", session_ref, command } }) });
    };
  }
  const [left, right] = await Promise.all([contender("A"), contender("B")]);
  const rounds = process.argv.includes("--full-race") ? 5 : 1;
  const times: number[] = [];
  let overlap = 0;
  for (let round = 0; round < rounds; round++) {
    const durations: number[] = [];
    for (let race = 1; race <= 50; race++) {
      const [a, b] = await Promise.all([left(), right()]);
      const replies = await Promise.all([a(), b()]);
      if (replies[0].start < replies[1].end && replies[1].start < replies[0].end) overlap++;
      const rows = db.prepare("SELECT id,session_id,binding_generation FROM account_bindings WHERE closed_at IS NULL").all();
      assert.equal(rows.length, 1);
      const winner = replies.find(r => r.result.state === "active")?.result;
      const loser = replies.find(r => r.result.state === "refused")?.result;
      assert.ok(winner && loser);
      assert.equal(winner.binding_ref, rows[0]?.id);
      assert.equal(winner.generation, round * 50 + race);
      assert.equal(winner.generation, rows[0]?.binding_generation);
      assert.equal(winner.session_ref, rows[0]?.session_id);
      assert.equal(loser.reason, "account_occupied");
      assert.equal(loser.owner_session_ref, winner.session_ref);
      assert.ok(loser.text.includes(winner.session_ref));
      for (const { request_id, start, end, result } of replies) {
        const found = await f.api(`/v1/results/${request_id}?scope=session:${result.session_ref}`);
        assert.equal(found.status, 200);
        const read = z.object({ text: z.string(), event_ref: z.uuid() }).parse(await found.json());
        assert.equal(read.event_ref, result.input_ref);
        assert.equal(read.text, result.text);
        const decision = db.prepare(`SELECT outcome,result_json FROM proposal_decisions WHERE id=? AND input_id=?`)
          .get(result.decision_ref, result.input_ref);
        assert.equal(decision?.outcome, result === winner ? "accepted" : "rejected");
        assert.deepEqual(JSON.parse(z.string().parse(decision?.result_json)), Object.fromEntries(Object.entries(result)
          .filter(([key]) => !["session_ref", "system_ref", "input_ref"].includes(key))));
        durations.push(Number(end - start) / 1e6);
      }
      const unbind = await post(winner.session_ref, { kind: "account_unbind", binding_ref: winner.binding_ref });
      assert.equal((await post(winner.session_ref, session_confirmation.parse(unbind.approve))).state, "closing");
      await wait_for_for_tests(() => !db.prepare("SELECT 1 FROM account_bindings WHERE closed_at IS NULL").get());
    }
    times.push(...durations);
    t.diagnostic(JSON.stringify({ round: round + 1, races: 50, receipts: durations.length,
      median_ms: median(durations), min_ms: Math.min(...durations), max_ms: Math.max(...durations) }));
  }
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings WHERE status='closed'").get()?.n, 50 * rounds);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  t.diagnostic(JSON.stringify({ mode: http ? "http" : "transaction", races: 50 * rounds, overlap, writes: times.length,
    median_ms: median(times), min_ms: Math.min(...times), max_ms: Math.max(...times) }));
});
