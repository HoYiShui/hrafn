import { public_market_feeds, read_public_market } from "./public-market.js";
import type { PublicMarketRequest } from "../contracts/public-market.js";
import { get } from "node:https";
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { z } from "zod";
import { type publication_claim, type web_fetch_args, type web_search_args, public_research_observation } from "../contracts/research.js";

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

const iso_time = z.iso.datetime({ offset: true });
const iso_date = z.iso.date();
const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function get_time(value?: string | null) {
  const parsed = iso_time.safeParse(value);
  if (!parsed.success || !/T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-])/.test(parsed.data)) return null;
  const ms = Date.parse(parsed.data);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function get_calendar_day(year: string, month: number, day: string) {
  const date = `${year}-${String(month + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
  return iso_date.safeParse(date).success ? date : null;
}

function get_rss_time(value: string) {
  const match = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{1,2}) ([A-Za-z]{3}) (\d{4}) (\d{2}:\d{2}:\d{2}) (GMT|[+-]\d{4})$/.exec(value);
  if (!match) return null;
  const [, weekday, day, month, year, clock, zone] = match as RegExpExecArray & [string, string, string, string, string, string, string];
  const on = get_calendar_day(year, months.findIndex(name => name.startsWith(month)), day);
  if (!on || !new Date(`${on}T00:00:00Z`).toUTCString().startsWith(weekday)) return null;
  const offset = zone === "GMT" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  return get_time(`${on}T${clock}${offset}`);
}

function get_fed_day(value: string) {
  const match = /^(\w+) (\d{1,2}), (\d{4})$/.exec(value);
  return match ? get_calendar_day(match[3]!, months.indexOf(match[1]!), match[2]!) : null;
}

function read_fed_release(html: string) {
  const article = html.match(/<div\b[^>]*\bid=["']article["'][^>]*>([\s\S]*?)(?=<div\b[^>]*\bid=["']lastUpdate["']|<footer\b|<\/html>)/i)?.[1];
  if (!article) throw new Error("Missing release");
  const on = get_fed_day(get_plain_text(article.match(/<p\b[^>]*\bclass=["']article__time["'][^>]*>([^<]*)/i)?.[1] ?? ""));
  const release_time = get_plain_text(article.match(/<p\b[^>]*\bclass=["']releaseTime["'][^>]*>([^<]*)/i)?.[1] ?? "");
  const clock = /^For release at (1[0-2]|[1-9]):([0-5]\d) ([ap])\.m\. (EST|EDT)$/i.exec(release_time);
  const hour = clock ? Number(clock[1]) % 12 + (clock[3]?.toLowerCase() === "p" ? 12 : 0) : null;
  const at_ms = on && clock ? get_time(`${on}T${String(hour).padStart(2, "0")}:${clock[2]}:00-${clock[4]?.toUpperCase() === "EST" ? "05" : "04"}:00`) : null;
  const last_update = get_plain_text(html.match(/<div\b[^>]*\bid=["']lastUpdate["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "");
  const updated_on = get_fed_day(last_update.replace(/^Last Update:\s*/i, ""));
  return { text: get_plain_text(article), updated_on, claim: { field: "fed_release_header", at_ms, on } as const };
}

type PublicationClaim = z.infer<typeof publication_claim>;

function list_releases(xml: string) {
  if (!xml.includes("</rss>")) throw new Error("Incomplete feed");
  const rows = new Map<string, { title: string; url: string; publication_claims: PublicationClaim[] }>();
  for (const [body] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const field = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1]?.trim()
      .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1") ?? "";
    const url = field("link");
    const title = get_plain_text(field("title"));
    if (!release.test(url) || !title) throw new Error("Unexpected release");
    const claim = { field: "fed_rss_pub_date", at_ms: get_rss_time(field("pubDate")), on: null } as const;
    const row = rows.get(url);
    if (!row) rows.set(url, { title, url, publication_claims: [claim] });
    else if (claim.at_ms !== null && !row.publication_claims.some(previous => previous.at_ms === claim.at_ms)) {
      // Two distinct feed timestamps are enough to establish a conflict.
      row.publication_claims = [...row.publication_claims.filter(previous => previous.at_ms !== null), claim].slice(0, 2);
    }
  }
  return [...rows.values()].map(row => ({ ...row, updated_at_ms: null, event_at_ms: null, updates: [] }));
}

function list_incidents(json: string) {
  const date = z.string().nullish();
  const update = z.object({ created_at: date, updated_at: date, body: z.string() });
  const feed = z.object({ incidents: z.array(z.object({ id: z.string().regex(/^[a-z0-9]{12}$/), name: z.string(),
    started_at: date, created_at: date, updated_at: date, incident_updates: z.array(update) })) });
  const { incidents } = feed.parse(JSON.parse(json));
  if (new Set(incidents.map(row => row.id)).size !== incidents.length) throw new Error("Duplicate incident");
  return incidents.map(row => ({ title: get_plain_text(row.name), url: `https://status.kraken.com/incidents/${row.id}`,
    publication_claims: [{ field: "kraken_incident_created_at", at_ms: get_time(row.created_at), on: null } as const],
    updated_at_ms: get_time(row.updated_at), event_at_ms: get_time(row.started_at),
    updates: row.incident_updates.map(entry => ({ published_at_ms: get_time(entry.created_at),
      updated_at_ms: get_time(entry.updated_at), text: get_plain_text(entry.body) })),
  }));
}

