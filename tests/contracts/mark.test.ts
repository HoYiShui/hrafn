import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests } from "../scenarios/core-fixture.js";
import { get_mark_facts_at } from "../../src/context/mark.js";

const hour = 3600000, step = 300000;
const cutoff = Date.parse("2026-02-06T01:00:00Z");
function bar(open_at_ms: number, interval = "5m", price = "63000.0000") {
  return { symbol: "BTC_USDC_PERP", open_at_ms, interval, open: price, high: price, low: price, close: price,
    observed_at_ms: open_at_ms + (interval === "5m" ? step : hour) };
}
function replay(bars: object[], as_of_ms = cutoff) {
  return get_mark_facts_at(JSON.stringify({ exchange: "backpack", price_type: "Mark", source: "synthetic", bars }), as_of_ms);
}

test("Use only completed, visible Backpack Mark periods at both scenario cutoffs", () => {
  const end = Date.parse("2026-01-29T01:00:00Z");
  const btc = { ...bar(end - hour, "1h"), open: "89166.3", high: "89202.6", low: "88775.8", close: "89003.7" };
  const sol = { ...bar(end - hour, "1h"), symbol: "SOL_USDC_PERP", open: "125.19", high: "125.3", low: "124.44", close: "124.96" };
  const facts = replay([btc, sol, bar(end, "1h", "1")], end + 25 * 60000);
  assert.equal(facts.BTC.hour.kind, "known");
  assert.equal(facts.BTC.hour.value.close, "89003.7");
  assert.equal(facts.BTC.hour.value.visible_at_ms, end);
  assert.equal(facts.SOL.hour.kind, "known");
  assert.equal(facts.SOL.hour.value.close, "124.96");
  assert.equal(facts.ETH.hour.kind, "unknown");
  assert.equal(replay([{ ...btc, observed_at_ms: end + 1 }], end).BTC.hour.kind, "unknown");
  assert.throws(() => replay([{ ...btc, symbol: "BTC_USDC" }]));
  assert.throws(() => replay([{ ...btc, close: 123 }]));
  assert.throws(() => get_mark_facts_at('{"exchange":"backpack","price_type":"Last","source":"synthetic","bars":[]}', end));
});

test("a low and its recovery need 12 continuous bars and a separate complete previous UTC day", () => {
  const bars = Array.from({ length: 12 }, (_, i) => bar(cutoff - hour + step * i));
  bars[0] = { ...bars[0]!, open: "62783.6", low: "62783.6" };
  bars[4] = { ...bars[4]!, low: "59917.3", close: "60870.5" };
  bars[11] = { ...bars[11]!, high: "63655.4", close: "63358.3" };
  const day = Array.from({ length: 24 }, (_, i) => bar(cutoff - (25 - i) * hour, "1h", "62321.4"));
  const result = replay([...day, ...bars, bars[0]!, bar(cutoff, "5m", "1")].reverse());
  assert.equal(result.BTC.hour.kind, "known");
  assert.equal(result.BTC.hour.value.low, "59917.3");
  assert.equal(result.BTC.hour.value.open, "62783.6");
  assert.equal(result.BTC.hour.value.high, "63655.4");
  assert.equal(result.BTC.hour.value.close, "63358.3");
  assert.equal(result.BTC.hour.value.rebound_percent, "5.74");
  assert.equal(result.BTC.hour.value.close_at_ms, cutoff);
  assert.equal(result.BTC.previous_utc_day_low.kind, "known");
  assert.equal(result.BTC.previous_utc_day_low.value.low, "62321.4");
  assert.equal(result.BTC.reclaimed_previous_low.kind, "known");
  assert.equal(result.BTC.reclaimed_previous_low.value, true);
  assert.equal(replay(bars.slice(1)).BTC.hour.kind, "unknown");
  assert.equal(replay([...bars, bar(cutoff - step, "5m", "9")]).BTC.hour.kind, "unknown");
  assert.equal(replay([...day.slice(1), ...bars]).BTC.previous_utc_day_low.kind, "unknown");
  assert.equal(replay(bars, cutoff - 1).BTC.hour.kind, "unknown");
});

test("a Session can replay the same evidence earlier, without crossing scope or publishing a live Mark", async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  async function create(name: string) {
    const result = await f.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    return z.object({ session_ref: z.uuid() }).parse(await result.json()).session_ref;
  }
  const a = await create("A"), b = await create("B");
  const text = readFileSync(new URL("./mark-replay.json", import.meta.url), "utf8");
  const path = `/v1/sessions/${a}/mark-replay`;
  const at = "?as_of_ms=1769649900000";
  const post = (body: string) => f.api(path + at, { method: "POST", body });
  using audit = new DatabaseSync(f.db, { readOnly: true });
  const count = () => audit.prepare("SELECT count(*) n FROM context_records").get()?.n;
  const before = count();
  const early = "?as_of_ms=1769644800000";
  const limited = await f.api(path + early, { method: "POST", body: text });
  assert.equal(limited.status, 200);
  const limited_ref = z.object({ evidence: z.object({ record_ref: z.uuid() }) }).parse(await limited.json()).evidence.record_ref;
  assert.equal((await f.api(`${path}/${limited_ref}${at}`)).status, 404);
  assert.equal((await post(text.replace("synthetic", "sanitized"))).status, 400);
  assert.equal((await f.api(path + at + "&as_of_ms=1", { method: "POST", body: text })).status, 400);
  const saved = await post(text);
  assert.equal(count(), before);
  assert.equal(saved.status, 200);
  const data = z.object({ evidence: z.object({ record_ref: z.uuid() }), facts: z.unknown() }).parse(await saved.json());
  const cli = await f.cli(["mark-at", "1769649900000"], text);
  assert.equal(cli.status, 0);
  assert.deepEqual(data.facts, JSON.parse(cli.stdout));
  const url = `${path}/${data.evidence.record_ref}`;
  assert.equal((await f.api(url.replace(a, b) + at)).status, 404);
  assert.equal((await f.api(url + at, { authorized: false })).status, 401);
  const earlier = await f.api(url + "?as_of_ms=1769644800000");
  assert.equal(earlier.status, 200);
  const earlier_text = await earlier.text();
  assert.ok(earlier_text.includes("89168.5") && !earlier_text.includes("89003.7"));
  const live = await f.api(`/v1/sessions/${a}/facts`);
  assert.ok(!(await live.text()).includes("89003.7"));
  assert.equal((await post(text.replace('"Mark"', '"Last"'))).status, 400);
  assert.equal((await post(text.replace('"89243.9"', '"89243.9", "open":"89243.9"'))).status, 400);
});
