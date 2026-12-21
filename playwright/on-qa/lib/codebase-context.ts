import { execFileSync } from 'node:child_process';

import type { ClusterEnv } from './cluster-version';
import { resolveUiNavMap } from './ui-nav-map';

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

function hasLocalReleaseRef(branch: string): boolean {
  for (const ref of [`origin/${branch}`, branch]) {
    try {
      execFileSync('git', ['rev-parse', '--verify', '--quiet', ref], {
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
      });
      return true;
    } catch {
      /* try next */
    }
  }
  return false;
}

/** Map OCP/CNV version strings like 4.23.3 / 5.0.z / OCP-5.1.0-rc.0 → release-X.Y when applicable */
export function releaseBranchFromVersionLabel(
  label: string | null | undefined,
  allowOcp5 = false,
): string | null {
  if (!label) return null;
  const named = parseReleaseBranch(label);
  if (named) return named;
  const m = label.match(/(?:^|[^\d])(\d+)\.(\d+)(?:\D|$)/);
  if (!m) return null;
  const major = parseInt(m[1], 10);
  const minor = parseInt(m[2], 10);
  const candidate = `release-${major}.${minor}`;
  if (major === 4) return candidate;
  if (major === 5 && (allowOcp5 || /\bocp\b/i.test(label) || hasLocalReleaseRef(candidate))) {
    return candidate;
  }
  return null;
}

function readGitHeadBranch(): string | null {
  try {
    const head = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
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
  verifiedTargetBranch?: string | null;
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
  if (options?.verifiedTargetBranch) {
    return {
      releaseBranch:
        parseReleaseBranch(options.verifiedTargetBranch) || options.verifiedTargetBranch,
      gitHead,
      source: `verified target branch ${options.verifiedTargetBranch}`,
    };
  }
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

  const fromOcp = releaseBranchFromVersionLabel(options?.clusterEnv?.ocpLabel, true);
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

/**
 * Virtualization template routes for this checkout (release-4.19 via ui-nav-map).
 */
export function resolveTemplateUiPaths(
  releaseBranch: string | null | undefined,
  namespace: string,
  templateName: string,
): {
  detailsSegment: 'templates';
  detailsPath: string;
  createWizardPath: string;
  /** True on this release-4 map — kept for call-site compat. */
  isRelease4: boolean;
  era: string;
} {
  const map = resolveUiNavMap(releaseBranch);
  return {
    detailsSegment: map.templateDetailsSegment,
    detailsPath: map.templateDetails(namespace, templateName),
    createWizardPath: map.createVmEntry(namespace),
    isRelease4: true,
    era: map.target,
  };
}

export function formatCodebaseContext(ctx: CodebaseContext): string {
  const branch = ctx.releaseBranch || 'release-4.19';
  const map = resolveUiNavMap(ctx.releaseBranch);
  return [
    `- Codebase under test: ${branch} (UI map: ${map.eraLabel})`,
    ctx.gitHead ? `- Local git HEAD: ${ctx.gitHead}` : null,
    `- Resolved via: ${ctx.source}`,
    `- Create VM entry: ${map.createVmEntry('pw-test-ns')} · Template details: /templates`,
    '- Drive the live release-4.19 console from the UI navigation map + snapshot. Do not invent /vm-wizard (main) or /vm-templates.',
    '- First UI action: goto the brief’s exact seeded/STR surface URL. Do not start on an unrelated all-namespaces list.',
  ]
    .filter(Boolean)
    .join('\n');
}
