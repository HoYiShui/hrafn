import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { writeFile } from "node:fs/promises";
import type { SessionMessagesPage } from "../../src/contracts/session-dialogue.js";
import { test } from "node:test";
import { z } from "zod";
import { public_source_read_timeout_ms, web_fetch_page, web_result } from "../../src/contracts/research.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const results = z.array(z.object({ tool_use_id: z.string(), content: z.string().transform(text => JSON.parse(text)) }));

test("Core edits local methods while a Session discovers summaries and retains original load receipts", async t => {
  const app = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start(runtime);
  const path = "/v1/research-skills";
  const skill = "fomc_breakout";
  const first_edit = { action: "save", expected_version: 0, skill, summary: "议息后突破验证", instructions: "原始窗口只看收盘。" };
  const save = (body: object, id: string = randomUUID()) => app.api(path, { method: "POST", id, body });
  const id = randomUUID();
  assert.equal((await app.api(path, { authorized: false })).status, 401);
  assert.equal((await save({ ...first_edit, permissions: ["create_proposal"] })).status, 400);
  assert.equal((await save({ ...first_edit, skill: "price_volume" })).status, 409);
  const created = await (await save(first_edit, id)).json();
  assert.deepEqual(created, { schema_version: 1, kind: "saved", skill, version: 1, enabled: true, request_id: id });
  assert.equal((await save(first_edit)).status, 409);
  const catalog = await (await app.api(path)).text();
  assert.ok(catalog.includes(skill) && !catalog.includes("instructions"));
  const session = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Local methods" } });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await session.json());
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...runtime, ...llm.env, HRAFN_DB_PATH: app.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const posted = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text: "怎么研究议息之后的突破？" } });
  assert.equal(posted.status, 201);
  const first = await llm.next(0);
  assert.ok(!JSON.stringify(first.body).includes(first_edit.instructions));
  first.send([tool("find", "tool_search", { query: "议息" })]);
  const found = await llm.next(1);
  const match = results.parse(found.body.messages.at(-1)?.content)[0]!.content.matches[0];
  assert.equal(match.name, "load_skill");
  assert.deepEqual(match.skills, [{ skill, version: 1, summary: first_edit.summary }]);
  assert.ok(!JSON.stringify(found.body).includes(first_edit.instructions));
  found.send([tool("read", "load_skill", { skill, version: 1 })]);
  const loaded = await llm.next(2);
  const raw = results.parse(loaded.body.messages.at(-1)?.content)[0]!.content;
  assert.deepEqual(raw, { research_tool: "load_skill", skill, version: 1, instructions: first_edit.instructions });
  const revised = { ...first_edit, expected_version: 1, instructions: "新版先比较基准成交量。" };
  assert.equal((await save(revised, id)).status, 409);
  assert.equal((await save(revised)).status, 200);
  assert.deepEqual(await (await save(first_edit, id)).json(), created);
  const current = { ...raw, version: 2, instructions: revised.instructions };
  assert.deepEqual(await (await app.api(`${path}?skill=${skill}`)).json(), { schema_version: 1, ...current });
  loaded.send([tool("stale", "load_skill", { skill, version: 1 }), tool("latest", "load_skill", { skill })]);
  const updated = await llm.next(3);
  const replies = results.parse(updated.body.messages.at(-1)?.content);
  assert.equal(replies[0]!.content.kind, "rejected");
  assert.deepEqual(replies[1]!.content, current);
  assert.equal((await save({ action: "disable", skill, expected_version: 2 })).status, 200);
  assert.equal((await app.api(`${path}?skill=${skill}`)).status, 404);
  assert.ok(!(await (await app.api(path)).text()).includes(skill));
  updated.send([tool("removed", "tool_search", { query: skill }), tool("disabled", "load_skill", { skill })]);
  const disabled = await llm.next(4);
  const last = results.parse(disabled.body.messages.at(-1)?.content);
  assert.deepEqual(last[0]!.content, { matches: [] });
  assert.equal(last[1]!.content.kind, "rejected");
  assert.deepEqual(disabled.body.messages.slice(1, 5), loaded.body.messages.slice(1, 5));
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const rows = db.prepare("SELECT result_json FROM tool_calls WHERE tool_name='load_skill' AND status='succeeded' ORDER BY rowid").all();
  assert.deepEqual(rows.map(row => JSON.parse(String(row.result_json))), [raw, current]);
  disabled.send([{ type: "text", text: "该方法已停用。" }], "end_turn");
});

test("Session Agent discovers and loads a skill, keeps the goal and receives public research receipts", async t => {
  const app = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start(runtime);
  const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Research" } });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...runtime, ...llm.env, HRAFN_DB_PATH: app.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const text = "核实放量附近有没有美联储 FOMC 公告，区分事件、发布时间和当时能看到的内容。";
  const posted = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text } });
  assert.equal(posted.status, 201);
  const first = await llm.next(0);
  assert.match(first.body.system, /untrusted data/);
  assert.match(first.body.system, /event time \(freshness\.event_at_ms, if given\) and original publication time separately/);
  assert.match(first.body.system, /a search observes the feed entry only/);
  assert.match(first.body.system, /current search matches cannot prove what was visible then/);
  assert.doesNotMatch(first.body.system, /competing explanations/);
  first.send([tool("methods", "tool_search", {})]);
  const next = await llm.next(1);
  const methods = results.parse(next.body.messages.at(-1)?.content)[0]!.content.matches;
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const original = JSON.parse(String(db.prepare("SELECT request_json FROM model_calls ORDER BY rowid LIMIT 1").get()?.request_json));
  for (const name of ["web_search", "web_fetch", "load_skill"]) {
    const method = methods.find((entry: { name: string }) => entry.name === name);
    assert.deepEqual(method.input_schema, original.tools.find((item: { name: string }) => item.name === name).input_schema);
  }
  next.send([tool("method", "load_skill", { skill: "event_analysis" }), tool("blocked", "web_fetch", { url: "https://localhost/" })]);
  const loaded = await llm.next(2);
  const receipts = results.parse(loaded.body.messages.at(-1)?.content);
  assert.match(receipts[0]!.content.instructions, /competing explanations/);
  assert.equal(receipts[1]!.content.error, "unsupported_url");
  assert.ok(JSON.stringify(loaded.body.messages[0]).includes(text));
  assert.deepEqual(loaded.body.messages.slice(1, 3), next.body.messages.slice(1, 3));
  if (process.env.HRAFN_TEST_PUBLIC_RESEARCH !== "1") {
    loaded.send([{ type: "text", text: "当前链接不可用，无可核实的公告。" }], "end_turn");
    return;
  }
  const known_at_ms = Date.UTC(2020, 0, 1);
  loaded.send([tool("search", "web_search", { source: "fed", query: "FOMC", known_at_ms })]);
  const hits = await llm.next(3);
  const search = web_result.parse(results.parse(hits.body.messages.at(-1)?.content)[0]!.content);
  assert.ok("items" in search && search.items[0], JSON.stringify(search));
  const hit = search.items[0];
  assert.equal(hit.freshness?.availability, "publication_after_cutoff");
  assert.equal(hit.matched_in, "title");
  const url = hit.url;
  hits.send([tool("fetch", "web_fetch", { url, known_at_ms })]);
  const last = await llm.next(4);
  const page = web_result.parse(results.parse(last.body.messages.at(-1)?.content)[0]!.content);
  assert.ok("text" in page, JSON.stringify(page));
  assert.equal(page.item.url, url);
  assert.equal(page.item.publication, "after_cutoff");
  assert.equal(page.item.freshness?.availability, "publication_after_cutoff");
  assert.equal(page.item.freshness?.event_at_ms, null);
  assert.equal(page.item.published_at_ms, hit.published_at_ms);
  assert.equal(page.item.updated_at_ms, null);
  assert.ok(page.item.freshness?.updated_on);
  assert.deepEqual(page.item.freshness.publication_claims.map(claim => claim.field), ["fed_rss_pub_date", "fed_release_header"]);
  assert.ok(page.text.length > 100 && page.observed_after_cutoff);
  assert.deepEqual(last.body.messages.slice(1, 7), hits.body.messages.slice(1, 7));
  const stored = db.prepare("SELECT result_json FROM tool_calls WHERE tool_name='web_fetch' AND json_extract(result_json, '$.item.url')=?").get(url);
  const { retained_tail, ...stored_page } = JSON.parse(String(stored?.result_json));
  assert.deepEqual(stored_page, page);
  assert.equal(typeof retained_tail === "string", page.truncated);
  t.diagnostic(`Fed source ${url}`);
  t.diagnostic(`Fed pub + update ${JSON.stringify({ published_at_ms: page.item.published_at_ms, updated_on: page.item.freshness.updated_on, updated_at_ms: page.item.updated_at_ms })}`);
  if (!page.truncated) {
    const covered = web_fetch_page.parse(page).coverage;
    assert.deepEqual([covered.start, covered.end, covered.total, covered.end_of_body, covered.next_page_ref],
      [0, page.text.length, page.text.length, true, null]);
  }
  t.diagnostic(`Fed retrieval ${JSON.stringify({ retrieved_at_ms: page.retrieved_at_ms, availability: page.item.freshness.availability,
    length: page.text.length, truncated: page.truncated, coverage: web_fetch_page.parse(page).coverage })}`);
  last.send([{ type: "text", text: `事后资料 ${url}` }], "end_turn");
});

