import { Decimal } from "decimal.js";
import { parse } from "lossless-json";
import { z } from "zod";
import { decimal } from "../../contracts/facts.js";
import { check_json_keys } from "../../contracts/strict-json.js";

export const Finance = Decimal.clone({ precision: 256 });
export const positive = decimal.refine(value => new Finance(value).gt(0));
export const milliseconds = z.string().regex(/^[1-9]\d{12}$/).transform(value => value + "000");
export const microseconds = z.string().regex(/^[1-9]\d{15}$/);

export function parse_exchange_json(text: string) {
  const data = parse(text, null, token => token);
  check_json_keys(text, "__proto__");
  return data;
}
