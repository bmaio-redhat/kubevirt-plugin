import * as fs from 'node:fs';
import * as path from 'node:path';

import { EnvVariables } from '../../src/utils/env-variables';
import { generateRandomName } from '../../src/utils/random-data-generator';

import {
  artifactDir,
  browserSessionName,
  closeBoundBrowser,
  loginBoundBrowser,
  openBoundBrowser,
  markVideoChapter,
  startVideo,
  stopVideo,
  takeBoundScreenshot,
} from './browser-session';
import { formatClusterEnv, type ClusterEnv } from './cluster-version';
import {
  formatCodebaseContext,
  resolveCodebaseContext,
  type CodebaseContext,
} from './codebase-context';
import { getEnmaasModelLabel, getEnvDefaults, getJiraAuth } from './config';
import { runEnmaasValidationSegmented, type ValidationResult } from './enmaas-agent';
import { getPrDetails, type GithubPrDetails } from './github-client';
import {
  addAttachment,
  addComment,
  addIssueLabel,
  AI_VERIFIED_LABEL,
  ensureQaContact,
  extractStepsToReproduce,
  formatVerifiedCloneBlock,
  getVerifiedCloneContexts,
  normalizeFixVersionName,
  searchOnQaBugs,
  transitionToVerified,
  type JiraBug,
  type VerifiedCloneContext,
} from './jira-client';
import {
  applyAuthToSessionConfig,
  buildAuthMode,
  detectRequiresNonPriv,
  ensureKubeadminOcSession,
  ensureTestNamespace,
  formatAuthModeForPrompt,
  prepareNonPrivCluster,
  type AuthMode,
} from './nonpriv-auth';
import { OcCleanupTracker } from './oc-runner';
import { gateTicket } from './on-qa-gate';
import { ensureSidebarClosed, ensureSidebarClosedViaUi } from './sidebar';
import type { SessionConfig } from './types';
import { dismissWelcomeModalViaUi, ensureWelcomeHiddenViaOc } from './welcome';

export type TicketOutcome = {
  key: string;
  status: 'PASS' | 'FAIL' | 'BLOCKED' | 'SKIPPED' | 'ERROR';
  reason: string;
  jiraWritten: boolean;
  artifactsDir?: string;
};

const MAX_PR_BODY = 4000;
const MAX_FILES = 40;

function formatPrBlock(pr: GithubPrDetails): string {
  const body =
    pr.body.length > MAX_PR_BODY ? `${pr.body.slice(0, MAX_PR_BODY)}\n…(truncated)` : pr.body;
  const files = pr.files.slice(0, MAX_FILES);
  const fileLines =
    files.length === 0
      ? '(no file list)'
      : files.map((f) => `- ${f}`).join('\n') +
        (pr.files.length > MAX_FILES ? `\n- …(+${pr.files.length - MAX_FILES} more)` : '');

  return [
    `### PR #${pr.number}: ${pr.title}`,
    `URL: ${pr.url}`,
    `Base branch: ${pr.baseBranch || 'unknown'}`,
    `Merged: ${pr.mergedAt || 'unknown'}`,
    '',
    'Body:',
    body || '(empty)',
    '',
    'Changed files (paths in the release tree the PR targeted):',
    fileLines,
  ].join('\n');
}

