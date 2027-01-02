import assert from "node:assert/strict";
import { test } from "node:test";
import { read_public_research, resolve_feed_address } from "../../src/adapters/public-research.js";
import { web_search_args } from "../../src/contracts/research.js";

const path = "/title/consumer-price-index-6838/october-2026-742285";
const catalog = `https://fraser.stlouisfed.org${path}`;
const url = `${catalog}/fulltext`;
const record = `<meta name="citation_title" content="October 2026, USDL-26-1685"/>
<meta name="citation_series_title" content="Consumer Price Index">
<meta name="citation_date" content="2026-11-10"/></html>`;
const article = `<h1>Full text of <a href="${path}">October 2026, USDL-26-1685</a></h1>
<pre>Transmission of material in this release is embargoed until
8:30 a.m. (ET) Tuesday, November 10, 2026
USDL-26-1685
CONSUMER PRICE INDEX – OCTOBER 2026\f${"Table\f".repeat(36)}Note &amp; revision\f</pre></html>`;
const signal = new AbortController().signal;
const known_at_ms = Date.UTC(2026, 10, 10, 13, 30);
const request = { tool_name: "web_fetch", args: { url, known_at_ms } } as const;

test("FRASER keeps catalog date, scheduled embargo and observation distinct", async () => {
  assert.ok(!web_search_args.safeParse({ source: "fraser" }).success);
  const search = await read_public_research({ tool_name: "web_search", args: { source: "fraser", bls_series: "cpi",
    query: "2026-11-06" } }, signal, async () => record);
  assert.ok("items" in search && !search.items.length);
  for (const [date, body] of [["2026-11-10", article], ["2026-11-09", article],
    ["2026-11-10", article.replace("Tuesday", "Monday")]] as const) {
    const result = await read_public_research(request, signal, async link => link === catalog ? record.replace("2026-11-10", date) : body);
    assert.ok("text" in result && result.source === "fraser");
    assert.ok(result.text.endsWith("Note & revision"));
    const conflict = date !== "2026-11-10";
    const valid = !conflict && body === article;
    assert.equal(result.item.published_at_ms, valid ? known_at_ms : null);
    assert.equal(result.item.publication, valid ? "by_cutoff" : "unknown");
    const freshness = result.item.freshness!;
    assert.equal(freshness.availability, "unverified");
    assert.equal(freshness.publication_conflict, conflict);
    assert.deepEqual(freshness.publication_claims, [{ field: "fraser_citation_date", on: date, at_ms: null },
      { field: "fraser_text_embargo", on: "2026-11-10", at_ms: body === article ? known_at_ms : null }]);
  }
});

test("FRASER rejects unlisted URLs, mismatched editions, incomplete text and transport failures", async () => {
  await assert.rejects(resolve_feed_address("fraser.stlouisfed.org", "127.0.0.1", signal));
  for (const other of [catalog, `${url}?q=1`, `${url}#x`, url.replace("742285", "742275"), url.replace("https:", "http:")]) {
    let calls = 0;
    const result = await read_public_research({ ...request, args: { url: other } }, signal, async () => { calls++; return record; });
    assert.ok("error" in result && result.error === "unsupported_url");
    assert.equal(calls, 0);
  }
  for (const body of [null, article.replace(path, "/other"), article.replaceAll("1685", "1632"),
    article.replace("Table\f", ""), article.replace("Table", ""), article.replace("</pre>", ""), article.replace("\f</pre>", "</pre>")]) {
    const result = await read_public_research(request, signal, async link => {
      if (link === catalog) return record;
      if (body === null) throw new Error("offline");
      return body;
    });
    assert.ok("failure" in result && result.error === "source_unavailable");
    assert.deepEqual(result.failure, { source: "fraser", url, known_at_ms, reason: body === null ? "transport" : "invalid_document" });
  }
  const calls: string[] = [];
  const result = await read_public_research(request, signal, async link => { calls.push(link); return record.replace("1685", "1632"); });
  assert.deepEqual(calls, [catalog]);
  assert.ok("failure" in result && result.failure?.url === catalog);
});
