import * as fs from 'node:fs';
import * as path from 'node:path';

import { EnvVariables } from '../../src/utils/env-variables';
import { generateRandomName } from '../../src/utils/random-data-generator';

import { artifactDir } from './browser-session';
import { detectClusterEnv, formatClusterEnv, type ClusterEnv } from './cluster-version';
import {
  formatCodebaseContext,
  resolveCodebaseContext,
  type CodebaseContext,
} from './codebase-context';
import { enmaasChatCompletion, extractJsonObject, messageContentToText } from './enmaas-client';
import { searchModulePRs } from './github-client';
import { buildCriticHappyPathBrief } from './happy-path-brief';
import { searchModuleBugs } from './jira-client';
import { buildAuthMode, formatAuthModeForPrompt, type AuthMode } from './nonpriv-auth';
import { runContractOnCluster, type TicketOutcome } from './on-qa-validate';
import { formatContractForPrompt, type ValidationContract } from './repo-scout';
import type { SessionConfig } from './types';

function normalizeSlug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function collectModuleAssets(moduleName: string): {
  stdExcerpts: string[];
  viewFiles: string[];
} {
  const needle = normalizeSlug(moduleName);
  const stdExcerpts: string[] = [];
  const testsRoot = path.join(process.cwd(), 'playwright', 'tests');

  if (fs.existsSync(testsRoot)) {
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (
          entry.isFile() &&
          entry.name.endsWith('.md') &&
          (normalizeSlug(entry.name).includes(needle) ||
            normalizeSlug(path.basename(dir)).includes(needle))
        ) {
          const content = fs.readFileSync(full, 'utf-8').slice(0, 2_200);
          stdExcerpts.push(`### ${path.relative(process.cwd(), full)}\n${content}`);
        }
      }
    };
    walk(testsRoot);
  }

  const viewFiles: string[] = [];
  const viewsRoot = path.join(process.cwd(), 'src', 'views');
  if (fs.existsSync(viewsRoot)) {
    for (const dirEntry of fs.readdirSync(viewsRoot, { withFileTypes: true })) {
      if (!dirEntry.isDirectory()) continue;
      if (
        !normalizeSlug(dirEntry.name).includes(needle) &&
        !needle.includes(normalizeSlug(dirEntry.name))
      ) {
        continue;
      }
      const subRoot = path.join(viewsRoot, dirEntry.name);
      const walkSrc = (d: string): void => {
        if (viewFiles.length >= 35) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, e.name);
          if (e.isDirectory()) walkSrc(full);
          else if (/\.[jt]sx?$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) {
            viewFiles.push(path.relative(process.cwd(), full));
          }
        }
      };
      walkSrc(subRoot);
    }
  }

  return { stdExcerpts: stdExcerpts.slice(0, 3), viewFiles };
}