/** Ticket-agnostic brief — agent extracts UI path from Jira + PR. */
function buildPrompt(
  ticket: JiraBug,
  clusterEnv: ClusterEnv,
  prs: GithubPrDetails[],
  auth: AuthMode,
  codebase: CodebaseContext,
  verifiedClones: VerifiedCloneContext[] = [],
): string {
  const ticketSlug = ticket.key.toLowerCase().replace(/[^a-z0-9]/g, '');
  const sampleName = generateRandomName(`onqa-${ticketSlug}`);
  const testNs = auth.testNamespace || EnvVariables.testNamespace || 'pw-test-ns';
  const strSteps = extractStepsToReproduce(ticket.description || '');
  const strBlock =
    strSteps.length > 0
      ? [
          '## Steps to Reproduce — EXECUTE THESE IN ORDER (do not skip or invent a shorter path)',
          ...strSteps.map((s, i) => `${i + 1}. ${s}`),
          '',
          'Execute every numbered step above in order (UI or oc as the step requires). mark_step before each. Then judge PASS/FAIL against Expected results — do not substitute a weaker/shorter scenario.',
        ].join('\n')
      : [
          '## Steps to Reproduce',
          '(Could not auto-split STR — read Description below and follow Steps to Reproduce / Expected results literally.)',
        ].join('\n');

  return [
    'Validate whether this ON_QA bug fix is present on the live OpenShift Virtualization console.',
    '',
    '## Environment',
    `- Cluster: ${formatClusterEnv(clusterEnv)}`,
    `- Test namespace (orchestrator ensures it exists; create with oc if missing): ${testNs}`,
    `- Resource name example (Playwright pw- convention): ${sampleName}`,
    formatAuthModeForPrompt(auth),
    '',
    '## Codebase (release under test)',
    formatCodebaseContext(codebase),
    '',
    '## Jira ticket',
    `- Key: ${ticket.key}`,
    `- Summary: ${ticket.summary}`,
    `- Status: ${ticket.status}`,
    `- Priority: ${ticket.priority || 'n/a'}`,
    `- Fix versions: ${ticket.fixVersions.join(', ') || '(none)'}`,
    '',
    strBlock,
    '',
    '## Full description (Expected / Actual / context)',
    ticket.description || '(no description)',
    '',
    formatVerifiedCloneBlock(verifiedClones),
    '',
    '## GitHub PRs (merged)',
    prs.length ? prs.map(formatPrBlock).join('\n\n') : '(none found)',
    '',
    '## Your job',
    'ALWAYS follow the numbered Steps to Reproduce above. Assume the issue is UI (or visible through the UI) — prove Expected on screen for the video, not via oc/API alone.',
    'If Verified clones are listed above, mirror their successful validation path (same pages/checks/modals) while still executing this ticket’s STR and Expected.',
    'Match the release codebase above (routes, nav, labels, wizards). Do not expect main/newer-release UI. PR file paths describe that release tree — do not browse GitHub in the browser.',
    'UI: snapshot → find controls by visible button/link/menuitem text → click that ref. Do not use Tab/keyboard navigation to reach actions.',
    'If Description/STR/Expected mentions a modal, confirmation, warning, menu, or drawer: trigger it, then snapshot with target "[role=dialog]" / "[role=alertdialog]" / "[role=menu]" and validate against Expected. Full-page truncation is NOT BLOCKED — use a targeted overlay snapshot.',
    'oc = seed fixtures only; after seeding, open the Virtualization page/tab/modal and assert what the user would see. Do not substitute oc get for UI checks.',
    'If the STR says to create/configure in the UI, use the console — not oc apply for that interactive step. Adapt only names/namespaces.',
    'If this is a non-priv or read-only scenario, you are already logged in via test-users. oc setup is kubeadmin — do not invent RoleBindings/users.',
    `Namespaced resources go in ${testNs} (never default). Create the ns with oc if missing. Names: pw-onqa-${ticketSlug}-<rand> (example: ${sampleName}).`,
    'Seed with oc whatever the STR presupposes, then spend the run clicking through the UI. One retry on a stuck UI step, then continue or BLOCKED.',
    'PASS only if Expected is confirmed in the console UI. Summary: plain English, one sentence per line (Setup / each STR step / Result) focused on what was visible.',
  ].join('\n');
}

function usableFile(filePath: string | null | undefined): string | null {
  if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).size === 0) return null;
  return filePath;
}

async function writeJiraResult(
  ticketKey: string,
  result: ValidationResult,
  meta: {
    clusterEnv: ClusterEnv;
    screenshotPath: string | null;
    videoPath: string | null;
    /** Transition to Verified on PASS — off unless --mark-verified. */
    markVerified?: boolean;
  },
): Promise<void> {
  // Newlines → separate Jira paragraphs (with gaps) via buildCommentAdf
  const lines = [
    `ON_QA automated validation: ${result.verdict}`,
    `Cluster: ${formatClusterEnv(meta.clusterEnv)}`,
    `Runner: EnMaaS (${getEnmaasModelLabel()})`,
    'Summary:',
    result.summary,
  ];

  await addComment(ticketKey, lines.join('\n'));

  try {
    const set = await ensureQaContact(ticketKey);
    if (set) console.log(`[on-qa] set QA Contact to ${getJiraAuth()?.email}`);
  } catch (err) {
    console.error(`[on-qa] QA Contact update failed:`, (err as Error).message);
  }

  // Exactly one screenshot + one video when present
  const files = [usableFile(meta.screenshotPath), usableFile(meta.videoPath)].filter(
    (f): f is string => Boolean(f),
  );

  let attached = 0;
  for (const file of files) {
    try {
      await addAttachment(ticketKey, file);
      attached += 1;
      console.log(`[on-qa] attached ${path.basename(file)} to ${ticketKey}`);
    } catch (err) {
      console.error(`[on-qa] attachment failed for ${file}:`, (err as Error).message);
    }
  }
  if (files.length > 0 && attached === 0) {
    throw new Error(`Jira comment posted but 0/${files.length} attachments uploaded`);
  }
  if (files.length === 0) {
    console.warn(`[on-qa] no local artifacts to attach for ${ticketKey}`);
  }

  if (result.verdict === 'PASS') {
    try {
      const labeled = await addIssueLabel(ticketKey, AI_VERIFIED_LABEL);
      if (labeled) console.log(`[on-qa] added label ${AI_VERIFIED_LABEL} to ${ticketKey}`);
    } catch (err) {
      console.error(`[on-qa] label ${AI_VERIFIED_LABEL} failed:`, (err as Error).message);
    }
    if (meta.markVerified) {
      await transitionToVerified(ticketKey);
      console.log(`[on-qa] transitioned ${ticketKey} to Verified`);
    }
  }
}

