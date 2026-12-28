import { public_market_feeds, read_public_market } from "./public-market.js";
import { fraser_issues, get_fraser_series, list_fraser_issue, read_fraser_text } from "./fraser.js";
import { bls_archives, bls_origin, get_bls_release_identity, is_bls_date_after_cutoff, list_bls_releases, read_bls_release } from "./bls-releases.js";
import type { PublicMarketRequest } from "../contracts/public-market.js";
import { Agent, get } from "node:https";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { z } from "zod";
import { type publication_claim, type web_fetch_args, type web_search_args, public_research_observation,
  is_public_source_tool, public_source_read_timeout_ms } from "../contracts/research.js";

const feeds = {
  fed: "https://www.federalreserve.gov/feeds/press_monetary.xml",
  kraken: "https://status.kraken.com/api/v2/incidents.json",
  coinbase: "https://status.coinbase.com/api/v2/incidents.json",
  boc: "https://www.bankofcanada.ca/content_type/press-releases/feed/",
  ecb: "https://www.ecb.europa.eu/rss/press.html",
  bea: "https://apps.bea.gov/rss/rss.xml",
};
const fed_release = /^https:\/\/www\.federalreserve\.gov\/newsevents\/pressreleases\/monetary\d{8}[a-z]\.htm$/;
const ecb_release = /^https:\/\/www\.ecb\.europa\.eu\/press\/(?:pr\/date\/\d{4}\/html\/ecb\.(?:pr|mp)|press_conference\/monetary-policy-statement\/\d{4}\/html\/ecb\.is)\d{6}(?:_\d+)?~[a-f0-9]{10}\.en\.html$/;
const boc_release = /^https:\/\/www\.bankofcanada\.ca\/(\d{4})\/(\d{2})\/fad-press-release-\1-\2-(\d{2})\/$/;
const bea_release = /^https:\/\/www\.bea\.gov\/news\/\d{4}\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const kraken_incident = /^https:\/\/status\.kraken\.com\/incidents\/[a-z0-9]{12}$/;
const coinbase_incident = /^https:\/\/status\.coinbase\.com\/incidents\/[a-z0-9]{12}$/;
const coinbase_incident_api = /^https:\/\/status\.coinbase\.com\/api\/v2\/incidents\/[a-z0-9]{12}\.json$/;

function get_web_source(url: string) {
  if (fed_release.test(url)) return "fed";
  if (ecb_release.test(url)) return "ecb";
  if (bea_release.test(url)) return "bea";
  if (get_fraser_series(url)) return "fraser";
  if (get_bls_release_identity(url)) return "bls";
  const boc = boc_release.exec(url);
  if (boc && iso_date.safeParse(`${boc[1]}-${boc[2]}-${boc[3]}`).success) return "boc";
  if (kraken_incident.test(url)) return "kraken";
  if (coinbase_incident.test(url)) return "coinbase";
  return null;
}

// Use only IPv4 and pass the checked address straight to the socket. Never follow redirects.
export function is_public_address(address: string) {
  if (!isIPv4(address)) return false;
  const [a, b, c] = address.split(".").map(Number) as [number, number, number];
  return a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 100 && b >= 64 && b <= 127)
    && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
    && !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113);
}

async function read_public_document(url: string, signal: AbortSignal, agent: Agent | false = false) {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await request_public_document(url, signal, agent);
    } catch (error) {
      if (url.startsWith(`${bls_origin}/`) || attempt >= 3 || !(error instanceof Error) || !("code" in error)) throw error;
      // curl reports partial transfers, TLS connection errors and receive failures numerically.
      const interrupted = new URL(url).hostname === "fraser.stlouisfed.org" && typeof error.code === "number"
        && [18, 35, 56].includes(error.code);
      if (error.code !== "ECONNRESET" && !interrupted) throw error;
    }
  }
}

