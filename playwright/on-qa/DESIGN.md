# EnMaaS AI-Driven Testing & Bugfix Validation Design

## 1. Intent & Why

`playwright/on-qa` started as a single-loop LLM runner for `ON_QA` Jira tickets. Real cluster runs exposed the core limitation of asking one EnMaaS chat loop to simultaneously understand a PR's React component hierarchy, design a test plan, operate `playwright-cli`, and grade its own work:

- Without tracing where a changed component is mounted in `src/`, the browser loop can test a lookalike control on the wrong screen (for example, `CNV-96253` opening `Add bootable volume` → `Destination project` instead of the masthead `ProjectDropdown`).
- Stuffing discovery, planning, multi-turn ARIA snapshots, and self-judgment into a single prompt degrades accuracy and latency on EnMaaS open-weights models.
- Maintaining scripted `.test.ts` / `.spec.ts` files for `on-qa` adds brittle overhead when the goal is autonomous, agent-driven validation across `release-4.x` and `5.x` clusters.

This design expands `playwright/on-qa` into a **staged, EnMaaS-native AI QE engine** focused first on **fast, high-confidence bugfix validation** (`ON_QA` Jira queues, single/multiple tickets, and GitHub PRs), while using the same execution and verification pipeline for **module exploratory & regression testing**.

---

## 2. Sizing

This is **a project**: it introduces a shared EnMaaS client/router, a parallel codebase scout + contract planner, runtime browser telemetry tools, an independent critic pass, and CLI entry points for PR and module exploration alongside `--ticket` / `-V`.

---

## 3. Goals, Non-Goals, and Anti-Goals

### Goals

1. **Happy-path bugfix validation first:** Validate one or many `ON_QA` tickets (`-V <ver> [-t CNV-1,CNV-2]`) or GitHub PRs (`--pr <num>`) by executing **only the single primary happy path** (max 3 checkpoints, `2 segments × 2m / 10 turns`), calling `submit_verdict` immediately once confirmed.
2. **Zero added startup latency for simple fixes:** Run codebase scouting + test contract generation _in parallel_ with browser launch and OpenShift OAuth login so simple UI checks finish in 1 short browser segment (~3–6 turns).
3. **Eliminate false-positive PASSes & edge-case rabbit holes:** Ground every run in the repo's component mount tree (`targetSurface` + explicit `antiTargets`), forbid artificial error-injection/403 simulations, return `BLOCKED` immediately on missing cluster infra/404s instead of guessing `PASS`, and run a fast single-pass Evidence Critic (`ON_QA_CRITIC_RETRIES=0` default) to catch unverified or wrong-surface `PASS`es.
4. **Broader AI-driven QE on the same engine:** Support `--explore <module>` driven by the repo's existing `playwright/tests/**/*.md` Software Test Descriptions (STDs), `src/views/<module>`, and recent module PRs/bugs (`searchModulePRs` / `searchModuleBugs`).
5. **First-class EnMaaS compatibility:** Work out-of-the-box with a single `ENMAAS_MODEL` (such as `rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4`), auto-discover `/v1/models` capabilities when reachable, and allow optional per-role EnMaaS model overrides (`planner`, `operator`, `critic`, `vision`).

### Non-Goals

- Generating, maintaining, or running scripted unit tests (`*.test.ts`) or rigid Playwright `.spec.ts` codegen files.
- Depending on external non-EnMaaS model providers.
- Performing destructive cluster-wide operations (deleting namespaces, draining nodes, modifying cluster OAuth outside the existing `test-users` non-priv setup).

### Anti-Goals (Failures Even If Technically Working)

- Slowing down simple 2-click bugfix tickets with multi-agent back-and-forth chatter.
- Blocking intermediate browser segments instead of handing off cleanly across short segments.
- Accepting `PASS` from `oc get` output alone, or accepting `PASS` when browser console/network errors or `antiTargets` show the wrong UI control was tested.
- Hardcoding main-branch URL tables in TypeScript that break against older `release-4.x` clusters.

---

## 4. Constraints

