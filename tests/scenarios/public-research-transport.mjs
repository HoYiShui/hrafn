import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { setImmediate, setTimeout } from "node:timers/promises";

const ecb = process.env.HRAFN_TEST_RESEARCH_SOURCE === "ecb";
const base = ecb ? "https://www.ecb.europa.eu" : "https://www.federalreserve.gov";
const release = ecb ? `${base}/press/press_conference/monetary-policy-statement/2026/html/ecb.is261217~123456789a.en.html`
  : `${base}/newsevents/pressreleases/monetary20250101a.htm`;
const malformed = ecb ? release.replace("123456789a", "123456789b") : release.replace("01a.htm", "01b.htm");
const feed = ecb ? `${base}/rss/press.html` : `${base}/feeds/press_monetary.xml`;
const title = ecb ? "Monetary policy statement" : "FOMC test release";
const pub_date = ecb ? "Thu, 17 Dec 2026 13:45:00 GMT" : "Wed, 01 Jan 2025 19:00:00 GMT";
const text = process.env.HRAFN_TEST_RESEARCH_BODY;
const article = ecb ? `<meta property="article:published_time" content="2026-12-17"><main><h1></h1><div class="section"><p>${text}</p></div></main>`
  : `<div id="article"><p>${text}</p><div id="lastUpdate">Last Update: January 01, 2025</div>`;
const delay_ms = Number(process.env.HRAFN_TEST_RESEARCH_DELAY_MS ?? 0);
const coinbase = process.env.HRAFN_TEST_RESEARCH_SOURCE === "coinbase";
const coinbase_api = "https://status.coinbase.com/api/v2/incidents";
const coinbase_record = { id: "example12345", name: "Funding delays", started_at: "2025-01-01T18:30:00Z",
  created_at: "2025-01-01T19:00:00Z", updated_at: "2025-01-01T19:15:00Z",
  incident_updates: [{ created_at: "2025-01-01T19:15:00Z", updated_at: "2025-01-01T19:15:00Z", body: "Funding update in list" }] };
const coinbase_failed_id = "example12346";
const coinbase_failed_url = `${coinbase_api}/${coinbase_failed_id}.json`;
const parallel = process.env.HRAFN_TEST_RESEARCH_SOURCE === "parallel";
const mixed_live = process.env.HRAFN_TEST_RESEARCH_SOURCE === "mixed_live";
const bea_failure_url = process.env.HRAFN_TEST_BEA_FAILURE_URL;
const live = process.env.HRAFN_TEST_RESEARCH_SOURCE === "parallel_live" || mixed_live || !!bea_failure_url;
const binance = parallel || process.env.HRAFN_TEST_RESEARCH_SOURCE === "binance_spot";
const binance_api = "https://data-api.binance.vision/api/v3";
const candle_start = Date.UTC(2026, 1, 6);
const candle_url = `${binance_api}/klines?symbol=BTCUSDT&interval=5m&startTime=${candle_start}&endTime=${candle_start + 299999}&limit=1`;
const candle = [[candle_start, "61000", "62000", "60000", "61500", "5", candle_start + 299999, 0, 0, 0, 0, 0]];
const candle_failed = process.env.HRAFN_TEST_RESEARCH_CANDLE_FAILURE === "1";
const binance_depth = `${binance_api}/depth`;
const binance_failed_url = `${binance_depth}?symbol=ETHBTC&limit=5`;
const binance_responses = new Map([
  [`${binance_api}/ticker/price`, [{ symbol: "BTCUSDT" }, { symbol: "ETHBTC" }]],
  [`${binance_depth}?symbol=BTCUSDT&limit=5`, { lastUpdateId: 41,
    bids: [["61000.01000000", "1.00000000"]], asks: [["61000.02000000", "2.00000000"]] }],
  [binance_failed_url, { message: "Controlled unavailable spot depth" }],
]);
const coinbase_responses = new Map([
  [`${coinbase_api}.json`, { incidents: [coinbase_record, { ...coinbase_record, id: coinbase_failed_id }] }],
  [`${coinbase_api}/${coinbase_record.id}.json`, { incident: { ...coinbase_record,
    incident_updates: [{ ...coinbase_record.incident_updates[0], body: text }] } }],
  [coinbase_failed_url, { error: "Controlled unavailable incident" }],
]);

const attempts = new Map();
const deadlines = new Map();

function trace(kind, url, fields = {}) {
  console.log(JSON.stringify({ kind, url, at_ms: Date.now(), ...fields }));
}

