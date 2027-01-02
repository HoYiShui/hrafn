// From the repository root, after building the window example with replay-gpu,progress-replay:
// mise exec -- node --import tsx --test desktop/scripts/replay-recall.ts
// Set HRAFN_REPLAY_PARTIAL=1 for deterministic partial, complete, unavailable and paged searches.
// Optional: TEST_PERSONAL_EMBEDDING_SOCKET for real semantic search,
// HRAFN_REPLAY_LEGACY_CORE for an older checkout, and HRAFN_REPLAY_COMPUTER_USE=1 to inspect the window.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { telegram_config_preview } from "../../src/contracts/telegram-config.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "../../tests/scenarios/core-fixture.js";
import { entry_exception, entry_query, entry_recap, start_recall_ranker_for_tests } from "../../tests/scenarios/recall-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, topic_id, user_id } from "../../tests/scenarios/telegram-fixture.js";

const desktop = resolve(import.meta.dirname, "..");
const memory_path = "/v1/personal/memory";
const recall_path = "/v1/personal/recall";
const config_path = "/v1/config/telegram";
const query = entry_query;
const original = `这次我比计划早了十分钟入场。复盘问题：${query}\n${"复盘时对照开盘的确认记录。".repeat(40)}\n原话尾段：等收盘再判断。`;
const legacy = process.env.HRAFN_REPLAY_LEGACY_CORE;
const partial = process.env.HRAFN_REPLAY_PARTIAL === "1";
const external = process.env.TEST_PERSONAL_EMBEDDING_SOCKET;
const mode = legacy ? "legacy" : partial ? "partial" : external ? "semantic" : "literal";

type MemoryState = {
  input: string;
  query: string;
  page: null | { retrieval: string | null; coverage: null | { scoring: string; candidate_limit: boolean; more_matches: boolean };
    records: [string, string[]][]; quotes: [string, string, boolean][]; memories: [string, string[]][] };
  source: null | { text: string; session_ref: string };
};
type WindowState = { active_scope: string; personal: number | null; ready: boolean; memory: MemoryState | null };

