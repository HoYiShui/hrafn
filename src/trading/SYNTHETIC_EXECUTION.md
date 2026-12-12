# Synthetic execution sizing

Call `calculate_execution(db, item_ref, now)` inside the core write transaction that checks send eligibility. It reads the accepted approval's sealed view and the observations for its account, session, binding, and generation. Core owns enablement, current approval and binding checks, and persistence of the returned `calculation`.

## Minimal case

1. Start an isolated session, confirm a synthetic system version, and bind `demo-empty`.
2. Before presenting an order, append a trusted synthetic observation for that binding. Use `kind='observation'`, `source='synthetic'`, the bound account and session, and `scope_json` with `binding_ref` and `generation`. Supply coherent millisecond `observed_at` and `created_at` timestamps. The test fixture `record_execution_observation_for_tests` writes this shape.
3. Present and approve a single BTC `place` intent with `side: "buy"`, `position_effect: "increase"`, `method: { kind: "market" }`, `quantity: { kind: "absolute", quantity: "0.01", unit: "base" }`, and `protections: []`. Repeat with distinct proposal items and approvals for independent intents.

```json
{
  "positions": [],
  "open_orders": [],
  "margin": { "kind": "known", "value": { "asset": "USDC", "available": "50000" } },
  "execution": { "frozen": false, "combination": "independent", "reducible": [] }
}
```

The `synthetic-btc-market-v1` rule uses a `0.001` BTC base step and a fixed `50000` USDC per BTC for collateral sizing. One `0.01` BTC intent requires `500` USDC. Fifty such intents would require `25000` USDC at that rule price. The simulator sizing price is a fixed test convention. Settlement prices come from simulator observations. The account observation supplies available collateral after venue holds. The decision uses only that account's collateral and creates no local balance reservations.

The observation at sealing must have been recorded strictly before `sealed_at`. Both the sealing and current observations have a maximum age of 30 seconds at their respective use times. Refresh by appending a new observation with actual synthetic facts and a new timestamp. A material change in the approved market's positions or available collateral requires a new view. The generic session seed, another account's funds, and free text do not supply execution facts.

The current simulator submission shape cannot express protection orders. Approval requiring any protection blocks before submission. The simulator's `fail_protection` fault tests how reconciliation reports a protection failure from the venue. Cancellation, limit, and trigger execution are also outside this sizing rule.
