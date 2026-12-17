/**
 * Gate tickets against CNV Version Explorer: skip when a PR's first containing
 * bundle is above the CNV under test, or when the PR only appears on v4.99.*.
 *
 * API: GET {base}/GetFirstBuildByPullRequest?pull_request=<github PR URL>
 * https://cnv-version-explorer.apps.cnv2.engineering.redhat.com/swagger/?format=openapi
 */

import * as https from 'node:https';
import { URL } from 'node:url';

import type { ClusterEnv } from './cluster-version';
import type { GithubPrDetails } from './github-client';

const DEFAULT_EXPLORER_BASE = 'https://cnv-version-explorer.apps.cnv2.engineering.redhat.com';

/** Parsed brew-style CNV build: v5.1.0.rhel9-68 → maj/min/patch/build. */
export type CnvBundleId = {
  raw: string;
  major: number;
  minor: number;
  patch: number;
  build: number;
  /** True for the v4.99 / CNV 4.99 dev-preview stream. */
  is499: boolean;
};

export type CnvBundleCheckResult = {
  ok: boolean;
  /** PRs that are present in under-test (or earlier non-4.99) bundle. */
  matchedPrNumbers: number[];
  summary: string;
};

function explorerBase(): string {
  return (
    process.env.ON_QA_CNV_VERSION_EXPLORER_URL?.trim().replace(/\/$/, '') || DEFAULT_EXPLORER_BASE
  );
}

/** Parse `v5.1.0.rhel9-68`, `CNV-v5.1.0.rhel9-68`, `5.1.0-68`, etc. */
export function parseCnvBundleId(raw: string): CnvBundleId | null {
  const s = String(raw || '')
    .trim()
    .replace(/^CNV-/i, '')
    .replace(/^v/i, '');
  if (!s) return null;

  // v4.99.0.rhel9-2997 or 4.99.0.rhel9-2997
  const full = s.match(/^(\d+)\.(\d+)\.(\d+)(?:\.rhel\d+)?-(\d+)\b/i);
  if (full) {
    const major = parseInt(full[1], 10);
    const minor = parseInt(full[2], 10);
    return {
      raw: s.startsWith('v') ? s : `v${s}`,
      major,
      minor,
      patch: parseInt(full[3], 10),
      build: parseInt(full[4], 10),
      is499: major === 4 && minor === 99,
    };
  }

  // Fallback: X.Y only (no build num) — treat build as 0
  const short = s.match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!short) return null;
  const major = parseInt(short[1], 10);
  const minor = parseInt(short[2], 10);
  return {
    raw: s.startsWith('v') ? s : `v${s}`,
    major,
    minor,
    patch: short[3] ? parseInt(short[3], 10) : 0,
    build: 0,
    is499: major === 4 && minor === 99,
  };
}

/** Lexicographic compare on (major, minor, patch, build). */
export function compareCnvBundleIds(a: CnvBundleId, b: CnvBundleId): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || a.build - b.build;
}

export function resolveUnderTestBundleId(options: {
  cnvVersion?: string;
  clusterEnv?: ClusterEnv;
}): CnvBundleId | null {
  const explicit = (options.cnvVersion || process.env.ON_QA_CNV_VERSION || '').trim();
  if (explicit) return parseCnvBundleId(explicit);
  if (options.clusterEnv?.cnvLabel) return parseCnvBundleId(options.clusterEnv.cnvLabel);
  return null;
}

type FirstBuildResponse = { builds?: string[]; error?: string };

/**
 * GET JSON from Version Explorer.
 * shortcut: rejectUnauthorized=false for RH internal CA on cnv2.engineering; replace when a corporate CA bundle is wired in.
 */
function httpsGetJson(
  urlStr: string,
  timeoutMs = 15_000,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const req = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end();
  });
}

