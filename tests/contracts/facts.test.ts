import assert from "node:assert/strict";
import test from "node:test";
import { MarketBook, parse_market } from "../../src/adapters/exchanges/market.js";
import { parse_exchange_json } from "../../src/adapters/exchanges/wire.js";
import { parse_json_with_unique_keys } from "../../src/contracts/strict-json.js";

test("host JSON rejects duplicate decoded keys without merging sibling objects", () => {
  assert.throws(() => parse_json_with_unique_keys(String.raw`{"a":[{"p":1,"\u0070":1}]}`), SyntaxError);
  assert.deepEqual(parse_json_with_unique_keys('[{"p":1},{"p":2}]'), [{ p: 1 }, { p: 2 }]);
});

const now = 1797080011000;
const precise = "1.00000000000000000000000000000000000000000000000000100";
function hl(time: number | undefined, px = precise, ws = false) {
  const data = `{"coin":"BTC",${time === undefined ? "" : `"time":${time},`}"levels":[[{"px":${px},"sz":0.0100}],[{"px":"3","sz":"2"}]]}`;
  return parse_market("hyperliquid", ws ? "ws" : "rest", ws ? `{"channel":"l2Book","data":${data}}` : data);
}
function bp(time: string, id = "9007199254740993") {
  return parse_market("backpack", "rest", `{"timestamp":${time},"lastUpdateId":${id},"bids":[["2","1"],["1","1"]],"asks":[["4","2"]]}`);
}
function backpack_snapshot(bids: string[], asks: string[], timestamp = "1797080010999998") {
  return parse_market("backpack", "rest", JSON.stringify({ timestamp, lastUpdateId: "10",
    bids: bids.map(price => [price, "1"]), asks: asks.map(price => [price, "2"]) }));
}
function delta(id: string, time = "1797080010999999", size = "0.0000") {
  return parse_market("backpack", "ws", `{"stream":"depth.1000ms.BTC_USDC","data":{"e":"depth","s":"BTC_USDC","T":${time},"E":1797080012000000,"U":${id},"u":${id},"b":[["2.0","${size}"]],"a":[]}}`);
}

test("exchange JSON preserves finance lexemes and rejects ambiguous keys and invalid books", () => {
  assert.deepEqual(parse_exchange_json(`[${precise},-0,9007199254740993]`), [precise, "-0", "9007199254740993"]);
  for (const value of [String.raw`{"p":1,"\u0070":1}`, '{"__proto__":{"p":1}}', '{"px":1', '[01]']) {
    assert.throws(() => parse_exchange_json(value));
  }
  for (const px of ["0", "-1", "1e0", "4"]) assert.throws(() => hl(now, px));
  assert.throws(() => hl(now * 1000));
  assert.throws(() => bp(String(now)));
});

test("REST, WS and disconnected generations share a source watermark, never an arrival timestamp", () => {
  const book = new MarketBook("hyperliquid");
  const first = book.start();
  book.record(first, hl(now - 1, precise, true), now);
  book.record(first, hl(now - 2, "2"), now + 1);
  book.record(first, hl(now - 1), now + 2);
  assert.equal(book.get(now + 3).observed_at_ms, now);
  assert.equal(book.get(now + 3).quote?.bid.price, precise);
  assert.equal(book.get(now + 3).quote?.bid.quantity, "0.0100");
  assert.equal(book.get(now + 29999).status, "current");
  assert.equal(book.get(now + 30000).status, "stale");
  book.disconnect(first);
  const second = book.start();
  book.record(first, hl(now + 1, "2", true), now + 1);
  book.record(first, hl(now + 2, "2"), now + 2);
  book.record(second, hl(now - 1), now + 3);
  assert.equal(book.get(now + 3).status, "stale");
  book.record(second, hl(now), now + 4);
  book.disconnect(first);
  assert.equal(book.get(now + 4).status, "current");
  book.record(second, hl(now, "2", true), now + 5);
  book.record(second, hl(now), now + 6);
  assert.equal(book.get(now + 6).status, "unknown");
  book.record(second, hl(now + 1), now + 7);
  assert.equal(book.get(now + 7).status, "current");
});

test("Backpack REST rejects invalid depth with either bid order", () => {
  const invalid_depths: [bids: string[], asks: string[]][] = [
    [["1", "2", "4"], ["3", "5"]],
    [["1", "2", "3"], ["3.0", "5"]],
    [["1", "2", "2.00", "3"], ["4", "5"]],
    [["1", "3", "2", "4"], ["5", "6"]],
    [["1", "2", "3"], ["4", "4.00"]],
    [["1", "2", "3"], ["4", "6", "5"]],
    [["1", "2", "3"], ["6", "5", "4"]],
  ];
  for (const [bids, asks] of invalid_depths) {
    assert.throws(() => backpack_snapshot(bids, asks), /Invalid depth snapshot/);
    assert.throws(() => backpack_snapshot([...bids].reverse(), asks), /Invalid depth snapshot/);
  }
});

