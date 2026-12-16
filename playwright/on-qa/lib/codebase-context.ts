import { execSync } from 'node:child_process';

import type { ClusterEnv } from './cluster-version';

export type CodebaseContext = {
  /** Git branch the UI under test should match, e.g. release-4.20 */
  releaseBranch: string | null;
  /** Local HEAD branch when detectable */
  gitHead: string | null;
  /** Short note for logs / prompt (how we chose the branch) */
  source: string;
};

/** Extract `release-X.Y` from branch names, PR bases, or free text. */
export function parseReleaseBranch(text: string | null | undefined): string | null {
  if (!text) return null;
  const named = text.match(/\brelease-(\d+)\.(\d+)\b/i);
  if (named) return `release-${named[1]}.${named[2]}`;
  return null;
}

/** Map OCP/CNV version strings like 4.20.3 / OCP-4.20 / v4.20.z → release-4.20 */
export function releaseBranchFromVersionLabel(label: string | null | undefined): string | null {
  if (!label) return null;
  const named = parseReleaseBranch(label);
  if (named) return named;
  const m = label.match(/(?:^|[^\d])(\d+)\.(\d+)(?:\D|$)/);
  if (!m) return null;
  const major = parseInt(m[1], 10);
  const minor = parseInt(m[2], 10);
  // Plugin release branches follow OpenShift majors (4.x). Ignore CNV 5.x labels here.
  if (major !== 4) return null;
  return `release-${major}.${minor}`;
}

function readGitHeadBranch(): string | null {
  try {
    const head = execSync('git rev-parse --abbrev-ref HEAD', {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim();
    if (!head || head === 'HEAD') return null;
    return head;
  } catch {
    return null;
  }
}

/**
 * Resolve which kubevirt-plugin release tree the agent must assume.
 * Prefer explicit env, then local git, then PR base refs, then cluster OCP.
 */
export function resolveCodebaseContext(options?: {
  clusterEnv?: ClusterEnv;
  prBaseBranches?: string[];
  fixVersion?: string;
}): CodebaseContext {
  const envRef =
    process.env.ON_QA_CODE_REF?.trim() || process.env.ON_QA_RELEASE_BRANCH?.trim() || '';
  if (envRef) {
    const branch = parseReleaseBranch(envRef) || envRef;
    return {
      releaseBranch: branch.startsWith('release-') ? branch : parseReleaseBranch(branch),
      gitHead: readGitHeadBranch(),
      source: `env ON_QA_CODE_REF/ON_QA_RELEASE_BRANCH=${envRef}`,
    };
  }

  const gitHead = readGitHeadBranch();
  const fromGit = parseReleaseBranch(gitHead || '');
  if (fromGit) {
    return { releaseBranch: fromGit, gitHead, source: `git HEAD ${gitHead}` };
  }

  for (const base of options?.prBaseBranches || []) {
    const fromPr = parseReleaseBranch(base);
    if (fromPr) {
      return {
        releaseBranch: fromPr,
        gitHead,
        source: `PR base ${base}`,
      };
    }
  }

  const fromOcp = releaseBranchFromVersionLabel(options?.clusterEnv?.ocpLabel);
  if (fromOcp) {
    return {
      releaseBranch: fromOcp,
      gitHead,
      source: `cluster OCP ${options?.clusterEnv?.ocpLabel}`,
    };
  }

  const fromFix = releaseBranchFromVersionLabel(options?.fixVersion);
  if (fromFix) {
    return {
      releaseBranch: fromFix,
      gitHead,
      source: `fixVersion ${options?.fixVersion}`,
    };
  }

  // This checkout targets release-4.19; use it when env/git/PR/cluster did not resolve a branch.
  return {
    releaseBranch: 'release-4.19',
    gitHead,
    source: gitHead
      ? `checkout default release-4.19 (git HEAD ${gitHead} had no release-*)`
      : `checkout default release-4.19`,
  };
}

export function formatCodebaseContext(ctx: CodebaseContext): string {
  const branch = ctx.releaseBranch || '(unresolved — prefer cluster OCP → release-X.Y)';
  return [
    `- Release codebase: ${branch}`,
    ctx.gitHead ? `- Local git HEAD: ${ctx.gitHead}` : null,
    `- Resolved via: ${ctx.source}`,
    '- UI routes, labels, selectors, and flows MUST match this release tree — do not assume main/master or a newer release’s UX.',
  ]
    .filter(Boolean)
    .join('\n');
}
