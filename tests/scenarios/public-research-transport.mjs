import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";

const base = "https://www.federalreserve.gov";
const release = `${base}/newsevents/pressreleases/monetary20250101a.htm`;
const malformed = release.replace("01a.htm", "01b.htm");
const feed = `${base}/feeds/press_monetary.xml`;

// Stand-in for HTTPS in the Core child only. The source adapter still consumes and parses the stream.
https.get = (url, options, callback) => {
  const request = new EventEmitter();
  queueMicrotask(() => {
    const target = String(url);
    const is_feed = target === feed;
    const body = is_feed ? `<rss>${[release, malformed].map(link => `<item><title>FOMC test release</title><link>${link}</link><pubDate>Wed, 01 Jan 2025 19:00:00 GMT</pubDate></item>`).join("")}</rss>`
      : target === release ? `<div id="article"><p>${process.env.HRAFN_TEST_RESEARCH_BODY}</p><div id="lastUpdate">Last Update: January 01, 2025</div>`
      : target === malformed ? "<html><body>Missing article</body></html>" : null;
    if (body === null || options.signal.aborted) {
      request.emit("error", new Error("Unexpected fixture request"));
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