test(`Metal Personal recall against ${mode} Core`, { timeout: 80000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  let socket = external;
  if (partial) {
    assert(!legacy && !external, "Use partial replay without a legacy Core or external socket");
    socket = await start_recall_ranker_for_tests(t, (q, text) => {
      if (q === "原话尾段" || (q === query && original.startsWith(text))) return null;
      return text === entry_exception ? 0.56 : 0.1;
    });
  }
  const admin = randomUUID();
  const env = { ...tg.env_for_database(core.db), CONFIG_AUTH_TOKEN: admin,
    HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}`, HRAFN_PERSONAL_EMBEDDING_SOCKET: socket };
  if (legacy) {
    const old = spawn(process.execPath, ["--import", "tsx", "src/bootstrap/main.ts", "--roles=core"], {
      cwd: resolve(legacy), stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, ...env, HOME: dirname(core.db), HRAFN_DB_PATH: core.db,
        API_PORT: String(core.port), API_AUTH_TOKEN: core.token },
    });
    const closed = once(old, "exit");
    t.after(async () => { old.kill("SIGTERM"); await closed; });
    let output = "";
    old.stdout.setEncoding("utf8").on("data", data => { output += data; });
    await wait_for_for_tests(() => output.includes('"kind":"core_ready"'), 15000);
  } else {
    await core.start(env);
  }
  using db = new DatabaseSync(core.db, { timeout: 2000 });
  const route = { channel: "telegram", chat_id: String(chat_id), topic: { kind: "topic", topic_id: String(topic_id) } };
  const insert = db.prepare(`INSERT INTO inbox_events(id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,
    schema_version,received_at,semantic_status,processing_json,processed_at)
    VALUES (?,?,?,?,'user_message',?,?,?,1,?,'processed','{"kind":"session"}',?)`);
  async function seed_for_tests(name: string, text: string, paired: boolean) {
    const response = await core.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(response.status, 200);
    const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await response.json());
    if (paired) db.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?").run(JSON.stringify(route), session_ref);
    const scope = String(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
    const seq = Number(db.prepare("SELECT coalesce(max(seq),0) n FROM inbox_events WHERE scope_id=?").get(scope)?.n);
    const event = randomUUID(), time = Date.now();
    insert.run(event, scope, paired ? "telegram:781" : "http", paired ? "1" : randomUUID(), seq + 1,
      JSON.stringify(paired ? { text, target: route } : { text }),
      JSON.stringify(paired ? { kind: "user", id: String(user_id) } : api_principal), time, time);
    return { event, session_ref };
  }
  const own = await seed_for_tests("开盘复盘", original, false);
  assert.ok(![...query].some(char => entry_recap.includes(char)));
  const paired = await seed_for_tests("按计划开仓", entry_recap, true);
  const saved = await core.api(memory_path, { method: "POST", body: { action: "create", kind: "inference",
    text: "我可能常在计划时间之前入场。", expires_at_ms: Date.now() + 86400000, source_refs: [own.event], counterexample_refs: [paired.event] } });
  assert.equal(saved.status, 200, await saved.clone().text());
  const { record_ref } = z.object({ record_ref: z.uuid() }).parse(await saved.json());
  const url = `${recall_path}?${new URLSearchParams({ q: query })}`;
  assert.equal((await core.api(url)).status, legacy ? 404 : 200);
  const frame_prefix = process.env.HRAFN_REPLAY_FRAMES ?? `${desktop}/target/recall-${mode}`;
  const frames = resolve(`${frame_prefix}-${randomUUID().slice(0, 8)}`);
  const state_dir = await mkdtemp(`${dirname(core.db)}/desktop-`);
  const child = spawn("target/debug/examples/window", ["--watch", "--gpu", frames, "--stdin"], {
    cwd: desktop, timeout: 60000, stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, API_AUTH_TOKEN: core.token, API_PORT: String(core.port),
      HRAFN_DESKTOP_SESSIONS: undefined, HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: state_dir },
  });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function inspect_for_tests(...commands: string[]): Promise<WindowState> {
    child.stdin.write([...commands, "inspect-chart", ""].join("\n"));
    for (;;) {
      const { done, value } = await lines.next();
      assert(!done, `window closed during ${commands.join(" ")}`);
      if (value.startsWith("CHART ")) return JSON.parse(value.slice(6));
    }
  }
  async function until_for_tests(label: string, check: (s: WindowState) => boolean) {
    const deadline = Date.now() + 14000;
    let state: WindowState;
    do {
      state = await inspect_for_tests();
      if (check(state)) return state;
      await delay(150);
    } while (Date.now() < deadline);
    assert.fail(`${label}: ${JSON.stringify(state)}`);
  }
  try {
    await until_for_tests("Personal discovery", s => s.personal != null);
    if ((await inspect_for_tests()).active_scope !== "general") await inspect_for_tests("button,personal-session");
    await until_for_tests("Personal history", s => s.active_scope === "general" && s.ready);
    if (process.env.HRAFN_REPLAY_COMPUTER_USE === "1") {
      const cu = spawn("alma", ["cu", "get_app_state", String(child.pid)], { stdio: "inherit" });
      await once(cu, "exit");
    }
    await inspect_for_tests("button,personal-memory");
    const empty = await until_for_tests("empty memory listing", s => !!s.memory?.page);
    assert.equal(empty.memory!.query, "");
    assert.equal(empty.memory!.page!.retrieval, null);
    await inspect_for_tests("shot,01-empty");
    if (!legacy) {
      await inspect_for_tests(`button,memory-source-${record_ref}-false-${own.event}`);
      const support = await until_for_tests("supporting original", s => !!s.memory?.source);
      assert.deepEqual(support.memory!.source, { text: original, session_ref: own.session_ref });
      await inspect_for_tests("shot,01-support");
      // Move the target below the fold while the original is open. Replay clicks only painted controls.
      for (let n = 1; n <= 4; n++) {
        const newer = await core.api(memory_path, { method: "POST", body: { action: "create", kind: "inference",
          text: `待核对的复盘笔记 ${n}` } });
        assert.equal(newer.status, 200);
      }
      await inspect_for_tests("button,memory-source-back");
      await until_for_tests("reordered memory", s => s.memory?.page?.memories[4]?.[0] === record_ref && !s.memory.source);
      await inspect_for_tests("shot,01-return", `button,memory-source-${record_ref}-true-${paired.event}`);
      const contrary = await until_for_tests("contrary original", s => !!s.memory?.source);
      assert.deepEqual(contrary.memory!.source, { text: entry_recap, session_ref: paired.session_ref });
      await inspect_for_tests("shot,01-counter", "button,memory-source-back");
      await until_for_tests("return from counterexample", s => !!s.memory?.page && !s.memory.source);
      await inspect_for_tests(`button,memory-edit-${record_ref}`, "button,memory-cancel", "button,memory-close", "button,personal-memory");
      await until_for_tests("fresh memory list", s => !!s.memory?.page);
      await inspect_for_tests("shot,01-unknown");
    }
    await inspect_for_tests(`commit,${legacy ? "复盘问题" : query}`, "key,enter");
    const hits = await until_for_tests("search hits", s => !!s.memory?.page?.records.some(([id]) => id === own.event));
    assert.equal(hits.memory!.page!.retrieval, legacy ? null : socket ? "literal_and_sentence_embedding" : "literal");
    const reasons = new Map(hits.memory!.page!.records);
    assert.deepEqual(reasons.get(own.event)?.includes("literal"), !legacy);
    if (socket && !legacy) {
      assert.deepEqual(reasons.get(paired.event), ["semantic"]);
      assert.deepEqual(hits.memory!.page!.quotes.filter(([id]) => id === paired.event), [[paired.event, entry_exception, true]]);
      await inspect_for_tests("shot,02-tail", `button,memory-source-${paired.event}`);
      const full = await until_for_tests("full counterexample from semantic hit", s => !!s.memory?.source);
      assert.deepEqual(full.memory!.source, { text: entry_recap, session_ref: paired.session_ref });
      await inspect_for_tests("button,memory-source-back");
      await until_for_tests("return from semantic hit", s => !!s.memory?.page && !s.memory.source);
    }
    await inspect_for_tests("shot,02-hits", `button,memory-source-${own.event}`);
    const detail = await until_for_tests("full source", s => !!s.memory?.source);
    assert.deepEqual(detail.memory!.source, { text: original, session_ref: own.session_ref });
    await inspect_for_tests("shot,03-original", "button,memory-source-back");
    const back = await until_for_tests("return to results", s => !!s.memory?.page && !s.memory.source);
    assert.equal(back.memory!.input, hits.memory!.input);
    assert.equal(back.memory!.query, hits.memory!.query);
    await inspect_for_tests("shot,04-return");
    if (partial) {
      assert.deepEqual(reasons.get(own.event), ["literal"]);
      assert.deepEqual(hits.memory!.page!.coverage, { scoring: "partial", candidate_limit: false, more_matches: false });
      assert.deepEqual(back.memory!.page!.coverage, hits.memory!.page!.coverage);
      for (const [q, scoring] of [["复盘问题", "complete"], ["原话尾段", "unavailable"]] as const) {
        await inspect_for_tests("key,cmd-a", `commit,${q}`, "key,enter");
        const state = await until_for_tests(scoring, s => s.memory?.query === q && !!s.memory.page);
        const page = state.memory!.page!;
        assert.deepEqual(page.coverage, { scoring, candidate_limit: false, more_matches: false });
        assert.equal(page.retrieval, scoring === "complete" ? "literal_and_sentence_embedding" : "literal");
        assert.deepEqual(new Map(page.records).get(own.event), ["literal"]);
        await inspect_for_tests(`shot,04-${scoring}`);
      }
    }
    const changed = await inspect_for_tests("key,cmd-a", "commit,新查询还未提交", `no-button,memory-source-${own.event}`);
    assert.equal(changed.memory!.page, null);
    assert.equal(changed.memory!.source, null);
    if (!legacy) {
      await inspect_for_tests("key,cmd-a", `commit,${socket ? query : entry_exception}`, "key,enter");
      await until_for_tests("counterexample memory", s => !!s.memory?.page?.memories.some(([id, why]) =>
        id === record_ref && why.includes("counterexample")));
      await inspect_for_tests("button,memory-list", "shot,05-counterexample", `button,memory-source-${record_ref}-true-${paired.event}`);
      const counter = await until_for_tests("counterexample source", s => !!s.memory?.source);
      assert.deepEqual(counter.memory!.source, { text: entry_recap, session_ref: paired.session_ref });
      await inspect_for_tests("shot,06-before-revoke");
      function configure_for_tests(suffix: string, body: object) {
        return fetch(`http://127.0.0.1:${core.port}${config_path}${suffix}`, { method: "POST", headers: {
          authorization: `Bearer ${admin}`, "content-type": "application/json", "idempotency-key": randomUUID(),
        }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
      }
      const operation = { action: "revoke" };
      const preview_response = await configure_for_tests("/preview", operation);
      assert.equal(preview_response.status, 200);
      const { expected_version, preview_id } = telegram_config_preview.extend({ schema_version: z.literal(1) })
        .parse(await preview_response.json());
      const confirm = await configure_for_tests("", { operation, expected_version, preview_id });
      assert.equal(confirm.status, 200);
      assert.equal((await core.api(`${memory_path}/source?event_ref=${paired.event}`)).status, 404);
      await until_for_tests("revoked source and cached hit gone", s => !s.memory?.source &&
        !s.memory?.page?.records.some(([id]) => id === paired.event) &&
        !s.memory?.page?.memories.some(([id]) => id === record_ref));
      await inspect_for_tests("no-button,memory-source-back", `no-button,memory-source-${paired.event}`, "shot,07-revoked");
      // The source can go away before history has observed the changed binding.
      // Require the authorization reset itself before reopening, without closing it by hand.
      await until_for_tests("Personal history applied the revoked binding", s =>
        s.active_scope === "general" && s.ready && s.memory === null);
      await inspect_for_tests("button,personal-memory");
      await until_for_tests("fresh memory panel", s => !!s.memory?.page);
      await inspect_for_tests(`commit,${query}`, "key,enter");
      const verified = await until_for_tests("authorized results after revocation", s => s.memory?.query === query &&
        !!s.memory.page?.records.some(([id]) => id === own.event));
      assert(!verified.memory!.page!.records.some(([id]) => id === paired.event));
      assert(!verified.memory!.page!.memories.some(([id]) => id === record_ref));
      await inspect_for_tests(`no-button,memory-source-${paired.event}`, "shot,08-after-revoke");
      if (partial) {
        const scope = String(db.prepare("SELECT scope_id FROM inbox_events WHERE id=?").get(own.event)?.scope_id);
        const seq = Number(db.prepare("SELECT max(seq) n FROM inbox_events WHERE scope_id=?").get(scope)?.n);
        for (let i = 1; i <= 96; i++) {
          const text = i <= 51 ? `分页样本 ${i}` : `其他样本 ${i}`;
          const time = Date.now();
          insert.run(randomUUID(), scope, "http", randomUUID(), seq + i, JSON.stringify({ text }), JSON.stringify(api_principal), time, time);
          if (i !== 51 && i !== 96) continue;
          const q = i === 51 ? "分页样本" : "其他样本";
          await inspect_for_tests("key,cmd-a", `commit,${q}`, "key,enter");
          const state = await until_for_tests(q, s => s.memory?.query === q && !!s.memory.page);
          assert.deepEqual(state.memory!.page!.coverage, { scoring: "complete", candidate_limit: i === 96, more_matches: i === 51 });
          await inspect_for_tests(`shot,${i === 51 ? "09-page" : "10-limit"}`);
        }
      }
    }
    child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
    console.log(`Metal ${mode}: authorized window replay passed; frames ${frames}`);
  } finally {
    child.kill();
    await exit;
    await rm(state_dir, { recursive: true, force: true });
  }
});