- **EnMaaS model characteristics:** Models are accessed exclusively via `ENMAAS_BASE_URL` (`/v1/chat/completions` and `/v1/models`) with `ENMAAS_API_KEY`. Requests must strip `<think>` / reasoning blocks when parsing structured JSON, tolerate `content: null` on tool calls, compact stale tool results to avoid HTTP 400 context-length errors, and only send base64 `image_url` payloads when a vision-capable EnMaaS model is configured or detected (falling back automatically to text/DOM if rejected).
- **Release-branch alignment:** The local checkout may sit on `main` or a feature branch while validating an older `release-4.20` or `release-5.1` cluster (`codebase-context.ts`). Codebase scouting must read from the matching git ref (e.g. `origin/release-X.Y` or `release-X.Y` when present locally via `git grep` / `git show`) and fall back to `HEAD` with an explicit release-drift note if that ref is not fetched.
- **Process & shell safety:** All `playwright-cli`, `oc`, and `git` calls must use `execFileSync` argv arrays (`stdio: ['ignore', 'pipe', 'pipe']`) — never `/bin/sh`.
- **Backwards-compatible CLI:** Existing `npm run on-qa-validate -- -V <ver> [--ticket ...] [--dry-run] [--write-jira] [--mark-verified] [-v] [--json]` flags and Jira comment/attachment behavior remain intact.

---

## 5. Approaches Considered

1. **Staged Specialist Pipeline: Scout → Contract Planner → Segment Operator → Evidence Critic (Chosen)**
   - Splits cognition into narrow, short-context EnMaaS calls: (1) local repo/diff scout + structured `ValidationContract` in parallel with browser login, (2) short non-blocking browser segments guided by the contract, and (3) a fresh Critic verification pass before closing the session.
   - _Pros:_ Solves wrong-component wandering (`CNV-96253`), catches false positives, keeps prompts tiny for EnMaaS models, adds ~0s startup wall-clock time via parallel login, and supports `--ticket`, `--pr`, and `--explore` uniformly.
   - _Cons:_ Adds ~2 lightweight non-browser EnMaaS calls per scenario.
2. **Learned Component-to-Playbook Cache + EnMaaS Delta Check**
   - Caches declarative reachability playbooks per `src/` component and runs EnMaaS only on the final check.
   - _Pros:_ Fast repeat runs on frequently-touched modals.
   - _Cons:_ Cold-start bugs still fail without Approach 1's Scout, and cached playbooks drift across CNV versions.
