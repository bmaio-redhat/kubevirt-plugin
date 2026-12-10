# ON_QA validation

Agentic validation of `ON_QA` CNV UI bugs against a live OpenShift / CNV cluster.
Uses **EnMaaS** (LLM tool loop) + **`playwright-cli`** (browser) + **`oc`** (fixtures).

Same cluster env as Playwright E2E (`WEB_CONSOLE_URL`, `OPENSHIFT_*`, …).
`IS_LOCAL` / `SKIP_OC_LOGIN` do **not** disable `oc` here (`ON_QA_VALIDATE=1`).

---

## Required dependencies

| Dependency                 | Purpose                                               | Install                                                                                                                    |
| -------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Node.js ≥ 22, npm ≥ 10.9   | Runner (`ts-node` via repo `npm install`)             | Same as Playwright E2E                                                                                                     |
| `oc` on `PATH`             | Fixture create/get/delete, kubeadmin + non-priv login | [OpenShift CLI](https://docs.openshift.com/container-platform/latest/cli_reference/openshift_cli/getting-started-cli.html) |
| `playwright-cli` on `PATH` | Bound browser session (snapshot/click/goto/video)     | `npm install -g @playwright/cli` then `playwright-cli --version`                                                           |
| Chromium (via Playwright)  | Browser engine for `playwright-cli`                   | `npx playwright install chromium` (from repo root after `npm install`)                                                     |
| Network access             | Console URL, Jira, EnMaaS, GitHub (PR gate)           | VPN / cluster reachability as needed                                                                                       |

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
npx playwright install chromium
npm install -g @playwright/cli   # if playwright-cli is not already on PATH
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
ENMAAS_MODEL=<model-id>

# GitHub PR gate (recommended)
GITHUB_TOKEN=<token>   # or: GITHUB_TOKEN="$(gh auth token)"

# Non-priv / read-only tickets (when Jira/PR asks for limited UI user)
TEST_USERNAME=testuser-1
TEST_PASSWORD=<password>
# READONLY_USERNAME=…   # optional; defaults to TEST_USERNAME with view-only RBAC
```

---

## Commands

```bash
# Dry-run (Jira queue + PR gate only — no browser / EnMaaS)
npm run on-qa-validate -- -V 5.0.z --dry-run

# Live validate one ticket (local artifacts only; no Jira write)
GITHUB_TOKEN="$(gh auth token)" npm run on-qa-validate -- -V 5.0.z --ticket CNV-102200

# Opt-in Jira comment / attach / ai-verified label on PASS (does NOT change status)
GITHUB_TOKEN="$(gh auth token)" npm run on-qa-validate -- -V 5.0.z --ticket CNV-102200 --write-jira

# Also transition PASS tickets to Verified (requires --write-jira; off by default)
GITHUB_TOKEN="$(gh auth token)" npm run on-qa-validate -- -V 5.0.z --ticket CNV-102200 --write-jira --mark-verified
```

CLI flags: `-V` / `--version`, `--ticket`, `--limit`, `--dry-run`, `--write-jira`, `--mark-verified`, `-v` / `--verbose` (EnMaaS step stream), `--console-url`, `--json`, `-h`.

By default, `[Action]` logs stop after `Running EnMaaS validation loop…` (setup/teardown still print). Pass `-v` / `--verbose` to stream agent capstones (`mark_step`, `goto`, `oc`, verdict).

---

## Environment reference

| Variable                                            | Required             | Notes                                                                           |
| --------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------- |
| `WEB_CONSOLE_URL`                                   | Yes                  | Or `BASE_URL` / `BRIDGE_BASE_ADDRESS`                                           |
| `OPENSHIFT_USERNAME` / `OPENSHIFT_PASSWORD`         | Yes (live)           | kubeadmin for `oc` + default console login                                      |
| `CLUSTER_URL` / `KUBECONFIG`                        | No                   | Prefer auto-derived API URL from console                                        |
| `ENMAAS_BASE_URL`, `ENMAAS_API_KEY`, `ENMAAS_MODEL` | Live runs            | Skipped for `--dry-run`                                                         |
| `JIRA_EMAIL`, `JIRA_API_TOKEN`                      | Yes                  | Ticket search; writes need `--write-jira` (label only unless `--mark-verified`) |
| `JIRA_BASE_URL`                                     | No                   | Default `https://redhat.atlassian.net`                                          |
| `GITHUB_TOKEN`                                      | Recommended          | PR / fix-version gate                                                           |
| `TEST_USERNAME`, `TEST_PASSWORD`                    | Non-priv / read-only | Ensured via `test-users` IDP when needed                                        |
| `ON_QA_NON_PRIV=1` / `ON_QA_READONLY=1`             | No                   | Force limited / view-only UI user                                               |
| `ON_QA_RELEASE_BRANCH` / `ON_QA_CODE_REF`           | No                   | Force codebase context (e.g. `release-4.20`); else git / PR base / cluster OCP  |
| `ON_QA_MAX_MS`                                      | No                   | Wall-clock budget **per segment** (default `900000` = 15 min)                   |
| `ON_QA_MAX_SEGMENTS`                                | No                   | Continuation segments after a budget timeout (default `3`, max `10`)            |
| `ON_QA_MAX_TURNS`                                   | No                   | Optional turn cap (default: safety ceiling only)                                |
| `PLAYWRIGHT_VIEWPORT`                               | No                   | Default `1920x1080`                                                             |
| `PLAYWRIGHT_BROWSER` / `PLAYWRIGHT_HEADED`          | No                   | Default chromium; headed via env if set                                         |
| `TEST_NS`                                           | No                   | Fixture namespace (default `pw-test-ns`)                                        |

---

## Behavior notes

- **Fixtures:** authenticated `oc` (kubeadmin) for setup unless the ticket explicitly requires UI create. Manifests get `ai-on-qa` / `ai-on-qa-run` labels; orchestrator deletes those resources after each ticket. Namespace is created if missing; **deleting** namespaces / node / exec / debug stays blocked.
- **Non-priv / read-only:** detected from Jira/PR text (or forced via env). kubeadmin still drives `oc`; console opens as the limited user. Namespace RBAC includes `cluster-monitoring-view` for Prometheus.
- **STR-first, UI-proof:** agent follows Steps to Reproduce; Expected must be confirmed in the console (video/snapshot), not via `oc` alone. `oc` seeds fixtures only. Modals/menus: after open, snapshot uses overlay targets (`[role=dialog]`, `[role=menu]`, …) so portal UI is not lost to full-page truncation.
- **Release codebase:** brief includes the release tree under test (`release-X.Y` from env, git HEAD, PR base, or cluster OCP). Agent must match that branch’s UI — not main/newer.
- **QA Contact:** if the ticket already has a QA Contact whose email differs from `JIRA_EMAIL`, the ticket is **SKIPPED** (left for that assignee). Empty contact → proceed; runner may set QA Contact on write.
- **Verified clones:** if the ticket has clone links already in Verified, their STR + recent validation comments are added to the brief so the agent mirrors that successful UI path.
- **Budget / segments:** each segment has `ON_QA_MAX_MS`. On timeout the orchestrator starts a continuation segment (up to `ON_QA_MAX_SEGMENTS`) with prior `mark_step` progress so remaining STR can finish — not an immediate cold BLOCKED. Only after the last segment times out (or non-timeout BLOCKED) is the ticket left BLOCKED. Slow load or snapshot truncation alone is not BLOCKED.

Artifacts (per ticket): `playwright/on-qa/.sessions/<TICKET>/evidence.png` and `validation.webm` (gitignored). Video chapters mark major steps; each `oc` call also paints a short on-page overlay with the command and stdout/stderr so fixture output is visible in the recording.
