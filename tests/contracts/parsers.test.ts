import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Server, Socket } from "node:net";
import { performance } from "node:perf_hooks";
import sqlite from "node:sqlite";
import { test } from "node:test";
import {
  parse_claim_generation, parse_decimal_string, parse_revision, parse_timestamp_ms,
} from "../../src/contracts/parsers.js";
import type { ParseError, Result } from "../../src/contracts/protocols.js";

for (const [name, parse, minimum] of [
  ["timestamp_ms", parse_timestamp_ms, 0],
  ["claim_generation", parse_claim_generation, 1],
  ["revision", parse_revision, 1],
] as const) {
  test(`${name} requires a safe integer at or above ${minimum}`, () => {
    for (const value of [minimum, 42, Number.MAX_SAFE_INTEGER]) {
      assert.deepEqual(parse(value), { kind: "ok", value });
    }
    for (const value of [
      minimum - 1, -1, 0.1, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, -Infinity,
      "1", 1n, true, null, undefined, [], {},
    ]) {
      assert.equal(parse(value).kind, "error");
    }
  });
}

test("decimal parser preserves the exact financial text and rejects numbers and other syntax", () => {
  for (const value of ["0", "000.0100", "-0.000", "-1.25", "9007199254740993.1234567890123456789"]) {
    assert.deepEqual(parse_decimal_string(value), { kind: "ok", value });
  }
  for (const value of [0, 0.1, 1n, "", "1e3", "0x10", "12,34", "12.", ".34", " 1", "1\n", "--1", "NaN", null]) {
    assert.deepEqual(parse_decimal_string(value), {
      kind: "error", error: { path: [], reason: "expected a decimal string" },
    });
  }
});

test("parse errors contain no caller values, keys, or coercion", () => {
  const input = {
    "synthetic-private-key-name": "synthetic-private-value",
    toString: () => { throw new Error("unexpected coercion"); },
  };
  for (const result of [
    parse_timestamp_ms(input), parse_claim_generation(input), parse_revision(input), parse_decimal_string(input),
  ]) {
    assert.equal(result.kind, "error");
    assert.deepEqual(result.error.path, []);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private/);
  }
});

type ProbeCase = Readonly<{
  parse(value: unknown): Result<string | number, ParseError>;
  input: unknown;
  expected: string | number | null;
}>;

const inputs: ProbeCase[] = Array.from({ length: 250 }, (_, index) => {
  const valid = index % 2 === 0;
  const decimal = `${9007199254740993n + BigInt(index)}.12345678901234567890`;
  return [
    { parse: parse_timestamp_ms, input: valid ? index : -index, expected: valid ? index : null },
    { parse: parse_claim_generation, input: valid ? index + 1 : 0, expected: valid ? index + 1 : null },
    { parse: parse_revision, input: valid ? index + 1 : `${index + 1}`, expected: valid ? index + 1 : null },
    { parse: parse_decimal_string, input: valid ? decimal : `${decimal}e1`, expected: valid ? decimal : null },
  ];
}).flat();

test("boundary parser probe completes the same 1000 inputs in each of five I/O-free rounds", (t) => {
  let io_attempts = 0;
  function reject_io_for_tests(): never {
    io_attempts += 1;
    throw new Error("unexpected parser I/O");
  }
  t.mock.method(fs, "openSync", reject_io_for_tests);
  t.mock.method(fs, "open", reject_io_for_tests);
  t.mock.method(fs, "readFileSync", reject_io_for_tests);
  t.mock.method(fs, "readFile", reject_io_for_tests);
  t.mock.method(fs.promises, "open", reject_io_for_tests);
  t.mock.method(fs.promises, "readFile", reject_io_for_tests);
  t.mock.method(sqlite, "DatabaseSync", reject_io_for_tests);
  t.mock.method(Socket.prototype, "connect", reject_io_for_tests);
  t.mock.method(Server.prototype, "listen", reject_io_for_tests);
  t.mock.method(globalThis, "fetch", reject_io_for_tests);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.equal(inputs.length, 1000);
  const times: number[] = [];
  for (let round = 0; round < 5; round += 1) {
    const started = performance.now();
    const results = inputs.map(({ parse, input }) => parse(input));
    times.push(performance.now() - started);

    let accepted = 0;
    let rejected = 0;
    for (const [index, result] of results.entries()) {
      const expected = inputs[index]?.expected;
      if (result.kind === "ok") {
        assert.equal(result.value, expected);
        accepted += 1;
      } else {
        assert.equal(expected, null);
        rejected += 1;
      }
    }
    assert.equal(accepted, 500);
    assert.equal(rejected, 500);
    assert.equal(io_attempts, 0);
  }
  const sorted = times.toSorted((left, right) => left - right);
  t.diagnostic(`5 x ${inputs.length}: 500 accepted and 500 rejected per round, ${io_attempts} I/O attempts. `
    + `Median ${sorted[2]?.toFixed(3)} ms, range ${sorted[0]?.toFixed(3)} to ${sorted.at(-1)?.toFixed(3)} ms. `
    + `Rounds (ms): ${times.map((time) => time.toFixed(3)).join(", ")}`);
});