// A local DNS proxy can synthesize 198.18.0.0/15. Never connect to it. Only the
// fixed source names may be re-resolved, with authenticated DNS over HTTPS and no query text.
export async function resolve_feed_address(host: string, address: string, signal: AbortSignal) {
  if (host === "www.bls.gov") {
    if (!is_public_address(address)) throw new Error("Unavailable source");
    return address;
  }
  if (host !== "fraser.stlouisfed.org" && host !== "www.bea.gov" && ![...Object.values(feeds), ...Object.values(public_market_feeds)]
    .some(url => new URL(url).hostname === host)) throw new Error("Unknown feed");
  if (is_public_address(address)) return address;
  if (!isIPv4(address) || !/^198\.(18|19)\./.test(address)) throw new Error("Unavailable source");
  const url = `https://cloudflare-dns.com/dns-query?name=${host}&type=A`;
  const json = await request_document(url, signal, ["application/dns-json"], 16384, { resolver: "1.1.1.1" });
  const response = z.object({ Status: z.literal(0), Answer: z.array(z.object({ type: z.number(), data: z.string() })) }).parse(JSON.parse(json));
  const answer = response.Answer.find(row => row.type === 1 && is_public_address(row.data));
  if (!answer) throw new Error("No public address");
  return answer.data;
}

// FRASER's TLS endpoint intermittently stalls with Node. Pin the checked IPv4
// address and use the system HTTPS client without config, proxy or redirects.
async function request_fraser_document(url: string, signal: AbortSignal) {
  const host = "fraser.stlouisfed.org";
  const { address } = await lookup(host, { family: 4 });
  const ip = await resolve_feed_address(host, address, signal);
  signal.throwIfAborted();
  const { stdout } = await promisify(execFile)("/usr/bin/curl", ["-q", "--silent", "--noproxy", "*", "--proto", "=https",
    "--resolve", `${host}:443:${ip}`, "--write-out", "\n%{http_code}:%{content_type}", url],
  { signal, env: {}, encoding: "buffer", maxBuffer: 2_001_024 });
  const end = stdout.lastIndexOf(10);
  const status = /^(\d{3}):(.*)$/.exec(stdout.subarray(end + 1).toString());
  if (!status || end < 0 || end > 2_000_000) throw new PublicDocumentError("invalid_document");
  if (status[1] !== "200") throw new PublicDocumentError("http_status", Number(status[1]));
  if (!/^text\/html(?:;|$)/i.test(status[2]!)) throw new PublicDocumentError("invalid_document");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(stdout.subarray(0, end));
  } catch {
    throw new PublicDocumentError("invalid_document");
  }
}

function request_public_document(url: string, signal: AbortSignal, agent: Agent | false) {
  if (get_fraser_series(url) || Object.values(fraser_issues).some(issue => issue.url === url)) return request_fraser_document(url, signal);
  const allowed = url === feeds.fed || url === feeds.ecb || url === feeds.boc || url === feeds.bea ? ["application/rss+xml", "application/xml", "text/xml"]
    : url === feeds.kraken || url === feeds.coinbase || coinbase_incident_api.test(url)
      || url === public_market_feeds.mempool || url === public_market_feeds.fees
      || url === public_market_feeds.blocks || url.startsWith("https://api.bybit.com/v5/market/")
      || url === public_market_feeds.binance_spot_tickers || url.startsWith(`${public_market_feeds.binance_spot_depth}?`)
      || url.startsWith(`${public_market_feeds.binance_spot_klines}?`)
      || url === public_market_feeds.backpack_markets || url.startsWith(`${public_market_feeds.backpack_klines}?`)
      ? ["application/json"] : ["text/html"];
  return request_document(url, signal, allowed, 2_000_000, { agent });
}

class PublicDocumentError extends Error {
  constructor(readonly reason: "http_status" | "invalid_document", readonly http_status?: number) {
    super(reason);
  }
}

