# ON_QA validation

Agentic AI-driven validation of OpenShift Virtualization UI bugfixes, pull requests, and feature modules against a live cluster.
Uses a **4-stage EnMaaS pipeline** (Repo Scout → Validation Contract → Segment Operator → Evidence Critic) + **`playwright-cli`** (browser) + **`oc`** (fixtures).

Same cluster env as Playwright E2E (`WEB_CONSOLE_URL`, `OPENSHIFT_*`, …).
`IS_LOCAL` / `SKIP_OC_LOGIN` do **not** disable `oc` here (`ON_QA_VALIDATE=1`).

---

## Required dependencies

| Dependency                 | Purpose                                                | Install                                                                                                                    |
| -------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Node.js ≥ 22, npm ≥ 10.9   | Runner (`ts-node` via repo `npm install`)              | Same as Playwright E2E                                                                                                     |
| `oc` on `PATH`             | Fixture create/get/delete, kubeadmin + non-priv login  | [OpenShift CLI](https://docs.openshift.com/container-platform/latest/cli_reference/openshift_cli/getting-started-cli.html) |
| `playwright-cli` on `PATH` | Bound browser session (snapshot/click/goto/screenshot) | `npm install -g @playwright/cli` then `playwright-cli --version`                                                           |
| Chromium (via Playwright)  | Browser engine for `playwright-cli`                    | `playwright-cli install-browser chrome-for-testing` (image bakes this; local: same after `npm install -g @playwright/cli`) |
| Network access             | Console URL, Jira, EnMaaS, GitHub (PR gate)            | VPN / cluster reachability as needed                                                                                       |

Optional but recommended:

| Tool                          | Purpose                                                |
| ----------------------------- | ------------------------------------------------------ |
| `gh`                          | Easy `GITHUB_TOKEN="$(gh auth token)"` for the PR gate |
| KubeVirt / CNV on the cluster | UI under test                                          |

Verify binaries:

```bash
command -v oc && oc version --client
command -v playwright-cli && playwright-cli --version
node -v && npm -v
```

---

## Setup

From the **repo root**:

```bash
npm install
npm install -g @playwright/cli   # if playwright-cli is not already on PATH
playwright-cli install-browser chrome-for-testing
```

Create or extend `.env` in the repo root (sourced like other Playwright runners):

```bash
# Cluster (required)
WEB_CONSOLE_URL=https://console-openshift-console.apps.<cluster>.<domain>
OPENSHIFT_USERNAME=kubeadmin
OPENSHIFT_PASSWORD=<kubeadmin-password>
# CLUSTER_URL is derived from WEB_CONSOLE_URL (.apps. → api.<cluster>:6443).
# Override only if needed; a stale CLUSTER_URL is rewritten to match the console.

# Jira (required for queue / ticket fetch)
JIRA_EMAIL=you@redhat.com
JIRA_API_TOKEN=<atlassian-api-token>
# JIRA_BASE_URL=https://redhat.atlassian.net   # default

# EnMaaS (required for live runs; not needed for --dry-run)
ENMAAS_BASE_URL=https://<enmaas-host>
ENMAAS_API_KEY=<key>
# Default model for all roles (planner / operator / critic): Muse Spark
# ENMAAS_MODEL=rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4
# Optional per-role overrides: ENMAAS_PLANNER_MODEL, ENMAAS_OPERATOR_MODEL, ENMAAS_CRITIC_MODEL
# Optional operator race peer: ENMAAS_OPERATOR_FAST_MODEL=rits/thinkingmachines/Inkling-2-Small

# GitHub PR gate (recommended)
GITHUB_TOKEN=<token>   # or: GITHUB_TOKEN="$(gh auth token)"

# Non-priv / read-only tickets (when Jira/PR asks for limited UI user)
TEST_USERNAME=testuser-1
TEST_PASSWORD=<password>
# READONLY_USERNAME=…   # optional; defaults to TEST_USERNAME with view-only RBAC
```

---

## Docker / Podman image

Tool image based on `mcr.microsoft.com/playwright` (Chromium + Node) with `oc`, `git`, `rg`, and global `playwright-cli`. The repo is **mounted** at `/workspace` (not baked in) so ON_QA code stays current.

Jenkins expects `/app/node_modules` (same as E2E: `cp -r /app/node_modules .`). This image bakes that path; no Allure/Java.

**Quay** — `quay.io/bmaio/kubevirt-ui-onqa-tests` only (`kubevirt-ui-playwright-tests` is E2E; never push ON_QA there):

| Tag            | Image                                               |
| -------------- | --------------------------------------------------- |
| `latest`       | `quay.io/bmaio/kubevirt-ui-onqa-tests:latest`       |
| `release-4.18` | `quay.io/bmaio/kubevirt-ui-onqa-tests:release-4.18` |

```bash
npm run on-qa:docker:build
npm run on-qa:docker:push   # → :release-4.18
```

Optional build-args: `OC_VERSION` (default `4.18`), `OC_URL`, `PLAYWRIGHT_VERSION` (default `1.63.0`). Override repo with `QUAY_ON_QA_REPOSITORY`.

```bash
podman run --rm -it \
  -v "$PWD:/workspace:Z" -w /workspace \
  --env-file .env \
  -e GITHUB_TOKEN \
  quay.io/bmaio/kubevirt-ui-onqa-tests:release-4.18 -- -V 4.18.0 -t CNV-102885

podman run --rm -v "$PWD:/workspace:Z" -w /workspace --env-file .env \
  quay.io/bmaio/kubevirt-ui-onqa-tests:latest -- --help
```

Notes:

- First run without host `node_modules` runs `npm ci --ignore-scripts` inside the container (needs write access on the mount).
- Set `ON_QA_INSTALL_BROWSERS=1` only if Chromium must be reinstalled into the mount.
- Prefer `--env-file .env` for cluster / Jira / EnMaaS / Quay secrets; do not bake tokens into the image.
- Optional kubeconfig: `-v "$HOME/.kube/config:/home/pwuser/.kube/config:ro"` and/or `-e KUBECONFIG=...` if you do not rely on `OPENSHIFT_*` login.

---

## Commands

Use `./playwright-runner.sh on-qa` (loads `.env`, derives console/API from `BRIDGE_*` / `CLUSTER_*`, forwards every on-qa-validate flag). Jenkins `ENTRY_COMMAND` should use the same form.

```bash
./playwright-runner.sh on-qa --help

# Dry-run (Jira queue + PR gate only — no browser / EnMaaS)
./playwright-runner.sh on-qa -V 4.18.z --dry-run

# Live validate one or more ON_QA or MODIFIED tickets (local artifacts only; no Jira write)
GITHUB_TOKEN="$(gh auth token)" ./playwright-runner.sh on-qa -V 4.18.0 --ticket CNV-96253
GITHUB_TOKEN="$(gh auth token)" ./playwright-runner.sh on-qa -V 4.18.0 --ticket CNV-96253,CNV-102200
GITHUB_TOKEN="$(gh auth token)" ./playwright-runner.sh on-qa -V 4.18.0 --status MODIFIED

# Validate GitHub PR(s) directly on the cluster (before or without ON_QA status)
GITHUB_TOKEN="$(gh auth token)" ./playwright-runner.sh on-qa --pr 4617

# AI-driven module exploratory / regression suite (STD markdown + src/views + recent PRs/bugs)
GITHUB_TOKEN="$(gh auth token)" ./playwright-runner.sh on-qa --explore bootablevolumes --scenarios 3

# Opt-in Jira comment / attach / ai-verified label on PASS (does NOT change status)
GITHUB_TOKEN="$(gh auth token)" ./playwright-runner.sh on-qa -V 4.18.z --ticket CNV-102200 --write-jira

# Also transition PASS tickets to Verified (requires --write-jira; off by default)
GITHUB_TOKEN="$(gh auth token)" ./playwright-runner.sh on-qa -V 4.18.z --ticket CNV-102200 --write-jira --mark-verified
```

`npm run on-qa-validate -- …` still works (no runner URL bootstrap).

CLI flags: `-V` / `--version`, `-t` / `--ticket` (repeatable or comma-separated), `--status` (`ON_QA,MODIFIED` default), `--pr`, `--explore`, `--scenarios`, `--skip-critic`, `--non-priv`, `--acm`, `--allow-non-acm`, `--allow-4.99`, `--skip-bundle`, `--skip-pr`, `--s390x`, `--limit`, `--dry-run`, `--write-jira`, `--mark-verified`, `-v` / `--verbose` (EnMaaS step stream), `--console-url`, `--json`, `-h`.

By default, `[Action]` logs stop after `Running EnMaaS validation loop…` (setup/teardown still print). Pass `-v` / `--verbose` to stream agent capstones (`mark_step`, `goto`, `oc`, verdict).

---

## Environment reference

| Variable                                                               | Required             | Notes                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WEB_CONSOLE_URL`                                                      | Yes                  | Or `BASE_URL` / `BRIDGE_BASE_ADDRESS`                                                                                                                                                                                                                                 |
| `OPENSHIFT_USERNAME` / `OPENSHIFT_PASSWORD`                            | Yes (live)           | kubeadmin for `oc` + default console login                                                                                                                                                                                                                            |
| `CLUSTER_URL` / `KUBECONFIG`                                           | No                   | Prefer auto-derived API URL from console                                                                                                                                                                                                                              |
| `ENMAAS_BASE_URL`, `ENMAAS_API_KEY`                                    | Live runs            | Skipped for `--dry-run`                                                                                                                                                                                                                                               |
| `ENMAAS_MODEL`                                                         | No                   | Default for all roles: `rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4`                                                                                                                                                                                             |
| `ENMAAS_PLANNER_MODEL`, `ENMAAS_OPERATOR_MODEL`, `ENMAAS_CRITIC_MODEL` | No                   | Optional per-role overrides (else Muse / `ENMAAS_MODEL`)                                                                                                                                                                                                              |
| `ENMAAS_OPERATOR_FAST_MODEL`                                           | No                   | Race a second (usually smaller) model on each operator turn; first `tool_calls` reply wins (abort the other). Off with `ON_QA_OPERATOR_RACE=0`                                                                                                                        |
| `ON_QA_AUTO_OBSERVE`                                                   | No                   | Post-click observe: `lean` (default, no screenshot), `full`, or `off`. `goto` never auto-observes (already returns a snapshot). Explicit `observe_ui` still takes screenshots                                                                                         |
| `ON_QA_CRITIC_RETRIES`                                                 | No                   | Critic correction passes for incomplete STR / wrong control (default `3`, max `8`)                                                                                                                                                                                    |
| `ON_QA_SETUP_CRITIC_RETRIES`                                           | No                   | Extra critic bounce-backs when STR only lacks UI precondition data e.g. saved searches (default `2`, max `8`)                                                                                                                                                         |
| `JIRA_EMAIL`, `JIRA_API_TOKEN`                                         | `-V` / `-t` / write  | Optional for `--pr` / `--explore` unless `--write-jira` is passed                                                                                                                                                                                                     |
| `JIRA_BASE_URL`                                                        | No                   | Default `https://redhat.atlassian.net`                                                                                                                                                                                                                                |
| `JIRA_RETRY_ATTEMPTS` / `JIRA_RETRY_BASE_MS`                           | No                   | Retry transient Jira failures (`fetch failed`, 429/502/503/504); default `4` attempts, `500`ms base backoff                                                                                                                                                           |
| `GITHUB_TOKEN`                                                         | Recommended          | PR / fix-version gate                                                                                                                                                                                                                                                 |
| `TEST_USERNAME`, `TEST_PASSWORD`                                       | Non-priv / read-only | Ensured via `test-users` IDP when needed                                                                                                                                                                                                                              |
| `ON_QA_NON_PRIV=1` / `ON_QA_READONLY=1`                                | No                   | Opt-in / force limited / view-only UI user (`--non-priv` flag; skipped by default)                                                                                                                                                                                    |
| `ON_QA_ACM=1`                                                          | No                   | ACM-only ticket filter (`--acm`): match **Jira summary** / **PR title** (ACM, multi-cluster, Fleet Virtualization) or **Jira description** (Fleet Virtualization). Without it those tickets are skipped. PR body “multi cluster” separately skips on non-ACM clusters |
| `ON_QA_ALLOW_NON_ACM=1`                                                | No                   | On a non-ACM cluster, still run when PR body mentions multi-cluster / ACM (`--allow-non-acm`; for fixes that apply to both)                                                                                                                                           |
| `ON_ACM=1` / `ON_QA_ACM_CLUSTER=1`                                     | No                   | Force ACM/Fleet guidance (also auto-detected via `oc get managedcluster`)                                                                                                                                                                                             |
| `ON_QA_ACM_HUB`                                                        | No                   | Hub ManagedCluster name for fleet URLs (default from local-cluster label, else `local-cluster`)                                                                                                                                                                       |
| `ON_QA_MOCK_MANAGED_CLUSTERS`                                          | No                   | Default on: when ACM hub has no _Available_ spokes (Fleet UI filter) and the ticket mentions managed/spoke clusters, mock them in the Cluster dropdown. Set `0` to disable                                                                                            |
| `ON_QA_MOCK_SPOKE_CLUSTERS`                                            | No                   | Comma-separated mock spoke names (default `onqa-spoke-east,onqa-spoke-west`)                                                                                                                                                                                          |
| `ON_QA_ALLOW_499=1`                                                    | No                   | Keep testing when PR is only on v4.99 (`--allow-4.99`; skipped by default)                                                                                                                                                                                            |
| `ON_QA_SKIP_BUNDLE=1`                                                  | No                   | Skip CNV brew/Version Explorer membership (`--skip-bundle`); release-branch merge check still required                                                                                                                                                                |
| `ON_QA_SKIP_PR=1`                                                      | No                   | Skip kubevirt-plugin merged-PR gate (`--skip-pr`); validate STR/Expected when the fix landed in another repo                                                                                                                                                          |
| `ON_QA_S390X=1`                                                        | No                   | Opt-in to s390x / IBM Z scenarios (`--s390x` flag; skipped by default)                                                                                                                                                                                                |
| `ON_QA_RELEASE_BRANCH` / `ON_QA_CODE_REF`                              | No                   | Target branch for PR check & codebase context (default `release-4.18`; or `--release-branch <branch>`)                                                                                                                                                                |
| `ON_QA_CNV_VERSION`                                                    | No                   | Under-test brew build for bundle gate / summary (same as `--cnv-version`, e.g. `v4.18.0.rhel9-68`)                                                                                                                                                                    |
| `ON_QA_CNV_VERSION_EXPLORER_URL`                                       | No                   | Version Explorer base (default `https://cnv-version-explorer.apps.cnv2.engineering.redhat.com`)                                                                                                                                                                       |
| `ON_QA_MAX_MS`                                                         | No                   | Wall-clock cap **per segment** (default `120000` = 2 min; `0`/`unlimited` disables)                                                                                                                                                                                   |
| `ON_QA_MAX_SEGMENTS`                                                   | No                   | Short context-reset segments before mandatory adjudication (default `3`)                                                                                                                                                                                              |
| `ON_QA_MAX_TURNS`                                                      | No                   | Turn slice per segment before clean handoff (default `8`)                                                                                                                                                                                                             |
| `WORKERS` / `ON_QA_CONCURRENCY`                                        | No                   | Parallel ticket workers for multi-ticket `-V` runs (default `3`, or `-w`/`--workers <n>`)                                                                                                                                                                             |
| `PLAYWRIGHT_VIEWPORT`                                                  | No                   | Default `1280x800`                                                                                                                                                                                                                                                    |
| `PLAYWRIGHT_BROWSER` / `PLAYWRIGHT_HEADED`                             | No                   | Default chromium; headed via env if set                                                                                                                                                                                                                               |
| `ON_QA_VIDEO=1`                                                        | No                   | Enable playwright-cli video recording (default **off** — evidence is screenshots)                                                                                                                                                                                     |
| `ON_QA_VISION=0`                                                       | No                   | Disable screenshot vision parts for operator/critic (default **on**; strips images if EnMaaS rejects multimodal)                                                                                                                                                      |
| `TEST_NS`                                                              | No                   | Fixture namespace (default `pw-test-ns`)                                                                                                                                                                                                                              |

---

## Behavior notes

- **Fixtures & preview features:** authenticated `oc` (kubeadmin) enables all CNV Preview features (`kubevirt-ui-features` ConfigMap flags + `HyperConverged` `passt` and `Template` feature gates, waiting briefly for `virtualmachinetemplates.template.kubevirt.io` if newly enabled) in parallel with browser login, and runs minimal setup unless the PR itself modifies a UI creation flow (catalog/wizard/form). Manifests get `ai-on-qa` / `ai-on-qa-run` labels; orchestrator deletes only touched kinds after runs that mutated cluster state. Namespace is created if missing; **deleting** namespaces / node / exec / debug stays blocked.
- **Non-priv / read-only:** detected from Jira/PR text (permission-gap wording, or forced via `--non-priv` / env). **UI = limited user**; **`oc` = kubeadmin** (fixtures + ticket RBAC via `adm policy add-|remove-` / RoleBindings). Critic rejects PASS/FAIL if masthead is still `kube:admin`. Namespace RBAC includes `cluster-monitoring-view` for Prometheus.
- **Happy-path-only 4-stage pipeline with guaranteed final verdict:** (1) **Repo Scout** runs a 2-hop `git grep` reverse-import trace in parallel with browser login, (2) **Planner** emits a single happy-path `ValidationContract` (max 3 steps, no edge/negative/error-injection requirements), (3) **Segment Operator** executes short context-reset segments (**2 min / 8 turns**, up to **3** by default) with a tight **observe loop** (a11y snapshot + console/network + screenshot, auto after clicks; `observe_ui` tool; vision when EnMaaS accepts images) — video off by default, and (4) **Evidence Critic** re-observes live UI (+ screenshot) vs `antiTargets` **and** a happy-path brief (contract + this-checkout UI map) so analyses that wandered off-path are rejected even when the page looks “fine”.
- **Release-branch fix cross-check (pre-flight):** before opening a browser, `release-branch-check.ts` resolves the target branch (`release-4.18` by default on this line; override with `--release-branch` / `ON_QA_RELEASE_BRANCH`, e.g. `release-4.18` when it exists) and verifies **both** merge-commit ancestry on that branch (`GitHub Compare API` + local `git` fallback) **and** that the PR’s distinctive code changes still exist on the branch tip (`GitHub Contents API` + local `git` fallback). Missing backports (`SKIPPED`) and reverted fixes (`FAIL`) are caught immediately, and when multiple PRs exist (e.g. `main` + release backport), only the PR(s) present on the target branch feed the Planner and Operator.
- **CNV bundle membership (pre-flight):** `cnv-bundle-check.ts` calls Version Explorer `GetFirstBuildByPullRequest` for each linked PR and **SKIPPED** when the fix is not proven in a brew build **≤** `--cnv-version` / cluster CNV — including first appearance **above** under-test, **v4.99** bundles (unless `--allow-4.99` / `ON_QA_ALLOW_499=1`), and explorer “No bundles containing…” / empty responses. Bypass with `--skip-bundle` / `ON_QA_SKIP_BUNDLE=1` (release-branch merge check still runs).
- **Merged-PR discovery:** by default tickets need a merged PR in `kubevirt-ui/kubevirt-plugin`. Use `--skip-pr` / `ON_QA_SKIP_PR=1` when the fix landed elsewhere (e.g. `openshift/monitoring-plugin`) — validates live STR/Expected only (also skips release-branch/src/bundle gates for that ticket when no plugin PR was found).
- **QA Contact:** skip only when a _human_ QA Contact differs from `JIRA_EMAIL`. Always proceed when the runner is `cnv-qe-jira@redhat.com` (Jenkins bot), when the contact is that bot, or when the field is empty.
- **HOME / cache:** `playwright-cli` writes under `$XDG_CACHE_HOME` or `$HOME/.cache`. If that mkdir fails (Jenkins often sets `HOME=/home/jenkins`), ON_QA relocates `HOME` to `$WORKSPACE/.on-qa-home`.
- **`src/` / `package.json` gate:** tickets are **SKIPPED** only when **none** of the linked PRs modify repo-root `src/` or root `package.json` — checked across all bound PRs before release/bundle filtering. A multi-PR ticket stays in scope if at least one PR touches either. **package.json-only** PRs (dep bumps) are validated as UI stability smokes — PASS when named surfaces load without the bug; not Unable-to-test solely for missing “large ACM” scale.
- **`--write-jira`:** comments, attachments, and `ai-verified` only on **PASS** (FAIL/SKIPPED/BLOCKED/ERROR stay quiet). `--mark-verified` still requires `--write-jira` and only transitions PASS tickets.
- **`--feature` (QE feature tasks):** with `-t CNV-…`, resolve parent Epic → sibling story titled `DEV:` / `[DEV]`, validate that DEV Goal/User Stories on the cluster; with `--write-jira`, comment/close QE subtasks **only on PASS**. Does not use the ON_QA/MODIFIED bug queue gate.
- **Verified clones:** if the ticket has clone links already in Verified, their STR + recent comments are added to the brief. When a clone has an ON_QA agent validation comment (`Setup:` / `Steps to Reproduce:` / `Result:`), that script is preferred for reuse — adapted to this release’s UI map (routes/selectors), not copied verbatim from another version.
- **Short non-blocking segments with live handoff:** runs in compact segments (default **2 min** / **8 turns**, up to **3** segments; long-run STR families get a slightly higher cap). Critic gets **three** bounce-backs by default (`ON_QA_CRITIC_RETRIES`, max 8) so multi-surface STR (e.g. snapshots + SSH/services) can finish after incomplete rejects. Simple checks finish in Segment 1; longer flows hand off with live snapshot + next step. Set `ON_QA_MAX_MS=0` only when you intentionally want unbounded exploration. After critic retries are exhausted, incomplete STR stays **BLOCKED** (no free-exploration bypass).
- **Create-from-template / RunStrategy (e.g. CNV-103094):** OC clones an existing cluster base template into the test namespace, sets nested `runStrategy=Always`, and polls until ready; UI only selects that custom template, checks **Start this VirtualMachine after creation**, creates the VM, and judges YAML `runStrategy` (Always vs RerunOnFailure). **Clone VM** tickets similarly OC-seed the source VM.
- **UI navigation map (`lib/ui-nav-map.ts`):** scoped to **this checkout (release-4.18)** — `/catalog`, `/templates`, `/virtualization-migrations`, etc. from `src` + Playwright E2E. Other release lines keep their own map on those branches. Injected into every operator brief; bootstrap + scoped STR guides consume it.
- **Locator codebase self-check (`lib/locator-codebase-check.ts`):** every brief greps mapped data-test / routes against `src/` and `playwright/{src,tests}/`. Operator also has `verify_locator` for ad-hoc checks. MISSING → click by visible STR label; map was corrected where self-check found stale ids (`wizard-create-button` → `create-virtual-machine`, catalog filter ids).

Artifacts (per ticket): `playwright/on-qa/.sessions/<TICKET>/validation.webm` and `validation-report.md` (gitignored). Video chapters mark major steps; each `oc` call also paints a short on-page overlay with the command and stdout/stderr so fixture output is visible in the recording.
