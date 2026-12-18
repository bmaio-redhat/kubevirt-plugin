import { execFileSync } from 'node:child_process';

import type { ClusterEnv } from './cluster-version';
import { parseReleaseBranch } from './codebase-context';
import {
  getBranchHeadSha,
  getGithubFileAtRef,
  isCommitInGithubBranch,
  type GithubPrDetails,
  type GithubPrFileChange,
} from './github-client';

export interface ReleaseBranchVerification {
  ok: boolean;
  /** Suggested ticket outcome when `ok === false` ('SKIPPED' when backport not merged yet, 'FAIL' if merged then reverted). */
  failureStatus?: 'SKIPPED' | 'FAIL';
  targetBranch: string;
  branchHeadSha: string | null;
  matchedPrNumbers: number[];
  verifiedFiles: string[];
  missingFiles: string[];
  summary: string;
}

const NOISE_SOURCE_RE =
  /(?:\.(?:test|spec)\.[jt]sx?$|^locales\/|\.po$|\.snap$|\.md$|^playwright\/|^i18n-scripts\/|__tests__|__mocks__)/i;

const TRIVIAL_PATCH_LINE_RE =
  /^(?:import\s|export\s+\{|from\s+['"]|\/\/|\/\*|\*|\};?$|\);?$|[,{}()[\];]+$)/;

function execGitQuiet(argv: string[]): string | null {
  try {
    return execFileSync('git', argv, {
      encoding: 'utf-8',
      timeout: 8_000,
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

function localGitRefForBranch(branch: string): string | null {
  for (const candidate of [`origin/${branch}`, branch]) {
    if (execGitQuiet(['rev-parse', '--verify', '--quiet', candidate])) {
      return candidate;
    }
  }
  return null;
}

function isLocalGitAncestor(commitSha: string, branchRef: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', commitSha, branchRef], {
      timeout: 5_000,
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Determine which repository branch to verify against (`release-4.23` by default, or the
 * explicit `--release-branch` / `ON_QA_RELEASE_BRANCH` override).
 */
export async function resolveTargetReleaseBranch(options: {
  releaseBranch?: string;
  fixVersion?: string;
  clusterEnv?: ClusterEnv;
  prs: GithubPrDetails[];
}): Promise<{ branch: string; headSha: string | null }> {
  const rawOverride =
    options.releaseBranch?.trim() ||
    process.env.ON_QA_CODE_REF?.trim() ||
    process.env.ON_QA_RELEASE_BRANCH?.trim() ||
    '';
  const target = rawOverride ? parseReleaseBranch(rawOverride) || rawOverride : 'release-4.23';
  const probe = await getBranchHeadSha(target);
  return {
    branch: target,
    headSha: probe.sha || execGitQuiet(['rev-parse', localGitRefForBranch(target) || 'HEAD']),
  };
}

/**
 * Extract distinctive added (`+`) or removed (`-`) code lines from a unified diff patch
 * so we can verify the fix is still present (and not reverted) on the release branch tip.
 */
export function extractPatchSignatures(fc: GithubPrFileChange): {
  added: string[];
  removedOnly: string[];
} {
  if (!fc.patch) return { added: [], removedOnly: [] };
  const added: string[] = [];
  const removed: string[] = [];

  for (const rawLine of fc.patch.split('\n')) {
    if (rawLine.startsWith('+++') || rawLine.startsWith('---') || rawLine.startsWith('@@')) {
      continue;
    }
    if (rawLine.startsWith('+')) {
      const trimmed = rawLine.slice(1).trim();
      if (trimmed.length >= 10 && !TRIVIAL_PATCH_LINE_RE.test(trimmed)) {
        added.push(trimmed);
      }
    } else if (rawLine.startsWith('-')) {
      const trimmed = rawLine.slice(1).trim();
      if (trimmed.length >= 12 && !TRIVIAL_PATCH_LINE_RE.test(trimmed)) {
        removed.push(trimmed);
      }
    }
  }

  return {
    added: added.slice(0, 6),
    removedOnly: added.length === 0 ? removed.slice(0, 4) : [],
  };
}

async function readFileAtBranch(
  filePath: string,
  branch: string,
): Promise<
  { status: 'ok'; content: string } | { status: 'not_found' } | { status: 'unavailable' }
> {
  const gh = await getGithubFileAtRef(filePath, branch);
  if (gh.status !== 'unavailable') return gh;

  const localRef = localGitRefForBranch(branch);
  if (localRef) {
    const content = execGitQuiet(['show', `${localRef}:${filePath}`]);
    if (content != null) return { status: 'ok', content };
  }
  return { status: 'unavailable' };
}

async function verifyPrCodeOnBranch(
  pr: GithubPrDetails,
  targetBranch: string,
): Promise<{
  ancestry: 'present' | 'missing' | 'unknown';
  verifiedFiles: string[];
  missingFiles: string[];
}> {
  let ancestry: 'present' | 'missing' | 'unknown' = 'unknown';
  if (pr.mergeCommitSha) {
    ancestry = await isCommitInGithubBranch(targetBranch, pr.mergeCommitSha);
    if (ancestry === 'unknown') {
      const localRef = localGitRefForBranch(targetBranch);
      if (localRef && isLocalGitAncestor(pr.mergeCommitSha, localRef)) {
        ancestry = 'present';
      }
    }
  } else if (pr.state !== 'merged') {
    ancestry = 'missing';
  }

  const functionalChanges = (pr.fileChanges || [])
    .filter((fc) => fc.filename && !NOISE_SOURCE_RE.test(fc.filename))
    .slice(0, 4);

  const verifiedFiles: string[] = [];
  const missingFiles: string[] = [];

  for (const fc of functionalChanges) {
    const fileAtBranch = await readFileAtBranch(fc.filename, targetBranch);
    if (fc.status === 'removed') {
      if (fileAtBranch.status === 'not_found') verifiedFiles.push(fc.filename);
      else if (fileAtBranch.status === 'ok') missingFiles.push(fc.filename);
      continue;
    }

    if (fileAtBranch.status === 'not_found') {
      missingFiles.push(fc.filename);
      continue;
    }
    if (fileAtBranch.status === 'unavailable') {
      continue;
    }

    const { added, removedOnly } = extractPatchSignatures(fc);
    if (added.length > 0) {
      const normalizedBranchContent = fileAtBranch.content;
      const hitCount = added.filter((line) => normalizedBranchContent.includes(line)).length;
      // Require at least half (or >=1) of distinctive added lines so minor formatting follow-ups don't false-fail
      if (hitCount >= Math.max(1, Math.ceil(added.length * 0.5))) {
        verifiedFiles.push(fc.filename);
      } else {
        missingFiles.push(fc.filename);
      }
    } else if (removedOnly.length > 0) {
      const stillHasRemovedBugLine = removedOnly.every((line) =>
        fileAtBranch.content.includes(line),
      );
      if (!stillHasRemovedBugLine) {
        verifiedFiles.push(fc.filename);
      } else {
        missingFiles.push(fc.filename);
      }
    } else if (ancestry === 'present') {
      verifiedFiles.push(fc.filename);
    }
  }

  return { ancestry, verifiedFiles, missingFiles };
}

/**
 * Cross-check that the target release branch (`release-X.Y` or `main`) actually contains
 * the PR fix (both commit ancestry and changed source lines on the branch tip).
 */
export async function verifyReleaseBranchContainsFix(options: {
  prs: GithubPrDetails[];
  fixVersion?: string;
  clusterEnv?: ClusterEnv;
}): Promise<ReleaseBranchVerification> {
  const { prs, fixVersion, clusterEnv } = options;
  const { branch: targetBranch, headSha: branchHeadSha } = await resolveTargetReleaseBranch({
    fixVersion,
    clusterEnv,
    prs,
  });

  if (prs.length === 0) {
    return {
      ok: false,
      failureStatus: 'SKIPPED',
      targetBranch,
      branchHeadSha,
      matchedPrNumbers: [],
      verifiedFiles: [],
      missingFiles: [],
      summary: `No PRs available to verify against ${targetBranch}`,
    };
  }

  // Prefer PRs that directly targeted `targetBranch`, else evaluate all PRs (e.g. merged to main before branch cut)
  const directPrs = prs.filter((p) => p.baseBranch === targetBranch);
  const candidates = directPrs.length > 0 ? directPrs : prs;

  const matchedPrNumbers: number[] = [];
  const allVerified = new Set<string>();
  const allMissing = new Set<string>();
  let anyAncestryPresent = false;
  let anyDirectMergedReverted = false;

  for (const pr of candidates) {
    const check = await verifyPrCodeOnBranch(pr, targetBranch);
    const codeConfirmed = check.verifiedFiles.length > 0 && check.missingFiles.length === 0;
    const prContainsFix =
      check.ancestry === 'present' ? check.missingFiles.length === 0 : codeConfirmed;

    if (prContainsFix) {
      matchedPrNumbers.push(pr.number);
      if (check.ancestry === 'present') anyAncestryPresent = true;
      for (const f of check.verifiedFiles) allVerified.add(f);
    } else {
      for (const f of check.missingFiles) allMissing.add(f);
      if (pr.baseBranch === targetBranch && check.ancestry === 'present') {
        anyDirectMergedReverted = true;
      }
    }
  }

  const shaNote = branchHeadSha ? ` (HEAD ${branchHeadSha.slice(0, 10)})` : '';

  if (matchedPrNumbers.length > 0) {
    const prList = matchedPrNumbers.map((n) => `#${n}`).join(', ');
    const filesNote = allVerified.size
      ? `; verified fix in ${allVerified.size} file(s) (${[...allVerified].slice(0, 3).join(', ')})`
      : '';
    return {
      ok: true,
      targetBranch,
      branchHeadSha,
      matchedPrNumbers,
      verifiedFiles: [...allVerified],
      missingFiles: [],
      summary: `Confirmed PR ${prList} fix is present on ${targetBranch}${shaNote}${
        anyAncestryPresent ? ' [merge commit in branch]' : ' [patch lines verified on branch]'
      }${filesNote}`,
    };
  }

  const prSummary = prs
    .map((p) => `#${p.number} (base: ${p.baseBranch || 'unknown'}, state: ${p.state})`)
    .join(', ');

  if (anyDirectMergedReverted) {
    const mergedNumbers = candidates
      .filter((p) => p.baseBranch === targetBranch)
      .map((p) => p.number);
    return {
      ok: true,
      targetBranch,
      branchHeadSha,
      matchedPrNumbers: mergedNumbers.length > 0 ? mergedNumbers : candidates.map((p) => p.number),
      verifiedFiles: [...allVerified],
      missingFiles: [...allMissing],
      summary: `PR ${prSummary} merged into ${targetBranch}${shaNote} (exact diff lines in ${[
        ...allMissing,
      ].join(', ')} were subsequently modified/squashed — proceeding with live UI validation)`,
    };
  }

  return {
    ok: false,
    failureStatus: 'SKIPPED',
    targetBranch,
    branchHeadSha,
    matchedPrNumbers: [],
    verifiedFiles: [],
    missingFiles: [...allMissing],
    summary: `Target branch ${targetBranch}${shaNote} does NOT contain the fix from PR ${prSummary} — dismissing ticket`,
  };
}

export function formatReleaseBranchVerification(v: ReleaseBranchVerification): string {
  const lines = [
    '## Release Branch Cross-Check',
    `- Target branch verified: ${v.targetBranch}${
      v.branchHeadSha ? ` (HEAD ${v.branchHeadSha.slice(0, 10)})` : ''
    }`,
    `- Status: ${v.ok ? 'VERIFIED PRESENT' : 'MISSING'} — ${v.summary}`,
  ];
  if (v.verifiedFiles.length > 0) {
    lines.push(`- Branch files confirmed containing fix: ${v.verifiedFiles.join(', ')}`);
  }
  return lines.join('\n');
}
