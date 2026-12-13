# Synthetic execution sizing

Call `calculate_execution(db, item_ref, now)` inside the core write transaction that checks send eligibility. It reads the accepted approval's sealed view and the observations for its account, session, binding, and generation. Core owns enablement, current approval and binding checks, and persistence of the returned `calculation`.

## Minimal case

1. Start an isolated session, confirm a synthetic system version, and bind `demo-empty`.
2. Before presenting an order, run `facts <session_ref> --refresh` on the enabled simulator. Core records a synthetic observation for the binding. Use `kind='observation'`, `source='synthetic'`, the bound account and session, and `scope_json` with `binding_ref` and `generation`. Supply coherent millisecond `observed_at` and `created_at` timestamps. The test fixture `record_execution_observation_for_tests` writes this shape.
3. Present and approve a single BTC `place` intent with `side: "buy"`, `position_effect: "increase"`, `method: { kind: "market" }`, `quantity: { kind: "absolute", quantity: "0.01", unit: "base" }`, and `protections: []`. Repeat with distinct proposal items and approvals for independent intents.

```json
{
  "positions": [],
  "open_orders": [],
  "margin": { "kind": "known", "value": { "asset": "USDC", "available": "50000" } },
  "execution": { "frozen": false, "combination": "independent", "reducible": [] }
}
```

The `synthetic-market-v1` rules use fixed sizing prices in USDC. BTC uses a `0.001` base step at `50000`, ETH uses `0.01` at `2500`, and SOL uses `0.1` at `100`. An increase of `0.01` BTC requires `500` USDC. The simulator reports execution prices separately. A proportional reduction needs a positive source position, a matching version and an explicit floor policy. The execution quantity must fit the venue's current reducible amount. Absolute sizes must already align to the step.

The sealed view pins the original account observation reference and revision. An observation present at sealing can share its millisecond. Older views without that field require an observation strictly earlier than `sealed_at`. The original observation must be at most 30 seconds old at sealing. It remains the comparison point for account changes, and an explicit correction invalidates it.

Core checks approval, binding generation, and current account facts at preparation and again before granting dispatch. The current observation and any proportional quantity basis must each be at most 30 seconds old when sending. The send deadline is the earliest of lease expiry and the first stale millisecond for either required observation. A fixed quantity can be confirmed more than 30 seconds after sealing if the original approval still applies and the fresh account facts support execution.

The current observation supplies available collateral after venue holds. A new view is needed for changes outside the approved scope. An independent increase can still proceed after the venue accounts for earlier submissions, subject to the latest available balance and direction checks. A changed position underlying a reduction stops execution. The generic session seed, another account's funds, and free text do not supply execution facts.

Core handles the two demo accounts independently. Within a combination it checks the latest sealed membership and the original approval. Each successor waits for a fresh observation of its predecessor’s effects. A verified rejection or a cancellation without fills needs a fresh observation but leaves no balance change. Corrections, unrelated positions or unexplained changes in collateral block execution. Conflicting directions, unresolved relationships and active arrangements without a supported calculation block execution. No local balance reservation is created.

The current simulator submission shape cannot express protection orders. Approval requiring any protection blocks before submission. The simulator's `fail_protection` fault tests how reconciliation reports a protection failure from the venue. Cancellation, limit, and trigger execution are also outside this sizing rule.
