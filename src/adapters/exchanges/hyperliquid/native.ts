import { isLosslessNumber, parse } from "lossless-json";
import { z } from "zod";
import { decimal } from "../../../contracts/facts.js";
import { check_json_keys } from "../../../contracts/strict-json.js";
import { native_id, timestamp_ms } from "./scope.js";

export function parse_native_json(text: string): unknown {
  check_json_keys(text, "__proto__");
  return parse(text);
}

const integer_token = z.custom<{ value: string }>(isLosslessNumber).transform(value => value.value);
export const wire_id = integer_token.pipe(native_id);
export const wire_time = integer_token.pipe(native_id).transform(Number).pipe(timestamp_ms);

export const canonical_decimal = decimal.transform(value => {
  const [whole = "0", fraction = ""] = value.replace(/^-/, "").split(".");
  const integer = whole.replace(/^0+(?=\d)/, "");
  const trimmed = fraction.replace(/0+$/, "");
  const magnitude = trimmed ? `${integer}.${trimmed}` : integer;
  return decimal.parse(value.startsWith("-") && magnitude !== "0" ? `-${magnitude}` : magnitude);
});
export const nonnegative_decimal = canonical_decimal.refine(value => !value.startsWith("-"));
export const positive_decimal = nonnegative_decimal.refine(value => value !== "0");