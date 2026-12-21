# EnMaaS AI-Driven Testing Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expand `playwright/on-qa` into a staged EnMaaS AI QE engine (Repo Scout → Validation Contract → Telemetry-Aware Segment Operator → Independent Evidence Critic) supporting fast bugfix validation (`-V` / `--ticket`), PR validation (`--pr`), and module exploration (`--explore`) with zero scripted unit tests.

**Architecture:** Centralize EnMaaS transport and role routing (`planner`, `operator`, `critic`, `vision`) in `enmaas-client.ts`. Run local release-branch reverse-import scouting + `ValidationContract` planning in `Promise.all` alongside browser launch/login, execute short non-blocking `playwright-cli` segments with console/network diagnostics, and gate proposed `PASS`/`FAIL` verdicts through a fresh Critic call (with at most 1 live bounce-back retry segment) before teardown.

**Tech Stack:** TypeScript (`ts-node`, Node >= 22), OpenAI-compatible EnMaaS HTTP API (`/v1/chat/completions`, `/v1/models`), `playwright-cli` (`execFileSync` argv), OpenShift `oc`, Git CLI.

**Spec:** `playwright/on-qa/DESIGN.md`

## Global Constraints

- **No unit test files:** Never create `*.test.ts` or `*.spec.ts` files; verify each task with `npm run check-types:playwright`, Prettier, and ephemeral `node -e` smoke assertions.
- **EnMaaS-only LLM transport:** Use `ENMAAS_BASE_URL` + `ENMAAS_API_KEY`; all roles (`planner`, `operator`, `critic`, `vision`) default to `ENMAAS_MODEL` (`ENMAAS_PLANNER_MODEL`, `ENMAAS_OPERATOR_MODEL`, `ENMAAS_CRITIC_MODEL`, `ENMAAS_VISION_MODEL` optional).
- **Shell-free subprocesses:** Every `playwright-cli`, `oc`, and `git` invocation must use `execFileSync` argv arrays with `stdio: ['ignore', 'pipe', 'pipe']` — never `/bin/sh`.
- **Non-blocking segments:** Browser segments (`14` turns / `3 min` default) never self-block; only final accepted `PASS`/`FAIL` or exhaustion of all segments ends a scenario.
- **Backwards-compatible CLI:** Existing `npm run on-qa-validate -- -V <ver> [-t ...] [--dry-run] [--write-jira] [--mark-verified] [-v] [--json]` flags continue to work unchanged.

## Review Focus

