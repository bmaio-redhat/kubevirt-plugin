import { EnvVariables } from '../../src/utils/env-variables';
import { generateRandomName } from '../../src/utils/random-data-generator';

import {
  detectClusterEnv,
  formatClusterEnv,
  formatSummaryClusterLabel,
  type ClusterEnv,
} from './cluster-version';
import { formatCodebaseContext, resolveCodebaseContext } from './codebase-context';
import { getEnmaasModelLabel } from './config';
import {
  findMergedPrForTicket,
  getPrDetails,
  skipReasonIfNoPluginSrcChanges,
  type GithubPrDetails,
} from './github-client';
import {
  addAttachment,
  addComment,
  closeOpenSubtasks,
  ensureQaContact,
  normalizeFixVersionName,
  resolveFeatureDevContext,
  type FeatureDevContext,
  type JiraBug,
} from './jira-client';
import { formatAuthModeForPrompt, type AuthMode } from './nonpriv-auth';
import { buildCriticHappyPathBrief } from './happy-path-brief';
import {
  runContractOnCluster,
  resolveEffectiveAuthMode,
  usableFile,
  type TicketOutcome,
} from './on-qa-validate';
import {
  formatReleaseBranchVerification,
  verifyReleaseBranchContainsFix,
} from './release-branch-check';
import {
  buildValidationContract,
  formatContractForPrompt,
  type ValidationContract,
} from './repo-scout';
import { formatVerdictLabel, normalizeVerdictSummary, type ValidationResult } from './enmaas-agent';
import type { CodebaseContext } from './codebase-context';
import type { SessionConfig } from './types';

function buildFeatureValidationPrompt(options: {
  ctx: FeatureDevContext;
  clusterEnv: ClusterEnv;
  prs: GithubPrDetails[];
  auth: AuthMode;
  codebase: CodebaseContext;
  contract: ValidationContract;
  sampleName: string;
  fixVersion?: string;
  branchCheck?: Awaited<ReturnType<typeof verifyReleaseBranchContainsFix>>;
}): string {
  const { ctx, clusterEnv, prs, auth, codebase, contract, sampleName, fixVersion, branchCheck } =
    options;
  const testNs = auth.testNamespace || EnvVariables.testNamespace || 'pw-test-ns';
  const devDesc = ctx.dev.description || '(no DEV description)';
  const qeDesc = ctx.qe.description || '';

  return [
    'Validate this QE feature task by exercising the sibling DEV story acceptance on the live OpenShift Virtualization console.',
    'Focus findings on whether the DEV Goal / User Stories work in the UI — not Polarion/docs subtasks.',
    '',
    '## QE ticket (comment target)',
    `- Key: ${ctx.qe.key}`,
    `- Summary: ${ctx.qe.summary}`,
    `- Status: ${ctx.qe.status}`,
    '',
    '## Epic',
    `- Key: ${ctx.epic.key}`,
    `- Summary: ${ctx.epic.summary}`,
    '',
    '## DEV story — PRIMARY acceptance source',
    `- Key: ${ctx.dev.key}`,
    `- Summary: ${ctx.dev.summary}`,
    `- Status: ${ctx.dev.status}`,
    `- Fix versions: ${ctx.dev.fixVersions.join(', ') || '(none)'}`,
    ...(fixVersion ? [`- Fix version under test: ${fixVersion}`] : []),
    '',
    '## DEV description / Goal / User Stories (PRIMARY Expected)',
    devDesc,
    '',
    ...(qeDesc ? ['## QE ticket description (secondary context)', qeDesc, ''] : []),
    '## How to validate (feature / DEV acceptance)',
    '1) Treat the DEV Goal and User Stories as Expected — exercise them in the live console.',
    '2) Stay on the Virtualization UI surface implied by the DEV story (banner/notification/settings/details as named).',
    '3) PASS only if DEV acceptance is visible/working on this cluster. FAIL if the feature is missing or broken.',
    '4) Unable-to-test only for real infra/auth gaps after a real attempt on the DEV surface.',
    '5) Do not spend the run on Polarion/docs/automation-tier paperwork — that is handled by closing QE subtasks after the UI check.',
    `6) Namespace: ${testNs}. Names: ${sampleName}.`,
    '7) submit_verdict summary pattern: Setup / Steps to Reproduce / Result — reference DEV story key and what was checked.',
    '',
    '## Environment',
    `- Cluster: ${formatClusterEnv(clusterEnv)}`,
    `- Test namespace: ${testNs}`,
    `- Resource name example: ${sampleName}`,
    formatAuthModeForPrompt(auth),
    '',
    formatContractForPrompt(contract),
    '',
    '## Codebase (release under test)',
    formatCodebaseContext(codebase),
    ...(branchCheck ? ['', formatReleaseBranchVerification(branchCheck)] : []),
    '',
    '## GitHub PRs (DEV / feature implementation)',
    prs.length
      ? prs
          .map(
            (p) =>
              `- PR #${p.number}: ${p.title} (${p.url})\n  Files: ${(p.files || [])
                .slice(0, 12)
                .join(', ')}`,
          )
          .join('\n')
      : '(none found — validate from DEV description alone)',
  ].join('\n');
}

