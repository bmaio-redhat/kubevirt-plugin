#!/usr/bin/env node
import '../load-env';

// ON_QA always talks to a real cluster — ignore IS_LOCAL / SKIP_OC_LOGIN for oc setup.
process.env.ON_QA_VALIDATE = '1';

import { parseArgs } from 'node:util';

import { buildSessionConfig, syncClusterUrlFromConsole } from './lib/config';
import { ensureWritableOnQaHome } from './lib/writable-home';

ensureWritableOnQaHome();
import {
  discoverEnmaasModels,
  resolveOperatorFastModel,
  resolveRoleModel,
} from './lib/enmaas-client';
import { formatVerdictLabel } from './lib/enmaas-agent';
import { VALIDATABLE_BUG_STATUSES } from './lib/jira-client';
import { exploreModule } from './lib/module-explore';
import { validateFeatureTickets } from './lib/feature-validate';
import { assertOnQaEnv, validateFixVersion, type TicketOutcome } from './lib/on-qa-validate';
import { validatePullRequests } from './lib/pr-validate';
import type { SessionConfig } from './lib/types';

const { values: flags, positionals } = parseArgs({
  options: {
    version: { type: 'string', short: 'V' },
    'release-branch': { type: 'string' },
    'cnv-version': { type: 'string' },
    ticket: { type: 'string', short: 't', multiple: true },
    status: { type: 'string', multiple: true },
    pr: { type: 'string', multiple: true },
    explore: { type: 'string' },
    scenarios: { type: 'string' },
    feature: { type: 'boolean' },
    'skip-critic': { type: 'boolean' },
    'non-priv': { type: 'boolean' },
    acm: { type: 'boolean' },
    'allow-non-acm': { type: 'boolean' },
    'allow-4.99': { type: 'boolean' },
    'skip-bundle': { type: 'boolean' },
    'skip-pr': { type: 'boolean' },
    s390x: { type: 'boolean' },
    limit: { type: 'string' },
    workers: { type: 'string', short: 'w' },
    concurrency: { type: 'string' },
    'dry-run': { type: 'boolean' },
    'write-jira': { type: 'boolean' },
    'mark-verified': { type: 'boolean' },
    verbose: { type: 'boolean', short: 'v' },
    'console-url': { type: 'string' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
  allowPositionals: true,
  strict: false,
});

function parseTicketKeys(flagValues: Array<string | boolean> | undefined, pos: string[]): string[] {
  const raw: string[] = [];
  for (const v of flagValues || []) {
    if (typeof v === 'string') raw.push(v);
  }
  for (const p of pos) {
    if (/^CNV-\d+$/i.test(p.trim())) raw.push(p);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const chunk of raw) {
    for (const token of chunk.split(/[\s,]+/)) {
      const clean = token.trim().toUpperCase();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function parsePrNumbers(flagValues: Array<string | boolean> | undefined): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const v of flagValues || []) {
    if (typeof v !== 'string') continue;
    for (const token of v.split(/[\s,#]+/)) {
      if (!/^\d+$/.test(token.trim())) continue;
      const num = parseInt(token.trim(), 10);
      if (num > 0 && !seen.has(num)) {
        seen.add(num);
        out.push(num);
      }
    }
  }
  return out;
}

function parseStatuses(flagValues: Array<string | boolean> | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of flagValues || []) {
    if (typeof v !== 'string') continue;
    for (const token of v.split(/[\s,]+/)) {
      const clean = token.trim().toUpperCase();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.length ? out : [...VALIDATABLE_BUG_STATUSES];
}

function printHelp(): void {
  console.log(`
on-qa-validate — EnMaaS AI-driven bugfix & exploratory validator for OpenShift Virtualization

USAGE
  # Bugfix queue or specific ticket(s) (primary mode)
  npm run on-qa-validate -- -V 4.18.0
  npm run on-qa-validate -- -V 4.18.0 --ticket CNV-96253
  npm run on-qa-validate -- -V 4.18.0 --ticket CNV-96253,CNV-102200
  npm run on-qa-validate -- -V 4.18.0 --dry-run
  npm run on-qa-validate -- -V 4.18.0 --ticket CNV-96253 --write-jira --mark-verified

  # Validate GitHub PR(s) directly on the cluster
  npm run on-qa-validate -- --pr 4617
  npm run on-qa-validate -- --pr 4617,4620 -V 4.18.0

  # AI-driven module exploratory / regression suite (STD + src/views + recent PRs/bugs)
  npm run on-qa-validate -- --explore bootablevolumes --scenarios 3

  # QE feature task: Epic → DEV story acceptance, comment QE + close QE subtasks
  npm run on-qa-validate -- -V 4.18.0 --feature --ticket CNV-92052 --write-jira

OPTIONS
  -V, --version <id>       Fix version (e.g. 4.18.0, 4.18.z, CNV v4.18.0)
      --cnv-version <ver>  Override CNV version label for Jira/report summary (skips OCP version)
      --release-branch <b> Target branch to verify PRs against (default: release-4.18)
  -t, --ticket <key[,..]>  One or more Jira ticket keys (repeatable or comma-separated)
      --status <st[,..]>   Allowed Jira statuses (default: ON_QA,MODIFIED; e.g. --status MODIFIED)
      --pr <num[,..]>      Validate one or more GitHub PR numbers directly
      --explore <module>   Explore/validate a plugin module (e.g. bootablevolumes, vm-wizard)
      --scenarios <n>      Number of scenarios for --explore (default 3, max 8)
      --feature            QE feature mode (requires -t): resolve parent Epic → sibling DEV:/[DEV] story, test that acceptance, comment the QE ticket, close QE subtasks (with --write-jira)
      --skip-critic        Skip Stage 4 independent Evidence Critic pass
      --non-priv           Include non-privileged / read-only scenarios (skipped by default)
      --acm                Only run tickets that mention ACM / multi-cluster / Fleet Virtualization (Jira summary, Jira description for Fleet Virtualization, or PR title). Without this flag those tickets are skipped. PR body "multi cluster" separately skips on non-ACM clusters
      --allow-non-acm      On a non-ACM cluster, still run when the PR body mentions multi-cluster / ACM (fix applies to both ACM and standalone)
      --allow-4.99         Keep testing when PR is only on v4.99 (dev-preview) — skipped without this flag
      --skip-bundle        Skip CNV brew/Version Explorer membership gate (still requires PR merged on target release branch)
      --skip-pr            Skip kubevirt-plugin merged-PR gate (validate STR/Expected when fix landed in another repo)
      --s390x              Include s390x / IBM Z scenarios (skipped by default)
      --limit <n>          Max tickets when querying Jira queue (default: all)
  -w, --workers <n>        Parallel ticket workers (matches Playwright WORKERS, default 3)
      --dry-run            Queue/plan + gates only (no browser / cluster changes)
      --write-jira         On PASS only: comment/attach + ai-verified label (off by default; non-PASS stays quiet)
      --mark-verified      With --write-jira: also transition PASS to Verified (off by default)
  -v, --verbose            Stream EnMaaS capstone steps after the operator loop starts
      --console-url        Override WEB_CONSOLE_URL
      --json               JSON results
  -h, --help               Show help

ENV (same cluster vars as Playwright E2E)
  WEB_CONSOLE_URL, OPENSHIFT_USERNAME, OPENSHIFT_PASSWORD, CLUSTER_URL/KUBECONFIG
  ENMAAS_BASE_URL, ENMAAS_API_KEY
  Optional: ENMAAS_MODEL (default Muse Spark), ENMAAS_PLANNER_MODEL, ENMAAS_OPERATOR_MODEL, ENMAAS_CRITIC_MODEL, ENMAAS_OPERATOR_FAST_MODEL
  JIRA_EMAIL, JIRA_API_TOKEN, JIRA_BASE_URL (required for -V/-t queue & --write-jira)
  GITHUB_TOKEN (recommended)
`);
}

async function main(): Promise<void> {
  const prNumbers = parsePrNumbers(flags.pr as Array<string | boolean> | undefined);
  const exploreTarget = typeof flags.explore === 'string' ? flags.explore.trim() : '';
  const featureMode = !!flags.feature;
  const statuses = parseStatuses(flags.status as Array<string | boolean> | undefined);

  const tickets = parseTicketKeys(flags.ticket as Array<string | boolean> | undefined, positionals);

  if (flags.help || (!flags.version && prNumbers.length === 0 && !exploreTarget)) {
    printHelp();
    process.exit(flags.help ? 0 : 1);
  }

  if (featureMode && tickets.length === 0) {
    console.error(
      '[Error] --feature requires at least one -t/--ticket QE feature key (e.g. CNV-92052)',
    );
    process.exit(1);
  }
  if (featureMode && (prNumbers.length > 0 || exploreTarget)) {
    console.error('[Error] --feature cannot be combined with --pr or --explore');
    process.exit(1);
  }

  const releaseBranch =
    typeof flags['release-branch'] === 'string' ? flags['release-branch'].trim() : undefined;
  if (releaseBranch) {
    process.env.ON_QA_RELEASE_BRANCH = releaseBranch;
  }
  const overrides: Partial<SessionConfig> = {};
  if (flags['console-url']) {
    overrides.consoleUrl = flags['console-url'] as string;
    process.env.WEB_CONSOLE_URL = overrides.consoleUrl;
  }
  const config = buildSessionConfig(overrides);
  const apiUrl = syncClusterUrlFromConsole(config.consoleUrl);
  const dryRun = !!flags['dry-run'];
  const writeJira = !!flags['write-jira'];
  const markVerified = !!flags['mark-verified'];
  const skipCritic = !!flags['skip-critic'];
  const needsJira = writeJira || tickets.length > 0 || (prNumbers.length === 0 && !exploreTarget);

  try {
    assertOnQaEnv({ dryRun, needsJira });
  } catch (err) {
    console.error(`[Error] ${(err as Error).message}`);
    process.exit(1);
  }

  if (markVerified && !writeJira) {
    console.warn('[on-qa] --mark-verified has no effect without --write-jira');
  }

  const modeSummary = exploreTarget
    ? `explore=${exploreTarget}`
    : prNumbers.length
    ? `prs=${prNumbers.map((n) => `#${n}`).join(', ')}`
    : featureMode
    ? `feature · fixVersion=${flags.version} · tickets=${tickets.join(', ')}`
    : `fixVersion=${flags.version} · status=${statuses.join(',')}${
        tickets.length ? ` · tickets=${tickets.join(', ')}` : ''
      }`;

  console.log(`\n  ON_QA AI validate · ${modeSummary}`);
  console.log(`  Cluster: ${config.consoleUrl}`);
  if (apiUrl) console.log(`  API: ${apiUrl}`);
  if (!dryRun) {
    const models = await discoverEnmaasModels();
    const fastOp = resolveOperatorFastModel();
    console.log(
      `  EnMaaS roles: planner=${resolveRoleModel('planner')} · operator=${resolveRoleModel(
        'operator',
      )}${fastOp ? ` (race+${fastOp})` : ''} · critic=${resolveRoleModel('critic')}${
        models.ids.length ? ` (${models.ids.length} endpoint models available)` : ''
      }`,
    );
  }
  console.log('');

  const onEvent = (msg: string): void => console.log(`[Action] ${msg}`);
  let outcomes: TicketOutcome[];

  if (exploreTarget) {
    outcomes = await exploreModule({
      moduleName: exploreTarget,
      scenariosCount: flags.scenarios ? parseInt(flags.scenarios as string, 10) : 3,
      fixVersion: flags.version as string | undefined,
      config,
      dryRun,
      skipCritic,
      verbose: !!flags.verbose,
      onEvent,
    });
  } else if (prNumbers.length > 0) {
    outcomes = await validatePullRequests({
      prNumbers,
      fixVersion: flags.version as string | undefined,
      config,
      dryRun,
      writeJira,
      markVerified,
      skipCritic,
      verbose: !!flags.verbose,
      onEvent,
    });
  } else if (featureMode) {
    outcomes = await validateFeatureTickets({
      tickets,
      fixVersion: flags.version as string,
      cnvVersion: typeof flags['cnv-version'] === 'string' ? flags['cnv-version'] : undefined,
      config,
      dryRun,
      writeJira,
      skipCritic,
      verbose: !!flags.verbose,
      onEvent,
    });
  } else {
    outcomes = await validateFixVersion({
      fixVersion: flags.version as string,
      cnvVersion: typeof flags['cnv-version'] === 'string' ? flags['cnv-version'] : undefined,
      config,
      tickets: tickets.length ? tickets : undefined,
      statuses,
      limit: flags.limit ? parseInt(flags.limit as string, 10) : undefined,
      concurrency:
        flags.workers || flags.concurrency
          ? parseInt((flags.workers || flags.concurrency) as string, 10)
          : undefined,
      dryRun,
      writeJira,
      markVerified,
      skipCritic,
      allowNonPriv: !!flags['non-priv'],
      allowAcm: !!flags.acm,
      allowNonAcmMulticluster: !!flags['allow-non-acm'],
      allow499: !!flags['allow-4.99'],
      skipBundle: !!flags['skip-bundle'],
      skipPr: !!flags['skip-pr'],
      allowS390x: !!flags.s390x,
      verbose: !!flags.verbose,
      onEvent,
    });
  }

  if (flags.json) {
    console.log(JSON.stringify(outcomes, null, 2));
  } else {
    console.log('\nON_QA results');
    for (const o of outcomes) {
      const note = o.jiraWritten ? ' (jira updated)' : '';
      const reason = String(o.reason || '')
        .replace(/\\n/g, '\n')
        .trim();
      const lines = reason
        .split(/\n+/)
        .map((l) => l.trim())
        .filter(Boolean);
      const statusLabel = formatVerdictLabel(o.status);
      if (lines.length <= 1) {
        console.log(`[Status] ${o.key} ${statusLabel} — ${reason || '(no summary)'}${note}`);
      } else {
        console.log(`[Status] ${o.key} ${statusLabel}${note}`);
        for (const line of lines) console.log(`  ${line}`);
      }
    }
  }

  // Transient Jira/GitHub fetch failures are SKIPPED so the rest of the queue can finish.
  // Only real FAIL (or unexpected ERROR) fail the process.
  const failed = outcomes.some((o) => o.status === 'FAIL' || o.status === 'ERROR');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(`[Error] ${err.message}`);
  process.exit(1);
});