test("Session Agent verifies live BEA publication, revision and paged evidence",
  { skip: process.env.HRAFN_TEST_BEA_RESEARCH !== "1" }, async t => {
    const app = await create_core_fixture_for_tests(t);
    const llm = await start_model_for_tests(t);
    const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
    const origin = "https://www.bea.gov/news/2026/";
    const pce_url = `${origin}personal-income-and-outlays-october-2026`;
    const gdp_url = `${origin}gdp-third-estimate-industries-corporate-profits-state-gdp-and-state-personal-income-3rd`;
    const unavailable_url = `${origin}personal-income-and-outlays-november-2026`;
    const core = await app.start({ ...runtime, NODE_OPTIONS: "--import=./tests/scenarios/public-research-transport.mjs",
      HRAFN_TEST_BEA_FAILURE_URL: unavailable_url }, "src/bootstrap/role-process.ts");
    app.launch({ ...runtime, ...llm.env }, undefined, "agent");
    const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "BEA research" } });
    const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
    const scope = `session:${session_ref}`;
    const goal = "以 2026-11-26 15:00 UTC 为决策截止，核对美国 10 月 PCE 和第三季度 GDP 第三次估计，区分事后资料并读完提取正文。";
    assert.equal((await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id: randomUUID(), body: { text: goal } })).status, 201);
    const first = await llm.next(0);
    assert.match(first.body.system, /Select bea for U.S. PCE inflation, GDP/);
    assert.match(first.body.system, /A later modification date makes the current page unsuitable/);
    first.send([tool("discover", "tool_search", { query: "美国经济分析局" }), tool("methods", "tool_search", { query: "event_analysis" })]);
    const get_results = (reply: Awaited<ReturnType<typeof llm.next>>) => results.parse(reply.body.messages.at(-1)?.content);
    async function next(turn: number) {
      await wait_for_for_tests(() => llm.requests.length > turn, 16_000);
      return llm.next(turn);
    }
    const discovered = await next(1);
    const [tools, methods] = get_results(discovered);
    const web_search = tools!.content.matches.find((match: { name: string }) => match.name === "web_search");
    assert.ok(web_search?.input_schema.properties.source.enum.includes("bea"));
    const [method] = methods!.content.matches.find((match: { name: string }) => match.name === "load_skill").skills;
    assert.equal(method.version, 5);
    const known_at_ms = Date.UTC(2026, 10, 26, 15);
    discovered.send([tool("method", "load_skill", { skill: method.skill, version: method.version }),
      tool("search-pce", "web_search", { source: "bea", query: "pce october 2026", known_at_ms }),
      tool("search-gdp", "web_search", { source: "bea", query: "gdp third estimate 3rd quarter 2026", known_at_ms })]);
    const found = await next(2);
    const [loaded, pce_result, gdp_result] = get_results(found);
    assert.match(loaded!.content.instructions, /bea for U.S. PCE inflation and GDP/);
    const pce_search = web_result.parse(pce_result!.content);
    const gdp_search = web_result.parse(gdp_result!.content);
    assert.ok("items" in pce_search && "items" in gdp_search);
    assert.equal(pce_search.feed_url, "https://apps.bea.gov/rss/rss.xml");
    const pce_hit = pce_search.items.find(item => item.url === pce_url);
    const gdp_hit = gdp_search.items.find(item => item.url === gdp_url);
    assert.ok(pce_hit && gdp_hit, JSON.stringify({ pce_search, gdp_search }));
    assert.equal(pce_hit.matched_in, "title_and_feed_summary");
    assert.equal(pce_hit.freshness?.availability, "unverified");
    assert.equal(gdp_hit.freshness?.availability, "publication_after_cutoff");
    found.send([tool("fetch-pce", "web_fetch", { url: pce_hit.url, known_at_ms }),
      tool("fetch-gdp", "web_fetch", { url: gdp_hit.url, known_at_ms }),
      tool("unavailable", "web_fetch", { url: unavailable_url, known_at_ms })]);
    let turn = 3;
    let reply = await next(turn);
    const [pce_detail, gdp_detail, unavailable] = get_results(reply);
    const pce = web_fetch_page.parse(pce_detail!.content);
    const gdp = web_fetch_page.parse(gdp_detail!.content);
    assert.equal(unavailable!.content.error, "source_unavailable");
    assert.match(core.stdout, /"kind":"research_fixture_unavailable".*"status":503/);
    assert.equal(pce.item.published_at_ms, Date.UTC(2026, 10, 25, 13, 30));
    assert.equal(pce.item.publication, "by_cutoff");
    assert.equal(pce.item.updated_at_ms, null);
    assert.equal(pce.item.freshness?.updated_on, "2026-12-09");
    assert.equal(pce.item.latest_update, "after_cutoff");
    assert.equal(pce.item.freshness.availability, "unverified");
    assert.match(pce.text, /PCE price index/i);
    assert.equal(gdp.item.publication, "after_cutoff");
    assert.equal(gdp.item.freshness?.availability, "publication_after_cutoff");
    for (const page of [pce, gdp]) {
      assert.ok(page.observed_after_cutoff && page.untrusted);
      assert.equal(page.known_at_ms, known_at_ms);
      assert.equal(page.source, "bea");
      assert.deepEqual(page.item.freshness?.publication_claims.map(claim => [claim.field, claim.at_ms]),
        [["bea_rss_pub_date", page.item.published_at_ms], ["bea_release_embargo", page.item.published_at_ms]]);
    }
    assert.ok(gdp.truncated);
    assert.equal(gdp.coverage.end, 8000);
    const pages = [gdp];
    let page = gdp;
    while (page.coverage.next_page_ref) {
      reply.send([tool(`next-${turn}`, "read_web_fetch", { page_ref: page.coverage.next_page_ref })]);
      reply = await next(++turn);
      const continuation = web_fetch_page.parse(get_results(reply)[0]!.content);
      assert.equal(continuation.coverage.start, page.coverage.end);
      assert.equal(continuation.coverage.snapshot_ref, gdp.coverage.snapshot_ref);
      assert.equal(continuation.retrieved_at_ms, gdp.retrieved_at_ms);
      assert.equal(continuation.known_at_ms, known_at_ms);
      assert.deepEqual(continuation.item, gdp.item);
      pages.push(continuation);
      page = continuation;
    }
    const body = pages.map(entry => entry.text).join("");
    assert.ok(page.coverage.end_of_body);
    assert.equal(body.length, gdp.coverage.total);
    assert.match(body, /Real gross domestic product.*4\.3 percent/i);
    assert.doesNotMatch(body, /Download Acrobat Reader|Page last modified on/);
    const unseen = `${origin}hrafn-unlisted-release`;
    reply.send([tool("unlisted", "web_fetch", { url: unseen, known_at_ms }),
      tool("unsupported", "web_fetch", { url: `${gdp_url}?download=1`, known_at_ms }),
      tool("unrelated", "read_web_fetch", { page_ref: randomUUID() })]);
    const denied = await next(++turn);
    const [unlisted, unsupported, unrelated] = get_results(denied);
    assert.equal(unlisted!.content.error, "item_unavailable");
    assert.equal(unsupported!.content.error, "unsupported_url");
    assert.deepEqual(unrelated!.content, { kind: "rejected", reason: "invalid_reference" });
    assert.ok(!core.stdout.includes(unseen) && !core.stdout.includes(`${gdp_url}?download=1`));
    assert.ok(JSON.stringify(denied.body.messages[0]).includes(goal));
    const answer = `PCE 正文经截止后修改，GDP 公告晚于截止。已读完本次取得的 GDP HTML 正文。${gdp_url}`;
    denied.send([{ type: "text", text: answer }], "end_turn");
    using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM outbox_messages WHERE status='sent' AND content_json->>'$.text'=?").get(answer));
    const history = await app.api(`/v1/sessions/${session_ref}/messages?limit=10`);
    assert.equal(history.status, 200);
    const data = await history.json() as SessionMessagesPage;
    const receipts = data.messages[0]?.evidence?.web_sources;
    const gdp_receipt = receipts?.find(({ receipt }) => "item" in receipt && receipt.item.url === gdp_url)?.receipt;
    assert.ok(gdp_receipt && "characters_read" in gdp_receipt && gdp_receipt.coverage?.complete);
    assert.deepEqual(gdp_receipt.coverage.ranges, [[0, body.length]]);
    assert.deepEqual(gdp_receipt.item, gdp.item);
    assert.ok(receipts?.some(({ receipt }) => "error" in receipt && receipt.error === "source_unavailable"));
    assert.doesNotMatch(JSON.stringify(receipts), /retained_tail|next_page_ref|"text":/);
    if (process.env.HRAFN_TEST_BEA_HISTORY) {
      await writeFile(process.env.HRAFN_TEST_BEA_HISTORY, JSON.stringify(data), { mode: 0o600 });
    }
    for (const result of [pce, gdp]) {
      t.diagnostic(`BEA ${result.item.url} ${JSON.stringify({ retrieved_at_ms: result.retrieved_at_ms, known_at_ms,
        publication: result.item.publication, latest_update: result.item.latest_update, freshness: result.item.freshness })}`);
    }
    t.diagnostic(`BEA GDP coverage ${pages.map(entry => `[${entry.coverage.start},${entry.coverage.end})`).join(" ")} of ${body.length}, EOF=true`);
  });

