import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { setTimeout } from "node:timers/promises";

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
const binance = process.env.HRAFN_TEST_RESEARCH_SOURCE === "binance_spot";
const binance_api = "https://data-api.binance.vision/api/v3";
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

// Stand-in for HTTPS in the Core child only. The source adapter still consumes and parses the stream.
https.get = (url, options, callback) => {
  const request = new EventEmitter();
  queueMicrotask(async () => {
    const target = String(url);
    const is_feed = target === feed;
    const body = binance ? JSON.stringify(binance_responses.get(target)) ?? null
      : coinbase ? JSON.stringify(coinbase_responses.get(target)) ?? null
      : is_feed ? `<rss><channel>${[release, malformed].map(link => `<item><title>${title}</title><link>${link}</link><pubDate>${pub_date}</pubDate></item>`).join("")}</channel></rss>`
      : target === release ? article
      : target === malformed ? "<html><body>Missing article</body></html>" : null;
    try {
      options.signal.throwIfAborted();
      if (body === null) throw new Error("Unexpected fixture request");
      if (delay_ms && (target === release || (binance && target === `${binance_depth}?symbol=BTCUSDT&limit=5`))) {
        await setTimeout(delay_ms, undefined, { signal: options.signal });
      }
    } catch (error) {
      if (options.signal.aborted) console.log(JSON.stringify({ kind: "research_fixture_aborted", url: target }));
      request.emit("error", error);
      return;
    }
    console.log(JSON.stringify({ kind: "research_fixture_read", url: target }));
    const response = Readable.from([Buffer.from(body)]);
    response.statusCode = (coinbase && target === coinbase_failed_url) || (binance && target === binance_failed_url) ? 503 : 200;
    response.headers = { "content-type": coinbase || binance ? "application/json" : is_feed ? "application/rss+xml" : "text/html" };
    callback(response);
  });
  return request;
};
syncBuiltinESMExports();
