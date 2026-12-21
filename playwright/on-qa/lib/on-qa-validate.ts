import * as fs from 'node:fs';
import * as path from 'node:path';

import { EnvVariables } from '../../src/utils/env-variables';
import { generateRandomName } from '../../src/utils/random-data-generator';

import {
  artifactDir,
  browserSessionName,
  captureMastheadUsername,
  closeBoundBrowser,
  bootstrapVmWizardTemplateSelect,
  gotoConsoleUrl,
  loginBoundBrowser,
  markVideoChapter,
  openBoundBrowser,
  startVideo,
  stopVideo,
  takeBoundScreenshot,
} from './browser-session';
import {
  detectClusterEnv,
  formatClusterEnv,
  formatSummaryClusterLabel,
  type ClusterEnv,
} from './cluster-version';
import {
  formatCodebaseContext,
  resolveCodebaseContext,
  resolveTemplateUiPaths,
  type CodebaseContext,
} from './codebase-context';
import { formatUiNavMapForPrompt } from './ui-nav-map';
import { getEnmaasModelLabel, getEnvDefaults, getJiraAuth } from './config';
import {
  formatSimplifiedHeavySetupGuide,
  formatStorageMigrationCancelGuide,
  formatVmDeleteOwnedResourcesGuide,
  isStorageMigrationCancelOrphanCase,
  isVmDeleteOwnedResourcesCase,
  resolveE2ePlaybook,
} from './e2e-playbooks';
import { resolveStrScope } from './str-scopes';
import {
  formatVerdictLabel,
  normalizeVerdictSummary,
  runEnmaasValidationSegmented,
  type ValidationResult,
} from './enmaas-agent';
import {
  incompleteEvidenceRetryInstruction,
  missingSetupRetryInstruction,
  uiExpectedMetUnableUpgrade,
  verifyWithEvidenceCritic,
} from './evidence-critic';
import { buildCriticHappyPathBrief } from './happy-path-brief';
import {
  getPrDetails,
  formatDependencyBumpGuide,
  isDependencyManifestPr,
  skipReasonIfNoPluginSrcChanges,
  type GithubPrDetails,
} from './github-client';
import {
  addAttachment,
  addComment,
  addIssueLabel,
  AI_VERIFIED_LABEL,
  ensureQaContact,
  extractExpectedResults,
  extractStepsToReproduce,
  fixVersionDiffersFromAffects,
  needsSimplifiedHeavySetup,
  formatVerifiedCloneBlock,
  getVerifiedCloneContexts,
  normalizeFixVersionName,
  searchOnQaBugs,
  transitionToOnQa,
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
import { detectPrBodyMultiCluster, detectRequiresAcm, detectRequiresS390x } from './nonpriv-detect';
import {
  attachPvcDiskToVm,
  listStorageClassNames,
  needsMigrationAwareWait,
  needsPvcBackedVm,
  needsRunningVm,
  OcCleanupTracker,
  seedBlankPvc,
  seedMinimalVm,
  seedVmTemplate,
} from './oc-runner';
import { ensureAllPreviewFeaturesEnabled } from './preview-features';
import { gateTicket, isSkipPrEnabled } from './on-qa-gate';
import { formatAcmFleetGuide, maybeInstallManagedClusterUiMock } from './acm-cluster';
import { verifyPrsInCnvBundle } from './cnv-bundle-check';
import {
  formatReleaseBranchVerification,
  verifyReleaseBranchContainsFix,
  type ReleaseBranchVerification,
} from './release-branch-check';
import {
  buildValidationContract,
  formatContractForPrompt,
  type ValidationContract,
} from './repo-scout';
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

/** Transient Jira/GitHub/network blips — skip ticket, keep validating the rest. */
export function isTransientNetworkFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|UND_ERR|timed?\s*out|AbortError|aborted|Jira\/GitHub gate failed|GitHub (?:fetch|search) failed|Jira API .* fetch failed|Jira attachment upload fetch failed/i.test(
    msg,
  );
}

function outcomeForCaughtError(
  ticketKey: string,
  err: unknown,
  artifactsDir?: string,
): TicketOutcome {
  const msg = (err as Error)?.message || String(err);
  if (isTransientNetworkFailure(err) || isTransientNetworkFailure(msg)) {
    return {
      key: ticketKey,
      status: 'SKIPPED',
      reason: `Transient network failure (continuing other tickets): ${msg}`,
      jiraWritten: false,
      artifactsDir,
    };
  }
  return {
    key: ticketKey,
    status: 'ERROR',
    reason: msg,
    jiraWritten: false,
    artifactsDir,
  };
}

const MAX_PR_BODY = 1500;
const MAX_FILES = 20;
const MAX_PATCH_PER_FILE = 900;
const MAX_TOTAL_PATCH_PER_PR = 3200;
const NOISE_DIFF_FILE_RE =
  /(?:\.(?:test|spec)\.[jt]sx?$|^locales\/|\.po$|\.snap$|\.md$|^playwright\/|^i18n-scripts\/|__tests__|__mocks__)/i;

export function formatPrBlock(pr: GithubPrDetails): string {
  const body =
    pr.body.length > MAX_PR_BODY ? `${pr.body.slice(0, MAX_PR_BODY)}\n…(truncated)` : pr.body;
  const files = pr.files.slice(0, MAX_FILES);
  const fileLines =
    files.length === 0
      ? '(no file list)'
      : files.map((f) => `- ${f}`).join('\n') +
        (pr.files.length > MAX_FILES ? `\n- …(+${pr.files.length - MAX_FILES} more)` : '');

  const patchBlocks: string[] = [];
  let usedChars = 0;
  for (const fc of pr.fileChanges || []) {
    if (!fc.patch || NOISE_DIFF_FILE_RE.test(fc.filename)) continue;
    if (usedChars >= MAX_TOTAL_PATCH_PER_PR) break;
    const budget = Math.min(MAX_PATCH_PER_FILE, MAX_TOTAL_PATCH_PER_PR - usedChars);
    const trimmed =
      fc.patch.length <= budget ? fc.patch.trim() : `${fc.patch.slice(0, budget)}\n…(truncated)`;
    patchBlocks.push(`#### ${fc.filename}\n\`\`\`diff\n${trimmed}\n\`\`\``);
    usedChars += trimmed.length;
  }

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
    ...(patchBlocks.length
      ? [
          '',
          'Changed UI code excerpts (use this to target the exact functionality):',
          ...patchBlocks,
        ]
      : []),
  ].join('\n');
}