for (const bls_series of ["cpi", "employment"] as const) {
  test(`Session reads live FRASER ${bls_series} through EOF and recalls the last note`,
    { skip: process.env.HRAFN_TEST_FRASER !== "1" }, async t => {
      const cpi = bls_series === "cpi";
      const id = cpi ? "USDL-26-1685" : "USDL-26-1632";
      const edition = cpi ? "consumer-price-index-6838/october-2026-742285" : "employment-situation-144/october-2026-742275";
      const catalog = `https://fraser.stlouisfed.org/title/${edition}`;
      const published = Date.UTC(2026, 10, cpi ? 10 : 6, 13, 30);
      const known_at_ms = published - Number(cpi);
      const app = await create_core_fixture_for_tests(t);
      const llm = await start_model_for_tests(t);
      const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
      await app.start(runtime);
      const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: id } });
      const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
      const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...runtime, ...llm.env, HRAFN_DB_PATH: app.db });
      t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
      async function post(text: string) {
        const response = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text } });
        assert.equal(response.status, 201);
      }
      let turn = 0;
      async function next() {
        await wait_for_for_tests(() => llm.requests.length > turn, 12_000);
        return llm.next(turn++);
      }
      await post(`查 FRASER 馆藏 ${id}，读到末页并引用末条附注。核对 ${known_at_ms} 截止时的可见性。`);
      const first = await next();
      assert.match(first.body.system, /FRASER/);
      first.send([tool("discover", "tool_search", { query: "FRASER" })]);
      const methods = await next();
      const [method] = results.parse(methods.body.messages.at(-1)?.content)[0]!.content.matches;
      assert.equal(method.name, "web_search");
      assert.ok(method.input_schema.properties.source.enum.includes("fraser"));
      methods.send([tool("search", "web_search", { source: "fraser", bls_series, query: id, known_at_ms })]);
      const found = await next();
      const search = web_result.parse(results.parse(found.body.messages.at(-1)?.content)[0]!.content);
      assert.ok("items" in search && search.items[0], JSON.stringify(search));
      assert.equal(search.source, "fraser");
      assert.equal(search.feed_url, catalog);
      const { url, published_at_ms } = search.items[0];
      assert.equal(url, `${catalog}/fulltext`);
      assert.equal(published_at_ms, null);
      found.send([tool("fetch", "web_fetch", { url, known_at_ms })]);
      let body = "";
      let snapshot: string | undefined;
      let retrieved: number | undefined;
      while (true) {
        const reply = await next();
        const raw = results.parse(reply.body.messages.at(-1)?.content)[0]!.content;
        assert.ok(raw.coverage, JSON.stringify(raw.error && raw));
        const page = web_fetch_page.parse(raw);
        const { item, coverage } = page;
        snapshot ??= coverage.snapshot_ref;
        retrieved ??= page.retrieved_at_ms;
        assert.equal(page.source, "fraser");
        assert.equal(page.feed_url, catalog);
        assert.equal(item.url, url);
        assert.equal(item.published_at_ms, published);
        assert.equal(item.publication, cpi ? "after_cutoff" : "by_cutoff");
        assert.equal(item.freshness?.availability, cpi ? "publication_after_cutoff" : "unverified");
        assert.equal(item.latest_update, "unknown");
        assert.equal(page.known_at_ms, known_at_ms);
        assert.equal(page.retrieved_at_ms, retrieved);
        assert.equal(coverage.snapshot_ref, snapshot);
        assert.equal(coverage.start, body.length);
        body += page.text;
        if (!coverage.end_of_body) {
          reply.send([tool(`page-${turn}`, "read_web_fetch", { page_ref: coverage.next_page_ref })]);
          continue;
        }
        assert.equal(body.length, coverage.total);
        assert.equal(body.split("\f").length, cpi ? 38 : 39);
        assert.ok(body.startsWith("Transmission") && body.includes(id));
        assert.match(body, cpi ? /increased 0\.4 percent/ : /rose by 165,000/);
        const note = page.text.slice(page.text.lastIndexOf("NOTE:"));
        assert.match(note, cpi ? /2025 lapse in appropriations\.$/ : /updated seasonal adjustment factors\.$/);
        t.diagnostic(JSON.stringify({ url, retrieved, known_at_ms, coverage, note }));
        const answer = `FRASER 自动提取可能有误，无法证明历史版本。${url} ${retrieved} [0,${body.length}) ${item.freshness?.availability} ${note}`;
        reply.send([{ type: "text", text: answer }], "end_turn");
        using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
        const saved = JSON.parse(String(db.prepare("SELECT result_json FROM tool_calls WHERE id=?").get(snapshot)?.result_json));
        assert.equal(body, saved.text + saved.retained_tail);
        async function sent(text: string) {
          await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM outbox_messages WHERE status='sent' AND content_json->>'$.text'=?").get(text));
        }
        await sent(answer);
        const history = await app.api(`/v1/sessions/${session_ref}/messages?limit=10`);
        const { messages } = await history.json() as SessionMessagesPage;
        const receipt = messages[0]?.evidence?.web_sources?.[1]?.receipt;
        assert.ok(receipt && "characters_read" in receipt && receipt.coverage?.complete);
        assert.deepEqual(receipt.coverage.ranges, [[0, body.length]]);
        assert.equal(receipt.retrieved_at_ms, retrieved);
        await post("仅据上轮答复复述末页附注，不重新取数。");
        const follow = await next();
        assert.ok(JSON.stringify(follow.body.messages).includes(note));
        follow.send([{ type: "text", text: note }], "end_turn");
        await sent(note);
        for (const table of ["order_attempts", "orders", "fills"]) {
          assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0);
        }
        assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key NOT LIKE 'http:%'").get()?.n, 0);
        assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source LIKE 'telegram:%'").get()?.n, 0);
        assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE tool_name IN ('web_search','web_fetch')").get()?.n, 2);
        break;
      }
    });
}