1. **EnMaaS reasoning tags / markdown fences around JSON:** Models like DeepSeek/Qwen/Muse may emit `<think>...</think>` or ` ```json ` blocks — `stripReasoningBlocks` + balanced-brace `extractJsonObject` must parse contracts and critic verdicts cleanly.
2. **HTTP 400 when sending `image_url` to a text-only EnMaaS model:** Critic vision attachments must auto-fallback to text-only completion on `400` without failing the run.
3. **Unfetched `release-X.Y` git ref in local checkout:** `resolveGitReadRef` must probe `origin/release-X.Y`, then `release-X.Y`, then fall back to `HEAD` with `exactReleaseRef: false` instead of failing `git grep`/`git show`.
4. **`--pr` or `--explore` invoked without `JIRA_EMAIL` / `JIRA_API_TOKEN`:** `assertOnQaEnv` and PR/explore flows must run cleanly without Jira credentials unless Jira queue/ticket fetch or `--write-jira` is requested.
5. **Critic bounce-back on a dirty screen (open modal/dropdown):** Retry segment must start from a freshly captured live browser snapshot + URL + seeded `oc` list so the Operator recovers from the actual open UI state.

---

### Task 1: EnMaaS Client, Role Router & Resilient JSON Parser

**Files:**

- Create: `playwright/on-qa/lib/enmaas-client.ts`
- Modify: `playwright/on-qa/lib/config.ts`

**Interfaces:**

- Consumes: `getEnvDefaults()` from `./config`
- Produces:

  - `export type EnmaasRole = 'planner' | 'operator' | 'critic' | 'vision'`
  - `export type ChatContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }`
  - `export type ChatMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; content?: string | ChatContentPart[] | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>; tool_call_id?: string }`
  - `export function resolveRoleModel(role: EnmaasRole): string`
  - `export async function discoverEnmaasModels(): Promise<{ ids: string[]; visionCapable: boolean }>`
  - `export function isVisionEnabledForCritic(discoveredVision?: boolean): boolean`
  - `export function stripReasoningBlocks(text: string): string`
  - `export function extractJsonObject<T>(raw: string): T | null`
  - `export async function enmaasChatCompletion(options: { role: EnmaasRole; messages: ChatMessage[]; tools?: readonly unknown[]; toolChoice?: 'auto' | 'none'; compactFn?: (msgs: ChatMessage[], aggressive: boolean) => ChatMessage[]; temperature?: number }): Promise<ChatMessage>`

- [ ] **Step 1: Add role model env getters in `playwright/on-qa/lib/config.ts`**

Extend `EnmaasEnv` and `getEnvDefaults()` with optional trimmed `enmaasPlannerModel`, `enmaasOperatorModel`, `enmaasCriticModel`, and `enmaasVisionModel` from `ENMAAS_PLANNER_MODEL`, `ENMAAS_OPERATOR_MODEL`, `ENMAAS_CRITIC_MODEL`, `ENMAAS_VISION_MODEL`.

- [ ] **Step 2: Implement `playwright/on-qa/lib/enmaas-client.ts`**

Implement:

- `resolveRoleModel(role)` stripping any leading `enmaas/` prefix and falling back to `ENMAAS_MODEL`.
- Process-cached `discoverEnmaasModels()` (`GET ${base}/v1/models` with 5s `AbortSignal.timeout`, returning `{ ids: [], visionCapable: false }` on any error; `visionCapable` checks `ENMAAS_VISION_MODEL` or `/\b(vl|vision|pixtral|llava|multimodal)\b/i` on the active critic/vision model id).
- `stripReasoningBlocks(text)` removing `<think>[\s\S]*?<\/think>` and unclosed `<think>[\s\S]*$`.
- `extractJsonObject<T>(raw)` stripping reasoning blocks + markdown fences, scanning for the outermost balanced `{ ... }` substring (respecting JSON strings/escapes), and returning `JSON.parse` or `null`.
- `enmaasChatCompletion(...)` with 3-attempt retry (`429`/`502`/`503` backoff, `400` retry once stripping any `image_url` parts and applying `compactFn(messages, true)`), normalizing `choice.content ?? ''`.

- [ ] **Step 3: Verify types and smoke-check JSON/reasoning/vision fallback**

Run:

````bash
npm run check-types:playwright && TS_NODE_PROJECT=playwright/tsconfig.json node -r tsconfig-paths/register -r ts-node/register/transpile-only -e '
const assert = require("node:assert/strict");
const c = require("./playwright/on-qa/lib/enmaas-client");
assert.deepEqual(c.extractJsonObject("<think>plan {bad}</think>\n```json\n{\"goal\":\"ok\",\"n\":1}\n```"), { goal: "ok", n: 1 });
assert.equal(c.stripReasoningBlocks("<think>secret</think>hello").trim(), "hello");
console.log("Task 1 OK");
'
````

Expected: `check-types:playwright` exits `0` and prints `Task 1 OK`.

---

### Task 2: Stage 1 & 2 — Release-Aware Repo Scout & Validation Contract Planner

**Files:**

- Create: `playwright/on-qa/lib/repo-scout.ts`

**Interfaces:**

- Consumes: `enmaasChatCompletion`, `extractJsonObject`, `stripReasoningBlocks`, `type ChatMessage` from `./enmaas-client`; `type CodebaseContext` from `./codebase-context`; `type GithubPrDetails` from `./github-client`; `type JiraBug` from `./jira-client`
- Produces:

  - `export interface ValidationContract { goal: string; requiresUiCreation: boolean; minimalFixtures: string[]; targetSurface: string; antiTargets: string[]; checkpoints: string[]; passSignals: string[]; failSignals: string[]; domSelectorsToVerify: string[] }`
  - `export function resolveGitReadRef(releaseBranch: string | null): { ref: string; exactReleaseRef: boolean }`
  - `export function traceChangedComponentMounts(files: string[], gitRef: string): string`
  - `export async function buildValidationContract(options: { ticket?: JiraBug; prs: GithubPrDetails[]; codebase: CodebaseContext; testNamespace: string; sampleName: string; onEvent?: (msg: string) => void }): Promise<ValidationContract>`
  - `export function formatContractForPrompt(contract: ValidationContract): string`

- [ ] **Step 1: Implement git ref resolution and deterministic 2-hop reverse-import pre-trace in `playwright/on-qa/lib/repo-scout.ts`**

Use `execFileSync('git', ...)` (`stdio: ['ignore', 'pipe', 'pipe']`):