3. **Dynamic Supervisor–Worker Swarm**
   - An EnMaaS supervisor dispatches sub-agents dynamically turn-by-turn.
   - _Pros:_ High flexibility for open-ended chaos testing.
   - _Cons:_ Multiplies EnMaaS latency and round-trips on simple bugfix tickets (violates Anti-Goal #1). One shared browser cannot run parallel UI agents safely.
4. **Operator decision race (optional speed-up)**
   - When `ENMAAS_OPERATOR_FAST_MODEL` is set, fire primary + fast completions in parallel; first `tool_calls` wins and the other request is aborted. Lean auto-observe (no screenshot) after clicks; parallelize consecutive `oc`/`mark_step` tool calls.
   - _Pros:_ Cuts wall-clock wait when a smaller model answers first; no extra browser contention.
   - _Cons:_ Doubles EnMaaS load while both are in flight — keep opt-in via the fast-model env.

---

## 6. Architecture & Component Design

```
Inputs:
  A) --ticket / -V   (Jira ON_QA bug + merged PR diffs + verified clones)
  B) --pr <num>      (GitHub PR diff + linked Jira bug if referenced)          [Builder call]
  C) --explore <mod> (playwright/tests/<mod>/*.md STD + src/views/<mod> + PRs) [Builder call]
          │
          ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Parallel Startup Phase                                               │
│  ├── Track 1: Browser open + OAuth login + welcome/sidebar prep      │
│  └── Track 2: Stage 1 Repo Scout + Stage 2 ValidationContract (JSON) │
└──────────────────────────────────────────────────────────────────────┘
          │
          ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Stage 3: Short-Segment Browser Operator (enmaas-agent)               │
│  - 14-turn / 3-min non-blocking segments with live snapshot handoff  │
│  - Tools: goto, snapshot, inspect_dom, click, hover, fill, press,    │
│           check_console_errors, wait, oc, mark_step,                 │
│           handoff_segment, submit_verdict                            │
└──────────────────────────────────────────────────────────────────────┘
          │ (on proposed PASS or FAIL, while browser is still open)
          ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Stage 4: Independent Evidence Critic                                 │
│  - Fresh EnMaaS context (zero sunk-cost bias)                        │
│  - Checks: ValidationContract pass/fail signals, antiTargets,        │
│            live snapshot, inspect_dom selectors, console/5xx errors, │
│            + screenshot if vision model available                    │
│  - Accepts verdict OR triggers at most 1 targeted correction segment │
└──────────────────────────────────────────────────────────────────────┘
```

### 6.1 EnMaaS Client & Role Router (`enmaas-client.ts`) _(Builder call)_

- Centralizes EnMaaS HTTP transport: auth headers, retries on 429/502/503, payload compaction on 400, `<think>...</think>` stripping, and resilient JSON extraction.
- Queries `GET ${ENMAAS_BASE_URL}/v1/models` once per process (best-effort, 5s timeout) to log available models and check vision capability hints (`vl`, `vision`, `pixtral`, `llava`, ` multimodal`).
- Supports four logical roles that all default to `ENMAAS_MODEL`:
  - `ENMAAS_PLANNER_MODEL` (Scout + Contract)
  - `ENMAAS_OPERATOR_MODEL` (Browser segment tool loop)
  - `ENMAAS_CRITIC_MODEL` (Independent evidence verifier)
  - `ENMAAS_VISION_MODEL` (Optional multimodal model for Critic screenshot inspection; if unset and `ENMAAS_CRITIC_MODEL` / `ENMAAS_MODEL` is text-only or rejects `image_url`, Critic runs cleanly on DOM + a11y + telemetry text).

### 6.2 Stage 1 & 2: Repo Scout + Validation Contract (`repo-scout.ts`) _(Builder call)_

Executed as a compact (max 4 tool turns) read-only EnMaaS session running concurrently with `openBoundBrowser` + `loginBoundBrowser`:

- **Pre-seeded deterministic facts** (computed locally in <200ms via `git` before the first LLM call so simple PRs need only **1** LLM turn with 0 tool calls!):
  - Changed functional files + unified diff hunks (excluding test/locale noise).
  - Automatic reverse-import trace (`git grep` up to 2 hops from changed files to `src/views/**` and `plugin-extensions.ts` against the resolved release git ref if available locally, else `HEAD`).
  - Feature flag / RBAC identifiers spotted in changed files (`FLAGS.`, `kubevirt-ui-features`, `useAccessReview`, `canCreate`).
- **Optional Scout read-only tools** (used only when the pre-seeded trace leaves mounting ambiguous, capped at 3 calls):
  - `read_repo_file({ path, startLine, endLine })` (reads from release git ref when present, else working tree)
  - `search_repo({ pattern, pathPrefix })`
- **Output (`ValidationContract` JSON):**
  - `goal`: plain-English statement of the exact functional behavior under test.
  - `requiresUiCreation`: `true` only if the fix/scenario itself lives inside a creation wizard/catalog/form.
  - `minimalFixtures`: minimal `oc` seed description (or `[]` when no seed is needed, e.g. `CNV-96253` masthead dropdown).
  - `targetSurface`: exact console location and how to open it (e.g. _"Top project selector bar (`.co-namespace-bar` / `ProjectDropdown`) on VirtualMachines list — NOT project dropdowns inside resource creation modals"_).
  - `antiTargets`: lookalike UI elements the Operator must NOT confuse with the target.
  - `checkpoints`: 1–4 short functional steps.
  - `passSignals` / `failSignals`: concrete UI/DOM observables required to judge `PASS` vs `FAIL`.
  - `domSelectorsToVerify`: optional CSS selectors (e.g. `#show-system-namespaces-switch`, `.pf-v6-c-menu .pf-v6-c-divider`) for `inspect_dom` and Critic auto-capture.
- Fallback: if Scout/Planner fails or returns unparseable JSON, the run degrades gracefully to the direct diff-based prompt without aborting.

### 6.3 Stage 3: Telemetry-Aware Segment Operator (`enmaas-agent.ts` + `browser-session.ts`)

Builds directly on the short, non-blocking segment loop (`14` turns / `3 min` slices, up to `6` segments, `handoff_segment`, `execFileSync` argv):

- Injects `ValidationContract` at the top of the Operator prompt so Turn 1 goes straight to `targetSurface` and avoids `antiTargets`.
- Adds **`check_browser_errors`** tool (and automatic capture before verdict): queries `playwright-cli console error` and recent failed (`status >= 400`) API requests via `playwright-cli requests` so React boundary crashes, uncaught exceptions, or unexpected 403/422/500 responses are surfaced to the agent and Critic. _(Builder call)_
- Adds **stall/repeat detection**: if the Operator invokes the identical tool + arguments twice in a row with no DOM/URL change, injects an immediate hint pointing to `inspect_dom`, overlay targeting (`.pf-v6-c-menu` / `[role=dialog]`), or `antiTargets`. _(Builder call)_

### 6.4 Stage 4: Independent Evidence Critic (`evidence-critic.ts`) _(Builder call)_

Triggered when Stage 3 calls `submit_verdict(PASS | FAIL)`, **before** closing the browser or cleaning `oc` fixtures:

1. Orchestrator automatically gathers an objective **Evidence Bundle** from the live browser:
   - Current console URL
   - Live accessibility snapshot (including open overlays)
   - `inspect_dom` output for each selector in `contract.domSelectorsToVerify` (up to 4 selectors)
   - Browser console errors / failed K8s API requests
   - Fresh screenshot (`evidence.png`, passed as `image_url` only if a vision model is active)
2. Makes **one single-turn EnMaaS Critic call** (fresh system prompt, no Operator chat history) asking:
   - Did the Operator actually reach `contract.targetSurface` (and avoid `contract.antiTargets`)?
   - Do the live DOM/snapshot facts confirm `passSignals` (for `PASS`) or `failSignals` (for `FAIL`)?
3. Critic returns `{ accepted: boolean, verdict: 'PASS' | 'FAIL', summary: string, retryInstruction?: string }`:
   - **`accepted: true`**: Orchestrator records the Critic-verified verdict and clean QA summary, takes the final screenshot (if updated), cleans `oc` resources, and finishes.
   - **`accepted: false`** (at most **1** bounce-back per scenario, `ON_QA_CRITIC_RETRIES` default `1`): Orchestrator runs one focused continuation segment on the still-open browser session with the Critic's `retryInstruction` (e.g. _"Close the Add bootable volume modal; open the top masthead Project dropdown instead and toggle `#show-system-namespaces-switch`"_), then re-evaluates once.

### 6.5 Additional Modes Sharing the Engine (`cli.ts`, `pr-validate.ts`, `module-explore.ts`) _(Builder calls)_

1. **Bugfix Mode (default — primary focus):**
   - `npm run on-qa-validate -- -V 4.18.0 [-t CNV-96253,CNV-102200] [--write-jira] [--mark-verified]`
2. **PR Validation Mode (`--pr <number[,number]>`):**
   - `npm run on-qa-validate -- --pr 4617` (`-V` optional when `--pr` is used; cluster version is still recorded, Jira ticket is auto-linked if `CNV-\d+` appears in PR title/body, and `--write-jira` stays off unless a ticket key is present and requested).
3. **Module / Exploratory Mode (`--explore <module> [--scenarios <n>]`):**
   - `npm run on-qa-validate -- --explore bootablevolumes --scenarios 3`
   - Resolves matching `playwright/tests/**/<module>*.md` STD docs + `src/views/<module>` + recent `searchModulePRs` / `searchModuleBugs`, asks the Planner for `n` high-value `ValidationContract` scenarios (covering core workflow, recent bugfix area, and edge/validation state), and runs each scenario in an isolated browser/cleanup session with an aggregated markdown + console report under `playwright/on-qa/.sessions/explore-<module>-<ts>/`.

---

## 7. What Is Left to the Builder

- Exact file boundaries and naming under `playwright/on-qa/lib/`.
- Exact prompt phrasing, token/character budgets for reverse-import snippets (`~2500` chars), and JSON repair/fencing parser for EnMaaS responses.
- Exact `playwright-cli console` / `requests` output filtering so benign console warnings or cancelled background watches do not create noise.
- CLI flag ergonomics (`--skip-critic` escape hatch or env overrides like `ON_QA_CRITIC_RETRIES`).
