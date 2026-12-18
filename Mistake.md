# Hrafn engineering decision records

Use this file for targeted incident review and behavior evaluation. Each case
records one decision in its original context. The alternatives are retrospective
judgments. They add no product commitments, release gates, or recurring checks.

## Case index

| Case | Decision under review | Evidence |
| --- | --- | --- |
| [M001](#m001) · P1 | Where to split delivery | Preference storage and adoption, #60 and #62 |
| [M002](#m002) · P2 | Whether a risk implies a support commitment | Model switching, #69 |
| [M003](#m003) · P3 | Which assumptions enter a review brief | Ordinary reminder review and verification |
| [M004](#m004) · P4 | When to commission a fix | Ordinary reminder follow-up assignment |
| [M005](#m005) · P5 | How broadly to verify a change | Mac and Linux full runs |
| [M006](#m006) · P6 | When to repeat a full suite | Recovery and Watch failures, #63 |

**Source and timing.** The local `[arch]hrafn: main dev` trace covers the
2026-12-17 work examined here, from 11:12 to 21:03 in UTC+8. Times below refer
to tool starts or main-branch commits as indicated. The original Chinese
excerpts are searchable in that session. Run counts and elapsed coverage come
from its closing retrospective. Parallel intervals overlap. Coverage includes
required verification and cannot be read as time that could all be saved.

The main branch received ten PRs (#59–#68, including two documentation PRs).
At interruption, #69 remained unmerged. Several configuration features had
partial implementations. None of C1–C5 had passed complete acceptance.

## M001

### P1 · Splitting one user outcome by implementation layer

**Scope.** A user changes a language or time zone and expects the next
conversation to reflect it. The [backend plan](docs/BACKEND_PLAN.md), C1,
requires global defaults, session overrides, and observable effective values.

**Record.** On the main branch, #60 (`9796353`, 12:15) added preference
management. #62 (`2c755bc`, 13:34) applied those preferences to model requests.
The retrospective counted three full runs for each PR.

**Assessment.** The management API was independently testable. Its success
alone did not establish that conversations used the preference. The split
created two release and verification cycles. The record cannot establish how
many runs a combined change would have needed.

**Better decision.** Keep persistence and consumption as separate implementation
steps within one verifiable change when they serve a single outcome. A separate
API release is reasonable when it serves an independent consumer or isolates
a concrete rollout risk.

## M002

### P2 · Turning a real hazard into a new deployment promise

**Scope.** Apply model changes without restarting the whole backend. Preserve
in-flight bindings while authorized and block further use after revocation.
The [upgrade procedure](ops/README.md) starts by stopping old roles and
preserving the old database before restoring an upgraded copy.

**Record.** An old Agent could consume a pending or failed candidate after a
partial upgrade. In the opposite order an old Core could fail to disable the
model. At 18:58 the lead requested “复现并修复双向角色分步升级”. By 20:17 the
review objective read “目标是在线更新模型时能分步升级且准确报告生效版本。”

| #69 revision | Change | Lines added | Lines deleted |
| --- | --- | ---: | ---: |
| `ce376f0` | Initial online configuration change | 464 | 65 |
| `7fc96d3` | Preserve configuration across role upgrades | 284 | 77 |
| `969814c` | Negotiate status across CLI versions | 199 | 40 |

**Assessment.** The two follow-ups added 483 lines across commits, including
tests and documentation. This measures revision volume. It neither measures
net growth nor establishes that all 483 lines were avoidable. The deployment
promise expanded beyond the approved hot-configuration goal.

**Better decision.** Establish whether the hazard can occur on the supported
upgrade path. Where needed, enforce a safe upgrade boundary before unsafe use.
Keep data migration, revocation, and in-flight guarantees intact. Support
mixed versions when a separate commitment requires it.

## M003

### P3 · Carrying an assumption into two independent assignments

**Scope.** The [backend plan](docs/BACKEND_PLAN.md), C5, requires isolation
between topics and continued delivery of authorized critical alerts. Ordinary
reminder preferences were implemented in `e08d0e3` and combined with the model
status changes as `383efe5` on `969814c`.

**Record.** Compare these excerpts from the lead's assignments.

| Time | Assignment | Original wording |
| --- | --- | --- |
| 20:19:05 | Implementation acceptance | “普通提醒按会话生效，关键通知和回复不受影响” and “CLI 和 API 一致，迁移保留旧状态” |
| 20:51:48 | Review | “严格校验新旧角色升级、旧库和 CLI 兼容” |
| 20:51:48 | Independent verification | “重启效果、旧库迁移和旧 CLI↔新 Core” |

**Assessment.** The response gained a required field in
`src/contracts/preferences.ts`. An older strict parser could reject it.
Preserving stored data, maintaining agreement between current clients, and
supporting mixed software versions are distinct commitments. The brief added
the third to both assignments. The evidence shows scope transfer, without
establishing verbatim copying or independent reviewer endorsement.

**Better decision.** Cite C5, describe the response change, and mark the old
client concern as a hypothesis. Ask reviewers to identify the applicable
support commitment or reachable harm before classifying it as a blocker.

## M004

### P4 · Assigning a remedy before establishing its necessity

**Scope.** This is a separate decision in the [same reminder change](#m003).
The lead could investigate a suspected response mismatch without committing
the implementation to a negotiation protocol.

**Record.** At 20:53:08 and 20:53:17 the lead inspected the preferences contract
and old-version behavior. At 20:53:26 it resumed the original developer with
“复现并修复双向读兼容。沿用 #69 协商模式” and the acceptance criterion
“管理查询协议双向生效，升级约束可核实”. This was 98 seconds after dispatching
review and independent verification. Both were still running when checked and
were later interrupted.

**Assessment.** The lead selected a remedy before receiving either report.
The record establishes an additional assignment. It does not establish a
completed compatibility patch, a full reminder regression run, or a reviewer
consensus. The elapsed 98 seconds measure dispatch timing only.

**Better decision.** Apply the same scope test to self-discovered issues as to
review findings. Act immediately on a demonstrated safety risk within scope.
Defer optional compatibility work and continue the original task without
waiting for approval or making every review a prerequisite.

## M005

### P5 · Expanding the verification matrix by default

**Scope.** [Repository instructions](AGENTS.md), Running Tests, require
`mise exec -- pnpm check` before finishing applicable changes. That instruction
alone does not require a full run on every available platform.

**Record.** At 11:40 the lead started local and Linux verification for #60.
At 13:36:11 it launched Mac and Linux checks for #63. The retrospective counted
33 full runs across nine code PRs, including the open #69. At least one suite
was running for about 422 minutes of the 591-minute window. The final interrupted
Linux run contributed elapsed time only and had no passing result.

**Assessment.** Broad verification was a substantial concurrent workload.
Platform-sensitive behavior such as credential permissions can warrant testing
on multiple systems. The aggregate cannot identify which runs were redundant.

**Better decision.** Run required checks. For extra platforms, identify the
specific affected dependency, environment difference, or promised behavior.
Prefer a focused platform check when it can establish the relevant outcome.

## M006

### P6 · Restarting the suite while diagnosing an earlier failure

**Scope.** #63 (`781c82f`) added preference adoption reporting and credential
handling. Recovery behavior and credential safeguards still had to hold.

**Record.** The initial recovery assertion saw `preference_adoption` between
`run_input` and `model_result`. Later Linux failures involved credentials and
Watch timing. Around 15:24:16 the lead issued “按相同权限和完整标准命令重跑 #63
Linux 全检” alongside “查明 Watch 失败位于行情推送、合并还是模型请求阶段”. The
retrospective counted six full runs covering about 90 minutes for #63. This
interval is already included in [M005](#m005).

**Assessment.** Diagnosis did take place. The rerun began before the focused
investigation could inform it. Recovery ordering, permissions, and scheduling
present different hypotheses. A later pass alone cannot explain the first failure.

**Better decision.** Preserve the first failure, compare the event sequence to
the recovery contract, and isolate timing under comparable load. Repeat the
full suite when a change, a diagnostic question, or an outstanding mandatory
check warrants it. Report any remaining uncertainty.

## Calibration case · Necessary financial safeguards

In #67 (`4d4a944`), the parent filled 0.55 units. A protective child filled
0.37. Another pending 0.20 could bring the combined quantity to 0.57. The
synthetic regression held cancellation without a new nonce or outbound cancel.
With 0.18 pending, the total reached exactly 0.55 and the otherwise authorized
case sent one cancellation. See the receipt-linked sibling quantity cases in
[the preflight tests](tests/scenarios/hyperliquid-testnet-approval-preflight.test.ts).

This contrast protects against both unsafe dispatch and blanket refusal. It
establishes the tested synthetic behavior only. Live exchange behavior remains
a separate verification question.