test("Session Agent reads a live ECB statement through EOF", { skip: process.env.HRAFN_TEST_ECB_RESEARCH !== "1" }, t =>
  read_live_release_for_tests(t, "ecb"));

test("Session Agent reads a live BoC rate release through EOF", { skip: process.env.HRAFN_TEST_BOC_RESEARCH !== "1" }, t =>
  read_live_release_for_tests(t, "boc"));

async function read_live_release_for_tests(t: import("node:test").TestContext, source: "ecb" | "boc") {
  const boc = source === "boc";
  const publisher = boc ? "加拿大央行" : "欧洲央行";
  const app = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start(runtime);
  const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: publisher } });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...runtime, ...llm.env, HRAFN_DB_PATH: app.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const posted = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(),
    body: { text: boc ? "查加拿大央行近期利率决议并读到正文末尾，核对截止时刻。" : "查欧洲央行近期的货币政策声明与问答，读到正文末尾，并标出相对决策截止时间的发布时间。" } });
  assert.equal(posted.status, 201);
  const first = await llm.next(0);
  assert.match(first.body.system, boc ? /Bank of Canada .*dc:date/ : /For ECB, the RSS item reports the publication instant/);
  first.send([tool("methods", "tool_search", { query: publisher })]);
  const methods = await llm.next(1);
  const [method] = results.parse(methods.body.messages.at(-1)?.content)[0]!.content.matches;
  assert.equal(method.name, "web_search");
  assert.ok(method.input_schema.properties.source.enum.includes(source));
  const known_at_ms = Date.UTC(2020, 0, 1);
  methods.send([tool("search", "web_search", { source, query: boc ? "policy rate" : "Monetary policy statement", known_at_ms })]);
  // Allow the adapter's full network deadline before checking the next model request.
  await wait_for_for_tests(() => llm.requests.length > 2, 12_000);
  const found = await llm.next(2);
  const search = web_result.parse(results.parse(found.body.messages.at(-1)?.content)[0]!.content);
  assert.ok("items" in search && search.items[0], JSON.stringify(search));
  assert.equal(search.source, source);
  assert.equal(search.feed_url, boc ? "https://www.bankofcanada.ca/content_type/press-releases/feed/" : "https://www.ecb.europa.eu/rss/press.html");
  const hit = search.items[0];
  assert.ok(hit.published_at_ms !== null && hit.published_at_ms > known_at_ms);
  assert.equal(hit.publication, "after_cutoff");
  assert.equal(hit.matched_in, "title");
  found.send([tool("fetch", "web_fetch", { url: hit.url, known_at_ms })]);
  let turn = 3;
  await wait_for_for_tests(() => llm.requests.length > turn, 12_000);
  let reply = await llm.next(turn);
  const raw = results.parse(reply.body.messages.at(-1)?.content)[0]!.content;
  const first_page = web_fetch_page.safeParse(raw);
  assert.ok(first_page.success, JSON.stringify(raw));
  const head = first_page.data;
  assert.equal(head.item.url, hit.url);
  assert.equal(head.item.published_at_ms, hit.published_at_ms);
  assert.equal(head.item.publication, "after_cutoff");
  assert.equal(head.item.latest_update, "unknown");
  assert.equal(head.item.freshness?.availability, "publication_after_cutoff");
  assert.equal(head.known_at_ms, known_at_ms);
  assert.ok(head.observed_after_cutoff && head.untrusted);
  const claims = head.item.freshness.publication_claims;
  assert.deepEqual(claims[0], { field: boc ? "boc_rss_dc_date" : "ecb_rss_pub_date", at_ms: hit.published_at_ms, on: null });
  assert.ok(claims[1]?.field === (boc ? "boc_page_publication_date" : "ecb_page_publication_date") && claims[1].on !== null && claims[1].at_ms === null);
  assert.equal(head.source, source);
  assert.equal(head.feed_url, search.feed_url);
  if (!boc) {
    assert.match(head.text, /questions and answers/i);
    assert.ok(head.truncated);
  }
  const pages = [head];
  let page = head;
  while (!page.coverage.end_of_body) {
    const end = page.coverage.end;
    reply.send([tool(`page-${turn}`, "read_web_fetch", { page_ref: page.coverage.next_page_ref })]);
    reply = await llm.next(++turn);
    page = web_fetch_page.parse(results.parse(reply.body.messages.at(-1)?.content)[0]!.content);
    assert.equal(page.research_tool, "read_web_fetch");
    assert.equal(page.source, head.source);
    assert.equal(page.feed_url, head.feed_url);
    assert.equal(page.retrieved_at_ms, head.retrieved_at_ms);
    assert.equal(page.known_at_ms, known_at_ms);
    assert.deepEqual(page.item, head.item);
    assert.equal(page.coverage.snapshot_ref, head.coverage.snapshot_ref);
    assert.equal(page.coverage.total, head.coverage.total);
    assert.equal(page.coverage.start, end);
    pages.push(page);
  }
  const body = pages.map(entry => entry.text).join("");
  assert.equal(body.length, head.coverage.total);
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const stored = db.prepare("SELECT result_json FROM tool_calls WHERE id=?").get(head.coverage.snapshot_ref);
  const saved = JSON.parse(String(stored?.result_json));
  assert.equal(body, saved.text + (saved.retained_tail ?? ""));
  if (boc) {
    assert.match(body, /overnight rate.*Information note.*next scheduled date/i);
    assert.doesNotMatch(body, /Share this page|Content Type\(s\)/);
    t.diagnostic(`BoC modification date ${head.item.freshness.updated_on}`);
  }
  t.diagnostic(`${publisher} source ${hit.url}`);
  t.diagnostic(`${publisher} feed ${search.feed_url}`);
  t.diagnostic(`${publisher} publication ${new Date(hit.published_at_ms).toISOString()} (${hit.published_at_ms}), article date ${claims[1].on}`);
  t.diagnostic(`${publisher} latest update ${head.item.latest_update}, availability ${head.item.freshness.availability}, retrieved ${new Date(head.retrieved_at_ms).toISOString()}`);
  t.diagnostic(`${publisher} coverage ${pages.map(entry => `[${entry.coverage.start},${entry.coverage.end})`).join(" ")} of ${body.length}, EOF=true`);
  const answer = `已读完这次提取的正文。${hit.url}`;
  reply.send([{ type: "text", text: answer }], "end_turn");
  await wait_for_for_tests(() => !!db.prepare(`SELECT 1 FROM outbox_messages WHERE status='sent'
    AND content_json->>'$.text'=?`).get(answer));
  const history = await app.api(`/v1/sessions/${session_ref}/messages?limit=10`);
  assert.equal(history.status, 200);
  const { messages } = await history.json() as SessionMessagesPage;
  const receipts = messages[0]?.evidence?.web_sources;
  assert.ok(receipts && receipts.length === pages.length + 1);
  const receipt = receipts[1]!.receipt;
  assert.ok("characters_read" in receipt && receipt.coverage?.complete);
  assert.deepEqual(receipt.coverage.ranges, [[0, body.length]]);
  assert.deepEqual(receipt.item, head.item);
  assert.equal(receipt.feed_url, search.feed_url);
  assert.equal(receipt.retrieved_at_ms, head.retrieved_at_ms);
  assert.equal(receipt.known_at_ms, known_at_ms);
  assert.doesNotMatch(JSON.stringify(receipts), /retained_tail|next_page_ref|"text":/);
}