export async function validateTicket(options: {
  ticketKey: string;
  fixVersion: string;
  config: SessionConfig;
  dryRun?: boolean;
  writeJira?: boolean;
  /** With --write-jira: also transition PASS tickets to Verified (default off). */
  markVerified?: boolean;
  /** Stream EnMaaS capstone steps after the validation loop starts (default off). */
  verbose?: boolean;
  onEvent?: (msg: string) => void;
}): Promise<TicketOutcome> {
  const {
    ticketKey,
    fixVersion,
    config,
    dryRun,
    writeJira = false,
    markVerified = false,
    verbose = false,
    onEvent,
  } = options;
  const log = onEvent || (() => undefined);

  const gate = await gateTicket(ticketKey, fixVersion, config);
  if (gate.ok === false) {
    return { key: ticketKey, status: 'SKIPPED', reason: gate.reason, jiraWritten: false };
  }

  if (dryRun) {
    let cloneNote = '';
    try {
      const clones = await getVerifiedCloneContexts(ticketKey);
      if (clones.length) {
        cloneNote = `; verified clones to mirror: ${clones.map((c) => c.key).join(', ')}`;
      }
    } catch {
      /* best effort */
    }
    return {
      key: ticketKey,
      status: 'PASS',
      reason: `dry-run: would validate with PRs ${gate.prs
        .map((p) => p.url)
        .join(', ')}${cloneNote}`,
      jiraWritten: false,
    };
  }

  const browserSession = browserSessionName(ticketKey);
  const dir = artifactDir(ticketKey);
  const videoPath = path.join(dir, 'validation.webm');
  const screenshotPath = path.join(dir, 'evidence.png');
  const ocTracker = new OcCleanupTracker(ticketKey);

  try {
    log('Fetching PR details for auth + validation brief');
    const prDetails = await Promise.all(gate.prs.map((p) => getPrDetails(p.number)));
    let verifiedClones: VerifiedCloneContext[] = [];
    try {
      verifiedClones = await getVerifiedCloneContexts(ticketKey);
      if (verifiedClones.length) {
        log(
          `Verified clones to mirror: ${verifiedClones.map((c) => c.key).join(', ')}`,
        );
      }
    } catch (err) {
      log(`Verified-clone lookup failed: ${(err as Error).message}`);
    }
    const detected = detectRequiresNonPriv(gate.ticket, prDetails);
    const forceNonPriv =
      process.env.ON_QA_NON_PRIV === '1' || process.env.ON_QA_NON_PRIV?.toLowerCase() === 'true';
    const forceReadOnly =
      process.env.ON_QA_READONLY === '1' || process.env.ON_QA_READONLY?.toLowerCase() === 'true';
    const kind = forceReadOnly ? 'readonly' : detected.kind;
    const auth = buildAuthMode(
      forceNonPriv || forceReadOnly || detected.required,
      detected.reasons,
      kind,
    );
    if (auth.nonPriv) {
      log(
        `${auth.readOnly ? 'Read-only' : 'Non-priv'} auth — IDP=${auth.idp} user=${auth.username} ns=${auth.testNamespace} (oc=kubeadmin)`,
      );
      await prepareNonPrivCluster(auth);
    } else {
      log(`Privileged auth — IDP=${auth.idp} user=${auth.username}`);
      log(`Ensuring fixture namespace ${auth.testNamespace}`);
      ensureTestNamespace(auth.testNamespace);
    }
    log(`Dismissing virtualization welcome for UI user ${auth.username} (oc)`);
    ensureWelcomeHiddenViaOc(auth.username);
    const sessionConfig = applyAuthToSessionConfig(config, auth);

    log(`Opening browser session ${browserSession}`);
    await openBoundBrowser(browserSession, sessionConfig);
    await loginBoundBrowser(browserSession, sessionConfig);
    ensureSidebarClosed(browserSession, sessionConfig.username);
    dismissWelcomeModalViaUi(browserSession);
    startVideo(browserSession, videoPath, {
      width: sessionConfig.viewportWidth,
      height: sessionConfig.viewportHeight,
    });
    markVideoChapter(
      browserSession,
      `${ticketKey}: validation start`,
      auth.nonPriv
        ? `Logged in ${auth.readOnly ? 'read-only' : 'non-priv'} (${auth.idp}/${auth.username})`
        : 'Logged in; sidebar closed',
    );

    const codebase = resolveCodebaseContext({
      clusterEnv: gate.clusterEnv,
      prBaseBranches: prDetails.map((p) => p.baseBranch || '').filter(Boolean),
      fixVersion,
    });
    log(`Codebase context: ${codebase.releaseBranch || 'unresolved'} (${codebase.source})`);
    const prompt = buildPrompt(
      gate.ticket,
      gate.clusterEnv,
      prDetails,
      auth,
      codebase,
      verifiedClones,
    );

    log('Running EnMaaS validation loop (session-bound tools, segmented on timeout)');
    const result = await runEnmaasValidationSegmented({
      browserSession,
      userPrompt: prompt,
      ocTracker,
      // Capstone agent steps only when --verbose; orchestrator setup/teardown always logs
      onEvent: verbose ? log : undefined,
    });

    // One screenshot + one video — captured here, not by the agent
    ensureSidebarClosedViaUi(browserSession);
    markVideoChapter(browserSession, `${ticketKey}: ${result.verdict}`, result.summary.slice(0, 200));
    const shot = takeBoundScreenshot(browserSession, ticketKey, screenshotPath);

    markVideoChapter(browserSession, `${ticketKey}: oc cleanup`);
    log('Cleaning up oc resources created for this run');
    try {
      ensureKubeadminOcSession();
    } catch (err) {
      log(`kubeadmin re-login before cleanup failed: ${(err as Error).message}`);
    }
    ocTracker.cleanup(log);
    stopVideo(browserSession);

    fs.writeFileSync(
      path.join(dir, 'validation-report.md'),
      [
        `# ${ticketKey}`,
        '',
        `Cluster: ${formatClusterEnv(gate.clusterEnv)}`,
        `Verdict: ${result.verdict}`,
        `Summary: ${result.summary}`,
        '',
        '## Artifacts',
        `- screenshot: ${usableFile(shot) || '(missing)'}`,
        `- video: ${usableFile(videoPath) || '(missing)'}`,
      ].join('\n'),
    );

    let jiraWritten = false;
    if (writeJira) {
      if (!getJiraAuth()) {
        throw new Error('--write-jira requires JIRA_EMAIL and JIRA_API_TOKEN');
      }
      await writeJiraResult(ticketKey, result, {
        clusterEnv: gate.clusterEnv,
        screenshotPath: usableFile(shot),
        videoPath: usableFile(videoPath),
        markVerified,
      });
      jiraWritten = true;
    }

    return {
      key: ticketKey,
      status: result.verdict,
      reason: result.summary,
      jiraWritten,
      artifactsDir: dir,
    };
  } catch (err) {
    return {
      key: ticketKey,
      status: 'ERROR',
      reason: (err as Error).message,
      jiraWritten: false,
      artifactsDir: dir,
    };
  } finally {
    try {
      ensureKubeadminOcSession();
      ocTracker.cleanup(log);
    } catch (err) {
      console.error(`[on-qa] oc cleanup failed:`, (err as Error).message);
    }
    stopVideo(browserSession);
    closeBoundBrowser(browserSession);
  }
}

