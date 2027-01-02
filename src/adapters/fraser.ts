import { z } from "zod";
import { get_bls_text, parse_bls_embargo } from "./bls-releases.js";

// Only editions whose page count has been checked against the catalog PDF.
export const fraser_issues = {
  cpi: { url: "https://fraser.stlouisfed.org/title/consumer-price-index-6838/october-2026-742285",
    title: "Consumer Price Index", number: "USDL-26-1685", pages: 38 },
  employment: { url: "https://fraser.stlouisfed.org/title/employment-situation-144/october-2026-742275",
    title: "The Employment Situation", number: "USDL-26-1632", pages: 39 },
};
type Series = keyof typeof fraser_issues;

export function get_fraser_series(url: string) {
  return (["cpi", "employment"] as const).find(series => url === `${fraser_issues[series].url}/fulltext`);
}

export function list_fraser_issue(html: string, series: Series) {
  const issue = fraser_issues[series];
  const edition = `October 2026, ${issue.number}`;
  const meta = [...html.matchAll(/<meta name="citation_(title|series_title|date)" content="([^"]+)"/g)];
  const fields = Object.fromEntries(meta.map(match => [match[1], match[2]]));
  if (!/<\/html>\s*$/i.test(html) || meta.length !== 3 || fields.title !== edition || fields.series_title !== issue.title) {
    throw new Error("Mismatched FRASER catalog record");
  }
  const on = z.iso.date().parse(fields.date);
  const label = series === "cpi" ? "CPI" : "Nonfarm payrolls";
  return [{ url: `${issue.url}/fulltext`,
    title: `FRASER · BLS ${issue.title} (${label}) · ${edition} (${on}) · Automated text may contain errors`,
    publication_claims: [{ field: "fraser_citation_date" as const, on, at_ms: null }],
    updated_at_ms: null, event_at_ms: null, updates: [] }];
}

export function read_fraser_text(html: string, series: Series) {
  const issue = fraser_issues[series];
  const heading = /<h1>Full text of([\s\S]*?)<\/h1>/.exec(html)?.[1];
  const raw = /<pre>([\s\S]*?)<\/pre>/.exec(html)?.[1];
  if (!heading?.includes(`href="${new URL(issue.url).pathname}"`) || !heading.includes(issue.number)
    || !raw?.endsWith("\f") || raw.includes("<") || html.indexOf("<pre>") !== html.lastIndexOf("<pre>")
    || !/<\/html>\s*$/i.test(html)) throw new Error("Invalid FRASER full text");
  const pages = raw.slice(0, -1).split("\f").map(page => get_bls_text(page).trim());
  const first = pages[0] ?? "";
  if (pages.length !== issue.pages || pages.some(page => !page)
    || !/^Transmission of material in this (?:news )?release is embargoed until/.test(first)
    || first.match(/\bUSDL-\d{2}-\d+\b/)?.[0] !== issue.number
    || !first.includes(issue.title.toUpperCase())) throw new Error("Incomplete FRASER edition");
  const header = first.slice(0, first.indexOf(issue.number)).replace(/\s+/g, " ");
  return { text: pages.join("\n\f\n"), updated_on: null,
    claim: { field: "fraser_text_embargo" as const, ...parse_bls_embargo(header) } };
}