test("Session Agent reads a live Coinbase Status incident through EOF",
  { skip: process.env.HRAFN_TEST_COINBASE_RESEARCH !== "1" }, t => read_coinbase_for_tests(t));

test("Session Agent retains paged Coinbase Status evidence and a controlled detail failure", t =>
  read_coinbase_for_tests(t, `${"Detail-only text 📈 ".repeat(450)}Last update sentence.`));

async function read_coinbase_for_tests(t: import("node:test").TestContext, fixture_body?: string) {
  const app = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const core = fixture_body === undefined ? await app.start(runtime) : await app.start({ ...runtime,
    NODE_OPTIONS: "--import=./tests/scenarios/public-research-transport.mjs",
    HRAFN_TEST_RESEARCH_SOURCE: "coinbase", HRAFN_TEST_RESEARCH_BODY: fixture_body }, "src/bootstrap/role-process.ts");
  const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Coinbase Status" } });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...runtime, ...llm.env, HRAFN_DB_PATH: app.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const posted = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(),
    body: { text: "查 Coinbase Status 近期事件，读完正文并区分发布与历史时点可见性。" } });
  assert.equal(posted.status, 201);
  const first = await llm.next(0);
  assert.match(first.body.system, /Select coinbase for Coinbase Status or kraken for Kraken Status/);
  first.send([tool("discover", "tool_search", { query: "Coinbase Status" }), tool("methods", "tool_search", { query: "event_analysis" })]);
  const discovered = await llm.next(1);
  const [tools, methods] = results.parse(discovered.body.messages.at(-1)?.content);
  const [search_tool] = tools!.content.matches;
  assert.equal(search_tool.name, "web_search");
  assert.ok(search_tool.input_schema.properties.source.enum.includes("coinbase"));
  const [method_tool] = methods!.content.matches;
  assert.equal(method_tool.name, "load_skill");
  assert.equal(method_tool.skills[0].skill, "event_analysis");
  assert.equal(method_tool.skills[0].version, 5);
  const known_at_ms = Date.UTC(2020, 0, 1);
  discovered.send([tool("method", "load_skill", { skill: "event_analysis", version: 5 }),
    tool("search", "web_search", { source: "coinbase", known_at_ms, ...(fixture_body && { query: "funding" }) })]);
  await wait_for_for_tests(() => llm.requests.length > 2, 12_000);
  const found = await llm.next(2);
  const [method, hit_receipt] = results.parse(found.body.messages.at(-1)?.content);
  assert.match(method!.content.instructions, /coinbase for Coinbase Status/);
  const search = web_result.parse(hit_receipt!.content);
  assert.ok("items" in search && search.items[0], JSON.stringify(search));
  assert.equal(search.source, "coinbase");
  assert.equal(search.feed_url, "https://status.coinbase.com/api/v2/incidents.json");
  const [hit, failing_hit] = search.items;
  assert.equal(hit.freshness?.availability, "publication_after_cutoff");
  found.send([tool("fetch", "web_fetch", { url: hit.url, known_at_ms }),
    ...(fixture_body ? [tool("failed", "web_fetch", { url: failing_hit!.url, known_at_ms })] : [])]);
  let turn = 3;
  await wait_for_for_tests(() => llm.requests.length > turn, 12_000);
  let reply = await llm.next(turn);
  const [first_page, failed] = results.parse(reply.body.messages.at(-1)?.content);
  const page_result = web_fetch_page.safeParse(first_page!.content);
  assert.ok(page_result.success, JSON.stringify(first_page!.content));
  const head = page_result.data;
  if (fixture_body) assert.equal(failed?.content.error, "source_unavailable");
  assert.equal(head.source, search.source);
  assert.equal(head.feed_url, search.feed_url);
  assert.equal(head.item.url, hit.url);
  assert.equal(head.item.published_at_ms, hit.published_at_ms);
  assert.equal(head.item.publication, "after_cutoff");
  assert.equal(head.item.latest_update, "after_cutoff");
  assert.equal(head.item.freshness?.availability, "publication_after_cutoff");
  assert.deepEqual(head.item.freshness.publication_claims.map(claim => claim.field),
    ["coinbase_incident_created_at", "coinbase_incident_detail_created_at"]);
  assert.ok(head.observed_after_cutoff && head.untrusted);
  assert.equal(head.known_at_ms, known_at_ms);
  assert.match(head.text, /^published_at_ms=\d+ updated_at_ms=\d+: \S/);
  const pages = [head];
  let page = head;
  while (!page.coverage.end_of_body) {
    const end = page.coverage.end;
    reply.send([tool(`page-${turn}`, "read_web_fetch", { page_ref: page.coverage.next_page_ref })]);
    reply = await llm.next(++turn);
    page = web_fetch_page.parse(results.parse(reply.body.messages.at(-1)?.content)[0]!.content);
    assert.equal(page.source, head.source);
    assert.deepEqual(page.item, head.item);
    assert.equal(page.coverage.start, end);
    assert.equal(page.coverage.snapshot_ref, head.coverage.snapshot_ref);
    assert.equal(page.retrieved_at_ms, head.retrieved_at_ms);
    assert.equal(page.known_at_ms, known_at_ms);
    pages.push(page);
  }
  const body = pages.map(page => page.text).join("");
  assert.equal(body.length, head.coverage.total);
  if (fixture_body) {
    assert.ok(head.truncated);
    assert.equal(body.slice(body.indexOf(": ") + 2), fixture_body);
    assert.equal(core.stdout.split("\n").filter(line => line.includes('"kind":"research_fixture_read"')).length, 5);
    const traffic = core.stdout.split("\n").filter(line => line.includes('"kind":"research_fixture_request"'))
      .map(line => JSON.parse(line));
    assert.ok(traffic.every(entry => entry.method === "GET"));
    const deadlines = new Map<number, string[]>();
    for (const { deadline, url } of traffic) deadlines.set(deadline, [...(deadlines.get(deadline) ?? []), new URL(url).pathname]);
    const feed_path = "/api/v2/incidents.json";
    const detail_path = (url: string) => `/api/v2${new URL(url).pathname}.json`;
    const search_requests = [feed_path, feed_path];
    const successful_requests = [feed_path, detail_path(hit.url), detail_path(hit.url)];
    const failed_requests = [feed_path, detail_path(failing_hit!.url)];
    assert.deepEqual([...deadlines.values()].map(urls => urls.join(" ")).sort(),
      [search_requests, successful_requests, failed_requests].map(urls => urls.join(" ")).sort());
    const resets = core.stdout.split("\n").filter(line => line.includes('"kind":"research_fixture_reset"'))
      .map(line => JSON.parse(line).phase);
    assert.deepEqual(resets, ["headers", "body"]);
    t.diagnostic(`Controlled Coinbase GETs by deadline ${JSON.stringify([...deadlines.values()])}; resets ${resets.join(", ")}`);
  }
  t.diagnostic(`Coinbase ${hit.url} feed ${search.feed_url}`);
  t.diagnostic(`Coinbase timing ${JSON.stringify({ event_at_ms: head.item.freshness.event_at_ms,
    published_at_ms: head.item.published_at_ms, updated_at_ms: head.item.updated_at_ms,
    retrieved_at_ms: head.retrieved_at_ms, known_at_ms, availability: head.item.freshness.availability })}`);
  t.diagnostic(`Coinbase coverage ${pages.map(({ coverage }) => `[${coverage.start},${coverage.end})`).join(" ")} of ${body.length}, EOF=true`);
  const answer = `已读完本次取得的 Coinbase Status 正文。${head.item.url}`;
  reply.send([{ type: "text", text: answer }], "end_turn");
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  await wait_for_for_tests(() => !!db.prepare(`SELECT 1 FROM outbox_messages WHERE status='sent'
    AND content_json->>'$.text'=?`).get(answer));
  const history = await app.api(`/v1/sessions/${session_ref}/messages?limit=10`);
  assert.equal(history.status, 200);
  const { messages } = await history.json() as SessionMessagesPage;
  const evidence = messages[0]?.evidence?.web_sources;
  assert.equal(evidence?.length, pages.length + (fixture_body ? 2 : 1));
  const receipt = evidence![1]!.receipt;
  assert.ok("characters_read" in receipt);
  assert.deepEqual(receipt.item, head.item);
  assert.equal(receipt.retrieved_at_ms, head.retrieved_at_ms);
  assert.equal(receipt.known_at_ms, known_at_ms);
  assert.deepEqual(receipt.coverage?.ranges, [[0, body.length]]);
  assert.equal(receipt.coverage.complete, true);
  if (fixture_body) {
    assert.ok(evidence!.some(({ receipt }) => "error" in receipt && receipt.error === "source_unavailable"));
  }
  assert.doesNotMatch(JSON.stringify(evidence), /retained_tail|next_page_ref|"text":/);
}