export async function validateFixVersion(options: {
  fixVersion: string;
  config: SessionConfig;
  ticket?: string;
  limit?: number;
  dryRun?: boolean;
  writeJira?: boolean;
  markVerified?: boolean;
  verbose?: boolean;
  onEvent?: (msg: string) => void;
}): Promise<TicketOutcome[]> {
  const fv = normalizeFixVersionName(options.fixVersion);
  const tickets = options.ticket
    ? [{ key: options.ticket } as JiraBug]
    : await searchOnQaBugs(fv, options.limit ?? 50);

  const outcomes: TicketOutcome[] = [];
  for (const t of tickets) {
    options.onEvent?.(`=== ${t.key} ===`);
    outcomes.push(
      await validateTicket({
        ticketKey: t.key,
        fixVersion: fv,
        config: options.config,
        dryRun: options.dryRun,
        writeJira: options.writeJira,
        markVerified: options.markVerified,
        verbose: options.verbose,
        onEvent: options.onEvent,
      }),
    );
  }
  return outcomes;
}

export function assertOnQaEnv(dryRun: boolean): void {
  const env = getEnvDefaults();
  if (!env.consoleUrl) {
    throw new Error('WEB_CONSOLE_URL (or BASE_URL / BRIDGE_BASE_ADDRESS) is required');
  }
  if (!getJiraAuth()) {
    throw new Error('JIRA_EMAIL and JIRA_API_TOKEN are required');
  }
  if (!dryRun && (!env.enmaasBaseUrl || !env.enmaasApiKey || !env.enmaasModel)) {
    throw new Error(
      'ENMAAS_BASE_URL, ENMAAS_API_KEY, and ENMAAS_MODEL are required unless --dry-run',
    );
  }
}