async function planExploratoryContracts(options: {
  moduleName: string;
  count: number;
  stdExcerpts: string[];
  viewFiles: string[];
  recentPrLines: string[];
  recentBugLines: string[];
  testNamespace: string;
  codebase: CodebaseContext;
}): Promise<Array<{ id: string; contract: ValidationContract }>> {
  const {
    moduleName,
    count,
    stdExcerpts,
    viewFiles,
    recentPrLines,
    recentBugLines,
    testNamespace,
    codebase,
  } = options;

  const system = `You are a senior OpenShift Virtualization QE architect.
Given a plugin module's STD test docs, source file list, and recent PRs/bugs, design ${count} high-value, self-contained UI validation scenarios for live cluster execution.
Cover: (1) core functional happy path, (2) a regression check inspired by recent PRs/bugs if present, and (3) a UI validation/empty-state/edge interaction.

Respond with ONLY valid JSON:
{
  "scenarios": [
    {
      "id": "short-kebab-slug",
      "goal": "string",
      "requiresUiCreation": boolean,
      "minimalFixtures": ["string"],
      "targetSurface": "exact console route/tab/modal",
      "antiTargets": ["lookalike controls to avoid"],
      "checkpoints": ["1 to 4 concise UI steps"],
      "passSignals": ["observable UI facts for PASS"],
      "failSignals": ["observable UI facts for FAIL"],
      "domSelectorsToVerify": ["optional CSS selectors"]
    }
  ]
}`;

  const user = [
    `Module under test: ${moduleName}`,
    `Release codebase: ${codebase.releaseBranch || 'HEAD'}`,
    `Test namespace: ${testNamespace}`,
    '',
    'Source files under src/views:',
    viewFiles.join('\n') || '(no direct src/views directory match — infer from module name)',
    '',
    'Matching STD docs (playwright/tests/**/*.md):',
    stdExcerpts.join('\n\n') || '(no STD markdown found)',
    '',
    'Recent GitHub PRs in this area:',
    recentPrLines.join('\n') || '(none)',
    '',
    'Recent Jira bugs in this area:',
    recentBugLines.join('\n') || '(none)',
  ].join('\n');

  try {
    const reply = await enmaasChatCompletion({
      role: 'planner',
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.2,
    });
    const parsed = extractJsonObject<{
      scenarios?: Array<Partial<ValidationContract> & { id?: string }>;
    }>(messageContentToText(reply.content));
    const rawList = parsed?.scenarios || [];
    if (rawList.length > 0) {
      return rawList.slice(0, count).map((s, idx) => ({
        id:
          String(s.id || `${normalizeSlug(moduleName)}-${idx + 1}`)
            .replace(/[^a-zA-Z0-9_-]/g, '-')
            .slice(0, 40) || `scenario-${idx + 1}`,
        contract: {
          goal: String(s.goal || `Validate ${moduleName} scenario ${idx + 1}`),
          requiresUiCreation: Boolean(s.requiresUiCreation),
          minimalFixtures: Array.isArray(s.minimalFixtures) ? s.minimalFixtures.map(String) : [],
          targetSurface: String(s.targetSurface || `${moduleName} console view`),
          antiTargets: Array.isArray(s.antiTargets) ? s.antiTargets.map(String) : [],
          checkpoints: Array.isArray(s.checkpoints)
            ? s.checkpoints.map(String)
            : [`Open ${moduleName} in the console and verify UI state`],
          passSignals: Array.isArray(s.passSignals)
            ? s.passSignals.map(String)
            : ['Page renders cleanly with expected controls and zero console errors'],
          failSignals: Array.isArray(s.failSignals)
            ? s.failSignals.map(String)
            : ['Broken layout, missing controls, or unhandled error state'],
          domSelectorsToVerify: Array.isArray(s.domSelectorsToVerify)
            ? s.domSelectorsToVerify.map(String)
            : [],
        },
      }));
    }
  } catch {
    /* fallback below */
  }

  return [
    {
      id: `${normalizeSlug(moduleName) || 'module'}-smoke`,
      contract: {
        goal: `Verify ${moduleName} view loads and core controls operate cleanly`,
        requiresUiCreation: false,
        minimalFixtures: [],
        targetSurface: `${moduleName} console view`,
        antiTargets: [],
        checkpoints: [
          `Navigate to ${moduleName} in the Virtualization console`,
          'Verify list/details controls, filters, and primary actions render without errors',
        ],
        passSignals: ['View renders expected controls and zero console/API errors'],
        failSignals: ['Unhandled error boundary, missing controls, or broken interaction'],
        domSelectorsToVerify: [],
      },
    },
  ];
}

function buildExplorePrompt(options: {
  scenarioKey: string;
  moduleName: string;
  contract: ValidationContract;
  clusterEnv: ClusterEnv;
  auth: AuthMode;
  codebase: CodebaseContext;
  sampleName: string;
}): string {
  const testNs = options.auth.testNamespace || EnvVariables.testNamespace || 'pw-test-ns';
  return [
    `Execute this AI-driven exploratory/regression scenario for OpenShift Virtualization module "${options.moduleName}".`,
    '',
    formatContractForPrompt(options.contract),
    '',
    '## Environment',
    `- Cluster: ${formatClusterEnv(options.clusterEnv)}`,
    `- Test namespace: ${testNs}`,
    `- Resource name example: ${options.sampleName}`,
    formatAuthModeForPrompt(options.auth),
    '',
    '## Codebase (release under test)',
    formatCodebaseContext(options.codebase),
    '',
    '## Execution rules',
    '1) Follow the Validation Contract checkpoints directly; seed minimally via `oc` only if needed.',
    '2) `goto` returns the rendered page snapshot automatically.',
    '3) Check `check_browser_errors` or `inspect_dom` if anything looks broken or unexpected.',
    `4) Namespace: ${testNs} (never default). Call submit_verdict(PASS/FAIL) once signals are confirmed.`,
  ].join('\n');
}

/**
 * Explore and validate a plugin module (`--explore bootablevolumes --scenarios 3`)
 * using STD markdown docs, `src/views` structure, and recent PR/bug signals.
 */