function reset_for_tests() {
  return Object.assign(new Error("Controlled connection reset"), { code: "ECONNRESET" });
}

const real_get = https.get;
// Live requests use the original HTTPS transport. Mixed mode stalls only the Coinbase detail.
https.get = (url, options, callback) => {
  const target = String(url);
  const request = new EventEmitter();
  if (mixed_live && target.startsWith(`${coinbase_api}/`)) {
    trace("research_fixture_start", target);
    void setTimeout(60_000, undefined, { signal: options.signal, ref: false }).catch(error => {
      trace("research_fixture_aborted", target, { phase: "headers" });
      request.emit("error", error);
    });
    return request;
  }
  if (target === bea_failure_url || (process.env.HRAFN_TEST_RESEARCH_SOURCE === "bitcoin_offline" && target.startsWith("https://blockstream.info/api/"))) {
    trace("research_fixture_unavailable", target, { status: 503 });
    queueMicrotask(() => {
      const response = Readable.from([]);
      response.statusCode = 503;
      response.headers = { "content-type": "text/html" };
      callback(response);
    });
    return request;
  }
  if (live) {
    trace("research_fixture_start", target);
    if (mixed_live && target === `${coinbase_api}.json` && process.env.HRAFN_TEST_RESEARCH_FEED_RESET === "1") {
      // web_fetch uses a keep-alive agent, while discovery runs without one.
      if (options.agent && !attempts.has(target)) {
        attempts.set(target, 1);
        void setTimeout(320, undefined, { signal: options.signal }).then(() => {
          trace("research_fixture_reset", target, { phase: "headers" });
          request.emit("error", reset_for_tests());
        }, error => request.emit("error", error));
        return request;
      }
    }
    return real_get(url, options, response => {
      response.once("end", () => trace("research_fixture_read", target));
      callback(response);
    });
  }
  if (parallel) trace("research_fixture_start", target);
  const attempt = (attempts.get(target) ?? 0) + 1;
  if (coinbase) {
    attempts.set(target, attempt);
    if (!deadlines.has(options.signal)) deadlines.set(options.signal, deadlines.size + 1);
    trace("research_fixture_request", target, { method: options.method ?? "GET", deadline: deadlines.get(options.signal) });
  }
  queueMicrotask(async () => {
    const is_feed = target === feed;
    const body = parallel && target === candle_url ? JSON.stringify(candle)
      : binance && (!parallel || !is_feed) ? JSON.stringify(binance_responses.get(target)) ?? null
      : coinbase ? JSON.stringify(coinbase_responses.get(target)) ?? null
      : is_feed ? `<rss><channel>${[release, malformed].map(link => `<item><title>${title}</title><link>${link}</link><pubDate>${pub_date}</pubDate></item>`).join("")}</channel></rss>`
      : target === release ? article
      : target === malformed ? "<html><body>Missing article</body></html>" : null;
    try {
      options.signal.throwIfAborted();
      if (body === null) throw new Error("Unexpected fixture request");
      if (coinbase && target === `${coinbase_api}.json` && attempt === 1) {
        trace("research_fixture_reset", target, { phase: "headers" });
        throw reset_for_tests();
      }
      if (delay_ms && (target === release || target === candle_url || (binance && target === `${binance_depth}?symbol=BTCUSDT&limit=5`))) {
        await setTimeout(delay_ms, undefined, { signal: options.signal });
      }
    } catch (error) {
      if (options.signal.aborted) trace("research_fixture_aborted", target);
      request.emit("error", error);
      return;
    }
    const reset_body = coinbase && target === `${coinbase_api}/${coinbase_record.id}.json` && attempt === 1;
    const response = reset_body ? Readable.from((async function* () {
      yield Buffer.from('{"incident":{"name":"Incomplete attempt",');
      await setImmediate();
      trace("research_fixture_reset", target, { phase: "body" });
      throw reset_for_tests();
    })()) : Readable.from([Buffer.from(body)]);
    response.complete = !reset_body;
    if (!reset_body) trace("research_fixture_read", target);
    response.statusCode = (coinbase && target === coinbase_failed_url) || (binance && target === binance_failed_url)
      || (parallel && candle_failed && target === candle_url) ? 503 : 200;
    response.headers = { "content-type": is_feed ? "application/rss+xml" : coinbase || binance ? "application/json" : "text/html" };
    callback(response);
  });
  return request;
};
syncBuiltinESMExports();