- `resolveGitReadRef(releaseBranch)` checks `git rev-parse --verify --quiet origin/${releaseBranch}`, then `${releaseBranch}`, else `{ ref: 'HEAD', exactReleaseRef: false }`.
- `traceChangedComponentMounts(files, gitRef)`: for up to 8 functional `src/` files (excluding test/locale files), extracts stem/directory names, runs `git grep -n -I <stem> <gitRef> -- src/ plugin-extensions.ts` (up to 2 hops toward `src/views/` or `plugin-extensions.ts`), and extracts any `FLAGS.` / `useAccessReview` / `data-test` / `id=` lines in the changed files (capped at `2800` chars total).

- [ ] **Step 2: Implement bounded Scout tool loop + `ValidationContract` builder and fallback**

Implement `buildValidationContract(...)`:

- Pre-computes `traceChangedComponentMounts` so straightforward PRs need 0 tool calls.
- Gives `enmaasChatCompletion({ role: 'planner', ... })` two read-only repo tools (`read_repo_file({ path, startLine, endLine })` via `git show ${ref}:${path}` with working-tree fallback, and `search_repo({ pattern, pathPrefix })` via `git grep -n -I`), capped at 3 tool rounds before requesting final JSON.
- Parses `ValidationContract` via `extractJsonObject`; if EnMaaS fails or returns invalid JSON, returns a deterministic fallback `ValidationContract` populated from `ticket.summary` / PR titles / `domSelectors` spotted in patches so validation never aborts.
- `formatContractForPrompt(contract)` renders a concise markdown section highlighting `targetSurface`, `antiTargets` (`DO NOT confuse with`), `minimalFixtures`, `checkpoints`, `passSignals`, `failSignals`, and `domSelectorsToVerify`.

- [ ] **Step 3: Verify types and smoke-check reverse-import trace on `ProjectDropdown` (`CNV-96253` case)**

Run:

```bash
npm run check-types:playwright && TS_NODE_PROJECT=playwright/tsconfig.json node -r tsconfig-paths/register -r ts-node/register/transpile-only -e '
const assert = require("node:assert/strict");
const s = require("./playwright/on-qa/lib/repo-scout");
const refInfo = s.resolveGitReadRef("release-99.99");
assert.equal(refInfo.ref, "HEAD");
assert.equal(refInfo.exactReleaseRef, false);
const trace = s.traceChangedComponentMounts(["src/utils/components/ClusterProjectDropdown/Dropdown/ShowSystemNamespacesSwitch.tsx"], "HEAD");
assert.ok(trace.includes("Dropdown") || trace.includes("ProjectDropdown"));
console.log("Task 2 OK");
'
```

Expected: `check-types:playwright` exits `0` and prints `Task 2 OK`.

---

### Task 3: Stage 3 — Browser Diagnostics, Stall Guard & Critic-Retry Support in Segment Operator

**Files:**

- Modify: `playwright/on-qa/lib/browser-session.ts`
- Modify: `playwright/on-qa/lib/enmaas-agent.ts`

**Interfaces:**

- Consumes: `enmaasChatCompletion`, `type ChatMessage` from `./enmaas-client`
- Produces:

  - In `browser-session.ts`: `export function captureBrowserDiagnostics(browserSession: string): string`
  - In `enmaas-agent.ts`: updated `runEnmaasValidationSegmented` options adding optional `initialContextNote?: string` (used when Stage 4 Critic bounces back a targeted retry segment on an already-open browser session).

- [ ] **Step 1: Add `captureBrowserDiagnostics(browserSession)` in `playwright/on-qa/lib/browser-session.ts`**

Run `executeBoundArgv(browserSession, ['console', 'error'])` and `executeBoundArgv(browserSession, ['requests'])`:

- Filter console lines to drop benign DevTools/favicon/resize-observer noise, keeping up to 10 error lines.
- Filter `requests` lines to HTTP status `>= 400` (excluding cancelled/404 favicon noise), keeping up to 10 failed request lines.
- Return a compact summary string (or `'(no console or HTTP >=400 errors)'` when clean).

- [ ] **Step 2: Upgrade `playwright/on-qa/lib/enmaas-agent.ts` to use `enmaas-client`, `check_browser_errors`, stall detection, and `initialContextNote`**

Update `enmaas-agent.ts`:

- Replace inline `fetch` retry block with `enmaasChatCompletion({ role: 'operator', messages, tools: TOOLS, toolChoice: 'auto', compactFn: compactMessages })`.
- Add `check_browser_errors` tool calling `captureBrowserDiagnostics(browserSession)`.
- Track `lastCallSignature = `${toolName}:${JSON.stringify(args)}``; if identical twice in a row on `UI_TOOLS`, append a brief tool note advising `inspect_dom`, `.pf-v6-c-menu`/`[role=dialog]`targeting, or checking`antiTargets`.
- In `runEnmaasValidationSegmented`, when `options.initialContextNote` is provided on `seg === 1` (Critic bounce-back), prepend current URL + live browser snapshot + seeded `oc` fixtures + `initialContextNote` so the correction segment resumes directly on the live screen.