export function buildBugValidationPrompt(options: {
  ticket: JiraBug;
  clusterEnv: ClusterEnv;
  prs: GithubPrDetails[];
  auth: AuthMode;
  codebase: CodebaseContext;
  contract: ValidationContract;
  sampleName: string;
  /** Target fix version under test (e.g. CLI -V); used with Affects Version for UI-drift guidance. */
  fixVersion?: string;
  branchCheck?: ReleaseBranchVerification;
  verifiedClones?: VerifiedCloneContext[];
}): string {
  const {
    ticket,
    clusterEnv,
    prs,
    auth,
    codebase,
    contract,
    sampleName,
    fixVersion,
    branchCheck,
    verifiedClones = [],
  } = options;
  const ticketSlug = ticket.key.toLowerCase().replace(/[^a-z0-9]/g, '');
  const testNs = auth.testNamespace || EnvVariables.testNamespace || 'pw-test-ns';
  const description = ticket.description || '';
  const strSteps = extractStepsToReproduce(description);
  const expected = extractExpectedResults(description);
  const hasStr = strSteps.length > 0;
  const ticketText = [ticket.summary, description, ...strSteps].join('\n');
  const strScope = resolveStrScope(ticketText);
  const heavySetupSimplify = needsSimplifiedHeavySetup(ticketText) && !strScope;
  const uiMayHaveDrifted = fixVersionDiffersFromAffects(ticket, fixVersion);
  const strBlock = hasStr
    ? [
        uiMayHaveDrifted
          ? '## Steps to Reproduce — written against Affects Version (UI may have changed on Fix Version)'
          : '## Steps to Reproduce — EXECUTE THESE IN ORDER (this is the validation script)',
        strScope
          ? `Scoped STR family: ${strScope.id} — follow the mandatory scoped guide below (do not invent a shorter path; do not apply Windows heavy-setup skip).`
          : heavySetupSimplify
          ? 'Heavy Windows/evaluation-ISO / virtctl DV steps are compressed — prefer seed_vm + Expected UI surface.'
          : uiMayHaveDrifted
          ? 'Affects Version ≠ Fix Version: stay on this ticket’s module. Only adapt the control pattern inside that module for the version under test (labels/layout/inputs may differ). Do not jump to another module.'
          : 'Do not invent a shorter path unless the brief marks Windows/evaluation-ISO install as simplified. Adapt only namespace/resource names to this brief.',
        ...strSteps.map((s, i) => `${i + 1}. ${s}`),
      ].join('\n')
    : [
        '## Steps to Reproduce',
        '(No STR list parsed — follow Description + Expected below; Contract is only a route hint.)',
      ].join('\n');
  const expectedBlock = expected
    ? ['## Expected results — PRIMARY PASS/FAIL criterion (always judge this)', expected].join('\n')
    : [
        '## Expected results — PRIMARY PASS/FAIL criterion (always judge this)',
        '(No Expected section parsed — use Description "Expected results" / Jira Expected field / Summary.)',
      ].join('\n');
  const e2ePlaybook = resolveE2ePlaybook({
    prs,
    title: ticket.summary,
    testNamespace: testNs,
  });
  const storageMigCancelCase = isStorageMigrationCancelOrphanCase(
    [
      ticket.summary,
      description,
      ...strSteps,
      ...prs.flatMap((p) => [p.title, ...(p.files || [])]),
    ].join('\n'),
  );
  const storageMigCancelGuide = storageMigCancelCase
    ? formatStorageMigrationCancelGuide({ testNamespace: testNs, sampleName })
    : '';
  const deleteOwnedCase = isVmDeleteOwnedResourcesCase(ticketText);
  const deleteOwnedGuide =
    deleteOwnedCase && !storageMigCancelCase
      ? formatVmDeleteOwnedResourcesGuide({ testNamespace: testNs, sampleName })
      : '';
  const scopedGuide =
    strScope && !storageMigCancelCase && !deleteOwnedCase
      ? strScope.formatGuide({
          testNamespace: testNs,
          sampleName,
          releaseBranch: codebase.releaseBranch,
        })
      : '';
  const heavySetupGuide =
    heavySetupSimplify && !storageMigCancelCase && !deleteOwnedCase && !strScope
      ? formatSimplifiedHeavySetupGuide({ testNamespace: testNs, sampleName })
      : '';
  const acmGuide = clusterEnv.acm?.enabled
    ? formatAcmFleetGuide({
        hubClusterName: clusterEnv.acm.hubClusterName,
        testNamespace: testNs,
      })
    : '';
  const dependencyBump = isDependencyManifestPr(prs);
  const dependencyBumpGuide = dependencyBump ? formatDependencyBumpGuide() : '';

  const numberHowTo = (title: string, steps: string[]): string[] => [
    title,
    ...steps.map((s, i) => `${i + 1}) ${s}`),
  ];

  const howToValidate = uiMayHaveDrifted
    ? numberHowTo(
        '## How to validate (Fix Version ≠ Affects Version — prove Expected; adapt STR if UI drifted)',
        [
          hasStr
            ? 'Execute every numbered STR step in the console in order (seed with oc/seed_vm only when a step needs an existing CR; create UI precondition data yourself when STR needs N items). Do not skip ahead to Expected.'
            : 'Reconstruct the reproduction from Description/Summary; do not replace Expected with a PR-diff-only check.',
          'Stay on the ticket’s module. Open every surface the STR names (tabs, inline edit links, Add rows, modals, menus) before any verdict. Multi-part STR → finish each part.',
          'Treat named operators/resources/URLs in STR/Expected/comments as examples — exercise the same behavior on whatever equivalent items this cluster shows (do not require MetalLB or any other ticket-specific name).',
          'Scoped families (CD-ROM/BV upload toast, hostname Enter, empty sysprep, search exclusion): follow the scoped guide — use upload_file for uploads; never Windows heavy-setup skip.',
          'Windows/evaluation-ISO/virtctl-DV heavy STR only: skip those installs — seed_vm(running) and open the Expected UI surface.',
          ...(acmGuide
            ? [
                'ACM cluster: Fleet Virtualization + hub cluster only (see ACM guide) — never managed/spoke unless STR says so.',
              ]
            : []),
          'Storage/VM migration: seed_vm({ pvcDisk: true }) (emptyDisk is not migratable). Wait for plan creation and migration progress/finish (or cancel mid-flight when Steps say cancel) before judging delete/GC — empty list without a prior plan ≠ proof.',
          'VM Delete owned-resources: open Actions → Delete until "Select the resources you want to permanently delete" is visible; judge Expected on that checkbox list. Details page alone ≠ done.',
          'If Expected needs many UI-created items (saved searches, favorites, rows), keep creating them until that state exists — short counts are not BLOCKED.',
          'Because Affects ≠ Fix Version, controls may differ — use the live UI. Never prove Expected by reading src/ or the PR.',
          'If a data-test is missing, stop hunting — click by visible labels from THIS ticket’s STR. Missing selector ≠ done.',
          'PASS only after the Expected UI surface was exercised. FAIL only if bug still present there. Never PASS/FAIL from code inference or missing ticket example names.',
          'Use BLOCKED (summary Result: Agent Unable to test, pending manual verification) only for infra/auth gaps or after a real attempt proved the surface unavailable. Result line MUST match the verdict (never Result: PASS under Unable-to-test).',
          'Contract / E2E playbook / PR names are optional discovery hints only.',
          `In submit_verdict, when control patterns, cluster examples, or simplified fixtures changed, include: "Adjusted for ${
            fixVersion || 'fix version under test'
          } / cluster: <same module; what changed>".`,
          '`goto` returns a snapshot — do not call `snapshot` right after `goto`. mark_step once per major STR/adapted step.',
          `Namespace: ${testNs} (never default). Names: pw-onqa-${ticketSlug}-<rand> (example: ${sampleName}).`,
        ],
      )
    : numberHowTo('## How to validate (STR + Expected — not an invented happy path)', [
        hasStr
          ? 'Execute every numbered STR step in order in the console (seed CR fixtures with oc/seed_vm when needed; create UI precondition data yourself when STR needs N items). Do not skip ahead to Expected.'
          : 'Reconstruct the reproduction from Description/Summary; do not replace Expected with a PR-diff-only check.',
        'Open every STR-named surface in the UI before any verdict (multi-part STR → each part). Never PASS/FAIL from reading src/ or from a list/details page alone.',
        'Treat named operators/resources/URLs in STR/Expected/comments as examples — exercise the same behavior on whatever equivalent items this cluster shows (do not require MetalLB or any other ticket-specific name).',
        'Scoped families (CD-ROM/BV upload toast, hostname Enter, empty sysprep, search exclusion): follow the scoped guide — use upload_file for uploads; never Windows heavy-setup skip.',
        'Windows/evaluation-ISO/virtctl-DV heavy STR only: skip those installs — seed_vm(running) and open the Expected UI surface.',
        ...(acmGuide
          ? [
              'ACM cluster: Fleet Virtualization + hub cluster only (see ACM guide) — never managed/spoke unless STR says so.',
            ]
          : []),
        'Storage/VM migration: seed_vm({ pvcDisk: true }) (emptyDisk is not migratable). Wait for plan creation and migration progress/finish (or cancel mid-flight when Steps say cancel) before judging delete/GC — empty list without a prior plan ≠ proof.',
        'VM Delete owned-resources: open Actions → Delete until "Select the resources you want to permanently delete" is visible; judge Expected on that checkbox list. Details page alone ≠ done.',
        'If Expected needs many UI-created items (saved searches, favorites, rows), keep creating them until that state exists — short counts are not BLOCKED.',
        'PASS only if Expected is visible on the live UI surface. FAIL only if the bug / Actual still appears there.',
        'Contract / E2E playbook / PR diff are ROUTE & FIXTURE HINTS only — never override Expected. Click by visible labels; missing data-test ≠ BLOCKED or FAIL. Missing upload file for a toast STR ≠ PASS.',
        'If required infra is missing or the Steps to Reproduce page stays 404 after one seed+retry, submit_verdict(BLOCKED) and write Result: Agent Unable to test, pending manual verification. Never PASS on an empty/404 page. Result line MUST match the verdict.',
        '`goto` returns a snapshot — do not call `snapshot` right after `goto`. mark_step once per major STR step.',
        `Namespace: ${testNs} (never default). Names: pw-onqa-${ticketSlug}-<rand> (example: ${sampleName}).`,
      ]);

  return [
    uiMayHaveDrifted
      ? 'Validate this ON_QA bug on a newer Fix Version than it was reported against: prove Expected, adapting STR when the UI has already changed.'
      : 'Validate this ON_QA bug by reproducing the ticket Steps to Reproduce and judging against Expected results in the live console.',
    '',
    '## Jira / Bug Context',
    `- Key: ${ticket.key}`,
    `- Summary: ${ticket.summary}`,
    `- Status: ${ticket.status}`,
    `- Priority: ${ticket.priority || 'n/a'}`,
    `- Affects versions: ${ticket.affectsVersions.join(', ') || '(none)'}`,
    `- Fix versions: ${ticket.fixVersions.join(', ') || '(none)'}`,
    ...(fixVersion ? [`- Fix version under test: ${fixVersion}`] : []),
    ...(uiMayHaveDrifted
      ? [
          '- Version note: Affects Version minor ≠ Fix Version under test — prefer Expected; adapt obsolete STR steps to the current UI.',
        ]
      : []),
    '',
    strBlock,
    '',
    expectedBlock,
    ...(storageMigCancelGuide ? ['', storageMigCancelGuide] : []),
    ...(deleteOwnedGuide ? ['', deleteOwnedGuide] : []),
    ...(scopedGuide ? ['', scopedGuide] : []),
    ...(heavySetupGuide ? ['', heavySetupGuide] : []),
    ...(dependencyBumpGuide ? ['', dependencyBumpGuide] : []),
    ...(acmGuide ? ['', acmGuide] : []),
    '',
    ...howToValidate,
    '',
    '## Environment',
    `- Cluster: ${formatClusterEnv(clusterEnv)}`,
    `- Test namespace (orchestrator ensures it exists): ${testNs}`,
    `- Resource name example (Playwright pw- convention): ${sampleName}`,
    formatAuthModeForPrompt(auth),
    '',
    formatContractForPrompt(contract),
    ...(storageMigCancelGuide
      ? []
      : !hasStr && e2ePlaybook.formattedBlock
      ? ['', e2ePlaybook.formattedBlock]
      : hasStr && e2ePlaybook.formattedBlock
      ? [
          '',
          '## Optional route hint (do not replace STR)',
          e2ePlaybook.formattedBlock.replace(/^##\s*/m, '## Optional E2E playbook hint — '),
        ]
      : []),
    '',
    '## Codebase (release under test)',
    formatCodebaseContext(codebase),
    '',
    formatUiNavMapForPrompt(codebase.releaseBranch, {
      testNamespace: testNs,
      sampleName,
    }),
    ...(branchCheck ? ['', formatReleaseBranchVerification(branchCheck)] : []),
    '',
    '## Full description (reference)',
    description || '(no description)',
    '',
    formatVerifiedCloneBlock(verifiedClones),
    '',
    '## GitHub PRs (which control changed — not a substitute STR)',
    prs.length ? prs.map(formatPrBlock).join('\n\n') : '(none found)',
  ].join('\n');
}

export function usableFile(filePath: string | null | undefined): string | null {
  if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).size === 0) return null;
  return filePath;
}

