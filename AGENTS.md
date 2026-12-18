# Repository Instructions

## Model-Specific Engineering Guidelines

### Astra

If you are an Astra model (e.g. `gpt-6.3-astra`), or your
assignment explicitly requires the Astra guidelines, read
and follow [AGENTS_DEV_ASTRA.md](AGENTS_DEV_ASTRA.md)
before planning, designing, delegating, implementing,
reviewing, or testing code.

- Apply KISS, YAGNI, and risk-proportional engineering.
- Preserve the original requirements across delegation.
- Revalidate assumptions before expanding implementation scope.
- After context compaction or task resumption, reload the
  guidelines if they are no longer available in context.

When delegating to a known Astra subagent, explicitly instruct
it to read and follow `AGENTS_DEV_ASTRA.md`.

Use explicit runtime model information when available.
Do not infer your identity from a parent agent.

In a primary Alma session, if your model identity is unknown
and `ALMA_THREAD_ID` is available, check the configured thread
model once using `alma thread info "$ALMA_THREAD_ID" --json`.
If the `model` field contains `gpt-6.3-astra`, read and follow
`AGENTS_DEV_ASTRA.md` as directed above.

Subagents must not use the parent thread's model to identify
themselves. If identity remains unknown, continue without
interrupting the user.

## Development Standards

- Before you first design, add, rename, or review a function that expresses a
  domain operation in a task, read and follow the full "Function Naming Standard"
  section in `AGENTS_DEV.md`.
- Before creating or splitting production modules or large test files, read and
  follow "TypeScript And Rust Module Size" in `AGENTS_DEV.md`.
- Before creating a commit, read and follow the full "Commit Message Standard"
  section in `AGENTS_DEV.md`.

## Terminology

- Use the terms in `docs/glossary.md` in code, docs, config, and commit
  messages. Do not introduce a synonym for a term it defines; when touching
  code that uses a name the glossary lists as replaced, prefer the canonical
  term in new code.

## Privacy And Live Trading Safety

- Keep real personal accounts, wallet addresses, exchange account IDs, and
  identifying details of real-money incidents out of checked-in code, comments,
  fixtures, docs, and commit messages. Use synthetic aliases or sanitized samples
  that preserve the behavior under test.
- Never put API keys, secrets, or internal auth tokens in source files, fixtures,
  logs, docs, or commit messages. Redact credentials from captured requests and
  responses before using them as test data.
- Do not call live exchange order-entry, cancel, or other private write endpoints
  during development or testing without explicit user authorization. Access to
  credentials does not grant permission to trade.

## Running Tests

- Before finishing a code, schema, contract, or build-configuration change, run
  `mise exec -- pnpm check`. Do not rely on bare system `node` or `pnpm` versions.
- Changes touching only Markdown or code comments may skip that check unless
  tests or runtime code load the changed content. Check local links and anchors
  when moving or editing document references.
- Report what was verified. Schema, mock, or replay tests do not prove real
  exchange authentication, TP/SL behavior, Telegram delivery, or power-loss
  durability.

## Schema, Contract, And Parser Changes

- Before modifying `src/store/schema.sql`, `src/contracts/protocols.ts`, or an
  exchange or Telegram parser, check whether tests capture the current behavior
  affected by the change. Add missing baseline coverage before changing it.
- When changing constraints, parsers, or scenario fixtures, review the resulting
  output diffs as an independent reviewer would. Account for changed rows,
  statuses, and error outcomes; resolve unexplained fixture churn before finishing.
- Do not relax TypeScript strictness or weaken SQLite constraints or triggers
  merely to make tests pass. An intentional constraint change must follow the
  agreed behavior and include tests for the guarantees it changes or preserves.

## Runtime And Data Boundaries

- SQLite does not enforce process isolation. The `agent` role must not hold
  exchange credentials or call exchange adapters directly, including when roles
  share a development process.
- The `reconciler` role must work while `core` is offline. It may use independently
  authorized query credentials and persist reconciled facts, but must have no
  order-submission or automatic resubmission path.
- Never route prices, quantities, fees, ratios, or costs through JavaScript
  `number` for intermediate math before converting back to `DecimalString`.
- Do not introduce local `Position` entities or balance reservation ledgers.
  Exchange observations provide position and available-funds facts; persist their
  source and observation time without presenting stale or unknown values as current.
