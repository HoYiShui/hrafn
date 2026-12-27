import { public_market_feeds, read_public_market } from "./public-market.js";
import type { PublicMarketRequest } from "../contracts/public-market.js";
import { get } from "node:https";
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { z } from "zod";
import { type web_fetch_args, type web_search_args, web_result } from "../contracts/research.js";

const feeds = {
  fed: "https://www.federalreserve.gov/feeds/press_monetary.xml",
  kraken: "https://status.kraken.com/api/v2/incidents.json",
};
const release = /^https:\/\/www\.federalreserve\.gov\/newsevents\/pressreleases\/monetary\d{8}[a-z]\.htm$/;
const incident = /^https:\/\/status\.kraken\.com\/incidents\/[a-z0-9]{12}$/;

// Use only IPv4 and pass the checked address straight to the socket. Never follow redirects.
export function is_public_address(address: string) {
  if (!isIPv4(address)) return false;
  const [a, b, c] = address.split(".").map(Number) as [number, number, number];
  return a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 100 && b >= 64 && b <= 127)
    && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
    && !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113);
}

async function read_public_document(url: string, signal: AbortSignal) {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await request_public_document(url, signal);
    } catch (error) {
      if (attempt >= 3 || !(error instanceof Error) || !("code" in error) || error.code !== "ECONNRESET") throw error;
    }
  }
}

// A local DNS proxy can synthesize 198.18.0.0/15. Never connect to it. Only the
// fixed feed names may be re-resolved, with authenticated DNS over HTTPS and no query text.
export async function resolve_feed_address(host: string, address: string, signal: AbortSignal) {
  if (![...Object.values(feeds), ...Object.values(public_market_feeds)].some(url => new URL(url).hostname === host)) throw new Error("Unknown feed");
  if (is_public_address(address)) return address;
  if (!isIPv4(address) || !/^198\.(18|19)\./.test(address)) throw new Error("Unavailable source");
  const url = `https://cloudflare-dns.com/dns-query?name=${host}&type=A`;
  const json = await request_document(url, signal, ["application/dns-json"], 16384, "1.1.1.1");
  const response = z.object({ Status: z.literal(0), Answer: z.array(z.object({ type: z.number(), data: z.string() })) }).parse(JSON.parse(json));
  const answer = response.Answer.find(row => row.type === 1 && is_public_address(row.data));
  if (!answer) throw new Error("No public address");
  return answer.data;
}

function request_public_document(url: string, signal: AbortSignal) {
  const allowed = url === feeds.fed ? ["application/rss+xml", "application/xml", "text/xml"]
    : url === feeds.kraken || url === public_market_feeds.blocks || url.startsWith("https://api.bybit.com/v5/market/") ? ["application/json"] : ["text/html"];
  return request_document(url, signal, allowed, 2_000_000);
}

async function request_document(url: string, signal: AbortSignal, allowed: string[], limit: number, resolver?: string) {
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    get(url, { signal, agent: false, family: 4, rejectUnauthorized: true,
      headers: { Accept: resolver ? "application/dns-json" : "*/*", "User-Agent": "node" },
      lookup(host, _, callback) {
        if (resolver) return callback(null, resolver, 4);
        lookup(host, { family: 4 }).then(({ address }) => resolve_feed_address(host, address, signal))
          .then(address => callback(null, address, 4), () => callback(new Error("Unavailable source"), "", 4));
      },
    }, resolve).on("error", reject);
  });
  const type = response.headers["content-type"]?.split(";")[0]?.toLowerCase();
  if (response.statusCode !== 200 || !allowed.includes(type ?? "")) {
    response.destroy();
    throw new Error("Unexpected response");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > limit) throw new Error("Oversize source");
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

