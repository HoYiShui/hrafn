import { z } from "zod";
import type {
  ClaimGeneration, DecimalString, ParseError, Result, Revision, TimestampMs,
} from "./protocols.js";

const nonnegative_integer = z.int().nonnegative();
const positive_integer = nonnegative_integer.positive();
const decimal_string = z.string().regex(/^-?[0-9]+(?:\.[0-9]+)?$/);

function is_timestamp_ms(value: unknown): value is TimestampMs {
  return nonnegative_integer.safeParse(value).success;
}

function is_claim_generation(value: unknown): value is ClaimGeneration {
  return positive_integer.safeParse(value).success;
}

function is_revision(value: unknown): value is Revision {
  return positive_integer.safeParse(value).success;
}

function is_decimal_string(value: unknown): value is DecimalString {
  return decimal_string.safeParse(value).success;
}

export function parse_timestamp_ms(value: unknown): Result<TimestampMs, ParseError> {
  return is_timestamp_ms(value)
    ? { kind: "ok", value }
    : { kind: "error", error: { path: [], reason: "expected a nonnegative safe integer in milliseconds" } };
}

export function parse_claim_generation(value: unknown): Result<ClaimGeneration, ParseError> {
  return is_claim_generation(value)
    ? { kind: "ok", value }
    : { kind: "error", error: { path: [], reason: "expected a positive safe integer" } };
}

export function parse_revision(value: unknown): Result<Revision, ParseError> {
  return is_revision(value)
    ? { kind: "ok", value }
    : { kind: "error", error: { path: [], reason: "expected a positive safe integer" } };
}

export function parse_decimal_string(value: unknown): Result<DecimalString, ParseError> {
  return is_decimal_string(value)
    ? { kind: "ok", value }
    : { kind: "error", error: { path: [], reason: "expected a decimal string" } };
}