type ResearchRow = ReturnType<typeof list_releases>[number] | ReturnType<typeof list_incidents>[number];
type FedRelease = ReturnType<typeof read_fed_release>;

function get_publication(row: ResearchRow, page?: FedRelease) {
  const publication_claims = page ? [...row.publication_claims, page.claim] : row.publication_claims;
  const [feed_time, conflicting_time] = row.publication_claims.flatMap(claim => claim.at_ms === null ? [] : [claim.at_ms]);
  const page_time = page?.claim.at_ms ?? null;
  const page_day = page?.claim.on;
  const page_day_start = page_day ? Date.parse(`${page_day}T00:00:00Z`) : null;
  // Compare a date-only claim only if the feed timestamp is outside any possible local day.
  const publication_conflict = conflicting_time !== undefined || (feed_time !== undefined && (page_time !== null
    ? Math.floor(feed_time / 60_000) !== Math.floor(page_time / 60_000)
    : page_day_start !== null && (feed_time < page_day_start - 14 * 3_600_000 || feed_time >= page_day_start + 36 * 3_600_000)));
  // The Fed header states a release schedule. Only the RSS item reports publication.
  return { publication_claims, publication_conflict, published_at_ms: publication_conflict ? null : feed_time ?? null };
}

function get_cutoff_timing(ms: number | null, cutoff: number | null) {
  return cutoff === null ? "no_cutoff" : ms === null ? "unknown" : ms > cutoff ? "after_cutoff" : "by_cutoff";
}

function describe_item(row: ResearchRow, known_at_ms: number | null, retrieved_at_ms: number, page?: FedRelease) {
  const { title, url, updated_at_ms, event_at_ms } = row;
  const { publication_claims, publication_conflict, published_at_ms } = get_publication(row, page);
  const updated_on = page?.updated_on ?? null;
  const release_day = page?.claim.on;
  const update_conflict = (updated_on !== null && !!release_day && updated_on < release_day)
    || (updated_at_ms !== null && published_at_ms !== null && updated_at_ms < published_at_ms)
    || row.updates.some(update => (update.updated_at_ms !== null && update.published_at_ms !== null && update.updated_at_ms < update.published_at_ms)
      || (updated_at_ms !== null && [update.published_at_ms, update.updated_at_ms].some(ms => ms !== null && ms > updated_at_ms)));
  const publication = get_cutoff_timing(published_at_ms, known_at_ms);
  const availability = known_at_ms === null ? "no_cutoff" : retrieved_at_ms <= known_at_ms ? "observed_by_cutoff"
    : publication === "after_cutoff" ? "publication_after_cutoff" : "unverified";
  return { title, url, published_at_ms, updated_at_ms, publication,
    latest_update: get_cutoff_timing(update_conflict ? null : updated_at_ms, known_at_ms),
    freshness: { event_at_ms, updated_on, publication_claims, publication_conflict, update_conflict, availability } };
}