/** Pull example fixture name from the validation brief when the contract used placeholders. */
function sampleNameFromPrompt(prompt: string): string | null {
  const m = prompt.match(/Resource name example[^:]*:\s*(pw-[a-z0-9-]+)/i);
  return m?.[1] || null;
}

/** Concrete ns/name into planner placeholders left in the brief/contract. */
function rewriteFixturePlaceholders(
  text: string,
  opts: { namespace: string; name: string },
): string {
  return String(text || '')
    .replace(/<\/?(?:ns|namespace)>|\{ns\}|\{namespace\}/gi, opts.namespace)
    .replace(
      /<\/?(?:template-name|tmpl|name|vm-name|resource-name)>|\{(?:template(-name)?|tmpl|name|vmName)\}/gi,
      opts.name,
    )
    .replace(
      /\/k8s\/ns\/[^/\s]+\/(?:vm-)?templates\/(?:<[^>]+>|\{[^}]+\}|template-name)/gi,
      `/k8s/ns/${opts.namespace}/templates/${opts.name}`,
    );
}

function resolveCriticRetries(skipCritic?: boolean): number {
  if (skipCritic) return -1;
  const raw = process.env.ON_QA_CRITIC_RETRIES;
  if (raw != null && /^\d+$/.test(raw.trim())) {
    return Math.min(8, parseInt(raw.trim(), 10));
  }
  // Default 3: multi-surface STR (snapshots + services + derived names) needs several
  // bounce-backs; override down with ON_QA_CRITIC_RETRIES=1 for short tickets.
  return 3;
}

/** Extra critic bounce-backs when STR is blocked only by missing UI precondition data. */
function resolveSetupCriticExtraRetries(): number {
  const raw = process.env.ON_QA_SETUP_CRITIC_RETRIES;
  if (raw != null && /^\d+$/.test(raw.trim())) {
    return Math.min(8, parseInt(raw.trim(), 10));
  }
  return 2;
}

function resolveSetupReject(texts: string[]): string | null {
  for (const text of texts) {
    const hit = missingSetupRetryInstruction(text);
    if (hit) return hit;
  }
  return null;
}

const MAX_JIRA_ATTACHMENT_BYTES =
  (Number(process.env.ON_QA_JIRA_MAX_ATTACHMENT_MB) || 10) * 1024 * 1024;

export async function writeJiraResult(
  ticketKey: string,
  result: ValidationResult,
  meta: {
    clusterEnv: ClusterEnv;
    videoPath: string | null;
    screenshotPath?: string | null;
    cnvVersion?: string;
    fixVersion?: string;
    ticketStatus?: string;
    markVerified?: boolean;
  },
): Promise<boolean> {
  // Only comment/attach on PASS — FAIL/SKIPPED/BLOCKED/etc. stay quiet to avoid Jira spam.
  if (result.verdict !== 'PASS') {
    return false;
  }

  const isModified = /^modified$/i.test(String(meta.ticketStatus || '').trim());
  const clusterSummary = formatSummaryClusterLabel(
    meta.clusterEnv,
    meta.cnvVersion,
    meta.fixVersion,
  );

  const statusTag = meta.ticketStatus ? ` (${meta.ticketStatus})` : '';
  const lines = [
    `ON_QA automated validation${statusTag}: ${formatVerdictLabel(result.verdict)}`,
    `Cluster: ${clusterSummary}`,
    `Runner: EnMaaS (${getEnmaasModelLabel()})`,
    'Summary:',
    normalizeVerdictSummary(result.verdict, result.summary),
  ];

  await addComment(ticketKey, lines.join('\n'));

  try {
    const set = await ensureQaContact(ticketKey);
    if (set) console.log(`[on-qa] set QA Contact to ${getJiraAuth()?.email}`);
  } catch (err) {
    console.error(`[on-qa] QA Contact update failed:`, (err as Error).message);
  }

  const videoFile = usableFile(meta.videoPath);
  const shotFile = usableFile(meta.screenshotPath);
  // Prefer screenshot evidence (video off by default). Attach video only if explicitly enabled + present.
  const videoTooLarge = videoFile ? fs.statSync(videoFile).size > MAX_JIRA_ATTACHMENT_BYTES : false;
  if (shotFile) {
    console.log(`[on-qa] uploading evidence screenshot for ${ticketKey}`);
  } else if (videoFile && videoTooLarge) {
    const mb = (fs.statSync(videoFile).size / (1024 * 1024)).toFixed(1);
    console.log(
      `[on-qa] video (${mb} MB) exceeds Jira threshold and no screenshot for ${ticketKey}`,
    );
  }
  const primaryArtifact = shotFile || (!videoTooLarge ? videoFile : null);
  const files = primaryArtifact ? [primaryArtifact] : [];

  let attached = 0;
  for (const file of files) {
    try {
      await addAttachment(ticketKey, file);
      attached += 1;
      console.log(`[on-qa] attached ${path.basename(file)} to ${ticketKey}`);
    } catch (err) {
      const msg = (err as Error).message;
      console.error(`[on-qa] attachment failed for ${file}:`, msg);
      if (file === videoFile && shotFile && /(?:413|too large|exceed|maximum|limit)/i.test(msg)) {
        try {
          await addAttachment(ticketKey, shotFile);
          attached += 1;
          console.log(`[on-qa] fallback attached ${path.basename(shotFile)} to ${ticketKey}`);
        } catch (fallbackErr) {
          console.error(
            `[on-qa] fallback screenshot attachment failed for ${shotFile}:`,
            (fallbackErr as Error).message,
          );
        }
      }
    }
  }
  if (files.length > 0 && attached === 0) {
    throw new Error(`Jira comment posted but 0/${files.length} attachments uploaded`);
  }
  if (files.length === 0) {
    console.warn(`[on-qa] no local artifacts to attach for ${ticketKey}`);
  }

  try {
    const labeled = await addIssueLabel(ticketKey, AI_VERIFIED_LABEL);
    if (labeled) console.log(`[on-qa] added label ${AI_VERIFIED_LABEL} to ${ticketKey}`);
  } catch (err) {
    console.error(`[on-qa] label ${AI_VERIFIED_LABEL} failed:`, (err as Error).message);
  }
  if (isModified) {
    await transitionToOnQa(ticketKey);
    console.log(`[on-qa] transitioned ${ticketKey} from MODIFIED to ON_QA`);
  } else if (meta.markVerified) {
    await transitionToVerified(ticketKey);
    console.log(`[on-qa] transitioned ${ticketKey} to Verified`);
  }
  return true;
}

export function resolveEffectiveAuthMode(ticket: JiraBug, prDetails: GithubPrDetails[]): AuthMode {
  const detected = detectRequiresNonPriv(ticket, prDetails);
  const forceNonPriv =
    process.env.ON_QA_NON_PRIV === '1' || process.env.ON_QA_NON_PRIV?.toLowerCase() === 'true';
  const forceReadOnly =
    process.env.ON_QA_READONLY === '1' || process.env.ON_QA_READONLY?.toLowerCase() === 'true';
  const kind = forceReadOnly ? 'readonly' : detected.kind;
  return buildAuthMode(forceNonPriv || forceReadOnly || detected.required, detected.reasons, kind);
}