async function request_document(url: string, signal: AbortSignal, allowed: string[], limit: number,
  { agent = false, resolver }: { agent?: Agent | false; resolver?: string } = {}) {
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    get(url, { signal, agent, family: 4, rejectUnauthorized: true,
      headers: url === feeds.boc || boc_release.test(url)
        ? { Accept: allowed.join(", "), "Accept-Language": "en", "Accept-Encoding": "identity", "User-Agent": "node" }
        : { Accept: resolver ? "application/dns-json" : "*/*", "User-Agent": "node" },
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
    if (response.statusCode !== undefined && response.statusCode !== 200) throw new PublicDocumentError("http_status", response.statusCode);
    throw new PublicDocumentError("invalid_document");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > limit) throw new PublicDocumentError("invalid_document");
    chunks.push(chunk);
  }
  if (!response.complete) throw new Error("Incomplete response");
  signal.throwIfAborted();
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

function read_ecb_release(html: string) {
  const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1];
  const article = main?.split(/<div\b[^>]*\bclass=["'](?:related-topics|address-box)\b/i, 1)[0];
  if (!article || !/<h1\b/i.test(article) || !/<div\b[^>]*\bclass=["']section["'][^>]*>\s*<(?:h2|p)\b/i.test(article)) {
    throw new Error("Missing release");
  }
  const published_on = html.match(/<meta\s+property=["']article:published_time["']\s+content=["']([^"']+)["']/i)?.[1];
  const on = iso_date.safeParse(published_on);
  return { text: get_plain_text(article), updated_on: null, claim: { field: "ecb_page_publication_date", at_ms: null, on: on.data ?? null } as const };
}

function read_boc_release(html: string, url: string) {
  const canonical = html.match(/<link\s+rel=["']canonical["']\s+href=["']([^"']+)["']/i)?.[1];
  const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1];
  const article = main?.match(/<div\s+class=["']post-content["']>\s*([\s\S]*?)<\/div>\s*<div\s+class=["']media-tags["']/i)?.[1];
  if (canonical !== url || !article || !/<p\b[^>]*>[\s\S]*?<\/p>/i.test(article)) throw new Error("Missing release");
  const published = html.match(/<meta\s+name=["']publication_date["']\s+content=["']([^"']+)["']/i)?.[1];
  const modified = html.match(/<meta\s+name=["']last_modified_date["']\s+content=["']([^"']+)["']/i)?.[1];
  return { text: get_plain_text(article), updated_on: iso_date.safeParse(modified).data ?? null,
    claim: { field: "boc_page_publication_date", at_ms: null, on: iso_date.safeParse(published).data ?? null } as const };
}

function get_bea_release_url(link: string) {
  // Some BEA RSS items omit the scheme on publisher links.
  return link.startsWith("www.bea.gov/news/") ? `https://${link}` : link;
}

function get_bea_rss_time(value: string) {
  return get_rss_time(value.replace(/ EST$/, " -0500").replace(/ EDT$/, " -0400"));
}

function get_bea_release_body(article: string) {
  const start = /<div\b[^>]*\bclass=["'][^"']*\brelease-body\b[^"']*["'][^>]*>\s*<div\b[^>]*\bclass=["'][^"']*\bfield--name-body\b[^"']*["'][^>]*>/i.exec(article);
  if (!start) return "";
  const contents = article.slice(start.index + start[0].length);
  let depth = 1;
  for (const tag of contents.matchAll(/<(\/?)div\b[^>]*>/gi)) {
    depth += tag[1] ? -1 : 1;
    if (depth === 0) return get_plain_text(contents.slice(0, tag.index));
  }
  return "";
}

function read_bea_release(html: string, url: string) {
  html = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  const canonical = html.match(/<link\s+rel=["']canonical["']\s+href=["']([^"']+)["']/i)?.[1];
  const article = html.match(/<article\b[^>]*\babout=["']([^"']+)["'][^>]*>([\s\S]*?)<\/article>/i);
  if (canonical !== url || !article || article[1] !== new URL(url).pathname) throw new Error("Mismatched BEA release");
  const content = article[2]!;
  const text = get_bea_release_body(content);
  if (!text) throw new Error("Missing BEA release body");
  const header = get_plain_text(content.match(/<div\b[^>]*\bclass=["'][^"']*\bfield--name-field-release-date\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "");
  const embargo = /^EMBARGOED UNTIL RELEASE AT (1[0-2]|[1-9]):([0-5]\d) ([ap])\.m\. (EST|EDT), (\w+), (\w+) (\d{1,2}), (\d{4})$/i.exec(header);
  const on = embargo ? get_calendar_day(embargo[8]!, months.indexOf(embargo[6]!), embargo[7]!) : null;
  const hour = embargo ? Number(embargo[1]) % 12 + (embargo[3]?.toLowerCase() === "p" ? 12 : 0) : null;
  const at_ms = embargo && on ? get_bea_rss_time(`${embargo[5]!.slice(0, 3)}, ${embargo[7]} ${embargo[6]!.slice(0, 3)} ${embargo[8]} ${String(hour).padStart(2, "0")}:${embargo[2]}:00 ${embargo[4]!.toUpperCase()}`) : null;
  const modified = html.match(/<div\b[^>]*\bclass=["']date-info["'][^>]*>\s*Page last modified on (\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\s*<\/div>/i);
  const modified_year = modified?.[3];
  const updated_on = modified_year ? get_calendar_day(modified_year.length === 2 ? `20${modified_year}` : modified_year,
    Number(modified[1]) - 1, modified[2]!) : null;
  return { text, updated_on, claim: { field: "bea_release_embargo", at_ms, on } as const };
}

type PublicationClaim = z.infer<typeof publication_claim>;
type ReleaseSource = "fed" | "ecb" | "boc" | "bea";

function list_releases(xml: string, source: ReleaseSource) {
  if (source === "boc") {
    // RSS 1.0 has a channel timestamp and sibling items. Only an item's own dc:date applies.
    const items = xml.match(/<rdf:RDF\b[^>]*>\s*<channel\b[^>]*>[\s\S]*?<\/channel>([\s\S]*)<\/rdf:RDF>\s*$/)?.[1];
    if (items === undefined || items.match(/<item\b/g)?.length !== items.match(/<\/item>/g)?.length) throw new Error("Incomplete feed");
    xml = items;
  } else if (!xml.includes("</rss>") || ((source === "ecb" || source === "bea")
    && !/<rss\b[^>]*>\s*<channel>[\s\S]*<\/channel>\s*<\/rss>\s*$/.test(xml))) {
    throw new Error("Incomplete feed");
  }
  const rows = new Map<string, { title: string; url: string; publication_claims: PublicationClaim[]; summary?: string }>();
  const entries = source === "boc" ? /<item\s+rdf:about=["']([^"']+)["']\s*>[\s\S]*?<\/item>/g
    : source === "bea" ? /<item\b[^>]*>[\s\S]*?<\/item>/g : /<item>[\s\S]*?<\/item>/g;
  if (source === "bea" && xml.match(/<item\b/g)?.length !== xml.match(/<\/item>/g)?.length) throw new Error("Incomplete feed");
  for (const [body, about] of xml.matchAll(entries)) {
    const field = (name: string) => new RegExp(`<${name}${name === "guid" ? "\\s+isPermaLink=[\"']true[\"']" : ""}>([\\s\\S]*?)</${name}>`).exec(body)?.[1]?.trim()
      .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1") ?? "";
    const link = field("link");
    // ECB's RSS uses a double slash before /press. Normalize only the fixed origin in publisher links.
    const url = source === "ecb" ? link.replace(/^https:\/\/www\.ecb\.europa\.eu\/\//, "https://www.ecb.europa.eu/")
      : source === "bea" ? get_bea_release_url(link) : link;
    if (source === "bea" && (!bea_release.test(url) || get_bea_release_url(field("guid")) !== url)) continue;
    if (source === "ecb" && !ecb_release.test(url)) continue;
    if (source === "boc" && (url !== about || get_web_source(url) !== "boc")) continue;
    const title = get_plain_text(field("title"));
    if ((source === "fed" && !fed_release.test(url)) || !title) throw new Error("Unexpected release");
    const claim: PublicationClaim = source === "boc"
      ? { field: "boc_rss_dc_date", at_ms: get_time(field("dc:date")), on: null }
      : source === "bea" ? { field: "bea_rss_pub_date", at_ms: get_bea_rss_time(field("pubDate")), on: null }
      : { field: source === "ecb" ? "ecb_rss_pub_date" : "fed_rss_pub_date", at_ms: get_rss_time(field("pubDate")), on: null };
    const row = rows.get(url);
    if (!row) rows.set(url, { title, url, publication_claims: [claim],
      ...(source === "bea" ? { summary: get_plain_text(field("description")) } : {}) });
    else if (claim.at_ms !== null && !row.publication_claims.some(previous => previous.at_ms === claim.at_ms)) {
      // Two distinct feed timestamps are enough to establish a conflict.
      row.publication_claims = [...row.publication_claims.filter(previous => previous.at_ms !== null), claim].slice(0, 2);
    }
  }
  return [...rows.values()].map(row => ({ ...row, updated_at_ms: null, event_at_ms: null, updates: [] }));
}

type IncidentSource = "kraken" | "coinbase";
const incident_time = z.string().nullish();
const incident_record = z.object({ id: z.string().regex(/^[a-z0-9]{12}$/), name: z.string(),
  started_at: incident_time, created_at: incident_time, updated_at: incident_time,
  incident_updates: z.array(z.object({ created_at: incident_time, updated_at: incident_time, body: z.string() })),
});
const incident_feed = z.object({ incidents: z.array(incident_record) });
const incident_detail = z.object({ incident: incident_record });

function build_incident_row(row: z.infer<typeof incident_record>, source: IncidentSource,
  field: PublicationClaim["field"]) {
  return { id: row.id, title: get_plain_text(row.name), url: `${new URL(feeds[source]).origin}/incidents/${row.id}`,
    publication_claims: [{ field, at_ms: get_time(row.created_at), on: null }] satisfies PublicationClaim[],
    updated_at_ms: get_time(row.updated_at), event_at_ms: get_time(row.started_at),
    updates: row.incident_updates.map(entry => ({ published_at_ms: get_time(entry.created_at),
      updated_at_ms: get_time(entry.updated_at), text: get_plain_text(entry.body) })),
  };
}

function list_incidents(json: string, source: IncidentSource) {
  const { incidents } = incident_feed.parse(JSON.parse(json));
  if (new Set(incidents.map(row => row.id)).size !== incidents.length) throw new Error("Duplicate incident");
  const field = source === "coinbase" ? "coinbase_incident_created_at" : "kraken_incident_created_at";
  return incidents.map(row => build_incident_row(row, source, field));
}

function read_coinbase_incident(json: string, entry: ReturnType<typeof build_incident_row>) {
  const { incident } = incident_detail.parse(JSON.parse(json));
  if (incident.id !== entry.id) throw new Error("Mismatched incident");
  const detail = build_incident_row(incident, "coinbase", "coinbase_incident_detail_created_at");
  return { ...detail, publication_claims: [...entry.publication_claims, ...detail.publication_claims] };
}

type ResearchRow = ReturnType<typeof list_releases>[number] | ReturnType<typeof list_incidents>[number]
  | ReturnType<typeof list_bls_releases>[number] | ReturnType<typeof list_fraser_issue>[number];
type ReleasePage = ReturnType<typeof read_fed_release> | ReturnType<typeof read_ecb_release>
  | ReturnType<typeof read_boc_release> | ReturnType<typeof read_bea_release> | ReturnType<typeof read_bls_release> | ReturnType<typeof read_fraser_text>;
const boc_date = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" });
const bea_date = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
const ecb_date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" });

function get_publication(row: ResearchRow, page?: ReleasePage) {
  const publication_claims = page ? [...row.publication_claims, page.claim] : row.publication_claims;
  const archive = row.publication_claims[0];
  if (archive?.field === "bls_archive_release_date" || archive?.field === "fraser_citation_date") {
    const embargo = page?.claim;
    const publication_conflict = !!embargo?.on && archive.on !== embargo.on;
    return { publication_claims, publication_conflict, published_at_ms: publication_conflict ? null : embargo?.at_ms ?? null };
  }
  const feed_time = row.publication_claims[0]?.at_ms ?? undefined;
  const claimed_times = new Set(row.publication_claims.flatMap(claim => claim.at_ms === null ? [] : [claim.at_ms]));
  let publication_conflict = claimed_times.size > 1;
  if (!publication_conflict && feed_time !== undefined && page) {
    const { at_ms, on, field } = page.claim;
    if (at_ms !== null) {
      publication_conflict = Math.floor(feed_time / 60_000) !== Math.floor(at_ms / 60_000);
    } else if (on && field === "boc_page_publication_date") {
      publication_conflict = boc_date.format(feed_time) !== on;
    } else if (on && field === "bea_release_embargo") {
      publication_conflict = bea_date.format(feed_time) !== on;
    } else if (on && field === "ecb_page_publication_date") {
      publication_conflict = ecb_date.format(feed_time) !== on;
    } else if (on) {
      // The Fed date-only claim has no timezone. Compare against any possible local day.
      const day_start = Date.parse(`${on}T00:00:00Z`);
      publication_conflict = feed_time < day_start - 14 * 3_600_000 || feed_time >= day_start + 36 * 3_600_000;
    }
  }
  // Only the feed supplies the original publication instant.
  return { publication_claims, publication_conflict, published_at_ms: publication_conflict ? null : feed_time ?? null };
}

function get_cutoff_timing(ms: number | null, cutoff: number | null) {
  return cutoff === null ? "no_cutoff" : ms === null ? "unknown" : ms > cutoff ? "after_cutoff" : "by_cutoff";
}

function describe_item(row: ResearchRow, known_at_ms: number | null, retrieved_at_ms: number, page?: ReleasePage) {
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
  // A cutoff at least a UTC day after the stated date cannot fall on an earlier New York day.
  const updated_after_cutoff = !update_conflict && known_at_ms !== null && updated_on !== null
    && known_at_ms < Date.parse(updated_on) + 86_400_000
    && (page?.claim.field === "bea_release_embargo" && updated_on > bea_date.format(known_at_ms)
      || page?.claim.field === "bls_release_embargo" && is_bls_date_after_cutoff(updated_on, known_at_ms));
  return { title, url, published_at_ms, updated_at_ms, publication,
    latest_update: updated_after_cutoff ? "after_cutoff" : get_cutoff_timing(update_conflict ? null : updated_at_ms, known_at_ms),
    freshness: { event_at_ms, updated_on, publication_claims, publication_conflict, update_conflict, availability } };
}

function get_search_match(row: ResearchRow, terms: string[]) {
  if (!terms.length) return undefined;
  const title = row.title.toLowerCase();
  const updates = row.updates.map(update => update.text).join(" ").toLowerCase();
  if (terms.every(term => title.includes(term))) return "title";
  if ("summary" in row && row.summary) {
    const summary = row.summary.toLowerCase();
    if (terms.every(term => summary.includes(term))) return "feed_summary";
    if (terms.every(term => title.includes(term) || summary.includes(term))) return "title_and_feed_summary";
  }
  if (terms.every(term => updates.includes(term))) return "current_updates";
  return terms.every(term => title.includes(term) || updates.includes(term)) ? "title_and_current_updates" : undefined;
}

type WebRequest = { tool_name: "web_search", args: z.infer<typeof web_search_args> }
  | { tool_name: "web_fetch", args: z.infer<typeof web_fetch_args> };
type PublicResearchRequest = WebRequest | PublicMarketRequest;

export function is_public_research_request(request: { tool_name: string }): request is PublicResearchRequest {
  return is_public_source_tool(request.tool_name);
}

export async function read_public_research(request: PublicResearchRequest, signal: AbortSignal,
  read?: (url: string, signal: AbortSignal) => Promise<string>): Promise<z.infer<typeof public_research_observation>> {
  if (request.tool_name !== "web_search" && request.tool_name !== "web_fetch") {
    return read_public_market(request, signal, read ?? read_public_document);
  }
  const { tool_name: research_tool, args } = request;
  const attempted_at_ms = Date.now();
  const source = "source" in args ? args.source : get_web_source(args.url);
  const bls_series = "source" in args ? args.bls_series : get_bls_release_identity(args.url)?.series ?? get_fraser_series(args.url);
  const feed_url = source === "fraser" ? bls_series && fraser_issues[bls_series].url
    : source === "bls" ? bls_series && bls_archives[bls_series] : source && feeds[source];
  if (!source || !feed_url) return { research_tool, attempted_at_ms, error: "unsupported_url" };
  const known_at_ms = args.known_at_ms ?? null;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(public_source_read_timeout_ms)]);
  // Keep sockets local to this read. Sources with a shared feed/detail origin can reuse a socket.
  const agent = !read && research_tool === "web_fetch" && source !== "kraken" ? new Agent({ keepAlive: true }) : null;
  const read_document = read ?? ((url: string, signal: AbortSignal) => read_public_document(url, signal, agent ?? false));
  function observation(retrieved_at_ms: number) {
    return { research_tool, source, feed_url, known_at_ms, retrieved_at_ms, untrusted: true,
      observed_after_cutoff: known_at_ms !== null && retrieved_at_ms > known_at_ms };
  }
  let requested_url = feed_url;
  let reading = true;
  try {
    deadline.throwIfAborted();
    const body = await read_document(feed_url, deadline);
    let retrieved_at_ms = Date.now();
    reading = false;
    const rows = source === "kraken" || source === "coinbase" ? list_incidents(body, source)
      : source === "fraser" ? list_fraser_issue(body, bls_series!)
      : source === "bls" ? list_bls_releases(body, bls_series!) : list_releases(body, source);
    if (!rows.length && (source === "fed" || source === "bea")) throw new Error("Missing feed items");
    if ("source" in args) {
      const terms = args.query?.trim().toLowerCase().split(/\s+/) ?? [];
      const hits = rows.flatMap(row => {
        const matched_in = get_search_match(row, terms);
        return !terms.length || matched_in ? [{ row, matched_in }] : [];
      });
      const items = hits.slice(0, 10).map(({ row, matched_in }) => ({ ...describe_item(row, known_at_ms, retrieved_at_ms), matched_in }));
      return public_research_observation.parse({ ...observation(retrieved_at_ms), truncated: hits.length > 10, items });
    }
    let row = rows.find(item => item.url === args.url);
    if (!row) return { research_tool, attempted_at_ms, error: "item_unavailable" };
    // Only a verified feed entry can select a second request. Kraken uses its embedded updates.
    let page: ReleasePage | undefined;
    if ("id" in row) {
      if (source === "coinbase") {
        const detail_url = new URL(`/api/v2/incidents/${row.id}.json`, feed_url).href;
        const json = await read_document(detail_url, deadline);
        retrieved_at_ms = Date.now();
        row = read_coinbase_incident(json, row);
      }
    } else {
      requested_url = row.url;
      reading = true;
      const html = await read_document(row.url, deadline);
      retrieved_at_ms = Date.now();
      reading = false;
      page = source === "fraser" ? read_fraser_text(html, bls_series!)
        : source === "bls" ? read_bls_release(html, row.url) : source === "bea" ? read_bea_release(html, row.url)
        : source === "boc" ? read_boc_release(html, row.url) : source === "ecb" ? read_ecb_release(html) : read_fed_release(html);
    }
    const text = page?.text ?? row.updates.map(update =>
      `published_at_ms=${update.published_at_ms ?? "unknown"} updated_at_ms=${update.updated_at_ms ?? "unknown"}: ${update.text}`).join("\n");
    return public_research_observation.parse({ ...observation(retrieved_at_ms),
      item: describe_item(row, known_at_ms, retrieved_at_ms, page), text });
  } catch (error) {
    signal.throwIfAborted();
    const failure = source === "bls" || source === "fraser" ? { source, url: requested_url, known_at_ms,
      reason: deadline.aborted ? "timeout" as const : error instanceof PublicDocumentError ? error.reason
        : reading ? "transport" as const : "invalid_document" as const,
      ...(error instanceof PublicDocumentError && error.http_status !== undefined ? { http_status: error.http_status } : {}) } : undefined;
    return { research_tool, attempted_at_ms, error: "source_unavailable", ...(failure ? { failure } : {}) };
  } finally {
    agent?.destroy();
  }
}
