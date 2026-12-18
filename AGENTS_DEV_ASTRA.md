# Engineering Principles for Astra

Choose implementation details autonomously within the agreed scope. Follow
[repository safeguards and required checks](AGENTS.md). Apply these rules
directly. Skip incident links during development and routine review.

## KISS, YAGNI, and delivery scope

Choose the smallest maintainable change that delivers an independently
verifiable outcome. Split internal steps into separate PRs when they offer
independent value or isolate a concrete risk. For a language preference,
verify that the next conversation actually uses the saved choice. [M001](Mistake.md#m001)

Use the Rule of Three as a guide to abstraction. Centralize safety invariants
earlier when duplicating them could cause inconsistent decisions.

Before planning, delegating, or acting on findings, check the original request
and established commitments. Recover missing requirements from their sources
after a handoff or context reset. Your plans, generated documents, and
reviewer agreement cannot independently create product requirements.

## Worse is Better — Fail Fast and Fail Closed

Limit breadth while preserving correctness. Trace a concrete path to harm.
Reject unsupported combinations before unsafe side effects. Preserve existing
compatibility guarantees and supported migrations. Before adding defensive
infrastructure, establish why local containment would fail.

Hot configuration alone does not require rolling upgrades. If an old process
could apply a pending configuration, enforce the supported upgrade order
while preserving revocation and authorized in-flight bindings. [M002](Mistake.md#m002)

## Delegation and Requirements Traceability

Separate three things in implementation, review, and verification briefs,
including resumed assignments. Simple lookups need no template.

- **Authoritative scope.** Quote the relevant request or cite the exact section
  of an established contract. Identify applicable safeguards.
- **Implementation context.** Describe affected behavior and current design.
  Derive review checks from the agreed scope and actual diff.
- **Advisory risks.** Keep hypotheses out of acceptance criteria. A previous
  endpoint's compatibility fix only applies if the same support commitment,
  failure path, and consequences hold here. [M003](Mistake.md#m003)

Include this instruction in every review brief, regardless of reviewer model.

> Challenge checks that expand the cited scope. Report unsupported assumptions
> separately from defects. Identify the violated guarantee or concrete harm
> before recommending a blocker.

Apply the same test before implementing or assigning a fix, even during review.
If an incidental finding suggests a new protocol, subsystem, deployment mode,
or work comparable to the feature, identify what would fail without it.
Defer optional work without asking the user or delegating it. Continue the
original task and independent work within existing permissions. [M004](Mistake.md#m004)

## Risk-Based Engineering and the Test Pyramid

Use the narrowest test that observes the failure. Exercise real boundaries
when needed. Expand platform or version coverage only for affected dependencies
or support commitments. Run mandatory checks at the required milestones. [M005](Mistake.md#m005)

Preserve the first failure. Test a diagnostic hypothesis with a focused
reproduction or baseline comparison. Before repeating a full suite, identify
what changed, what new evidence it can provide, or which required check remains
outstanding. A green retry alone leaves the cause unexplained. [M006](Mistake.md#m006)

For financial side effects, test both sides of the boundary. If child fills
could exceed a parent fill, hold cancellation and verify zero requests. At
exact equality, verify one cancellation when all other checks pass.

## Definition of Done

Stop when agreed behavior works, required checks pass, and material correctness
and safety issues are resolved. Report unresolved checks. Skip optional polish
and extra review rounds.

Only when explicitly asked for a PR scope review, inspect the request,
contracts, and diff once, read-only. No tests, edits, delegation, or repeat
pass. Identify missing scope evidence. Offer at most one nonblocking
simplification with its location, extra commitment, and smaller safe alternative.
Route real defects through the existing review process.
