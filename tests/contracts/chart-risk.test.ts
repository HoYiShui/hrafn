import assert from "node:assert/strict";
import { test } from "node:test";
import { get_discussion_position_metrics } from "../../src/context/chart-drawings.js";
import { discussion_attachment } from "../../src/contracts/session-dialogue.js";

test("chart discussion keeps decimal distances and omits invalid R without shifting annotation indices", () => {
  const start_ms = 1_800_000_000_000;
  const end_ms = start_ms + 3_600_000;
  for (const [instrument, direction, entry, stop_loss, take_profit, risk_per_unit, reward_per_unit, reward_to_risk] of [
    ["BTC", "long", "51200", "51100", "51401", "100", "201", "2.01"],
    ["BTC", "short", "50000", "51000", "48995", "1000", "1005", "1.01"],
    ["ETH", "long", "800.01", "799.98", "800.06", "0.03", "0.05", "1.67"],
    ["SOL", "short", "8.1234", "8.1237", "8.123", "0.0003", "0.0004", "1.33"],
  ] as const) {
    const mark = { direction, entry, stop_loss, take_profit, start_ms, end_ms };
    const discussion = discussion_attachment.parse({ venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual",
      instrument, interval: "1h", as_of_ms: end_ms, annotations: [mark] });
    for (const invalid of [{ ...mark, stop_loss: entry }, { ...mark, take_profit: entry },
      { ...mark, stop_loss: take_profit, take_profit: stop_loss }]) {
      const mixed = { ...discussion, annotations: [invalid, mark] };
      assert.equal(discussion_attachment.safeParse(mixed).success, false);
      assert.deepEqual(get_discussion_position_metrics(mixed), [
        { annotation_index: 1, risk_per_unit, reward_per_unit, reward_to_risk },
      ]);
    }
  }
});