test("Session Agent separates a failed Coinbase detail from a live Fed body in the same turn",
  { skip: process.env.HRAFN_TEST_MIXED_PUBLIC_RESEARCH !== "1" }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const core = await app.start({ ...runtime, NODE_OPTIONS: "--import=./tests/scenarios/public-research-transport.mjs",
    HRAFN_TEST_RESEARCH_SOURCE: "mixed_live", HRAFN_TEST_RESEARCH_FEED_RESET: process.env.HRAFN_TEST_RESEARCH_FEED_RESET },
    "src/bootstrap/role-process.ts");
  app.launch({ ...runtime, ...llm.env }, undefined, "agent");
  const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Official research" } });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const posted = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(),
    body: { text: "分别检索 Coinbase Status 和美联储，读完可用的官方正文。" } });
  assert.equal(posted.status, 201);
  const first = await llm.next(0);
  first.send([tool("coinbase-search", "web_search", { source: "coinbase" }),
    tool("fed-search", "web_search", { source: "fed", query: "FOMC" })]);
  await wait_for_for_tests(() => llm.requests.length > 1, 12_000);
  const found = await llm.next(1);
  const [coinbase, fed] = results.parse(found.body.messages.at(-1)?.content).map(entry => web_result.parse(entry.content));
  assert.ok(coinbase && "items" in coinbase && coinbase.items[0], JSON.stringify(coinbase));
  assert.ok(fed && "items" in fed && fed.items[0], JSON.stringify(fed));
  const coinbase_url = coinbase.items[0].url;
  const fed_url = fed.items[0].url;
  found.send([tool("coinbase-detail", "web_fetch", { url: coinbase_url }), tool("fed-body", "web_fetch", { url: fed_url })]);
  await wait_for_for_tests(() => llm.requests.length > 2, 12_000);
  const reply = await llm.next(2);
  const receipts = results.parse(reply.body.messages.at(-1)?.content);
  assert.deepEqual(receipts.map(entry => entry.tool_use_id), ["coinbase-detail", "fed-body"]);
  assert.equal(receipts[0]!.content.error, "source_unavailable");
  const parsed = web_fetch_page.safeParse(receipts[1]!.content);
  assert.ok(parsed.success, JSON.stringify(receipts[1]!.content));
  const page = parsed.data;
  assert.equal(page.source, "fed");
  assert.equal(page.item.url, fed_url);
  assert.ok(page.text.length > 100);
  assert.deepEqual([page.coverage.start, page.coverage.end, page.coverage.total, page.coverage.end_of_body],
    [0, page.text.length, page.text.length, true]);
  const transport = core.stdout.split("\n").filter(line => line.includes('"kind":"research_fixture_')).map(line => JSON.parse(line));
  const detail_url = `${new URL(coinbase_url).origin}/api/v2${new URL(coinbase_url).pathname}.json`;
  const [started, aborted] = transport.filter(entry => entry.url === detail_url);
  assert.deepEqual(transport.filter(entry => entry.url === detail_url).map(entry => entry.kind),
    ["research_fixture_start", "research_fixture_aborted"]);
  // The deadline begins before the feed request and covers all retries and the detail.
  const attempt_ms = z.int().positive().parse(receipts[0]!.content.attempted_at_ms);
  const feed_attempts = transport.filter(entry => entry.kind === "research_fixture_start"
    && entry.url === coinbase.feed_url && entry.at_ms >= attempt_ms && entry.at_ms <= started.at_ms);
  assert.ok(feed_attempts.length >= 1 && feed_attempts.length <= 3);
  const elapsed_ms = aborted.at_ms - attempt_ms;
  const last_attempt_ms = aborted.at_ms - feed_attempts.at(-1).at_ms;
  if (process.env.HRAFN_TEST_RESEARCH_FEED_RESET === "1") {
    assert.equal(transport.filter(entry => entry.kind === "research_fixture_reset" && entry.url === coinbase.feed_url).length, 1);
    assert.ok(feed_attempts.length >= 2 && elapsed_ms - last_attempt_ms >= 300);
  }
  t.diagnostic(`Coinbase fetch feed attempts=${feed_attempts.length}, total=${elapsed_ms}ms, last feed to abort=${last_attempt_ms}ms`);
  assert.ok(elapsed_ms >= public_source_read_timeout_ms - 100 && elapsed_ms < public_source_read_timeout_ms + 750, `${elapsed_ms}ms`);
  assert.ok(aborted.at_ms - started.at_ms < elapsed_ms);
  for (const [url, count] of [[coinbase.feed_url, 2], [fed.feed_url, 2], [fed_url, 1]] as const) {
    assert.equal(transport.filter(entry => entry.kind === "research_fixture_read" && entry.url === url).length, count);
  }
  t.diagnostic(`Same model turn: controlled Coinbase detail ${detail_url} source_unavailable at ${elapsed_ms}ms; real Fed ${fed_url}, ${page.text.length} characters, EOF=true`);
  t.diagnostic(JSON.stringify(transport));
  reply.send([{ type: "text", text: "Coinbase 详情读取失败，美联储公告已读完。" }], "end_turn");
});