export async function fetchFirstBuildsForPullRequest(
  prUrl: string,
): Promise<{ builds: CnvBundleId[]; error?: string }> {
  const url = `${explorerBase()}/GetFirstBuildByPullRequest?pull_request=${encodeURIComponent(
    prUrl,
  )}`;
  try {
    const res = await httpsGetJson(url);
    let body: FirstBuildResponse = {};
    try {
      body = JSON.parse(res.body) as FirstBuildResponse;
    } catch {
      return { builds: [], error: `non-JSON (${res.status}): ${res.body.slice(0, 120)}` };
    }
    if (body.error) return { builds: [], error: body.error };
    const builds = (body.builds || [])
      .map((b) => parseCnvBundleId(b))
      .filter((b): b is CnvBundleId => Boolean(b));
    return { builds };
  } catch (err) {
    return { builds: [], error: (err as Error).message };
  }
}

/**
 * Decide whether a PR's first-builds mean it is already in `underTest` (or earlier).
 * Skip: 4.99 stream (unless allow499), or same/higher stream first-build strictly above underTest.
 */
export function evaluatePrAgainstUnderTest(
  builds: CnvBundleId[],
  underTest: CnvBundleId,
  options: { allow499?: boolean } = {},
): { inBundle: boolean; reason: string } {
  if (builds.length === 0) {
    return {
      inBundle: false,
      reason: 'no explorer builds — not proven ≤ under-test',
    };
  }

  const only499 = builds.length > 0 && builds.every((b) => b.is499);
  const has499 = builds.some((b) => b.is499);
  if (has499) {
    if (
      options.allow499 &&
      (only499 || builds.every((b) => b.is499 || compareCnvBundleIds(b, underTest) <= 0))
    ) {
      return {
        inBundle: true,
        reason: `on v4.99 (${builds
          .filter((b) => b.is499)
          .map((b) => b.raw)
          .join(', ')}) — allowed via --allow-4.99`,
      };
    }
    if (!options.allow499) {
      return {
        inBundle: false,
        reason: `on v4.99 bundle (${builds
          .filter((b) => b.is499)
          .map((b) => b.raw)
          .join(', ')}) — pass --allow-4.99 to test anyway`,
      };
    }
    // allow499 but also has non-499 builds above under-test — fall through to normal compare
  }

  const sameMinor = builds.filter(
    (b) => b.major === underTest.major && b.minor === underTest.minor,
  );
  if (sameMinor.length > 0) {
    const first = sameMinor.reduce((a, b) => (compareCnvBundleIds(a, b) <= 0 ? a : b));
    if (compareCnvBundleIds(first, underTest) > 0) {
      return {
        inBundle: false,
        reason: `first in ${underTest.major}.${underTest.minor} is ${first.raw} (> under-test ${underTest.raw})`,
      };
    }
    return {
      inBundle: true,
      reason: `in ${underTest.major}.${underTest.minor} since ${first.raw} (≤ ${underTest.raw})`,
    };
  }

  // No same Y-stream entry: any strictly higher minor/major → above under-test.
  const above = builds.filter((b) => compareCnvBundleIds(b, underTest) > 0);
  const belowOrEqual = builds.filter((b) => compareCnvBundleIds(b, underTest) <= 0);
  if (belowOrEqual.length > 0) {
    const best = belowOrEqual.reduce((a, b) => (compareCnvBundleIds(a, b) <= 0 ? a : b));
    return {
      inBundle: true,
      reason: `landed earlier stream ${best.raw} (≤ under-test ${underTest.raw})`,
    };
  }
  if (above.length > 0) {
    return {
      inBundle: false,
      reason: `only in newer bundle(s) ${above.map((b) => b.raw).join(', ')} (> ${underTest.raw})`,
    };
  }
  return { inBundle: true, reason: 'no comparable builds' };
}

/**
 * Skip unless at least one linked PR is proven in the CNV under test (or an earlier
 * non-4.99 bundle). Explorer "No bundles containing…" / empty / transport errors → SKIP
 * (not fail-open). Soft-pass only when under-test CNV cannot be resolved.
 */
