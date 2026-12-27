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

// Stand-in for HTTPS in the Core child only. The source adapter still consumes and parses the stream.
https.get = (url, options, callback) => {
  const request = new EventEmitter();
  queueMicrotask(async () => {
    const target = String(url);
    const is_feed = target === feed;
    const body = is_feed ? `<rss><channel>${[release, malformed].map(link => `<item><title>${title}</title><link>${link}</link><pubDate>${pub_date}</pubDate></item>`).join("")}</channel></rss>`
      : target === release ? article
      : target === malformed ? "<html><body>Missing article</body></html>" : null;
    try {
      options.signal.throwIfAborted();
      if (body === null) throw new Error("Unexpected fixture request");
      if (target === release && delay_ms) await setTimeout(delay_ms, undefined, { signal: options.signal });
    } catch (error) {
      if (options.signal.aborted) console.log(JSON.stringify({ kind: "research_fixture_aborted", url: target }));
      request.emit("error", error);
      return;
    }
    console.log(JSON.stringify({ kind: "research_fixture_read", url: target }));
    const response = Readable.from([Buffer.from(body)]);
    response.statusCode = 200;
    response.headers = { "content-type": is_feed ? "application/rss+xml" : "text/html" };
    callback(response);
  });
  return request;
};
syncBuiltinESMExports();