export async function exploreModule(options: {
  moduleName: string;
  scenariosCount?: number;
  fixVersion?: string;
  config: SessionConfig;
  dryRun?: boolean;
  skipCritic?: boolean;
  verbose?: boolean;
  onEvent?: (msg: string) => void;
}): Promise<TicketOutcome[]> {
  const {
    moduleName,
    scenariosCount = 3,
    fixVersion,
    config,
    dryRun,
    skipCritic = false,
    verbose = false,
    onEvent,
  } = options;
  const log = onEvent || (() => undefined);
  const clampedCount = Math.min(8, Math.max(1, Math.floor(scenariosCount || 3)));
  const slug = normalizeSlug(moduleName) || 'module';

  let clusterEnv: ClusterEnv = { ocpLabel: null, cnvLabel: null, cnv: null };
  if (!dryRun) {
    try {
      clusterEnv = await detectClusterEnv(config);
    } catch (err) {
      log(`Cluster version probe warning: ${(err as Error).message}`);
    }
  }

  const codebase = resolveCodebaseContext({ clusterEnv, fixVersion });
  const forceReadOnly =
    process.env.ON_QA_READONLY === '1' || process.env.ON_QA_READONLY?.toLowerCase() === 'true';
  const forceNonPriv =
    process.env.ON_QA_NON_PRIV === '1' || process.env.ON_QA_NON_PRIV?.toLowerCase() === 'true';
  const auth = buildAuthMode(
    forceNonPriv || forceReadOnly,
    [],
    forceReadOnly ? 'readonly' : 'nonpriv',
  );
  const testNs = auth.testNamespace || EnvVariables.testNamespace || 'pw-test-ns';

  log(`Collecting STD docs, view files, and recent PR/bug signals for "${moduleName}"`);
  const { stdExcerpts, viewFiles } = collectModuleAssets(moduleName);
  const [recentPrs, recentBugs] = await Promise.all([
    searchModulePRs([moduleName]).catch(() => []),
    searchModuleBugs([moduleName]).catch(() => []),
  ]);

  if (dryRun) {
    return [
      {
        key: `EXPLORE-${slug}`,
        status: 'PASS',
        reason: `dry-run: matched ${stdExcerpts.length} STD doc(s), ${viewFiles.length} view file(s), ${recentPrs.length} recent PR(s), ${recentBugs.length} recent bug(s); would plan & execute ${clampedCount} scenarios`,
        jiraWritten: false,
      },
    ];
  }

  log(`Planning ${clampedCount} exploratory ValidationContracts for "${moduleName}"`);
  const planned = await planExploratoryContracts({
    moduleName,
    count: clampedCount,
    stdExcerpts,
    viewFiles,
    recentPrLines: recentPrs.map((p) => `- PR #${p.number} (${p.state}): ${p.title}`),
    recentBugLines: recentBugs.map((b) => `- ${b.key} (${b.status}): ${b.summary}`),
    testNamespace: testNs,
    codebase,
  });

  const outcomes: TicketOutcome[] = [];
  for (const [idx, item] of planned.entries()) {
    const runKey = `explore-${slug}-${idx + 1}-${item.id}`.slice(0, 48);
    log(`=== ${runKey}: ${item.contract.goal} ===`);
    try {
      const sampleName = generateRandomName(`onqa-${slug}-${idx + 1}`);
      const prompt = buildExplorePrompt({
        scenarioKey: runKey,
        moduleName,
        contract: item.contract,
        clusterEnv,
        auth,
        codebase,
        sampleName,
      });

      const { result, dir } = await runContractOnCluster({
        runKey,
        config,
        auth,
        clusterEnv,
        skipCritic,
        verbose,
        onEvent: log,
        prepareContract: async () => ({
          contract: item.contract,
          prompt,
          happyPathBrief: buildCriticHappyPathBrief({
            contract: item.contract,
            codebase,
            testNamespace: auth.testNamespace || EnvVariables.testNamespace || 'pw-test-ns',
            sampleName,
          }),
        }),
      });

      outcomes.push({
        key: runKey,
        status: result.verdict,
        reason: result.summary,
        jiraWritten: false,
        artifactsDir: dir,
      });
    } catch (err) {
      outcomes.push({
        key: runKey,
        status: 'ERROR',
        reason: (err as Error).message,
        jiraWritten: false,
        artifactsDir: artifactDir(runKey),
      });
    }
  }

  const suiteDir = artifactDir(`explore-${slug}`);
  fs.writeFileSync(
    path.join(suiteDir, 'report.md'),
    [
      `# Exploratory Suite: ${moduleName}`,
      '',
      `Cluster: ${formatClusterEnv(clusterEnv)}`,
      '',
      ...outcomes.map((o) => `## ${o.key} — ${o.status}\n${o.reason}\n`),
    ].join('\n'),
  );

  return outcomes;
}
