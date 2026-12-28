import { z } from "zod";

export const bls_origin = "https://www.bls.gov";
export const bls_archives = {
  cpi: `${bls_origin}/bls/news-release/cpi.htm`,
  employment: `${bls_origin}/bls/news-release/empsit.htm`,
};
type BlsSeries = keyof typeof bls_archives;
const series_titles = { cpi: "Consumer Price Index", employment: "Employment Situation" };
const archive_release = /^https:\/\/www\.bls\.gov\/news\.release\/archives\/(cpi|empsit)_(\d{2})(\d{2})(\d{4})\.htm$/;
const iso_date = z.iso.date();
const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const eastern_day = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", dateStyle: "short" });
const eastern_time = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", dateStyle: "short", timeStyle: "medium" });

export function get_bls_release_identity(url: string) {
  const match = archive_release.exec(url);
  if (!match || match[0] !== url) return null;
  const [, code, month, day, year] = match;
  const on = iso_date.safeParse(`${year}-${month}-${day}`).data;
  return on ? { series: code === "cpi" ? "cpi" as const : "employment" as const, on } : null;
}

function get_bls_date(month: string, day: string, year: string) {
  const number = months.findIndex(name => name.toLowerCase() === month.toLowerCase()) + 1;
  return iso_date.safeParse(`${year}-${String(number).padStart(2, "0")}-${day.padStart(2, "0")}`).data ?? null;
}

export function is_bls_date_after_cutoff(on: string, cutoff: number) {
  return on > eastern_day.format(cutoff);
}

function get_bls_embargo_time(on: string, weekday: string, hour: string, minute: string, period: string, zone: string) {
  if (!new Date(`${on}T00:00:00Z`).toUTCString().toLowerCase().startsWith(weekday.slice(0, 3).toLowerCase())) return null;
  const clock = `${String(Number(hour) % 12 + (period.toLowerCase() === "p" ? 12 : 0)).padStart(2, "0")}:${minute}:00`;
  const offsets = zone.toUpperCase() === "EST" ? ["05"] : zone.toUpperCase() === "EDT" ? ["04"] : ["04", "05"];
  const candidates = offsets.map(offset => Date.parse(`${on}T${clock}-${offset}:00`))
    .filter(at_ms => at_ms >= 0 && eastern_time.format(at_ms) === `${on} ${clock}`);
  return candidates.length === 1 ? candidates[0]! : null;
}

const entities: Record<string, string> = { amp: "&", apos: "'", quot: '"', lt: "<", gt: ">", nbsp: " ",
  ndash: "–", mdash: "—", minus: "−", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…" };
const ignored_html = /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;
export function get_bls_text(html: string) {
  return html.replace(ignored_html, " ")
    .replace(/<\/(?:table|caption|tr|pre|h[1-6]|div|p|li)\s*>|<br\b[^>]*>/gi, "\n")
    .replace(/<\/(?:td|th)\s*>/gi, " | ").replace(/<[^>]*>/g, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (name[0] !== "#") return Object.hasOwn(entities, name) ? entities[name]! : whole;
      const hex = name[1]?.toLowerCase() === "x";
      const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : whole;
    }).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/g, " ")
    .split("\n").map(line => line.trimEnd()).filter(line => line.trim()).join("\n");
}

export function list_bls_releases(html: string, series: BlsSeries) {
  const title = series_titles[series];
  if (!/<\/html>\s*$/i.test(html) || !new RegExp(`<title>\\s*${title} Archived News Releases\\b`, "i").test(html)) {
    throw new Error("Missing BLS archive index");
  }
  const rows = new Map<string, { title: string; url: string; publication_claims: [{ field: "bls_archive_release_date"; at_ms: null; on: string }];
    updated_at_ms: null; event_at_ms: null; updates: [] }>();
  for (const [, href, label] of html.replace(ignored_html, " ").matchAll(/<a\b[^>]*\shref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    if (!href?.startsWith("/news.release/archives/") && !href?.startsWith(`${bls_origin}/news.release/archives/`)) continue;
    const url = href.startsWith("/") ? `${bls_origin}${href}` : href;
    const identity = get_bls_release_identity(url);
    if (!identity || identity.series !== series || rows.has(url)) continue;
    const link_title = get_bls_text(label ?? "").replace(/\s+/g, " ").trim();
    if (!link_title || link_title.length > 440) continue;
    rows.set(url, { title: `${title} · ${link_title} (${identity.on})`, url,
      publication_claims: [{ field: "bls_archive_release_date", at_ms: null, on: identity.on }],
      updated_at_ms: null, event_at_ms: null, updates: [] });
  }
  if (!rows.size) throw new Error("Missing BLS archive entries");
  return [...rows.values()].sort((a, b) => b.publication_claims[0].on.localeCompare(a.publication_claims[0].on));
}

function get_bls_release_section(html: string) {
  const start = /<div\b[^>]*\sid=["']bodytext["'][^>]*>/i.exec(html);
  if (!start) throw new Error("Missing BLS release section");
  const content = html.slice(start.index + start[0].length);
  let depth = 1;
  for (const tag of content.matchAll(/<(\/?)div\b[^>]*>/gi)) {
    depth += tag[1] ? -1 : 1;
    if (depth === 0) return { section: content.slice(0, tag.index), after: content.slice(tag.index + tag[0].length) };
  }
  throw new Error("Incomplete BLS release section");
}

export function read_bls_release(html: string, url: string) {
  const identity = get_bls_release_identity(url);
  const title = identity && series_titles[identity.series];
  if (!title || !/<\/html>\s*$/i.test(html) || !new RegExp(`<title>\\s*${title} News Release\\b`, "i").test(html)) {
    throw new Error("Mismatched BLS release");
  }
  const { section, after } = get_bls_release_section(html.replace(ignored_html, " "));
  const body = get_bls_text(section);
  const start = /Transmission of material in this (?:news )?release is embargoed until/i.exec(body);
  if (!start) throw new Error("Missing BLS release body");
  const release = body.slice(start.index);
  const modification = /\bLast Modified Date:\s*(\w+)\s+(\d{1,2}),\s+(\d{4})\b/i;
  const body_modified = modification.exec(release);
  const modified = body_modified ?? modification.exec(get_bls_text(after.split(/<footer\b|<\w+\b[^>]*\sid=["']footer(?:-primary-wrapper)?["']/i, 1)[0]!));
  const text = (body_modified ? body.slice(0, start.index + body_modified.index) : body).trim();
  const header = release.slice(0, 512).replace(/\s+/g, " ");
  if (!/\bUSDL-\d{2}-\d+\b/.test(header) || !new RegExp(`\\b${title}\\b`, "i").test(release)) throw new Error("Incomplete BLS release body");
  return { text, updated_on: modified ? get_bls_date(modified[1]!, modified[2]!, modified[3]!) : null,
    claim: { field: "bls_release_embargo", ...parse_bls_embargo(header) } as const };
}

export function parse_bls_embargo(header: string) {
  const embargo = /\b(1[0-2]|[1-9]):([0-5]\d)\s+([ap])\.m\.\s+\(?(ET|EST|EDT)\)?\s+(\w+),\s+(\w+)\s+(\d{1,2}),\s+(\d{4})\b/i.exec(header);
  const on = embargo ? get_bls_date(embargo[6]!, embargo[7]!, embargo[8]!) : null;
  const at_ms = embargo && on ? get_bls_embargo_time(on, embargo[5]!, embargo[1]!, embargo[2]!, embargo[3]!, embargo[4]!) : null;
  return { at_ms, on };
}
