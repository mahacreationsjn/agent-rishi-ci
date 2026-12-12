# F11 Team Engine & Decision Intelligence Technical Design

> **Status:** Locked in Repository (`main` baseline `6899a81`)  
> **Prerequisites Verified:** `F10b2` (PR #43–#47, #68), `F10b3` (PR #48), and `F10b4` (PR #49 — `budgets.enforce` enabled by default) are merged on `main`.  
> **Scope:** Align the user's autonomous Decision Intelligence + Software Factory workflow with the existing `PlanningService`, `TeamService`, `UsageService`, and `FactoryService` on `main`.

---

## 1. Executive Summary & Scope Split

Agent Rishi separates two workflows with distinct orchestration and billing controls while sharing the same runtime and security boundary:

1. **Decision Intelligence (F11 Team Engine & Extensions):**
   - Multi-model Idea Validation (**3 independent model families** executed in parallel) -> Findings Aggregation -> Evidence-backed Business Research -> Independent Plan Review via **Sarvam AI BYOK** (`sarvam-ai`) -> bounded Revision Loop (max 2 cycles) -> **Owner Decision Gate** (explicit Plan Approval) -> **GitHub Issue Handoff**.
2. **Software Factory (Existing Pipeline — Keep Stable):**
   - Trusted GitHub Issue Intake -> Spec Analysis & optional **Factory Spec Approval** (`Approve specs before building`) -> Builder Implementation -> Independent Cross-Model PR Review -> GitHub CI Verification -> **Manual Merge Gate** (`auto-merge` OFF) -> 30-second GitHub Sync -> Next Issue.

> [!IMPORTANT]
> The existing Software Factory (`apps/server/src/services/factory/`) MUST NOT be re-architected. F11 outputs **GitHub Issues** with idempotency markers (`taskMarker`) that feed the existing Factory intake cleanly.

---

## 2. Baseline on `main` vs Remaining Gaps

### 2.1 Already Built on `main`

| Component | Current Implementation on `main` | Status |
|---|---|---|
| `opencode serve --stdio` | `packages/providers/src/opencode/server.ts`, `client.ts` | **Built — keep unchanged** |
| `rishi-connection` Loopback Proxy | `packages/providers/src/opencode/connection-proxy.ts` | **Built — keep unchanged** |
| `SarvamAI Connection` | `sarvam-ai` provider on `opencode` harness (`packages/contracts/src/connections.ts`) | **Built — continue using** |
| `RoutingService` | Role fallback lists (`apps/server/src/services/models/routing.ts`) | **Built (F8a/F8b)** |
| `F10b2–F10b4` Budget Enforcement | Held intents, release sweep, `budgets.enforce` ON by default | **Built — merged** |
| `TeamService` & `PlanningService` | `apps/server/src/services/teams/team-service.ts`, `planning-service.ts`, `BUILT_IN_PLANNING_TEAM` (`packages/contracts/src/planning-team.ts`) | **Built (sequential steps, review loop, `owner_approval`, `taskMarker` GitHub issue handoff)** |
| `FactoryService` Reviewer Selection | `apps/server/src/services/factory/reviewer-choice.ts` forwards `tuning.reviewerModel` when `reviewerProvider !== "auto"` | **Built — needs E2E OpenCode test** |

### 2.2 Remaining Gaps to Build for Decision Intelligence

1. **Parallel Multi-Model Validation (`TeamService` / `PlanningService`):** Current team/planning steps run sequentially. Add a parallel validation step/stage that fans out 3 `readOnly` OpenCode sessions across 3 distinct runtime model families (e.g., GPT, Claude, GLM from live catalog) and aggregates `Evidence`, `Assumptions`, `Confidence`, and `Disagreements`.
2. **Research Evidence Persistence:** Extend planning research reports to persist structured Web Search evidence (`URL`, `date`, `source`, `claim` linkage) before advancing to review.
3. **Dedicated Sarvam Review Role & 2-Cycle Cap:** Configure/support binding the review role to `sarvam-ai` BYOK with a strict 2-cycle revision cap (`roundsPerCycle` / cycle escalation to Owner Decision Gate).
4. **Fail-Closed `unpriced` Model Guard:** `apps/server/src/services/usage/prices.ts` currently returns `{ costUsd: 0, costSource: "unpriced" }`. Paid dispatch to `unpriced` models (lacking both reported USD cost and a `ModelPrice` entry) MUST fail closed before dispatch.
5. **Budget Safety Margin & Combined INR+USD Dashboard:** Enforce `$8.00` premium escalation stop and `$9.00` local stop below Zen's `$10.00` workspace cap (Auto-reload OFF), and display Sarvam INR + USD separately from Zen USD.
6. **Reviewer Model Resolution End-to-End Test:** Lock an automated test verifying `FactoryTuning` (`reviewerProvider: "opencode"`, `reviewerModel: "<Model-B>"`) -> `reviewer-choice.ts` -> `OpenCodeSession` -> `usage_ledger` records Builder (`<Model-A>`) and Reviewer (`<Model-B>`) separately.

---

## 3. Architecture & Policy Specifications

```mermaid
flowchart LR
    AR["Agent Rishi Server & Model Router"] -->|"role + connection / sign-in + runtime model ID"| RUN["Runner (packages/providers)"]
    RUN -->|"opencode serve --stdio (127.0.0.1)"| OC["OpenCode v2 Runtime (HTTP + SSE)"]
    OC -->|"sign-in:opencode (Zen credentials)"| ZEN["OpenCode Zen Gateway (Pay-as-you-go, $10 cap, Auto-reload OFF)"]
    OC -->|"rishi-connection/<model> via loopback proxy"| PROXY["startConnectionProxy (127.0.0.1/<secret>)"]
    PROXY -->|"Authorization: Bearer <Vault key>"| SARVAM["Sarvam AI BYOK Endpoint (Separate Sarvam Billing)"]
    AR -->|"GitHub Issues (taskMarker idempotency)"| SF["Existing Software Factory Loop"]
    SF -->|"Builder (OpenCode Zen) + Reviewer (Different Model Family)"| OC
```

### 3.1 Functional Requirements

| ID | Requirement | Details |
|---|---|---|
| **FR-1** | **Independent Validator Team** | Run 3 independent model calls **in parallel** across 3 **distinct model families** from the runtime OpenCode catalog on the same prompt/rubric, with no cross-talk during execution. |
| **FR-2** | **Validation Aggregator** | Normalize all 3 validator outputs into a structured report requiring **Evidence**, **Assumptions**, **Confidence**, and **Explicit Disagreements**. |
| **FR-3** | **Business Research Engine** | Execute viability research using tool-capable OpenCode model(s), persisting **URL**, **date**, **source name**, and **claim-to-evidence mapping**. |
| **FR-4** | **Sarvam Review Engine** | Submit the synthesized business + implementation plan to **Sarvam AI BYOK** (`sarvam-ai`) for independent review. |
| **FR-5** | **Bounded Revision Loop** | Feed Sarvam feedback back to the Planner; **hard cap = 2 review cycles**, escalating unresolved disagreements to the owner. |
| **FR-6** | **Two-Stage Approval Gates** | **Gate 1 (Owner Decision Gate):** F11 pauses until explicit owner decision (`Approve`, `Reject`, `Request Revision`) on the versioned plan. **Gate 2 (Factory Spec Approval):** Existing Software Factory `Approve specs before building` pauses before coding. |
| **FR-7** | **GitHub Issue Handoff** | Convert *only* an owner-approved plan version into GitHub Issues using idempotency markers (`taskMarker(runId, taskKey)` in `planning-issues.ts`). |
| **FR-8** | **Cross-Model PR Review** | Software Factory supports `reviewerProvider: "opencode"` with an explicit `reviewerModel` from a different model family than the Builder, verified end-to-end. |

### 3.2 Budget Safety Margin & Soft Allocation (`$10` Zen Baseline)

OpenCode Zen rejects *new* requests with HTTP `429` once its limit is hit, while **in-flight requests finish and still bill**.

| Control Layer | Threshold | Scope & Behavior |
|---|---|---|
| **OpenCode Zen Upstream Limit** | `$10.00 / month` | External hard cap on Zen **Workspace**; **Auto-reload MUST be OFF**; verify across all members/connections/keys |
| **Agent Rishi Local Hard Stop** | `$9.00 / month` | `$1.00` buffer for in-flight requests; blocks all new paid Zen calls |
| **Premium Model Escalation Stop** | `$8.00 / month` | Above `$8.00`, block/downgrade expensive model tiers |
| **Sarvam AI BYOK Tracking** | Separate account | Tracked on `connection:<sarvamId>`; Combined Dashboard shows **both INR and USD**, never reducing Zen `$10.00` |

**Internal Monthly Soft Allocation (`$10.00` Zen):**
- 3 Independent Validators: `$1.00`
- Business Research: `$1.00`
- Plan Revision (max 2 cycles): `$0.50`
- Software Factory Coding: `$6.00` (experimental baseline; measure on small scoped tasks first)
- QA + PR Review: `$0.50`
- Emergency Reserve: `$1.00`

### 3.3 Fail-Closed Pricing & Timeout Accounting Policy

| Condition | Recorded Ledger Behavior | Budget Gate Decision |
|---|---|---|
| OpenCode / provider reports `costUsd` | Record `costSource: "reported"` | Evaluated against `$8` / `$9` / stage limits |
| No reported cost, `ModelPrice` exists | Compute from tokens (`costSource: "estimated"`) | Evaluated against `$8` / `$9` / stage limits |
| No reported cost AND no `ModelPrice` (`unpriced`) | Mark `unpriced` | **FAIL-CLOSED: Block paid request** before dispatch until `ModelPrice` override is configured |
| SarvamAI reports INR cost | Convert INR -> USD via configured FX rate | Tracked in Sarvam budget & Combined Dashboard (separate from Zen) |
| Timeout / Lost Reply / Disconnect | Record `pending` / `estimated` worst-case reservation | Prevents infinite retries from bypassing budget cap |

---

## 4. Implementation Order (Remaining Work)

1. **Hardening & Budget Guards:** Fail-closed `unpriced` model pre-dispatch guard, `$8` / `$9` safety margin controls, Sarvam INR+USD dashboard isolation, and E2E `reviewerModel` resolution test (`reviewer-choice.ts` -> `OpenCodeSession` -> `usage_ledger`).
2. **Parallel Validation & Aggregator (`F11.1`):** 3 parallel `readOnly` OpenCode sessions across distinct runtime model families + structured Aggregator.
3. **Research Evidence Persistence (`F11.2`):** Enforce structured `URL`, `date`, `source`, `claim` evidence storage.
4. **Sarvam Review & 2-Cycle Cap (`F11.3`):** Bind Sarvam BYOK review + strict 2-cycle cap + owner escalation.
5. **Decision Gate & Idempotent Handoff Verification (`F11.4`–`F11.6`):** Verify stale-approval `409` refusal, `taskMarker` duplicate prevention, and full Factory integration.
6. **End-to-End Acceptance Suite (`F11.7`):** Execute AT-1 through AT-12 below.

---

## 5. Acceptance Criteria & Test Cases

### 5.1 Pre-Implementation Verification: Reviewer Model Resolution

1. Save `reviewerProvider: "opencode"` and `reviewerModel: "<Model-B>"` in `FactoryTuning`; verify persistence across reload/restart.
2. Builder completes PR on `opencode` using `<Model-A>`.
3. `pickReviewer()` (`reviewer-choice.ts`) returns `{ wait: false, provider: "opencode", model: "<Model-B>" }`.
4. `OpenCodeSession` receives `<Model-B>` on session open.
5. `usage_ledger` records Builder under `<Model-A>` and Reviewer under `<Model-B>` in separate rows.

### 5.2 Acceptance Test Matrix

| Test ID | Scenario | Expected Outcome |
|---|---|---|
| **AT-1** | **3-Model Parallel Validation** | All 3 distinct model families launch concurrently; Aggregator lists `Evidence`, `Assumptions`, `Confidence`, `Disagreements`. |
| **AT-2** | **Partial Validator Failure** | 1 of 3 validators fails/times out -> failure & partial cost recorded; retry is idempotent without duplicating completed runs. |
| **AT-3** | **Sarvam Revision Cap (Max 2)** | Planner revises up to 2 cycles; 3rd cycle stops and escalates to Owner Decision Gate. |
| **AT-4** | **Stale Approval & Bypass Guard** | Approving an older plan version after revision returns `409`; GitHub Issue Handoff fails closed if `status !== "approved"`. |
| **AT-5** | **Owner Approval & Duplicate Handoff** | No issues created before Owner Approval; retry creates zero duplicate GitHub issues (`taskMarker`). |
| **AT-6** | **Unpriced Model Fail-Closed** | Dispatching paid call to a model without reported cost or `ModelPrice` is blocked before runner dispatch. |
| **AT-7** | **Budget Safety Margin & Escalation** | Crossing `$8.00` blocks/downgrades premium escalation; crossing `$9.00` halts Zen paid calls while Sarvam stays isolated. |
| **AT-8** | **Timeout / Unknown Usage** | Runner timeout reconciles via `operation.status` and holds pending/estimated cost reservation. |
| **AT-9** | **Full Pipeline through Manual Merge** | Approved Plan -> GitHub Issues -> Factory Spec Approval -> Coding -> Cross-model PR Review -> CI Green -> Manual Merge -> 30s Sync. |
| **AT-10** | **Zen `$10` Workspace Limit Scope** | Verify Zen `$10.00` Workspace cap applies across all members/connections/keys with Auto-reload OFF. |
| **AT-11** | **Combined Dashboard INR + USD** | Displays Sarvam INR + USD alongside Zen USD without subtracting Sarvam spend from Zen `$10.00`. |
| **AT-12** | **Research Evidence Persistence** | Business Research persists non-empty **URL**, **date**, **source**, and **claim linkage** before advancing to Sarvam Review. |

---

## 6. Coding Agent Implementation Constraints

1. **Preserve OpenCode Server Lifecycle:** Do not alter `opencode serve --stdio` process isolation, password generation, or `stdin`-close teardown (`packages/providers/src/opencode/server.ts`).
2. **Preserve Loopback Proxy Security:** Do not expose BYOK Vault keys (`sarvam-ai`, `openai-compatible`) in OpenCode `env`, `OPENCODE_CONFIG_CONTENT`, shell tools, or MCP child environments (`opencode/connection-proxy.ts`).
3. **Retain All Provider Runners:** Never remove existing Claude, Codex, OpenCode, Cursor, Gemini, or Antigravity runners/adapters.
4. **Respect Routing & Factory `auto` Rules:** Respect `Settings -> Providers -> Routing` (`RoutingService`) and explicit `reviewerProvider` / `reviewerModel` overrides (`agent-choice.ts`, `reviewer-choice.ts`).
5. **Runtime Model Discovery Only:** Never hardcode stale model IDs; resolve Zen models and tool capabilities from the live runtime catalog.
6. **Full Per-Call Telemetry:** Record real `model`, `provider`, `connectionId`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, and `costUsd` (`costSource`).
7. **Count Failed, Retried, and Timed-out Spend:** Sum failed steps and hold pending/estimated reservations on timed-out/unconfirmed runner operations.
8. **Idempotency Across All Stage Boundaries:** Enforce operation IDs / idempotency keys across validator fan-out, Sarvam review cycles, Plan Approval revisions, and GitHub Issue creation.
9. **Strict Approval Gates:** Never execute Plan -> GitHub Issue Handoff without explicit Owner Approval, and never merge PRs while `auto-merge` is OFF.
10. **Fail-Closed Budget Enforcement:** Block/hold new paid calls on `$9.00` Zen stop (with `$8.00` premium escalation stop) and enforce per-stage limits.
11. **Explicit Cross-Family Factory Reviewer:** Verify `reviewerProvider: "opencode"` + distinct `reviewerModel` end-to-end (`Settings -> reviewer-choice.ts -> OpenCodeSession -> usage_ledger`).
12. **No `planMode` / `fork` Dependency on OpenCode:** Use `readOnly` permissions and `handoff` / structured state rather than `capabilities.planMode` or `capabilities.fork`.
13. **Fail-Closed `unpriced` Model Policy:** Block paid dispatch to models lacking both reported USD cost and a `ModelPrice` entry; keep Sarvam billing separate from Zen while surfacing both in combined usage views.