/**
 * Shared live-cluster execution core used by --ticket/-V, --pr, and --explore:
 * runs browser startup/login IN PARALLEL with `prepareContract()`, executes the
 * segmented Operator, runs the Stage 4 Evidence Critic (with bounded bounce-back),
 * captures evidence, and cleans up touched `oc` resources.
 */
export async function runContractOnCluster(options: {
  runKey: string;
  config: SessionConfig;
  auth: AuthMode;
  clusterEnv: ClusterEnv;
  fixVersion?: string;
  cnvVersion?: string;
  /** package.json-only PR — UI smoke/stability is a valid PASS. */
  dependencyBump?: boolean;
  /** Used to decide ACM managed-cluster UI mocking when hub has no spokes. */
  ticket?: JiraBug;
  prs?: GithubPrDetails[];
  prepareContract: () => Promise<{
    contract: ValidationContract;
    prompt: string;
    /** Contract + UI map (+ Verified-clone agent scripts) for Stage 4. */
    happyPathBrief?: string;
  }>;
  skipCritic?: boolean;
  verbose?: boolean;
  onEvent?: (msg: string) => void;
}): Promise<{
  result: ValidationResult;
  dir: string;
  videoPath: string | null;
  screenshotPath: string | null;
}> {
  const {
    runKey,
    config,
    auth,
    clusterEnv,
    fixVersion,
    cnvVersion,
    dependencyBump = false,
    ticket,
    prs = [],
    prepareContract,
    skipCritic,
    verbose,
    onEvent,
  } = options;
  const log = onEvent || (() => undefined);
  const browserSession = browserSessionName(runKey);
  const dir = artifactDir(runKey);
  const videoPath = path.join(dir, 'validation.webm');
  const ocTracker = new OcCleanupTracker(runKey);
  let mockedAcmSpokes: string[] = [];

  try {
    const setupClusterAndBrowser = async (): Promise<void> => {
      if (auth.nonPriv) {
        log(
          `${auth.readOnly ? 'Read-only' : 'Non-priv'} auth — IDP=${auth.idp} user=${
            auth.username
          } ns=${auth.testNamespace} (oc=kubeadmin)`,
        );
        await prepareNonPrivCluster(auth);
        log(
          `Non-priv cluster ready — IDP=${auth.idp} user=${auth.username} ns=${auth.testNamespace}`,
        );
      } else {
        log(`Privileged auth — IDP=${auth.idp} user=${auth.username}`);
        ensureTestNamespace(auth.testNamespace || EnvVariables.testNamespace || 'pw-test-ns');
      }
      ensureWelcomeHiddenViaOc(auth.username);
      ensureAllPreviewFeaturesEnabled({ fixVersion, clusterEnv, onEvent: log });
      const sessionConfig = applyAuthToSessionConfig(config, auth);

      log(`Opening browser session ${browserSession} (parallel with Repo Scout + Planner)`);
      await openBoundBrowser(browserSession, sessionConfig);
      await loginBoundBrowser(browserSession, sessionConfig);
      if (auth.nonPriv) {
        const uiUser = captureMastheadUsername(browserSession);
        const expect = auth.username.toLowerCase();
        const got = uiUser.toLowerCase();
        // Only fail when masthead clearly shows admin, or a different concrete user than expected.
        const isAdmin = got === 'kube:admin' || /^kube:admin\b/.test(got);
        const wrongUser =
          Boolean(got) &&
          got.length < 80 &&
          !got.includes(expect) &&
          !expect.includes(got.split(/\s+/)[0] || '');
        if (isAdmin || wrongUser) {
          throw new Error(
            `Non-priv login failed — console masthead="${uiUser}" (expected ${auth.username} via ${auth.idp})`,
          );
        }
        log(`UI auth confirmed: masthead="${uiUser || '(pending menu)'}" (want ${auth.username})`);
      }
      ensureSidebarClosed(browserSession, sessionConfig.username);
      dismissWelcomeModalViaUi(browserSession);
      if (clusterEnv.acm?.enabled && ticket) {
        const mock = maybeInstallManagedClusterUiMock(browserSession, {
          hubClusterName: clusterEnv.acm.hubClusterName,
          ticket,
          prs,
          consoleUrl: config.consoleUrl,
          onEvent: log,
        });
        if (mock.installed) {
          mockedAcmSpokes = mock.spokeNames;
        }
      }
      // Video off by default (ON_QA_VIDEO=1 to enable). Evidence = observe_ui screenshots.
      startVideo(browserSession, videoPath, {
        width: sessionConfig.viewportWidth,
        height: sessionConfig.viewportHeight,
      });
      markVideoChapter(
        browserSession,
        `${runKey}: validation start`,
        auth.nonPriv
          ? `Logged in ${auth.readOnly ? 'read-only' : 'non-priv'} (${auth.idp}/${auth.username})`
          : 'Logged in; sidebar closed',
      );
      log(
        process.env.ON_QA_VIDEO === '1'
          ? 'Video recording enabled (ON_QA_VIDEO=1)'
          : 'Video disabled — using screenshot + DOM/console/network observe loop',
      );
    };

    const [, prepared] = await Promise.all([setupClusterAndBrowser(), prepareContract()]);
    const { contract, prompt, happyPathBrief } = prepared;

    let effectivePrompt = prompt;
    if (mockedAcmSpokes.length > 0 && clusterEnv.acm?.enabled) {
      effectivePrompt = `${prompt}\n\n${formatAcmFleetGuide({
        hubClusterName: clusterEnv.acm.hubClusterName,
        testNamespace: auth.testNamespace,
        mockedSpokeNames: mockedAcmSpokes,
      })}`;
    }
    const vmSurfaceMatch = contract.targetSurface.match(
      /\/k8s\/ns\/([a-z0-9-]+)\/kubevirt\.io~v1~VirtualMachine\/([a-z0-9-]+)/i,
    );
    const tmplSurfaceMatch = contract.targetSurface.match(
      /\/k8s\/ns\/([a-z0-9-]+)\/(?:vm-)?templates\/([a-z0-9-]+)/i,
    );
    const scopedFromPrompt = resolveStrScope(prompt);
    const fixtureTextEarly = [
      contract.minimalFixtures.join(' '),
      contract.goal,
      contract.targetSurface,
      prompt,
    ].join('\n');
    const scopedFixtureEarly = resolveStrScope(fixtureTextEarly) || scopedFromPrompt;
    const promptSample = prompt.match(/Resource name example[^:]*:\s*(pw-[a-z0-9-]+)/i)?.[1];
    const fixtureNs =
      tmplSurfaceMatch?.[1] || vmSurfaceMatch?.[1] || auth.testNamespace || 'pw-test-ns';
    const fixtureBaseName =
      tmplSurfaceMatch?.[2] ||
      vmSurfaceMatch?.[2] ||
      promptSample ||
      `pw-onqa-${runKey.toLowerCase().replace(/[^a-z0-9-]/g, '')}`;

    // STR step 1 via OC: clone existing template → Always → poll ready; UI = vm-wizard TemplateStep.
    // Prefer sampleName when planner left <template-name> (regex won't match placeholders).
    const templateFixtureName =
      (tmplSurfaceMatch?.[2] && !/[<>{}]/.test(tmplSurfaceMatch[2]) ? tmplSurfaceMatch[2] : null) ||
      promptSample ||
      sampleNameFromPrompt(effectivePrompt) ||
      fixtureBaseName;
    if (scopedFixtureEarly?.needsTemplate) {
      const tmplPaths = resolveTemplateUiPaths(
        // release from prompt Codebase line / env (same as prepareContract codebase)
        process.env.ON_QA_RELEASE_BRANCH ||
          process.env.ON_QA_CODE_REF ||
          effectivePrompt.match(/Release codebase under test:\s*(release-[\d.]+)/i)?.[1] ||
          null,
        fixtureNs,
        templateFixtureName,
      );
      const seededTmpl = seedVmTemplate({
        name: templateFixtureName,
        namespace: fixtureNs,
        runStrategy: 'Always',
        tracker: ocTracker,
        consolePath: tmplPaths.detailsPath,
      });
      if (seededTmpl.ok) {
        log(`OC template setup ready: ${fixtureNs}/${templateFixtureName} — ${seededTmpl.output}`);
        const wizardUrl = tmplPaths.createWizardPath;
        const detailsUrl = tmplPaths.detailsPath;
        const vmUrl = `/k8s/ns/${fixtureNs}/kubevirt.io~v1~VirtualMachine/${templateFixtureName}-vm/yaml`;
        effectivePrompt = rewriteFixturePlaceholders(effectivePrompt, {
          namespace: fixtureNs,
          name: templateFixtureName,
        });
        // Force contract onto /catalog create surface (planner often invents /vm-wizard or /vm-templates).
        contract.targetSurface = `${wizardUrl} → create from template → select ${templateFixtureName}`;
        contract.antiTargets = [
          ...new Set([
            ...contract.antiTargets,
            `/k8s/ns/${fixtureNs}/vm-templates/${templateFixtureName}`,
            '/vm-wizard',
            `${detailsUrl} Actions only (no Create VirtualMachine)`,
            `${wizardUrl} [data-test=creation-method-instance-type]`,
            '/k8s/all-namespaces/kubevirt.io~v1~VirtualMachine',
          ]),
        ];
        const releaseForBoot =
          process.env.ON_QA_RELEASE_BRANCH ||
          process.env.ON_QA_CODE_REF ||
          effectivePrompt.match(/Codebase under test:\s*(\S+)/i)?.[1] ||
          'release-4.19';
        try {
          const boot = await bootstrapVmWizardTemplateSelect(browserSession, {
            namespace: fixtureNs,
            templateName: templateFixtureName,
            releaseBranch: releaseForBoot,
          });
          log(`Bootstrap create-from-template (${tmplPaths.era}):\n${boot}`);
          effectivePrompt += `\n\n## Bootstrap already performed (do not redo)\n${boot}\n`;
        } catch (err) {
          log(`Bootstrap create warning: ${(err as Error).message}`);
          try {
            const nav = gotoConsoleUrl(browserSession, wizardUrl);
            log(`Fallback goto create entry: ${nav.resolvedUrl}`);
          } catch (gotoErr) {
            log(`Fallback goto warning: ${(gotoErr as Error).message}`);
          }
        }
        effectivePrompt += [
          '',
          '## OC setup complete (STR step 1) — do not redo in UI',
          `- Cloned existing cluster template → ${fixtureNs}/${templateFixtureName}`,
          `- Nested VM runStrategy forced to Always (verified by oc poll)`,
          `- UI map: release-4.19 · Create: ${wizardUrl} · Details: ${detailsUrl}`,
          `## Continue from live create state (${wizardUrl})`,
          '- Mirror E2E: playwright/src/page-objects/catalog-page.ts + playwright/tests/catalog/',
          `- Confirm Project/namespace is \`${fixtureNs}\` (not default)`,
          '- Select [data-test="creation-method-template"], then template tile',
          `- Set VM name; quick-create ([data-test-id="quick-create-vm-btn"]) or customize → review → submit`,
          `- If bootstrap already Created: open VM YAML under ${fixtureNs} and judge spec.runStrategy`,
          `- Anti-targets: project "default"; instance-type method; /vm-wizard; /vm-templates; ${detailsUrl} Actions-only`,
          `- Then: goto ${vmUrl} (or created VM name) and judge spec.runStrategy Always vs RerunOnFailure`,
        ].join('\n');
      } else {
        log(`OC template clone/setup FAILED: ${seededTmpl.output}`);
        effectivePrompt += `\n\n## OC template setup FAILED\n${seededTmpl.output}\nSubmit BLOCKED if the cluster has no base templates to clone.`;
      }
    }

    const contractNeedsVm =
      Boolean(vmSurfaceMatch) ||
      Boolean(scopedFromPrompt?.needsVm) ||
      (!scopedFixtureEarly?.needsTemplate &&
        !contract.requiresUiCreation &&
        (/kubevirt\.io~v1~VirtualMachine|\bVirtualMachine\b|storagemigration|storage\s*migrat/i.test(
          `${contract.targetSurface} ${contract.goal} ${contract.minimalFixtures.join(' ')}`,
        ) ||
          contract.minimalFixtures.some((f) => /\b(virtualmachine|vm)\b/i.test(f))));

    if (contractNeedsVm && !contract.requiresUiCreation && !scopedFixtureEarly?.needsTemplate) {
      const vmNs = fixtureNs;
      const vmName = fixtureBaseName;
      const fixtureText = fixtureTextEarly;
      const deleteOwnedFixture = isVmDeleteOwnedResourcesCase(fixtureText);
      const scopedFixture = scopedFixtureEarly;
      // Delete-dialog / scoped CD-ROM / sysprep need a VM but usually NOT Running.
      // Networking / guest-agent / console Expected needs Running (guest interfaces absent while Halted).
      const needsPvc = needsPvcBackedVm(fixtureText) || deleteOwnedFixture;
      const needsRunning =
        !deleteOwnedFixture &&
        ((!scopedFixture?.needsVm && needsPvcBackedVm(fixtureText)) || needsRunningVm(fixtureText));
      const seeded = seedMinimalVm({
        name: vmName,
        namespace: vmNs,
        running: needsRunning,
        pvcDisk: needsPvc,
        tracker: ocTracker,
      });
      if (seeded.ok) {
        log(
          `Pre-seeded VM ${vmNs}/${vmName} (${
            deleteOwnedFixture
              ? 'Halted+pvcDisk (Delete dialog)'
              : needsPvc && needsRunning
              ? 'Running+pvcDisk'
              : needsPvc
              ? 'Halted+pvcDisk'
              : needsRunning
              ? 'Running'
              : 'Halted'
          })`,
        );
        let standalonePvcNote = '';
        if (deleteOwnedFixture) {
          const pvcName = `${vmName}-deltestpvc`;
          const pvcSeed = seedBlankPvc({
            name: pvcName,
            namespace: vmNs,
            tracker: ocTracker,
          });
          if (pvcSeed.ok) {
            const attached = attachPvcDiskToVm({
              vmName,
              namespace: vmNs,
              pvcName,
              tracker: ocTracker,
            });
            log(
              attached.ok
                ? `Pre-seeded standalone PVC ${vmNs}/${pvcName} attached to ${vmName}`
                : `Standalone PVC attach warning: ${attached.output}`,
            );
            standalonePvcNote = attached.ok
              ? `\n- Standalone blank PVC ${pvcName} (no ownerReference) is Bound and attached as a data disk. Open Actions → Delete (details [data-test="actions-dropdown"], not list kebab) and inspect permanently-delete checkboxes: owned DV ${vmName}-rootdisk vs unowned ${pvcName}.`
              : `\n- Standalone PVC seed/attach incomplete (${attached.output}). Create a blank PVC without ownerReference, attach it, then open Delete dialog.`;
          } else {
            log(`Standalone PVC seed warning: ${pvcSeed.output}`);
            standalonePvcNote = `\n- Could not seed standalone PVC (${pvcSeed.output}). Create one without ownerReference, attach to the VM, then open Delete dialog.`;
          }
        }
        effectivePrompt = effectivePrompt
          .replace(/\/k8s\/ns\/<ns>\//gi, `/k8s/ns/${vmNs}/`)
          .replace(
            /(kubevirt\.io~v1~VirtualMachine)\/(?:<name>|name)(?=\s|$|\/|"|'|,)/gi,
            `$1/${vmName}`,
          );
        const scNames = needsPvc && !deleteOwnedFixture ? listStorageClassNames() : [];
        effectivePrompt += `\n\n## Pre-seeded Cluster Fixture\n- VirtualMachine ${vmNs}/${vmName} is ALREADY created and reconciled on the cluster (${
          seeded.output
        }). Navigate directly to ${seeded.consolePath} on Turn 1 without re-creating it.${
          needsRunning
            ? `\n- This STR needs a Running VM (networking / guest agent / console / live migrate). If the UI still says "VirtualMachine is not running", start it (Actions → Start, or seed_vm({ running: true }) / oc patch runStrategy=Always) and wait until Running + Guest agent Connected before judging Network Interfaces or guest IPs. Never Unable-to-test for empty NICs on a Halted VM.`
            : ''
        }${
          deleteOwnedFixture
            ? `\n- Delete owned-resources STR: Halted VM is enough — do NOT wait for Running. Open [data-test="actions-dropdown"] → Delete by visible text. Ignore contract kebab-button on the details page.`
            : ''
        }${
          needsPvc && !deleteOwnedFixture
            ? `\n- This VM has a blank DataVolume/PVC root disk for storage migration (emptyDisk is not migratable). If the wizard still says No migratable disks, seed_vm({ pvcDisk: true, running: true }) again with a new name.\n- StorageClasses on cluster: ${
                scNames.length ? scNames.join(', ') : '(none listed — check wizard)'
              }. In the migrate-storage wizard pick a destination SC different from the PVC source class.`
            : ''
        }${standalonePvcNote}${
          needsMigrationAwareWait(fixtureText) || isStorageMigrationCancelOrphanCase(fixtureText)
            ? '\n- Storage migration cancel/GC STR: (1) start migrate-storage until a plan exists, (2) wait for it on /storagemigrations, (3) cancel/delete the parent plan, (4) re-check the list for orphans. Empty list without a prior plan does not prove the fix.'
            : ''
        }`;
      } else {
        log(`Pre-seed VM ${vmNs}/${vmName} warning: ${seeded.output}`);
      }
    }

    const storageMigLongRun = isStorageMigrationCancelOrphanCase(effectivePrompt);
    const deleteOwnedLongRun = isVmDeleteOwnedResourcesCase(effectivePrompt);
    const scopedLongRun = Boolean(resolveStrScope(effectivePrompt)?.longRun);
    log('Running Stage 3 Segment Operator');
    let result = await runEnmaasValidationSegmented({
      browserSession,
      userPrompt: effectivePrompt,
      ocTracker,
      testNamespace: auth.testNamespace || 'pw-test-ns',
      // Multi-step UI (migration / Delete dialog / scoped STR families) — still capped.
      ...(storageMigLongRun || deleteOwnedLongRun || scopedLongRun
        ? { maxSegments: 5, maxTurns: 12 }
        : {}),
      onEvent: verbose ? log : undefined,
    });

    const criticRetries = resolveCriticRetries(skipCritic);
    const setupExtraBudget = resolveSetupCriticExtraRetries();
    // Critic also reviews BLOCKED — lazy selector/CRD-alias BLOCKED must retry, not close Jira.
    if (
      (result.verdict === 'PASS' || result.verdict === 'FAIL' || result.verdict === 'BLOCKED') &&
      criticRetries >= 0
    ) {
      let attempt = 0;
      let setupExtraUsed = 0;
      let criticPass = 0;
      for (;;) {
        criticPass += 1;
        log(`Running Stage 4 Evidence Critic (pass ${criticPass})`);
        const critic = await verifyWithEvidenceCritic({
          browserSession,
          ticketKey: runKey,
          proposed: result,
          contract,
          happyPathBrief,
          expectedUiUser: auth.nonPriv ? auth.username : undefined,
          dependencyBump,
          onEvent: log,
        });

        if (critic.accepted) {
          result = {
            verdict: critic.verdict,
            summary: normalizeVerdictSummary(critic.verdict, critic.summary),
            raw: result.raw,
          };
          break;
        }

        const setupReject = resolveSetupReject([
          critic.retryInstruction || '',
          critic.summary,
          result.summary,
        ]);
        const canBaseRetry = attempt < criticRetries;
        const canSetupRetry = Boolean(setupReject) && setupExtraUsed < setupExtraBudget;

        if (!canBaseRetry && !canSetupRetry) {
          // Incomplete STR → BLOCKED (never FAIL). Never flip Expected-confirmed → Unable.
          const combinedSummary = `${critic.summary}\n${result.summary}`;
          const stillIncomplete = Boolean(
            incompleteEvidenceRetryInstruction(critic.summary) ||
              incompleteEvidenceRetryInstruction(result.summary) ||
              setupReject,
          );
          const judged =
            critic.verdict === 'PASS' || critic.verdict === 'FAIL'
              ? critic.verdict
              : result.verdict === 'PASS' || result.verdict === 'FAIL'
              ? result.verdict
              : critic.verdict;
          const expectedConfirmed =
            uiExpectedMetUnableUpgrade(combinedSummary) ||
            /\bExpected\b[\s\S]{0,240}\b(confirm(?:ed)?|met|observ(?:ed)?|proven|satisfied)\b/i.test(
              combinedSummary,
            ) ||
            /\bResult:\s*PASS\b/i.test(combinedSummary);
          const finalVerdict =
            judged === 'FAIL' && !expectedConfirmed
              ? 'FAIL'
              : expectedConfirmed || judged === 'PASS'
              ? 'PASS'
              : stillIncomplete
              ? 'BLOCKED'
              : judged;
          result = {
            verdict: finalVerdict,
            summary: normalizeVerdictSummary(finalVerdict, critic.summary || result.summary),
            raw: 'critic_adjudicated',
          };
          break;
        }

        if (canBaseRetry) {
          attempt += 1;
        } else {
          setupExtraUsed += 1;
        }

        // Bounce back with enough segments for multi-step STR / UI setup on the open browser
        markVideoChapter(
          browserSession,
          `${runKey}: critic retry`,
          (critic.retryInstruction || setupReject || '').slice(0, 200),
          900,
        );
        const retryNote = setupReject
          ? [
              'CRITIC RETRY — STR precondition data missing. Do NOT submit_verdict until that data exists.',
              'Create the required UI items named below on this page (keep looping create/save until counts match STR).',
              'Only after the precondition exists: re-open the STR-named surface and judge Expected.',
              'Incomplete setup is not PASS, FAIL, or BLOCKED.',
              setupReject,
              critic.retryInstruction || '',
            ]
              .filter(Boolean)
              .join(' ')
          : [
              'CRITIC RETRY — STR incomplete. Do NOT submit_verdict until you have opened and exercised the STR-named surfaces below in the live UI.',
              'Stay on this ticket’s module. Click visible labels/links (not data-test hunting, not src/, not unrelated menus from other bugs).',
              'If STR needs precondition UI data (N saved searches / favorites / rows), create it first until it exists.',
              'If STR has multiple parts, finish each part before judging Expected.',
              critic.retryInstruction ||
                'Continue the numbered Steps to Reproduce from the validation brief on the current page.',
            ].join(' ');
        log(`Critic retry exploration (${retryNote.slice(0, 120)}…)`);
        const retryResult = await runEnmaasValidationSegmented({
          browserSession,
          userPrompt: effectivePrompt,
          ocTracker,
          testNamespace: auth.testNamespace || 'pw-test-ns',
          // Short critic bounce — prefer adjudicate over another long exploration.
          maxSegments: storageMigLongRun || scopedLongRun || setupReject ? 3 : 2,
          maxTurns: storageMigLongRun || scopedLongRun || setupReject ? 10 : 8,
          initialContextNote: retryNote,
          onEvent: verbose ? log : undefined,
        });
        result = retryResult;
        // Next loop iteration re-runs critic (including deterministic incomplete-STR / missing-setup reject).
      }
    }

    ensureSidebarClosedViaUi(browserSession);
    result = {
      ...result,
      summary: normalizeVerdictSummary(result.verdict, result.summary),
    };
    markVideoChapter(
      browserSession,
      `${runKey}: ${formatVerdictLabel(result.verdict)}`,
      result.summary.slice(0, 200),
    );

    // Evidence screenshot BEFORE oc cleanup — otherwise Jira fallback shots are 404 after
    // fixtures are deleted (video size threshold path used to screenshot post-cleanup).
    const evidencePath = path.join(dir, 'evidence.png');
    log('Capturing validation evidence screenshot (pre-cleanup)');
    markVideoChapter(browserSession, `${runKey}: evidence screenshot`);
    const evidenceShot = usableFile(
      await takeBoundScreenshot(browserSession, runKey, evidencePath),
    );
    if (!evidenceShot) {
      log('Evidence screenshot failed or empty — Jira may lack a still if video is too large');
    }

    if (ocTracker.hasDirtyState()) {
      markVideoChapter(browserSession, `${runKey}: oc cleanup`);
      log('Cleaning up oc resources created for this run');
      try {
        ensureKubeadminOcSession();
      } catch (err) {
        log(`kubeadmin re-login before cleanup failed: ${(err as Error).message}`);
      }
      ocTracker.cleanup(log);
    }
    stopVideo(browserSession);
    const finalVideo = usableFile(videoPath);

    fs.writeFileSync(
      path.join(dir, 'validation-report.md'),
      [
        `# ${runKey}`,
        '',
        `Cluster: ${formatSummaryClusterLabel(clusterEnv, cnvVersion, fixVersion)}`,
        `Target surface: ${contract.targetSurface}`,
        `Verdict: ${formatVerdictLabel(result.verdict)}`,
        `Summary: ${result.summary}`,
        '',
        '## Artifacts',
        `- video: ${finalVideo || '(missing)'}`,
        `- evidence screenshot (pre-cleanup): ${evidenceShot || '(missing)'}`,
      ].join('\n'),
    );

    return {
      result,
      dir,
      videoPath: finalVideo,
      screenshotPath: evidenceShot,
    };
  } finally {
    if (ocTracker.hasDirtyState()) {
      try {
        ensureKubeadminOcSession();
        ocTracker.cleanup(log);
      } catch (err) {
        console.error(`[on-qa] oc cleanup failed:`, (err as Error).message);
      }
    }
    stopVideo(browserSession);
    closeBoundBrowser(browserSession);
  }
}

function checkScenarioOptInSkip(
  ticket: JiraBug,
  prDetails: GithubPrDetails[],
  opts: {
    allowNonPriv?: boolean;
    allowAcm?: boolean;
    allowS390x?: boolean;
    /** When false/undefined, PR-body multi-cluster tickets are skipped. */
    acmCluster?: boolean;
    /**
     * Allow PR-body “multi cluster” / ACM wording on a non-ACM cluster
     * (ticket applies to both ACM and standalone Virtualization).
     */
    allowNonAcmMulticluster?: boolean;
  },
): string | null {
  const nonPrivEnabled =
    Boolean(opts.allowNonPriv) ||
    process.env.ON_QA_NON_PRIV === '1' ||
    process.env.ON_QA_NON_PRIV?.toLowerCase() === 'true' ||
    process.env.ON_QA_READONLY === '1' ||
    process.env.ON_QA_READONLY?.toLowerCase() === 'true';
  if (!nonPrivEnabled) {
    const np = detectRequiresNonPriv(ticket, prDetails);
    if (np.required) {
      return `Non-privileged / read-only scenario detected (${np.reasons
        .slice(0, 2)
        .join('; ')}) — skipping by default (pass --non-priv to test)`;
    }
  }

  const acmOnly =
    Boolean(opts.allowAcm) ||
    process.env.ON_QA_ACM === '1' ||
    process.env.ON_QA_ACM?.toLowerCase() === 'true';
  // Summary/PR title: ACM / multi-cluster / Fleet Virtualization; description: Fleet Virtualization only.
  const acm = detectRequiresAcm(ticket, prDetails);
  if (acmOnly) {
    if (!acm.required) {
      return 'Skipping — --acm mode only runs tickets that mention ACM / multi-cluster / Fleet Virtualization';
    }
  } else if (acm.required) {
    return `ACM / Fleet Virtualization ticket detected (${acm.reasons
      .slice(0, 2)
      .join('; ')}) — skipping by default (pass --acm to run ACM-only)`;
  }

  // PR body "multi cluster" needs an ACM cluster under test (not the --acm ticket filter),
  // unless --allow-non-acm / ON_QA_ALLOW_NON_ACM=1 (ticket applies to both ACM and standalone).
  const allowNonAcmBody =
    Boolean(opts.allowNonAcmMulticluster) ||
    process.env.ON_QA_ALLOW_NON_ACM === '1' ||
    process.env.ON_QA_ALLOW_NON_ACM?.toLowerCase() === 'true';
  if (!opts.acmCluster && !allowNonAcmBody) {
    const mc = detectPrBodyMultiCluster(prDetails);
    if (mc.required) {
      return `PR body mentions multi-cluster (${mc.reasons
        .slice(0, 2)
        .join(
          '; ',
        )}) — skipping on non-ACM cluster (pass --allow-non-acm if the fix also applies standalone)`;
    }
  }

  const s390xEnabled =
    Boolean(opts.allowS390x) ||
    process.env.ON_QA_S390X === '1' ||
    process.env.ON_QA_S390X?.toLowerCase() === 'true';
  if (!s390xEnabled) {
    const s390x = detectRequiresS390x(ticket, prDetails);
    if (s390x.required) {
      return `s390x / IBM Z scenario detected (${s390x.reasons
        .slice(0, 2)
        .join('; ')}) — skipping by default (pass --s390x to test)`;
    }
  }
  return null;
}

export async function validateTicket(options: {
  ticketKey: string;
  fixVersion: string;
  cnvVersion?: string;
  config: SessionConfig;
  clusterEnv?: ClusterEnv;
  statuses?: readonly string[];
  dryRun?: boolean;
  writeJira?: boolean;
  markVerified?: boolean;
  skipCritic?: boolean;
  allowNonPriv?: boolean;
  allowAcm?: boolean;
  allowNonAcmMulticluster?: boolean;
  allow499?: boolean;
  skipBundle?: boolean;
  /** Skip kubevirt-plugin merged-PR + release-branch/src gates when no plugin PR (other-repo fix). */
  skipPr?: boolean;
  allowS390x?: boolean;
  isolatedNamespace?: boolean;
  verbose?: boolean;
  onEvent?: (msg: string) => void;
}): Promise<TicketOutcome> {
  const {
    ticketKey,
    fixVersion,
    cnvVersion,
    config,
    clusterEnv,
    statuses,
    dryRun,
    writeJira = false,
    markVerified = false,
    skipCritic = false,
    allowNonPriv = false,
    allowAcm = false,
    allowNonAcmMulticluster = false,
    allow499 = false,
    skipBundle = false,
    skipPr = false,
    allowS390x = false,
    isolatedNamespace = false,
    verbose = false,
    onEvent,
  } = options;
  const log = onEvent || (() => undefined);
  const skipPrEnabled = isSkipPrEnabled(skipPr);

  let gate: Awaited<ReturnType<typeof gateTicket>>;
  try {
    gate = await gateTicket(ticketKey, fixVersion, config, clusterEnv, statuses, {
      skipPr: skipPrEnabled,
    });
  } catch (err) {
    const msg = (err as Error)?.message || String(err);
    log(`Gate failed (continuing other tickets): ${msg}`);
    return outcomeForCaughtError(ticketKey, new Error(`Jira/GitHub gate failed: ${msg}`));
  }
  if (gate.ok === false) {
    return { key: ticketKey, status: 'SKIPPED', reason: gate.reason, jiraWritten: false };
  }
  if (skipPrEnabled && gate.prs.length === 0) {
    log(
      'No kubevirt-plugin merged PR — continuing with STR/Expected only (--skip-pr / ON_QA_SKIP_PR)',
    );
  }

  if (dryRun) {
    try {
      const prDetails = await Promise.all(gate.prs.map((p) => getPrDetails(p.number)));
      const scenarioSkip = checkScenarioOptInSkip(gate.ticket, prDetails, {
        allowNonPriv,
        allowAcm,
        allowS390x,
        acmCluster: Boolean(gate.clusterEnv.acm?.enabled),
        allowNonAcmMulticluster,
      });
      if (scenarioSkip) {
        return { key: ticketKey, status: 'SKIPPED', reason: scenarioSkip, jiraWritten: false };
      }
      const branchCheck =
        prDetails.length === 0 && skipPrEnabled
          ? {
              ok: true as const,
              targetBranch: '',
              branchHeadSha: null,
              matchedPrNumbers: [] as number[],
              verifiedFiles: [] as string[],
              missingFiles: [] as string[],
              summary:
                'Release-branch PR check skipped (--skip-pr; no kubevirt-plugin PR — STR-only)',
            }
          : await verifyReleaseBranchContainsFix({
              prs: prDetails,
              fixVersion,
              clusterEnv: gate.clusterEnv,
            });
      if (!branchCheck.ok) {
        return {
          key: ticketKey,
          status: branchCheck.failureStatus || 'SKIPPED',
          reason: branchCheck.summary,
          jiraWritten: false,
        };
      }
      const dryRelevant = prDetails.filter((p) => branchCheck.matchedPrNumbers.includes(p.number));
      const dryBranchPrs = dryRelevant.length > 0 ? dryRelevant : prDetails;
      const dryBundle = await verifyPrsInCnvBundle({
        prs: dryBranchPrs,
        cnvVersion,
        clusterEnv: gate.clusterEnv,
        allow499,
        skipBundle: skipBundle || (skipPrEnabled && prDetails.length === 0),
      });
      if (!dryBundle.ok) {
        return { key: ticketKey, status: 'SKIPPED', reason: dryBundle.summary, jiraWritten: false };
      }
      // src|/package.json gate: any linked PR (not only release/bundle-filtered).
      const drySrcSkip =
        skipPrEnabled && prDetails.length === 0 ? null : skipReasonIfNoPluginSrcChanges(prDetails);
      if (drySrcSkip) {
        return { key: ticketKey, status: 'SKIPPED', reason: drySrcSkip, jiraWritten: false };
      }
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
        reason: `dry-run: ${branchCheck.summary}; ${dryBundle.summary}; PRs ${
          gate.prs.map((p) => p.url).join(', ') || '(none — --skip-pr)'
        }${cloneNote}`,
        jiraWritten: false,
      };
    } catch (err) {
      return outcomeForCaughtError(ticketKey, err);
    }
  }

  const dir = artifactDir(ticketKey);
  try {
    log(
      gate.prs.length === 0 && skipPrEnabled
        ? 'STR-only mode (--skip-pr) — skipping PR/release-branch cross-check'
        : 'Fetching PR details + cross-checking target release branch',
    );
    const [prDetails, verifiedClones] = await Promise.all([
      Promise.all(gate.prs.map((p) => getPrDetails(p.number))),
      getVerifiedCloneContexts(ticketKey).catch(() => [] as VerifiedCloneContext[]),
    ]);
    const scenarioSkip = checkScenarioOptInSkip(gate.ticket, prDetails, {
      allowNonPriv,
      allowAcm,
      allowS390x,
      acmCluster: Boolean(gate.clusterEnv.acm?.enabled),
      allowNonAcmMulticluster,
    });
    if (scenarioSkip) {
      log(scenarioSkip);
      return { key: ticketKey, status: 'SKIPPED', reason: scenarioSkip, jiraWritten: false };
    }
    const branchCheck =
      prDetails.length === 0 && skipPrEnabled
        ? {
            ok: true as const,
            targetBranch: '',
            branchHeadSha: null,
            matchedPrNumbers: [] as number[],
            verifiedFiles: [] as string[],
            missingFiles: [] as string[],
            summary:
              'Release-branch PR check skipped (--skip-pr; no kubevirt-plugin PR — STR-only)',
          }
        : await verifyReleaseBranchContainsFix({
            prs: prDetails,
            fixVersion,
            clusterEnv: gate.clusterEnv,
          });
    if (!branchCheck.ok) {
      log(`Release branch cross-check FAILED: ${branchCheck.summary}`);
      return {
        key: ticketKey,
        status: branchCheck.failureStatus || 'SKIPPED',
        reason: branchCheck.summary,
        jiraWritten: false,
      };
    }
    log(`Release branch cross-check OK: ${branchCheck.summary}`);

    // Prefer only PRs confirmed on the target release branch when multiple PRs exist (e.g. main + backport)
    const relevantPrs = prDetails.filter((p) => branchCheck.matchedPrNumbers.includes(p.number));
    const branchPrs = relevantPrs.length > 0 ? relevantPrs : prDetails;

    const bundleCheck = await verifyPrsInCnvBundle({
      prs: branchPrs,
      cnvVersion,
      clusterEnv: gate.clusterEnv,
      allow499,
      skipBundle: skipBundle || (skipPrEnabled && prDetails.length === 0),
      onEvent: log,
    });
    if (!bundleCheck.ok) {
      log(`CNV bundle check SKIP: ${bundleCheck.summary}`);
      return {
        key: ticketKey,
        status: 'SKIPPED',
        reason: bundleCheck.summary,
        jiraWritten: false,
      };
    }
    log(`CNV bundle check OK: ${bundleCheck.summary}`);

    if (verifiedClones.length) {
      log(`Verified clones to mirror: ${verifiedClones.map((c) => c.key).join(', ')}`);
      const withScripts = verifiedClones.filter((c) => c.agentValidationScripts.length);
      if (withScripts.length) {
        log(
          `Verified-clone ON_QA agent scripts: ${withScripts
            .map((c) => `${c.key}(${c.agentValidationScripts.length})`)
            .join(', ')}`,
        );
      }
    }

    const baseAuth = resolveEffectiveAuthMode(gate.ticket, prDetails);
    const nsSlug = gate.ticket.key.toLowerCase().replace(/[^a-z0-9-]/g, '');
    const auth = isolatedNamespace
      ? {
          ...baseAuth,
          testNamespace: baseAuth.nonPriv ? `pw-onqa-np-${nsSlug}` : `pw-onqa-${nsSlug}`,
        }
      : baseAuth;
    const codebase = resolveCodebaseContext({
      clusterEnv: gate.clusterEnv,
      prBaseBranches: prDetails.map((p) => p.baseBranch || '').filter(Boolean),
      fixVersion,
      verifiedTargetBranch: branchCheck.targetBranch || undefined,
    });
    log(`Codebase context: ${codebase.releaseBranch || 'unresolved'} (${codebase.source})`);

    const ticketSlug = gate.ticket.key.toLowerCase().replace(/[^a-z0-9]/g, '');
    const sampleName = generateRandomName(`onqa-${ticketSlug}`);
    const testNs = auth.testNamespace || EnvVariables.testNamespace || 'pw-test-ns';

    // src|/package.json gate on all linked PRs (multi-PR: any one is enough).
    const srcSkip =
      skipPrEnabled && prDetails.length === 0 ? null : skipReasonIfNoPluginSrcChanges(prDetails);
    if (srcSkip) {
      log(srcSkip);
      return { key: ticketKey, status: 'SKIPPED', reason: srcSkip, jiraWritten: false };
    }

    const bundlePrs = branchPrs.filter((p) => bundleCheck.matchedPrNumbers.includes(p.number));
    const effectivePrs = bundlePrs.length > 0 ? bundlePrs : branchPrs;

    const { result, videoPath, screenshotPath } = await runContractOnCluster({
      runKey: ticketKey,
      config,
      auth,
      clusterEnv: gate.clusterEnv,
      fixVersion,
      cnvVersion,
      dependencyBump: isDependencyManifestPr(prDetails),
      ticket: gate.ticket,
      prs: effectivePrs,
      skipCritic,
      verbose,
      onEvent: log,
      prepareContract: async () => {
        const contract = await buildValidationContract({
          ticket: gate.ticket,
          prs: effectivePrs,
          codebase,
          testNamespace: testNs,
          sampleName,
          onEvent: log,
        });
        const prompt = buildBugValidationPrompt({
          ticket: gate.ticket,
          clusterEnv: gate.clusterEnv,
          prs: effectivePrs,
          auth,
          codebase,
          contract,
          sampleName,
          fixVersion,
          branchCheck,
          verifiedClones,
        });
        const happyPathBrief = buildCriticHappyPathBrief({
          contract,
          codebase,
          testNamespace: testNs,
          sampleName,
          verifiedClones,
        });
        return { contract, prompt, happyPathBrief };
      },
    });

    let jiraWritten = false;
    if (writeJira) {
      if (!getJiraAuth()) {
        throw new Error('--write-jira requires JIRA_EMAIL and JIRA_API_TOKEN');
      }
      jiraWritten = await writeJiraResult(ticketKey, result, {
        clusterEnv: gate.clusterEnv,
        videoPath,
        screenshotPath,
        cnvVersion,
        fixVersion,
        ticketStatus: gate.ticket.status,
        markVerified,
      });
    }

    return {
      key: ticketKey,
      status: result.verdict,
      reason: result.summary,
      jiraWritten,
      artifactsDir: dir,
    };
  } catch (err) {
    log(`Ticket error (continuing other tickets): ${(err as Error)?.message || err}`);
    return outcomeForCaughtError(ticketKey, err, dir);
  }
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const idx = nextIndex++;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return results;
}

export async function validateFixVersion(options: {
  fixVersion: string;
  cnvVersion?: string;
  config: SessionConfig;
  ticket?: string;
  tickets?: string[];
  statuses?: readonly string[];
  limit?: number;
  concurrency?: number;
  dryRun?: boolean;
  writeJira?: boolean;
  markVerified?: boolean;
  skipCritic?: boolean;
  allowNonPriv?: boolean;
  allowAcm?: boolean;
  allowNonAcmMulticluster?: boolean;
  allow499?: boolean;
  skipBundle?: boolean;
  skipPr?: boolean;
  allowS390x?: boolean;
  verbose?: boolean;
  onEvent?: (msg: string) => void;
}): Promise<TicketOutcome[]> {
  const fv = normalizeFixVersionName(options.fixVersion);
  const explicitKeys = options.tickets?.length
    ? options.tickets
    : options.ticket
    ? options.ticket
        .split(/[\s,]+/)
        .map((k) => k.trim().toUpperCase())
        .filter(Boolean)
    : [];
  const tickets = explicitKeys.length
    ? explicitKeys.map((key) => ({ key } as JiraBug))
    : await searchOnQaBugs(fv, options.limit, options.statuses);

  let sharedClusterEnv: ClusterEnv | undefined;
  if (tickets.length > 0) {
    try {
      sharedClusterEnv = await detectClusterEnv(options.config);
      options.onEvent?.(`Cluster operator version: ${formatClusterEnv(sharedClusterEnv)}`);
    } catch {
      /* gateTicket will retry per ticket if initial probe fails */
    }
  }

  const requestedConcurrency =
    options.concurrency ?? (Number(process.env.WORKERS || process.env.ON_QA_CONCURRENCY) || 3);
  const effectiveConcurrency = options.dryRun
    ? 1
    : Math.min(12, Math.max(1, requestedConcurrency), Math.max(1, tickets.length));

  if (tickets.length > 1) {
    options.onEvent?.(
      `Validating ${tickets.length} ticket(s) (concurrency=${effectiveConcurrency}${
        effectiveConcurrency > 1 ? ', isolated namespaces' : ''
      })`,
    );
  }

  return runWithConcurrency(tickets, effectiveConcurrency, async (t) => {
    const ticketLog =
      effectiveConcurrency > 1 && options.onEvent
        ? (msg: string) => options.onEvent?.(`[${t.key}] ${msg}`)
        : options.onEvent;
    ticketLog?.(`=== ${t.key} ===`);
    try {
      return await validateTicket({
        ticketKey: t.key,
        fixVersion: fv,
        cnvVersion: options.cnvVersion,
        config: options.config,
        clusterEnv: sharedClusterEnv,
        statuses: options.statuses,
        dryRun: options.dryRun,
        writeJira: options.writeJira,
        markVerified: options.markVerified,
        skipCritic: options.skipCritic,
        allowNonPriv: options.allowNonPriv,
        allowAcm: options.allowAcm,
        allowNonAcmMulticluster: options.allowNonAcmMulticluster,
        allow499: options.allow499,
        skipBundle: options.skipBundle,
        skipPr: options.skipPr,
        allowS390x: options.allowS390x,
        isolatedNamespace: effectiveConcurrency > 1,
        verbose: options.verbose,
        onEvent: ticketLog,
      });
    } catch (err) {
      ticketLog?.(`Unhandled ticket failure (continuing): ${(err as Error)?.message || err}`);
      return outcomeForCaughtError(t.key, err);
    }
  });
}

export function assertOnQaEnv(arg: boolean | { dryRun: boolean; needsJira?: boolean }): void {
  const dryRun = typeof arg === 'boolean' ? arg : arg.dryRun;
  const needsJira = typeof arg === 'boolean' ? true : arg.needsJira ?? true;
  const env = getEnvDefaults();
  if (!env.consoleUrl) {
    throw new Error('WEB_CONSOLE_URL (or BASE_URL / BRIDGE_BASE_ADDRESS) is required');
  }
  if (needsJira && !getJiraAuth()) {
    throw new Error('JIRA_EMAIL and JIRA_API_TOKEN are required for Jira ticket/queue operations');
  }
  if (!dryRun && (!env.enmaasBaseUrl || !env.enmaasApiKey)) {
    throw new Error('ENMAAS_BASE_URL and ENMAAS_API_KEY are required unless --dry-run');
  }
}
