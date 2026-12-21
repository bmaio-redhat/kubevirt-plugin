#!/usr/bin/env node
import '../load-env';

// ON_QA always talks to a real cluster — ignore IS_LOCAL / SKIP_OC_LOGIN for oc setup.
process.env.ON_QA_VALIDATE = '1';

import { parseArgs } from 'node:util';

import { buildSessionConfig, syncClusterUrlFromConsole } from './lib/config';
import { assertOnQaEnv, validateFixVersion } from './lib/on-qa-validate';
import type { SessionConfig } from './lib/types';

const { values: flags } = parseArgs({
  options: {
    version: { type: 'string', short: 'V' },
    ticket: { type: 'string' },
    limit: { type: 'string' },
    'skip-pr': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    'write-jira': { type: 'boolean' },
    'mark-verified': { type: 'boolean' },
    verbose: { type: 'boolean', short: 'v' },
    'console-url': { type: 'string' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
  allowPositionals: false,
  strict: false,
});

function printHelp(): void {
  console.log(`
on-qa-validate — Validate ON_QA CNV UI bugs on a live cluster (EnMaaS + playwright-cli)

USAGE
  npm run on-qa-validate -- -V 5.0.z
  npm run on-qa-validate -- -V 5.0.z --ticket CNV-102200
  npm run on-qa-validate -- -V 5.0.z --dry-run
  npm run on-qa-validate -- -V 5.0.z --ticket CNV-102200 --write-jira
  npm run on-qa-validate -- -V 5.0.z --ticket CNV-102200 --write-jira --mark-verified

OPTIONS
  -V, --version <id>   Fix version (e.g. 5.0.z, CNV v5.0.z)
      --ticket <key>   Single ticket
      --limit <n>      Max tickets (default 50)
      --dry-run        Queue + gates only
      --skip-pr            Skip kubevirt-plugin merged-PR gate (validate STR/Expected when fix landed in another repo)
      --write-jira     Comment/attach + ai-verified label on PASS (off by default)
      --mark-verified  With --write-jira: also transition PASS to Verified (off by default)
  -v, --verbose        Stream EnMaaS capstone steps (mark_step/goto/oc/verdict) after the loop starts
      --console-url    Override WEB_CONSOLE_URL
      --json           JSON results
  -h, --help           Show help

ENV (same cluster vars as Playwright E2E)
  WEB_CONSOLE_URL, OPENSHIFT_USERNAME, OPENSHIFT_PASSWORD, CLUSTER_URL/KUBECONFIG
  ENMAAS_BASE_URL, ENMAAS_API_KEY, ENMAAS_MODEL
  JIRA_EMAIL, JIRA_API_TOKEN, JIRA_BASE_URL
  GITHUB_TOKEN (recommended)
`);
}

async function main(): Promise<void> {
  if (flags.help || !flags.version) {
    printHelp();
    process.exit(flags.help ? 0 : 1);
  }

  const overrides: Partial<SessionConfig> = {};
  if (flags['console-url']) {
    overrides.consoleUrl = flags['console-url'] as string;
    process.env.WEB_CONSOLE_URL = overrides.consoleUrl;
  }
  const config = buildSessionConfig(overrides);
  const apiUrl = syncClusterUrlFromConsole(config.consoleUrl);

  try {
    assertOnQaEnv(!!flags['dry-run']);
  } catch (err) {
    console.error(`[Error] ${(err as Error).message}`);
    process.exit(1);
  }

  const writeJira = !!flags['write-jira'];
  const markVerified = !!flags['mark-verified'];
  if (markVerified && !writeJira) {
    console.warn('[on-qa] --mark-verified has no effect without --write-jira');
  }

  console.log(
    `\n  ON_QA validate · fixVersion=${flags.version}${
      flags.ticket ? ` · ticket=${flags.ticket}` : ''
    }`,
  );
  console.log(`  Cluster: ${config.consoleUrl}`);
  if (apiUrl) console.log(`  API: ${apiUrl}`);
  console.log('');

  const outcomes = await validateFixVersion({
      skipPr: !!flags['skip-pr'],
    fixVersion: flags.version as string,
    config,
    ticket: flags.ticket as string | undefined,
    limit: flags.limit ? parseInt(flags.limit as string, 10) : 50,
    dryRun: !!flags['dry-run'],
    writeJira,
    markVerified,
    verbose: !!flags.verbose,
    onEvent: (msg) => console.log(`[Action] ${msg}`),
  });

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
      if (lines.length <= 1) {
        console.log(`[Status] ${o.key} ${o.status} — ${reason || '(no summary)'}${note}`);
      } else {
        console.log(`[Status] ${o.key} ${o.status}${note}`);
        for (const line of lines) console.log(`  ${line}`);
      }
    }
  }

  const failed = outcomes.some((o) => o.status === 'FAIL' || o.status === 'ERROR');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(`[Error] ${err.message}`);
  process.exit(1);
});