function get_search_match(row: ResearchRow, terms: string[]) {
  if (!terms.length) return undefined;
  const title = row.title.toLowerCase();
  const updates = row.updates.map(update => update.text).join(" ").toLowerCase();
  if (terms.every(term => title.includes(term))) return "title";
  if (terms.every(term => updates.includes(term))) return "current_updates";
  return terms.every(term => title.includes(term) || updates.includes(term)) ? "title_and_current_updates" : undefined;
}

type WebRequest = { tool_name: "web_search", args: z.infer<typeof web_search_args> }
  | { tool_name: "web_fetch", args: z.infer<typeof web_fetch_args> };
export async function read_public_research(request: WebRequest | PublicMarketRequest, signal: AbortSignal, read = read_public_document): Promise<z.infer<typeof public_research_observation>> {
  if (request.tool_name !== "web_search" && request.tool_name !== "web_fetch") return read_public_market(request, signal, read);
  const { tool_name: research_tool, args } = request;
  const attempted_at_ms = Date.now();
  const source = "source" in args ? args.source : release.test(args.url) ? "fed" : incident.test(args.url) ? "kraken" : null;
  if (!source) return { research_tool, attempted_at_ms, error: "unsupported_url" };
  const feed_url = feeds[source];
  const known_at_ms = args.known_at_ms ?? null;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  function observation(retrieved_at_ms: number) {
    return { research_tool, source, feed_url, known_at_ms, retrieved_at_ms, untrusted: true,
      observed_after_cutoff: known_at_ms !== null && retrieved_at_ms > known_at_ms };
  }
  try {
    deadline.throwIfAborted();
    const body = await read(feed_url, deadline);
    let retrieved_at_ms = Date.now();
    const rows = source === "fed" ? list_releases(body) : list_incidents(body);
    if (!rows.length && source === "fed") throw new Error("Missing feed items");
    if ("source" in args) {
      const terms = args.query?.trim().toLowerCase().split(/\s+/) ?? [];
      const hits = rows.flatMap(row => {
        const matched_in = get_search_match(row, terms);
        return !terms.length || matched_in ? [{ row, matched_in }] : [];
      });
      const items = hits.slice(0, 10).map(({ row, matched_in }) => ({ ...describe_item(row, known_at_ms, retrieved_at_ms), matched_in }));
      return public_research_observation.parse({ ...observation(retrieved_at_ms), truncated: hits.length > 10, items });
    }
    const row = rows.find(item => item.url === args.url);
    if (!row) return { research_tool, attempted_at_ms, error: "item_unavailable" };
    // Only a verified feed entry can select a second request. Kraken embeds the updates in its public feed.
    let page: FedRelease | undefined;
    if (source === "fed") {
      const html = await read(row.url, deadline);
      retrieved_at_ms = Date.now();
      page = read_fed_release(html);
    }
    const text = page?.text ?? row.updates.map(update =>
      `published_at_ms=${update.published_at_ms ?? "unknown"} updated_at_ms=${update.updated_at_ms ?? "unknown"}: ${update.text}`).join("\n");
    return public_research_observation.parse({ ...observation(retrieved_at_ms),
      item: describe_item(row, known_at_ms, retrieved_at_ms, page), text });
  } catch {
    signal.throwIfAborted();
    return { research_tool, attempted_at_ms, error: "source_unavailable" };
  }
}
