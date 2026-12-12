import { Decimal } from "decimal.js";
import { parse } from "lossless-json";
import { z } from "zod";
import { parse_decimal_string } from "../../contracts/parsers.js";
import type { DecimalString } from "../../contracts/protocols.js";
import { check_json_keys } from "../../contracts/strict-json.js";

export const Finance = Decimal.clone({ precision: 256 });
export const decimal = z.custom<DecimalString>(value => typeof value === "string" && value.length <= 130
  && /^-?\d{1,64}(?:\.\d{1,64})?$/.test(value) && parse_decimal_string(value).kind === "ok");
export const positive = decimal.refine(value => new Finance(value).gt(0));
export const milliseconds = z.string().regex(/^[1-9]\d{12}$/).transform(value => value + "000");
export const microseconds = z.string().regex(/^[1-9]\d{15}$/);

export function parse_exchange_json(text: string) {
  const data = parse(text, null, token => token);
  check_json_keys(text, "__proto__");
  return data;
}

export function get_freshness(source_time_us: string | null, observed_at_ms: number, now: number) {
  if (source_time_us === null || now < observed_at_ms || BigInt(source_time_us) > BigInt(observed_at_ms) * 1000n) {
    return "unknown";
  }
  return BigInt(now) * 1000n - BigInt(source_time_us) > 30_000_000n ? "stale" : "current";
}
