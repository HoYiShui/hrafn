import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";

const path = "/title/consumer-price-index-6838/october-2026-742285";
const catalog = `https://fraser.stlouisfed.org${path}`;
const record = `<meta name="citation_title" content="October 2026, USDL-26-1685"/>
<meta name="citation_series_title" content="Consumer Price Index">
<meta name="citation_date" content="2026-11-10"/></html>`;
const article = `<h1>Full text of <a href="${path}">October 2026, USDL-26-1685</a></h1>
<pre>Transmission of material in this release is embargoed until
8:30 a.m. (ET) Tuesday, November 10, 2026
USDL-26-1685
CONSUMER PRICE INDEX – OCTOBER 2026\f${("Table " + "x".repeat(2800) + "\f").repeat(36)}Note\f</pre></html>`;

// Intercept every HTTPS read in this isolated Core, including unexpected URLs.
https.get = (url, options, callback) => {
  const request = new EventEmitter();
  queueMicrotask(() => {
    const body = String(url) === catalog ? record : String(url) === `${catalog}/fulltext` ? article : undefined;
    if (!body) return request.emit("error", new Error("Unexpected offline research URL"));
    const response = Readable.from([Buffer.from(body)]);
    response.complete = true;
    response.statusCode = 200;
    response.headers = { "content-type": "text/html" };
    callback(response);
  });
  return request;
};
syncBuiltinESMExports();