- [ ] **Step 3: Verify types**

Run: `npm run check-types:playwright`
Expected: exits `0` with no errors.

---

### Task 4: Stage 4 — Independent Evidence Critic (`evidence-critic.ts`)

**Files:**

- Create: `playwright/on-qa/lib/evidence-critic.ts`

**Interfaces:**

- Consumes: `enmaasChatCompletion`, `extractJsonObject`, `discoverEnmaasModels`, `isVisionEnabledForCritic`, `type ChatContentPart` from `./enmaas-client`; `captureAgentSnapshot`, `captureBrowserDiagnostics`, `evalInBrowser`, `inspectDomSelector`, `takeBoundScreenshot` from `./browser-session`; `type ValidationContract` from `./repo-scout`; `type ValidationResult` from `./enmaas-agent`
- Produces:

  - `export interface CriticDecision { accepted: boolean; verdict: 'PASS' | 'FAIL'; summary: string; retryInstruction?: string }`
  - `export async function verifyWithEvidenceCritic(options: { browserSession: string; ticketKey: string; proposed: ValidationResult; contract: ValidationContract; screenshotPath: string; onEvent?: (msg: string) => void }): Promise<CriticDecision>`

- [ ] **Step 1: Implement live evidence bundle collection & zero-bias Critic evaluation in `playwright/on-qa/lib/evidence-critic.ts`**

Implement `verifyWithEvidenceCritic(...)`:

- Captures current URL (`evalInBrowser`), `captureAgentSnapshot(browserSession, { maxChars: 6_000 })`, `inspectDomSelector` for up to 4 selectors in `contract.domSelectorsToVerify`, and `captureBrowserDiagnostics(browserSession)`.
- Calls `discoverEnmaasModels()`; if `isVisionEnabledForCritic(models.visionCapable)` is true, captures `takeBoundScreenshot(browserSession, ticketKey, screenshotPath)` and attaches `data:image/png;base64,...` via `ChatContentPart[]` (`role: 'vision'`), otherwise uses `role: 'critic'` text-only (`enmaasChatCompletion` auto-strips `image_url` on 400 as backup).
- Prompts the Critic to verify: (1) current screen/evidence matches `contract.targetSurface` and NOT `contract.antiTargets`, (2) `passSignals` hold for `PASS` or `failSignals` hold for `FAIL`, and (3) `summary` is clean plain-English QA prose.
- Parses `{ accepted, verdict, summary, retryInstruction }` via `extractJsonObject`; if Critic network/JSON fails, returns `{ accepted: true, verdict: proposed.verdict, summary: proposed.summary }` so transient Critic errors never discard a valid run.

- [ ] **Step 2: Verify types**

Run: `npm run check-types:playwright`
Expected: exits `0` with no errors.

---

### Task 5: Parallel Orchestrator, PR Validation (`--pr`) & Module Exploration (`--explore`)

**Files:**

- Modify: `playwright/on-qa/lib/on-qa-validate.ts`
- Create: `playwright/on-qa/lib/pr-validate.ts`
- Create: `playwright/on-qa/lib/module-explore.ts`
- Modify: `playwright/on-qa/cli.ts`
- Modify: `playwright/on-qa/README.md`

**Interfaces:**

- Consumes: Tasks 1–4 interfaces (`discoverEnmaasModels`, `buildValidationContract`, `formatContractForPrompt`, `runEnmaasValidationSegmented`, `verifyWithEvidenceCritic`)
- Produces:

  - In `on-qa-validate.ts`:
    - `export async function runContractOnCluster(options: { runKey: string; prompt: string; contract: ValidationContract; auth: AuthMode; config: SessionConfig; clusterEnv: ClusterEnv; skipCritic?: boolean; verbose?: boolean; onEvent?: (msg: string) => void }): Promise<{ result: ValidationResult; dir: string; screenshotPath: string | null; videoPath: string | null }>`
    - Updated `assertOnQaEnv(options: { dryRun: boolean; needsJira: boolean })`
  - In `pr-validate.ts`:
    - `export async function validatePullRequests(options: { prNumbers: number[]; fixVersion?: string; config: SessionConfig; dryRun?: boolean; writeJira?: boolean; markVerified?: boolean; skipCritic?: boolean; verbose?: boolean; onEvent?: (msg: string) => void }): Promise<TicketOutcome[]>`
  - In `module-explore.ts`:
    - `export async function exploreModule(options: { moduleName: string; scenariosCount?: number; fixVersion?: string; config: SessionConfig; dryRun?: boolean; skipCritic?: boolean; verbose?: boolean; onEvent?: (msg: string) => void }): Promise<TicketOutcome[]>`