async function writeFeatureJiraResult(
  ctx: FeatureDevContext,
  result: ValidationResult,
  meta: {
    clusterEnv: ClusterEnv;
    videoPath: string | null;
    screenshotPath?: string | null;
    cnvVersion?: string;
    fixVersion?: string;
    closeSubtasks: boolean;
    onEvent?: (msg: string) => void;
  },
): Promise<boolean> {
  // Only comment/attach/close on PASS — avoid spamming QE tickets on incomplete runs.
  if (result.verdict !== 'PASS') {
    return false;
  }

  const clusterSummary = formatSummaryClusterLabel(
    meta.clusterEnv,
    meta.cnvVersion,
    meta.fixVersion,
  );

  const summary = normalizeVerdictSummary(result.verdict, result.summary);
  const lines = [
    `ON_QA feature validation (${formatVerdictLabel(result.verdict)})`,
    `QE: ${ctx.qe.key} · Epic: ${ctx.epic.key} · DEV under test: ${ctx.dev.key} (${ctx.dev.summary})`,
    `Cluster: ${clusterSummary}`,
    `Runner: EnMaaS (${getEnmaasModelLabel()})`,
    'Findings (focused on DEV acceptance):',
    summary,
  ];
  await addComment(ctx.qe.key, lines.join('\n'));
  meta.onEvent?.(`Commented findings on QE ticket ${ctx.qe.key}`);

  try {
    const set = await ensureQaContact(ctx.qe.key);
    if (set) meta.onEvent?.(`Set QA Contact on ${ctx.qe.key}`);
  } catch (err) {
    meta.onEvent?.(`QA Contact update failed: ${(err as Error).message}`);
  }

  const videoFile = usableFile(meta.videoPath);
  const shotFile = usableFile(meta.screenshotPath);
  const attach = videoFile || shotFile;
  if (attach) {
    try {
      await addAttachment(ctx.qe.key, attach);
      meta.onEvent?.(`Attached evidence to ${ctx.qe.key}`);
    } catch (err) {
      meta.onEvent?.(`Attachment failed: ${(err as Error).message}`);
    }
  }

  if (meta.closeSubtasks && ctx.subtasks.length) {
    await closeOpenSubtasks(ctx.subtasks, meta.onEvent);
  }
  return true;
}

