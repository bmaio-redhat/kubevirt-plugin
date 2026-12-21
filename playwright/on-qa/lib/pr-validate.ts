import { EnvVariables } from '../../src/utils/env-variables';
import { generateRandomName } from '../../src/utils/random-data-generator';

import { artifactDir } from './browser-session';
import { detectClusterEnv, type ClusterEnv } from './cluster-version';
import { resolveCodebaseContext } from './codebase-context';
import { getJiraAuth } from './config';
import { getPrDetails, skipReasonIfNoPluginSrcChanges } from './github-client';
import { buildCriticHappyPathBrief } from './happy-path-brief';
import { getIssue, type JiraBug } from './jira-client';
import {
  buildBugValidationPrompt,
  resolveEffectiveAuthMode,
  runContractOnCluster,
  writeJiraResult,
  type TicketOutcome,
} from './on-qa-validate';
import { verifyReleaseBranchContainsFix } from './release-branch-check';
import { buildValidationContract } from './repo-scout';
import type { SessionConfig } from './types';

function extractJiraKeyFromPr(title: string, body: string): string | null {
  const match = `${title}\n${body}`.match(/\b(CNV-\d+)\b/i);
  return match ? match[1].toUpperCase() : null;
}

/**
 * Validate one or more GitHub PRs directly on the live cluster (`--pr 4617`),
 * even before or without an `ON_QA` Jira queue entry.
 */
export async function validatePullRequests(options: {
  prNumbers: number[];
  fixVersion?: string;
  config: SessionConfig;
  dryRun?: boolean;
  writeJira?: boolean;
  markVerified?: boolean;
  skipCritic?: boolean;
  verbose?: boolean;
  onEvent?: (msg: string) => void;
}): Promise<TicketOutcome[]> {
  const {
    prNumbers,
    fixVersion,
    config,
    dryRun,
    writeJira = false,
    markVerified = false,
    skipCritic = false,
    verbose = false,
    onEvent,
  } = options;
  const log = onEvent || (() => undefined);

  let sharedClusterEnv: ClusterEnv = { ocpLabel: null, cnvLabel: null, cnv: null };
  if (!dryRun) {
    try {
      sharedClusterEnv = await detectClusterEnv(config);
    } catch (err) {
      log(`Cluster version probe warning: ${(err as Error).message}`);
    }
  }

  const outcomes: TicketOutcome[] = [];

  for (const prNum of prNumbers) {
    const labelKey = `PR-${prNum}`;
    log(`=== ${labelKey} ===`);
    try {
      const pr = await getPrDetails(prNum);
      const linkedTicketKey = extractJiraKeyFromPr(pr.title, pr.body);
      const runKey = linkedTicketKey ? `${linkedTicketKey}-pr${prNum}` : labelKey;

      let ticket: JiraBug | null = null;
      if (linkedTicketKey && getJiraAuth()) {
        try {
          ticket = await getIssue(linkedTicketKey);
          log(`Linked Jira issue ${ticket.key} (${ticket.status})`);
        } catch {
          /* optional when validating a PR */
        }
      }

      const syntheticTicket: JiraBug = ticket || {
        key: linkedTicketKey || labelKey,
        summary: pr.title,
        status: pr.state,
        priority: 'Normal',
        affectsVersions: [],
        fixVersions: fixVersion ? [fixVersion] : [],
        description: pr.body || pr.title,
      };

      const branchCheck = await verifyReleaseBranchContainsFix({
        prs: [pr],
        fixVersion,
        clusterEnv: sharedClusterEnv,
      });
      if (!branchCheck.ok) {
        log(`Release branch cross-check FAILED: ${branchCheck.summary}`);
        outcomes.push({
          key: syntheticTicket.key,
          status: branchCheck.failureStatus || 'SKIPPED',
          reason: branchCheck.summary,
          jiraWritten: false,
        });
        continue;
      }
      log(`Release branch cross-check OK: ${branchCheck.summary}`);

      const srcSkip = skipReasonIfNoPluginSrcChanges([pr]);
      if (srcSkip) {
        log(srcSkip);
        outcomes.push({
          key: syntheticTicket.key,
          status: 'SKIPPED',
          reason: srcSkip,
          jiraWritten: false,
        });
        continue;
      }

      if (dryRun) {
        outcomes.push({
          key: syntheticTicket.key,
          status: 'PASS',
          reason: `dry-run: ${branchCheck.summary} — ${pr.files.length} changed files`,
          jiraWritten: false,
        });
        continue;
      }

      const auth = resolveEffectiveAuthMode(syntheticTicket, [pr]);
      const codebase = resolveCodebaseContext({
        clusterEnv: sharedClusterEnv,
        prBaseBranches: pr.baseBranch ? [pr.baseBranch] : [],
        fixVersion,
        verifiedTargetBranch: branchCheck.targetBranch,
      });
      const sampleSlug = runKey.toLowerCase().replace(/[^a-z0-9]/g, '');
      const sampleName = generateRandomName(`onqa-${sampleSlug}`);
      const testNs = auth.testNamespace || EnvVariables.testNamespace || 'pw-test-ns';

      const { result, dir, videoPath, screenshotPath } = await runContractOnCluster({
        runKey,
        config,
        auth,
        clusterEnv: sharedClusterEnv,
        fixVersion,
        ticket: syntheticTicket,
        prs: [pr],
        skipCritic,
        verbose,
        onEvent: log,
        prepareContract: async () => {
          const contract = await buildValidationContract({
            ticket: syntheticTicket,
            prs: [pr],
            codebase,
            testNamespace: testNs,
            sampleName,
            onEvent: log,
          });
          const prompt = buildBugValidationPrompt({
            ticket: syntheticTicket,
            clusterEnv: sharedClusterEnv,
            prs: [pr],
            auth,
            codebase,
            contract,
            sampleName,
            fixVersion,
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
      if (writeJira && linkedTicketKey) {
        if (!getJiraAuth()) {
          throw new Error('--write-jira requires JIRA_EMAIL and JIRA_API_TOKEN');
        }
        jiraWritten = await writeJiraResult(linkedTicketKey, result, {
          clusterEnv: sharedClusterEnv,
          videoPath,
          screenshotPath,
          fixVersion,
          markVerified,
        });
      }

      outcomes.push({
        key: syntheticTicket.key,
        status: result.verdict,
        reason: result.summary,
        jiraWritten,
        artifactsDir: dir,
      });
    } catch (err) {
      outcomes.push({
        key: labelKey,
        status: 'ERROR',
        reason: (err as Error).message,
        jiraWritten: false,
        artifactsDir: artifactDir(labelKey),
      });
    }
  }

  return outcomes;
}
