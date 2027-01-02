import { entry_time_zone, type EntryPeriods, type EntryReview } from "../contracts/entry-review.js";

type Period = EntryPeriods["periods"][number];
type Example = Period["examples"][number];
type Case = EntryReview["cases"][number];

export type EntryPeriodSample = {
  example: Case;
  fill_source: string | null;
  eligibility: "actual" | keyof EntryPeriods["unbucketed"];
  has_commitment?: boolean;
};

export function is_entry_period_query(text: string) {
  const entry = /入场|进场|开仓|建仓|开单|\bentr(?:y|ies)\b|\bopen(?:ed|ing)? (?:a |my )?(?:trades?|positions?)\b/i;
  const period = /时段|哪个时间|什么时间|几点|每小时|亚(?:洲)?盘|欧(?:洲)?盘|伦敦盘|美(?:国)?盘|纽约盘|time of day|by (?:time|hour|session)|trading sessions?/i;
  const history = /最近|过去|以前|近[\d一二两三四五六七八九十]|历史|统计|复盘|实际|通常|一般|经常|常在|集中|分布|最常|更多|最多|比较|容易提前|更常|多少|几笔|几次|我.{0,8}(?:哪些|哪个|几点|什么时候)|my\b|usually|historical/i;
  return entry.test(text) && period.test(text) && history.test(text);
}

export function get_entry_period_time_zone(text: string) {
  const zones = new Set<string>();
  const add_zone = (zone: string) => {
    const parsed = entry_time_zone.safeParse(zone);
    if (!parsed.success) return false;
    zones.add(new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone);
    return true;
  };
  if (/北京时间|上海时间/.test(text)) add_zone("Asia/Shanghai");
  if (/纽约时间/.test(text)) add_zone("America/New_York");
  if (/伦敦时间/.test(text)) add_zone("Europe/London");
  // Consume each IANA name or signed offset whole, including malformed suffixes before validation.
  const zone_tokens = /\b(?:(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc|US|Canada)\/|(?:UTC|GMT)\b\s*([+-])\s*)((?:[\w+:/-]|\.(?=[\w+:/.-]))*)|\b(?:UTC|GMT)\b/gi;
  for (const [zone, sign, value] of text.normalize("NFKC").matchAll(zone_tokens)) {
    if (!sign) {
      if (!add_zone(zone)) return;
      continue;
    }
    const [, hour, minute = "00"] = /^(\d{1,2})(?::?(\d{2}))?$/.exec(value!) ?? [];
    if (!hour || !add_zone(`${sign}${hour.padStart(2, "0")}:${minute}`)) return;
  }
  if (zones.has("Asia/Shanghai")) zones.delete("+08:00");
  if (zones.size > 1) return;
  return zones.values().next().value ?? "UTC";
}

function build_period_example({ example, fill_source }: EntryPeriodSample, outcome: Example["outcome"]): Example {
  const { fill, commitments, reason, review_url, episode_ref, close_at_ms } = example;
  const source = ({ kind, at_ms, known_at_ms, refs, revision }: NonNullable<Case["fill"]>) =>
    ({ kind, at_ms, known_at_ms, refs, ...(revision !== undefined && { revision }) });
  return { outcome, reason: outcome === "no_commitment" ? "no_close_commitment" : reason, review_url, episode_ref,
    close_at_ms, fill_source, fill: fill && source(fill), commitments: commitments.map(source) };
}

export function build_entry_periods(samples: Iterable<EntryPeriodSample>, from_ms: number, through_ms: number,
  time_zone: string, sampled: boolean): EntryPeriods {
  const review_url = `/v1/personal/entry-review?${new URLSearchParams({ from_ms: String(from_ms), through_ms: String(through_ms), time_zone })}`;
  const hour = new Intl.DateTimeFormat("en-GB", { timeZone: time_zone, hour: "2-digit", hourCycle: "h23" });
  const periods = [["00:00", "08:00"], ["08:00", "16:00"], ["16:00", "24:00"]].map(([from_local, until_local]): Period => ({
    from_local: from_local!, until_local: until_local!, actual: 0, early: 0, fulfilled: 0, evaluated: 0,
    exclusions: { no_commitment: 0, insufficient: 0, conflict: 0 }, examples: [],
  }));
  const unbucketed: EntryPeriods["unbucketed"] = { simulated: 0, unknown_source: 0, unverified_entry: 0, missing_entry_fill: 0, unlinked_commitment: 0 };
  const unbucketed_examples: Example[] = [];
  let actual = 0;
  let more = false;
  function add_example(examples: Example[], sample: EntryPeriodSample, outcome: Example["outcome"]) {
    if (sampled && examples.some(example => example.outcome === outcome)) more = true;
    else examples.push(build_period_example(sample, outcome));
  }
  for (const sample of samples) {
    if (sample.eligibility !== "actual") {
      unbucketed[sample.eligibility]++;
      add_example(unbucketed_examples, sample, sample.eligibility);
      continue;
    }
    const period = periods[Math.floor(Number(hour.format(sample.example.fill!.at_ms)) / 8)]!;
    actual++;
    period.actual++;
    const { status } = sample.example;
    if (status === "early" || status === "fulfilled") {
      period[status]++;
      period.evaluated++;
      add_example(period.examples, sample, status);
    } else {
      const exclusion = !sample.has_commitment ? "no_commitment" : status === "conflict" ? "conflict" : "insufficient";
      period.exclusions[exclusion]++;
      add_example(period.examples, sample, exclusion);
    }
  }
  return { from_ms, through_ms, time_zone, review_url, actual, periods, unbucketed, unbucketed_examples, more };
}