- [ ] **Step 1: Refactor `on-qa-validate.ts` to run Scout+Contract in parallel with browser login and run Stage 4 Critic with 1 bounce-back retry**

In `playwright/on-qa/lib/on-qa-validate.ts`:

- Update `assertOnQaEnv({ dryRun, needsJira })` so `JIRA_EMAIL` / `JIRA_API_TOKEN` are checked only when `needsJira` is true.
- Extract `runContractOnCluster(...)` (or run parallel inside `validateTicket` + `runContractOnCluster`):

  - Launch browser + login + sidebar/welcome prep **concurrently** (`Promise.all`) with `buildValidationContract(...)` so planning adds ~0s wall-clock startup time.
  - Inject `formatContractForPrompt(contract)` at the top of the Operator prompt.
  - Run `runEnmaasValidationSegmented(...)`; when `PASS`/`FAIL` returns and `!skipCritic`, call `verifyWithEvidenceCritic(...)`.
  - If `critic.accepted === false` and critic retries remain (`resolveCriticRetries()`, default `1` via `ON_QA_CRITIC_RETRIES`), run **one** targeted retry (`maxSegments: 2`) passing `initialContextNote: critic.retryInstruction`, then re-run `verifyWithEvidenceCritic` once before final screenshot, `oc` cleanup, video stop, and report write.

- [ ] **Step 2: Implement `playwright/on-qa/lib/pr-validate.ts` (`--pr`)**

Implement `validatePullRequests(...)`:

- Fetches each PR via `getPrDetails(prNum)`, extracts optional `CNV-\d+` key from PR title/body, best-effort loads Jira issue if `getJiraAuth()` exists (falling back to a synthetic `JiraBug` built from PR title/body when Jira creds are absent), resolves auth + codebase context, runs parallel Scout+Browser + Operator + Critic, and optionally writes Jira only if `--write-jira` and a real `CNV-*` key exist.

- [ ] **Step 3: Implement `playwright/on-qa/lib/module-explore.ts` (`--explore`)**

Implement `exploreModule(...)`:

- Locates matching STD markdown files under `playwright/tests/` and source files under `src/views/<module>` (fuzzy-matching hyphen/stripped names like `bootable-volumes` ↔ `bootablevolumes`), plus best-effort `searchModulePRs([moduleName])` and `searchModuleBugs([moduleName])`.
- Calls `enmaasChatCompletion({ role: 'planner', ... })` once to synthesize `scenariosCount` (default `3`, max `8`) distinct `ValidationContract` items (core functional flow, recent PR/bug area, validation/edge case).
- On `--dry-run`, returns the planned scenario contracts as `PASS` previews; on live runs, executes each scenario via `runContractOnCluster` (`runKey: explore-${slug}-${i + 1}`) and writes an aggregated summary markdown under `playwright/on-qa/.sessions/explore-${slug}/report.md`.

- [ ] **Step 4: Wire `--pr`, `--explore`, `--scenarios`, and `--skip-critic` in `playwright/on-qa/cli.ts` and document in `playwright/on-qa/README.md`**

Update `cli.ts`:

- Require at least one of `-V` / `--version`, `--pr`, or `--explore` (instead of requiring `-V` unconditionally).
- Set `needsJira = Boolean(!flags.pr && !flags.explore) || Boolean(flags['write-jira']) || tickets.length > 0`.
- Call `discoverEnmaasModels()` on live startup to log active role models cleanly.
- Update `playwright/on-qa/README.md` with the 4-stage pipeline overview, `--pr` / `--explore` examples, and optional `ENMAAS_*_MODEL` / `ON_QA_CRITIC_RETRIES` env vars.

- [ ] **Step 5: Format, typecheck, and smoke-check CLI entry modes**

Run:

```bash
./node_modules/.bin/prettier --write playwright/on-qa/cli.ts playwright/on-qa/README.md playwright/on-qa/DESIGN.md playwright/on-qa/PLAN.md playwright/on-qa/lib/*.ts --ignore-path .prettierignorecode && npm run check-types:playwright && npm run on-qa-validate -- --help
```

Expected: Prettier clean, `check-types:playwright` exits `0`, CLI `--help` prints `-V`, `-t`/`--ticket`, `--pr`, `--explore`, `--scenarios`, and `--skip-critic`, and `find playwright/on-qa -name "*.test.ts"` returns empty.