export function isAllow499Enabled(flag?: boolean): boolean {
  if (flag) return true;
  const raw = process.env.ON_QA_ALLOW_499 || process.env.ON_QA_ALLOW_4_99 || '';
  return raw === '1' || raw.toLowerCase() === 'true';
}

/** Bypass Version Explorer brew membership; release-branch merge check still required upstream. */
export function isSkipBundleEnabled(flag?: boolean): boolean {
  if (flag) return true;
  const raw = process.env.ON_QA_SKIP_BUNDLE || '';
  return raw === '1' || raw.toLowerCase() === 'true';
}

export async function verifyPrsInCnvBundle(options: {
  prs: GithubPrDetails[];
  cnvVersion?: string;
  clusterEnv?: ClusterEnv;
  /** Keep testing when PR is only on v4.99 (not yet on a release brew build). */
  allow499?: boolean;
  /** Skip brew/explorer membership; caller must still verify PR code is on the target branch. */
  skipBundle?: boolean;
  onEvent?: (msg: string) => void;
}): Promise<CnvBundleCheckResult> {
  const allow499 = isAllow499Enabled(options.allow499);
  if (isSkipBundleEnabled(options.skipBundle)) {
    const matchedPrNumbers = options.prs.map((p) => p.number);
    return {
      ok: true,
      matchedPrNumbers,
      summary:
        'CNV bundle check skipped (--skip-bundle / ON_QA_SKIP_BUNDLE) — still requires PR merged on target release branch',
    };
  }
  const underTest = resolveUnderTestBundleId(options);
  if (!underTest) {
    return {
      ok: true,
      matchedPrNumbers: options.prs.map((p) => p.number),
      summary: 'CNV bundle check skipped — no under-test CNV version (--cnv-version / cluster)',
    };
  }
  if (underTest.is499 && !allow499) {
    return {
      ok: false,
      matchedPrNumbers: [],
      summary: `Under-test CNV is v4.99 (${underTest.raw}) — pass --allow-4.99 to test against it`,
    };
  }

  if (options.prs.length === 0) {
    return {
      ok: true,
      matchedPrNumbers: [],
      summary: `CNV bundle check: no PRs to compare against ${underTest.raw}`,
    };
  }

  const matched: number[] = [];
  const skipNotes: string[] = [];
  const okNotes: string[] = [];

  for (const pr of options.prs) {
    const prUrl = pr.url || `https://github.com/kubevirt-ui/kubevirt-plugin/pull/${pr.number}`;
    options.onEvent?.(`CNV explorer: GetFirstBuildByPullRequest ${prUrl}`);
    const { builds, error } = await fetchFirstBuildsForPullRequest(prUrl);
    if (builds.length === 0) {
      const detail = (error || 'no builds returned').replace(/\s+/g, ' ').slice(0, 120);
      options.onEvent?.(`CNV explorer: PR #${pr.number} → miss: ${detail}`);
      skipNotes.push(`#${pr.number}: not in any indexed bundle ≤ ${underTest.raw} (${detail})`);
      continue;
    }
    const verdict = evaluatePrAgainstUnderTest(builds, underTest, { allow499 });
    options.onEvent?.(
      `CNV explorer: PR #${pr.number} builds=[${builds.map((b) => b.raw).join(', ')}] → ${
        verdict.reason
      }`,
    );
    if (verdict.inBundle) {
      matched.push(pr.number);
      okNotes.push(`#${pr.number}: ${verdict.reason}`);
    } else {
      skipNotes.push(`#${pr.number}: ${verdict.reason}`);
    }
  }

  if (matched.length > 0) {
    return {
      ok: true,
      matchedPrNumbers: matched,
      summary: `CNV bundle OK for ${underTest.raw}: ${okNotes.join('; ')}`,
    };
  }

  return {
    ok: false,
    matchedPrNumbers: [],
    summary: `CNV bundle skip vs ${underTest.raw}: ${skipNotes.join('; ')}`,
  };
}