function get_plain_text(html: string) {
  return html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ")
    .replace(/&(?:nbsp|#160);/g, " ").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
}

function get_time(value?: string) {
  const ms = Date.parse(value ?? "");
  return Number.isFinite(ms) && /(?:GMT|Z|[+-]\d\d:?\d\d)$/i.test(value ?? "") ? ms : null;
}

function list_releases(xml: string) {
  if (!xml.includes("</rss>")) throw new Error("Incomplete feed");
  return Array.from(xml.matchAll(/<item>([\s\S]*?)<\/item>/g), ([body]) => {
    const field = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1]?.trim()
      .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1") ?? "";
    const url = field("link");
    const title = get_plain_text(field("title"));
    if (!release.test(url) || !title) throw new Error("Unexpected release");
    return { title, url, published_at_ms: get_time(field("pubDate")), updated_at_ms: null, text: "" };
  });
}

function list_incidents(json: string) {
  const update = z.object({ created_at: z.string(), body: z.string() });
  const feed = z.object({ incidents: z.array(z.object({ id: z.string().regex(/^[a-z0-9]{12}$/), name: z.string(),
    created_at: z.string(), updated_at: z.string(), incident_updates: z.array(update) })) });
  return feed.parse(JSON.parse(json)).incidents.map(row => ({ title: get_plain_text(row.name),
    url: `https://status.kraken.com/incidents/${row.id}`, published_at_ms: get_time(row.created_at), updated_at_ms: get_time(row.updated_at),
    text: row.incident_updates.map(entry => `${get_time(entry.created_at) ?? "unknown"} ms: ${get_plain_text(entry.body)}`).join("\n"),
  }));
}

type WebRequest = { tool_name: "web_search", args: z.infer<typeof web_search_args> }
  | { tool_name: "web_fetch", args: z.infer<typeof web_fetch_args> };
export async function read_public_research(request: WebRequest | PublicMarketRequest, signal: AbortSignal, read = read_public_document): Promise<z.infer<typeof web_result>> {
  if (request.tool_name !== "web_search" && request.tool_name !== "web_fetch") return read_public_market(request, signal, read);
  const { tool_name: research_tool, args } = request;
  const attempted_at_ms = Date.now();
  const source = "source" in args ? args.source : release.test(args.url) ? "fed" : incident.test(args.url) ? "kraken" : null;
  if (!source) return { research_tool, attempted_at_ms, error: "unsupported_url" };
  const feed_url = feeds[source];
  const known_at_ms = args.known_at_ms ?? null;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  function observation(truncated: boolean) {
    const retrieved_at_ms = Date.now();
    return { research_tool, source, feed_url, known_at_ms, retrieved_at_ms, untrusted: true, truncated,
      observed_after_cutoff: known_at_ms !== null && retrieved_at_ms > known_at_ms };
  }
  try {
    deadline.throwIfAborted();
    const body = await read(feed_url, deadline);
    const rows = source === "fed" ? list_releases(body) : list_incidents(body);
    if (!rows.length && source === "fed") throw new Error("Missing feed items");
    function get_timing(ms: number | null) {
      return known_at_ms === null ? "no_cutoff" : ms === null ? "unknown" : ms > known_at_ms ? "after_cutoff" : "by_cutoff";
    }
    function describe_item({ text: _, ...item }: typeof rows[number]) {
      return { ...item, publication: get_timing(item.published_at_ms), latest_update: get_timing(item.updated_at_ms) };
    }
    if ("source" in args) {
      const terms = args.query?.trim().toLowerCase().split(/\s+/) ?? [];
      const hits = rows.filter(row => terms.every(term => `${row.title} ${row.text}`.toLowerCase().includes(term)));
      return web_result.parse({ ...observation(hits.length > 10), items: hits.slice(0, 10).map(describe_item) });
    }
    const row = rows.find(item => item.url === args.url);
    if (!row) return { research_tool, attempted_at_ms, error: "item_unavailable" };
    // Only a verified feed entry can select a second request. Kraken embeds the updates in its public feed.
    let text = row.text;
    if (source === "fed") {
      const html = await read(row.url, deadline);
      const article = html.match(/<div id="article">([\s\S]*?)<div id="lastUpdate"/i)?.[1];
      if (!article) throw new Error("Missing release");
      text = get_plain_text(article);
    }
    return web_result.parse({ ...observation(text.length > 8000), item: describe_item(row), text: text.slice(0, 8000) });
  } catch {
    signal.throwIfAborted();
    return { research_tool, attempted_at_ms, error: "source_unavailable" };
  }
}