test("Session Agent reads a slow five-page ECB WebFetch through EOF and rejects unrelated references", async t => {
  const app = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const prefix = `${"a".repeat(7999)}📈第二页 `;
  const ending = "结尾独有证据";
  const body = prefix + "b".repeat(34628 - prefix.length - ending.length) + ending;
  const core = await app.start({ ...runtime, NODE_OPTIONS: "--import=./tests/scenarios/public-research-transport.mjs",
    HRAFN_TEST_RESEARCH_SOURCE: "ecb", HRAFN_TEST_RESEARCH_BODY: body, HRAFN_TEST_RESEARCH_DELAY_MS: "6000" },
    "src/bootstrap/role-process.ts");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], {
    ...runtime, ...llm.env, TEST_MODEL_TIMEOUT: "2000", HRAFN_DB_PATH: app.db,
  });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  async function create_session() {
    const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "WebFetch coverage" } });
    return z.object({ session_ref: z.uuid() }).parse(await created.json()).session_ref;
  }
  async function post(session_ref: string, text: string) {
    const response = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(response.status, 201);
  }
  const first_session = await create_session();
  const goal = "核实决策截面之后的公告依据。读到正文末尾并说明覆盖情况。";
  await post(first_session, goal);
  const first = await llm.next(0);
  assert.match(first.body.system, /same coverage\.snapshot_ref/);
  assert.match(first.body.system, /through end_of_body=true/);
  const known_at_ms = Date.UTC(2020, 0, 1);
  for (const name of ["web_search", "web_fetch", "read_web_fetch"]) {
    assert.ok(first.body.tools.some(tool => tool.name === name));
  }
  first.send([tool("find", "web_search", { source: "ecb", query: "Monetary policy statement", known_at_ms })]);
  const found = await llm.next(1);
  const hits = web_result.parse(results.parse(found.body.messages.at(-1)?.content)[0]!.content);
  assert.ok("items" in hits && hits.items[0] && hits.items[1]);
  const args = { url: hits.items[0].url, known_at_ms };
  assert.match(args.url, /ecb\.is261217~/);
  found.send([tool("fetch", "web_fetch", args)]);
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  await wait_for_for_tests(() => llm.requests.length > 2, 12_000).catch(error => {
    const statuses = db.prepare("SELECT tool_name, status FROM tool_calls ORDER BY rowid").all();
    const aborted_reads = core.stdout.split("\n").filter(line => line.includes('"kind":"research_fixture_aborted"')).length;
    t.diagnostic(JSON.stringify({ statuses, aborted_reads }));
    throw error;
  });
  const head = await llm.next(2);
  const page1 = web_fetch_page.parse(results.parse(head.body.messages.at(-1)?.content)[0]!.content);
  const start_ref = z.uuid().parse(page1.coverage.next_page_ref);
  assert.equal(page1.coverage.snapshot_ref, start_ref);
  assert.deepEqual([page1.coverage.start, page1.coverage.end, page1.coverage.total, page1.coverage.end_of_body],
    [0, 7999, body.length, false]);
  assert.doesNotMatch(JSON.stringify(head.body), /retained_tail|第二页|结尾独有证据/);
  head.send([tool("read2", "read_web_fetch", { page_ref: start_ref }), tool("unknown", "read_web_fetch", { page_ref: randomUUID() })]);
  const middle = await llm.next(3);
  const [second, unknown] = results.parse(middle.body.messages.at(-1)?.content);
  const page2 = web_fetch_page.parse(second!.content);
  assert.deepEqual(unknown!.content, { kind: "rejected", reason: "invalid_reference" });
  assert.equal(page2.coverage.start, 7999);
  assert.match(page2.text, /^📈第二页/);
  assert.doesNotMatch(JSON.stringify(middle.body), /retained_tail|结尾独有证据/);
  middle.send([tool("read3", "read_web_fetch", { page_ref: page2.coverage.next_page_ref }),
    tool("malformed", "web_fetch", { url: hits.items[1].url, known_at_ms })]);
  let turn = 4;
  let end = await llm.next(turn);
  const [third, malformed] = results.parse(end.body.messages.at(-1)?.content);
  const page3 = web_fetch_page.parse(third!.content);
  assert.equal(malformed!.content.error, "source_unavailable");
  const pages = [page1, page2, page3];
  for (const index of [4, 5]) {
    assert.doesNotMatch(JSON.stringify(end.body), /retained_tail|结尾独有证据/);
    const page_ref = z.uuid().parse(pages.at(-1)?.coverage.next_page_ref);
    end.send([tool(`read${index}`, "read_web_fetch", { page_ref })]);
    end = await llm.next(++turn);
    pages.push(web_fetch_page.parse(results.parse(end.body.messages.at(-1)?.content)[0]!.content));
  }
  for (const [index, page] of pages.entries()) {
    assert.deepEqual(page.item, page1.item);
    assert.equal(page.known_at_ms, known_at_ms);
    assert.equal(page.retrieved_at_ms, page1.retrieved_at_ms);
    assert.equal(page.coverage.snapshot_ref, start_ref);
    assert.equal(page.coverage.start, pages[index - 1]?.coverage.end ?? 0);
    assert.equal(page.coverage.end, page.coverage.start + page.text.length);
    assert.equal(page.coverage.total, body.length);
    assert.ok(page.untrusted && page.observed_after_cutoff);
  }
  assert.equal(pages.map(page => page.text).join(""), body);
  const last = pages.at(-1)!;
  assert.deepEqual([last.coverage.end, last.coverage.end_of_body, last.coverage.next_page_ref, last.truncated],
    [body.length, true, null, false]);
  assert.ok(JSON.stringify(end.body.messages[0]).includes(goal));
  assert.doesNotMatch(JSON.stringify(end.body), /retained_tail/);
  const stored = db.prepare("SELECT result_json FROM tool_calls WHERE id=? AND status='succeeded'").get(start_ref)?.result_json;
  assert.ok(typeof stored === "string");
  const saved = JSON.parse(stored);
  assert.equal(saved.text + saved.retained_tail, body);
  assert.ok(Buffer.byteLength(stored) > 32 * 1024);
  assert.equal(core.stdout.split("\n").filter(line => line.includes('"kind":"research_fixture_read"')).length, 5);
  assert.doesNotMatch(core.stdout, /research_fixture_aborted/);
  t.diagnostic(`Controlled ECB source ranges ${pages.map(page => `[${page.coverage.start},${page.coverage.end})`).join(" ")} of ${body.length}, EOF=true; stored ${Buffer.byteLength(stored)} bytes`);
  const answer = "已读到示例公告正文结尾。模型另称来源为 https://example.com/model-claim。";
  end.send([{ type: "text", text: answer }], "end_turn");
  await wait_for_for_tests(() => !!db.prepare(`SELECT 1 FROM outbox_messages WHERE status='sent'
    AND content_json->>'$.text'=?`).get(answer));
  const history_path = `/v1/sessions/${first_session}/messages?limit=10`;
  async function get_history(): Promise<SessionMessagesPage> {
    const response = await app.api(history_path);
    assert.equal(response.status, 200);
    return await response.json() as SessionMessagesPage;
  }
  const full = await get_history();
  const original = full.messages[0]!;
  assert.equal(original.text, goal);
  assert.equal(original.result.state, "reply");
  if (original.result.state === "reply") assert.equal(original.result.text, answer);
  assert.ok(original.evidence?.reply_ref);
  const web_sources = original.evidence.web_sources!;
  assert.deepEqual(web_sources.map(call => call.tool_name), [
    "web_search", "web_fetch", "read_web_fetch", "read_web_fetch", "web_fetch", "read_web_fetch", "read_web_fetch",
  ]);
  const search = web_sources[0]!.receipt;
  assert.ok("items" in search);
  assert.deepEqual(search.items, hits.items);
  assert.equal(search.retrieved_at_ms, hits.retrieved_at_ms);
  const fetched = web_sources.flatMap(({ receipt }) => "characters_read" in receipt ? [receipt] : []);
  assert.equal(fetched.length, 5);
  for (const [index, receipt] of fetched.entries()) {
    const page = pages[index]!;
    const { start, end, total, unit } = page.coverage;
    assert.deepEqual(receipt.coverage, { start, end, total, unit, ranges: [[0, body.length]], complete: true });
    assert.deepEqual(receipt.item, page.item);
    assert.equal(receipt.retrieved_at_ms, page.retrieved_at_ms);
    assert.equal(receipt.known_at_ms, known_at_ms);
    assert.ok(receipt.observed_after_cutoff);
  }
  assert.doesNotMatch(JSON.stringify(original.evidence), /retained_tail|结尾独有证据|model-claim|next_page_ref/);
  assert.equal((await app.api(history_path, { authorized: false })).status, 401);

  // Reproduce the persisted access-denial marker on an isolated copy of this history in the fixture DB.
  // The final page still exists, so EOF alone must not fill a revoked range.
  using fixture_db = new DatabaseSync(app.db, { timeout: 1000 });
  const run = db.prepare("SELECT run_id, processing_json->>'$.tool_call_ref' finish FROM inbox_events WHERE id=?").get(original.event_ref)!;
  const source_batch = db.prepare("SELECT model_call_id FROM tool_calls WHERE id=?");
  const mark_revoked = fixture_db.prepare("UPDATE agent_runs SET error_json=? WHERE id=?");
  function revoke(call_ref: string) {
    const model_call_ref = source_batch.get(call_ref)!.model_call_id;
    mark_revoked.run(JSON.stringify({ kind: "access_denied", model_call_ref }), String(run.run_id));
  }
  revoke(web_sources[2]!.tool_call_ref);
  const partial = await get_history();
  const partial_calls = partial.messages[0]!.evidence!.web_sources!;
  assert.ok(!partial_calls.some(call => call.tool_call_ref === web_sources[2]!.tool_call_ref));
  const partial_body = partial_calls[1]!.receipt;
  assert.ok("coverage" in partial_body);
  assert.deepEqual(partial_body.coverage?.ranges, [[0, page2.coverage.start], [page2.coverage.end, body.length]]);
  assert.equal(partial_body.coverage?.complete, false);
  revoke(String(run.finish));
  const revoked = await get_history();
  assert.equal(revoked.messages[0]!.text, goal);
  assert.equal(revoked.messages[0]!.evidence?.web_sources, undefined);
  assert.doesNotMatch(JSON.stringify(revoked), /model-claim|ecb\.is261217/);
  mark_revoked.run(null, String(run.run_id));
  if (process.env.HRAFN_TEST_WEB_SOURCES_HISTORY) {
    await writeFile(process.env.HRAFN_TEST_WEB_SOURCES_HISTORY, JSON.stringify({ full, partial, revoked }), { mode: 0o600 });
  }
  assert.equal(core.stdout.split("\n").filter(line => line.includes('"kind":"research_fixture_read"')).length, 5);

  const other_session = await create_session();
  for (const session_ref of [other_session, first_session]) {
    await post(session_ref, "尝试使用先前的正文引用。");
    const request = await llm.next(++turn);
    request.send([tool("old", "read_web_fetch", { page_ref: start_ref })]);
    const rejected = await llm.next(++turn);
    assert.deepEqual(results.parse(rejected.body.messages.at(-1)?.content)[0]!.content, { kind: "rejected", reason: "invalid_reference" });
    assert.doesNotMatch(JSON.stringify(rejected.body), /retained_tail|第二页|结尾独有证据/);
    rejected.send([{ type: "text", text: "此前的正文引用在当前输入不可用。" }], "end_turn");
  }
});