export async function validateFeatureTicket(options: {
  ticketKey: string;
  fixVersion: string;
  cnvVersion?: string;
  config: SessionConfig;
  clusterEnv?: ClusterEnv;
  dryRun?: boolean;
  writeJira?: boolean;
  skipCritic?: boolean;
  verbose?: boolean;
  onEvent?: (msg: string) => void;
}): Promise<TicketOutcome> {
  const {
    ticketKey,
    fixVersion,
    cnvVersion,
    config,
    dryRun,
    writeJira,
    skipCritic,
    verbose,
    onEvent,
  } = options;
  const log = onEvent || (() => undefined);
  const fv = normalizeFixVersionName(fixVersion);

  let ctx: FeatureDevContext;
  try {
    log(`Resolving Epic → DEV story for QE ticket ${ticketKey}`);
    ctx = await resolveFeatureDevContext(ticketKey);
  } catch (err) {
    return {
      key: ticketKey,
      status: 'SKIPPED',
      reason: (err as Error).message,
      jiraWritten: false,
    };
  }

  log(
    `Feature map: QE ${ctx.qe.key} → Epic ${ctx.epic.key} → DEV ${ctx.dev.key} (${
      ctx.dev.summary
    }); subtasks: ${ctx.subtasks.map((s) => s.key).join(', ') || '(none)'}`,
  );

  const clusterEnv = options.clusterEnv || (await detectClusterEnv(config));

  const prSummaries = [
    ...(await findMergedPrForTicket(ctx.dev.key).catch(() => [])),
    ...(await findMergedPrForTicket(ctx.qe.key).catch(() => [])),
  ];
  const seenPr = new Set<number>();
  const uniquePrNums = prSummaries
    .map((p) => p.number)
    .filter((n) => (seenPr.has(n) ? false : (seenPr.add(n), true)));

  const prDetails =
    uniquePrNums.length > 0 ? await Promise.all(uniquePrNums.map((n) => getPrDetails(n))) : [];

  if (prDetails.length) {
    const srcSkip = skipReasonIfNoPluginSrcChanges(prDetails);
    if (srcSkip) {
      return { key: ticketKey, status: 'SKIPPED', reason: srcSkip, jiraWritten: false };
    }
  }

  let branchCheck: Awaited<ReturnType<typeof verifyReleaseBranchContainsFix>> | undefined;
  if (prDetails.length) {
    branchCheck = await verifyReleaseBranchContainsFix({
      prs: prDetails,
      fixVersion: fv,
      clusterEnv,
    });
    if (!branchCheck.ok) {
      return {
        key: ticketKey,
        status: branchCheck.failureStatus || 'SKIPPED',
        reason: branchCheck.summary,
        jiraWritten: false,
      };
    }
    log(`Release branch cross-check OK: ${branchCheck.summary}`);
  }

  if (dryRun) {
    return {
      key: ticketKey,
      status: 'PASS',
      reason: `dry-run feature: QE ${ctx.qe.key} → Epic ${ctx.epic.key} → DEV ${ctx.dev.key}; PRs ${
        prDetails.map((p) => `#${p.number}`).join(', ') || '(none)'
      }; subtasks to close: ${ctx.subtasks.map((s) => s.key).join(', ') || '(none)'}`,
      jiraWritten: false,
    };
  }

  const auth = resolveEffectiveAuthMode(ctx.dev, prDetails);
  const codebase = resolveCodebaseContext({
    clusterEnv,
    prBaseBranches: prDetails.map((p) => p.baseBranch).filter(Boolean) as string[],
    fixVersion: fv,
    verifiedTargetBranch: branchCheck?.targetBranch,
  });
  const sampleSlug = ctx.qe.key.toLowerCase().replace(/[^a-z0-9]/g, '');
  const sampleName = generateRandomName(`onqa-${sampleSlug}`);
  const testNs = auth.testNamespace || EnvVariables.testNamespace || 'pw-test-ns';

  const syntheticDevTicket: JiraBug = {
    ...ctx.dev,
    key: ctx.dev.key,
    summary: ctx.dev.summary,
    description: ctx.dev.description,
  };

  const { result, dir, videoPath, screenshotPath } = await runContractOnCluster({
    runKey: `${ctx.qe.key}-feature`,
    config,
    auth,
    clusterEnv,
    fixVersion: fv,
    cnvVersion,
    ticket: syntheticDevTicket,
    prs: prDetails,
    skipCritic,
    verbose,
    onEvent: log,
    prepareContract: async () => {
      const contract = await buildValidationContract({
        ticket: syntheticDevTicket,
        prs: prDetails,
        codebase,
        testNamespace: testNs,
        sampleName,
        onEvent: log,
      });
      const prompt = buildFeatureValidationPrompt({
        ctx,
        clusterEnv,
        prs: prDetails,
        auth,
        codebase,
        contract,
        sampleName,
        fixVersion: fv,
        branchCheck,
      });
      const happyPathBrief = buildCriticHappyPathBrief({
        contract,
        codebase,
        testNamespace: testNs,
        sampleName,
      });
      return { contract, prompt, happyPathBrief };
    },
  });

  let jiraWritten = false;
  if (writeJira) {
    try {
      jiraWritten = await writeFeatureJiraResult(ctx, result, {
        clusterEnv,
        videoPath,
        screenshotPath,
        cnvVersion,
        fixVersion: fv,
        closeSubtasks: true,
        onEvent: log,
      });
    } catch (err) {
      log(`Jira write failed: ${(err as Error).message}`);
    }
  }

  return {
    key: ticketKey,
    status: result.verdict,
    reason: result.summary,
    jiraWritten,
    artifactsDir: dir,
  };
}

export async function validateFeatureTickets(options: {
  tickets: string[];
  fixVersion: string;
  cnvVersion?: string;
  config: SessionConfig;
  dryRun?: boolean;
  writeJira?: boolean;
  skipCritic?: boolean;
  verbose?: boolean;
  onEvent?: (msg: string) => void;
}): Promise<TicketOutcome[]> {
  const outcomes: TicketOutcome[] = [];
  let sharedClusterEnv: ClusterEnv | undefined;
  try {
    sharedClusterEnv = await detectClusterEnv(options.config);
    options.onEvent?.(`Cluster operator version: ${formatClusterEnv(sharedClusterEnv)}`);
  } catch {
    /* per-ticket detect */
  }

  for (const key of options.tickets) {
    options.onEvent?.(`=== feature ${key} ===`);
    outcomes.push(
      await validateFeatureTicket({
        ticketKey: key,
        fixVersion: options.fixVersion,
        cnvVersion: options.cnvVersion,
        config: options.config,
        clusterEnv: sharedClusterEnv,
        dryRun: options.dryRun,
        writeJira: options.writeJira,
        skipCritic: options.skipCritic,
        verbose: options.verbose,
        onEvent: options.onEvent,
      }),
    );
  }
  return outcomes;
}