test("missing and future source times never mature into fresh facts", () => {
  for (const frame of [hl(undefined), hl(now + 1), bp("1797080011000001"),
    backpack_snapshot(["1", "2"], ["4", "5"], "1797080011000001")]) {
    const book = new MarketBook(frame.exchange);
    book.record(book.start(), frame, now);
    assert.equal(book.get(now + 10).status, "unknown");
  }
  const book = new MarketBook("backpack");
  book.record(book.start(), bp("1797079980999999"), now);
  assert.equal(book.get(now).status, "stale");
});

test("Backpack ignores REST-covered deltas and still rejects conflicting applied deltas", () => {
  const book = new MarketBook("backpack");
  const generation = book.start();
  book.record(generation, bp("1797080010999998", "10"), now);
  book.record(generation, delta("10"), now);
  assert.equal(book.get(now).quote?.bid.price, "2");
  book.record(generation, delta("11"), now);
  assert.equal(book.get(now).quote?.bid.price, "1");
  book.record(generation, delta("11", "1797080010999998", "3"), now);
  assert.equal(book.get(now).status, "unknown");
  book.record(generation, delta("11"), now);
  assert.equal(book.get(now).quote, null);
});

test("Backpack hides an old quote when a newer deletion has an older timestamp", () => {
  const book = new MarketBook("backpack");
  const generation = book.start();
  book.record(generation, bp("1797080011000000", "10"), now);
  assert.equal(book.get(now).quote?.bid.price, "2");
  book.record(generation, delta("11"), now);
  assert.equal(book.get(now).quote, null);
  book.record(generation, bp("1797080011001000", "11"), now + 1);
  assert.equal(book.get(now + 1).status, "current");
});

test("Backpack remembers a seen gap across reconnects until a snapshot covers it", () => {
  const book = new MarketBook("backpack");
  const first = book.start();
  book.record(first, bp("1797080010999998", "10"), now);
  book.record(first, delta("12"), now);
  assert.equal(book.get(now).status, "stale");
  book.disconnect(first);
  const next = book.start();
  book.record(next, bp("1797080011000000", "11"), now);
  assert.equal(book.get(now).quote, null);
  book.record(next, bp("1797080011001000", "12"), now + 1);
  assert.equal(book.get(now + 1).status, "current");
});

test("Backpack needs a fresh snapshot after expiry, including after clock rollback", () => {
  for (const observe_expiry of [true, false]) {
    const book = new MarketBook("backpack");
    const generation = book.start();
    book.record(generation, bp("1797080010999998", "10"), now);
    assert.equal(book.get(now).status, "current");
    if (observe_expiry) {
      assert.equal(book.get(now + 30000).status, "stale");
      assert.equal(book.get(now).status, "stale");
      book.record(generation, bp("1797080010999998", "10"), now);
      assert.equal(book.get(now).status, "stale");
    }
    book.record(generation, delta("11", "1797080041000000"), now + 30000);
    assert.equal(book.get(now + 30000).quote, null);
    book.record(generation, bp("1797080041000000", "11"), now + 30000);
    assert.equal(book.get(now + 30000).status, "current");
    book.record(generation, delta("12", "1797080041000000"), now + 30000);
    assert.equal(book.get(now + 30000).quote?.bid.price, "1");
  }
});

test("Backpack rejects conflicting full snapshots at the same sequence", () => {
  const book = new MarketBook("backpack");
  const generation = book.start();
  const first = bp("1797080010999998", "10");
  book.record(generation, first, now);
  assert.equal(book.get(now).status, "current");
  book.record(generation, backpack_snapshot(["1", "2"], ["4"]), now);
  assert.equal(book.get(now).status, "current");
  book.record(generation, { ...first, bids: first.bids.slice(1) }, now);
  assert.equal(book.get(now).status, "unknown");
  book.disconnect(generation);
  const next = book.start();
  book.record(next, bp("1797080011000000", "10"), now);
  assert.equal(book.get(now).status, "unknown");
  book.record(next, bp("1797080011000000", "11"), now);
  assert.equal(book.get(now).status, "current");
});

test("Backpack applies contiguous changes to depth, requires a snapshot after gaps and reconnects", () => {
  const book = new MarketBook("backpack");
  const generation = book.start();
  const change = delta("9007199254740994");
  book.record(generation, change, now);
  assert.equal(book.get(now).status, "unknown");
  book.record(generation, bp("1797080010999998"), now);
  book.record(generation, change, now);
  book.record(generation, change, now + 5);
  assert.equal(book.get(now + 5).source_time_us, "1797080010999999");
  assert.equal(book.get(now + 5).observed_at_ms, now);
  assert.equal(book.get(now + 5).quote?.bid.price, "1");
  assert.equal(book.get(now + 5).quote?.ask.price, "4");
  assert.equal(book.get(now + 5).status, "current");
  book.record(generation, delta("9007199254740996", "1797080011000000"), now);
  assert.notEqual(book.get(now).status, "current");
  book.record(generation, delta("9007199254740995"), now);
  assert.notEqual(book.get(now).status, "current");
  book.disconnect(generation);
  const next = book.start();
  book.record(next, delta("9007199254740997"), now);
  assert.notEqual(book.get(now).status, "current");
  book.record(next, bp("1797080011000001", "9007199254740998"), now + 1);
  assert.equal(book.get(now + 1).status, "current");
});
