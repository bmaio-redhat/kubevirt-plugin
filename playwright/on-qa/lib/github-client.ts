const GITHUB_API = 'https://api.github.com';

const GH_RETRY_ATTEMPTS = Math.max(
  1,
  Number.parseInt(process.env.GITHUB_RETRY_ATTEMPTS || '5', 10) || 5,
);
const GH_RETRY_BASE_MS = Math.max(
  100,
  Number.parseInt(process.env.GITHUB_RETRY_BASE_MS || '800', 10) || 800,
);
const GH_FETCH_TIMEOUT_MS = Math.max(
  5_000,
  Number.parseInt(process.env.GITHUB_FETCH_TIMEOUT_MS || '20000', 10) || 20_000,
);

function getHeaders(): HeadersInit {
  const headers: HeadersInit = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

function getRepo(): string {
  return process.env.GITHUB_REPO || 'kubevirt-ui/kubevirt-plugin';
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorChainText(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 5 && cur; i++) {
    if (cur instanceof Error) {
      parts.push(cur.message || cur.name);
      cur = (cur as Error & { cause?: unknown }).cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return parts.filter(Boolean).join(' | ');
}

function isRetryableGithubFailure(err: unknown, status?: number): boolean {
  if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network|UND_ERR|timed?\s*out|AbortError|aborted/i.test(
    errorChainText(err),
  );
}

async function withGithubRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= GH_RETRY_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const statusMatch = /\((\d{3})\)/.exec(errorChainText(err));
      const status = statusMatch ? Number.parseInt(statusMatch[1], 10) : undefined;
      if (!isRetryableGithubFailure(err, status) || attempt >= GH_RETRY_ATTEMPTS) {
        throw err;
      }
      const delay = GH_RETRY_BASE_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 300);
      const brief = errorChainText(err).replace(/\s+/g, ' ').slice(0, 180);
      console.warn(
        `[on-qa] GitHub ${label} attempt ${attempt}/${GH_RETRY_ATTEMPTS} failed — retry in ${delay}ms: ${brief}`,
      );
      await sleepMs(delay);
    }
  }
  throw lastErr;
}

async function githubFetch(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      headers: { ...getHeaders(), ...init.headers },
      signal: init.signal || AbortSignal.timeout(GH_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`GitHub fetch failed (${url}): ${errorChainText(err)}`, { cause: err });
  }
}

export interface GithubPrSummary {
  number: number;
  title: string;
  state: string;
  author: string;
  mergedAt: string | null;
  url: string;
}

export async function searchModulePRs(keywords: string[]): Promise<GithubPrSummary[]> {
  const repo = getRepo();
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const queryParts = keywords.map((k) => `"${k}"`).join(' OR ');
  const q = `repo:${repo} is:pr (${queryParts}) (is:open OR merged:>=${thirtyDaysAgo})`;
  const url = `${GITHUB_API}/search/issues?q=${encodeURIComponent(
    q,
  )}&sort=updated&order=desc&per_page=10`;

  try {
    const res = await fetch(url, { headers: getHeaders() });
    if (!res.ok) return [];

    const data = await res.json();
    return (data.items || []).map((item: Record<string, unknown>) => ({
      number: item.number as number,
      title: item.title as string,
      state: (item.pull_request as Record<string, unknown>)?.merged_at
        ? 'merged'
        : (item.state as string),
      author: (item.user as { login: string })?.login || '',
      mergedAt: ((item.pull_request as Record<string, unknown>)?.merged_at as string) || null,
      url: item.html_url as string,
    }));
  } catch {
    return [];
  }
}

export async function findMergedPrForTicket(ticketKey: string): Promise<GithubPrSummary[]> {
  const repo = getRepo();
  const q = `repo:${repo} is:pr is:merged ${ticketKey}`;
  const url = `${GITHUB_API}/search/issues?q=${encodeURIComponent(
    q,
  )}&sort=updated&order=desc&per_page=10`;

  return withGithubRetry(`search ${ticketKey}`, async () => {
    const res = await githubFetch(url);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`GitHub search failed (${res.status}): ${text}`);
    }

    const data = await res.json();
    return (data.items || []).map((item: Record<string, unknown>) => ({
      number: item.number as number,
      title: item.title as string,
      state: 'merged',
      author: (item.user as { login: string })?.login || '',
      mergedAt: ((item.pull_request as Record<string, unknown>)?.merged_at as string) || null,
      url: item.html_url as string,
    }));
  });
}

export interface GithubPrFileChange {
  filename: string;
  status?: string;
  additions?: number;
  deletions?: number;
  patch?: string;
}

export type GithubPrDetails = GithubPrSummary & {
  body: string;
  files: string[];
  fileChanges?: GithubPrFileChange[];
  /** Branch the PR merged into (e.g. release-4.22, release-5.0, main). */
  baseBranch: string | null;
  /** Merge / squash commit SHA on the base branch when merged. */
  mergeCommitSha?: string | null;
};

/**
 * True when a path is plugin UI/functionality-relevant: repo-root `src/…`
 * (not `playwright/src/`) or root `package.json` (deps / plugin wiring).
 */
export function touchesPluginSrc(file: string): boolean {
  const path = String(file || '')
    .replace(/^\.\//, '')
    .trim();
  return path === 'src' || path.startsWith('src/') || path === 'package.json';
}

const DEP_MANIFEST_RE = /^(package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/;

/** True when linked PR file lists are only dependency manifests (package.json ± lockfile). */
export function isDependencyManifestPr(prs: Array<{ files?: string[] }>): boolean {
  const files = [
    ...new Set(
      prs
        .flatMap((p) => p.files || [])
        .map((f) =>
          String(f || '')
            .replace(/^\.\//, '')
            .trim(),
        )
        .filter(Boolean),
    ),
  ];
  if (files.length === 0) return false;
  return files.every((f) => DEP_MANIFEST_RE.test(f)) && files.includes('package.json');
}

export function formatDependencyBumpGuide(): string {
  return [
    '## Dependency / package.json bump — UI stability smoke',
    'This linked PR only changes package manifests (e.g. SDK bump). Validation is a smoke of the surfaces the ticket/fix names — typically Fleet Virtualization VM list + details on the hub when the fix is cluster-proxy / multicluster.',
    'PASS when those pages load without the bug (no persistent cluster-proxy / blank / error blocking) and a basic Actions path still works if STR mentions it.',
    'Do NOT submit Unable-to-test only because a “large ACM / many clusters” load cannot be fully reproduced — hub Fleet smoke proving stability is enough; mark "Adjusted for cluster: dep-bump UI smoke".',
    'Do not invent Delete owned-resources or unrelated STR families unless Jira STR explicitly requires them.',
  ].join('\n');
}

/**
 * Skip ON_QA only when every linked PR with a file list avoids plugin `src/` and
 * root `package.json`. Multi-PR tickets: pass if **at least one** PR touches either.
 * Returns null when file lists are unavailable (fail-open).
 */
export function skipReasonIfNoPluginSrcChanges(
  prs: Array<{ number: number; files: string[] }>,
): string | null {
  const withFiles = prs.filter((p) => (p.files || []).length > 0);
  if (withFiles.length === 0) return null;
  if (withFiles.some((p) => (p.files || []).some(touchesPluginSrc))) return null;
  const listed = withFiles.map((p) => `#${p.number}`).join(', ');
  return (
    `None of linked PR(s) ${listed} modify src/ or package.json (no UI/functionality changes) — ` +
    'skipping ON_QA validation'
  );
}

/** Full PR body + changed paths + patches for functionality-driven validation. */
export async function getPrDetails(prNumber: number): Promise<GithubPrDetails> {
  const repo = getRepo();

  return withGithubRetry(`PR ${prNumber}`, async () => {
    const [prRes, filesRes] = await Promise.all([
      githubFetch(`${GITHUB_API}/repos/${repo}/pulls/${prNumber}`),
      githubFetch(`${GITHUB_API}/repos/${repo}/pulls/${prNumber}/files?per_page=100`),
    ]);

    if (!prRes.ok) {
      const text = await prRes.text().catch(() => '');
      throw new Error(`GitHub PR ${prNumber} failed (${prRes.status}): ${text}`);
    }

    const pr = await prRes.json();
    const rawFiles = filesRes.ok
      ? ((await filesRes.json()) as Array<{
          filename: string;
          status?: string;
          additions?: number;
          deletions?: number;
          patch?: string;
        }>)
      : [];
    const fileChanges: GithubPrFileChange[] = rawFiles.map((f) => ({
      filename: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      patch: f.patch,
    }));
    const files = fileChanges.map((f) => f.filename);

    return {
      number: pr.number as number,
      title: (pr.title as string) || '',
      state: pr.merged_at ? 'merged' : (pr.state as string),
      author: (pr.user as { login: string })?.login || '',
      mergedAt: (pr.merged_at as string) || null,
      url: pr.html_url as string,
      body: ((pr.body as string) || '').trim(),
      files,
      fileChanges,
      baseBranch: (pr.base as { ref?: string } | undefined)?.ref || null,
      mergeCommitSha: (pr.merge_commit_sha as string | undefined) || null,
    };
  });
}

/** Return the current HEAD commit SHA of `branch` on GitHub, or null if the branch does not exist (404). */
export async function getBranchHeadSha(
  branch: string,
): Promise<{ exists: boolean; sha: string | null; apiReachable: boolean }> {
  const repo = getRepo();
  try {
    const res = await fetch(`${GITHUB_API}/repos/${repo}/branches/${encodeURIComponent(branch)}`, {
      headers: getHeaders(),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) {
      return { exists: false, sha: null, apiReachable: true };
    }
    if (!res.ok) {
      return { exists: false, sha: null, apiReachable: false };
    }
    const data = (await res.json()) as { commit?: { sha?: string } };
    return {
      exists: true,
      sha: data.commit?.sha || null,
      apiReachable: true,
    };
  } catch {
    return { exists: false, sha: null, apiReachable: false };
  }
}

/**
 * Check via GitHub Compare API whether `commitSha` is contained in `branch` history.
 * Compare `{branch}...{commitSha}` returns status `identical` or `behind` when `branch` contains `commitSha`.
 */
export async function isCommitInGithubBranch(
  branch: string,
  commitSha: string,
): Promise<'present' | 'missing' | 'unknown'> {
  const repo = getRepo();
  try {
    const res = await fetch(
      `${GITHUB_API}/repos/${repo}/compare/${encodeURIComponent(branch)}...${encodeURIComponent(
        commitSha,
      )}`,
      { headers: getHeaders(), signal: AbortSignal.timeout(10_000) },
    );
    if (res.status === 404) return 'missing';
    if (!res.ok) return 'unknown';
    const data = (await res.json()) as { status?: string };
    if (data.status === 'identical' || data.status === 'behind') {
      return 'present';
    }
    if (data.status === 'ahead' || data.status === 'diverged') {
      return 'missing';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Read UTF-8 file contents at a specific branch/ref on GitHub (null if missing or unreachable). */
export async function getGithubFileAtRef(
  filePath: string,
  ref: string,
): Promise<
  { status: 'ok'; content: string } | { status: 'not_found' } | { status: 'unavailable' }
> {
  const repo = getRepo();
  const encodedPath = filePath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  try {
    const res = await fetch(
      `${GITHUB_API}/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
      { headers: getHeaders(), signal: AbortSignal.timeout(10_000) },
    );
    if (res.status === 404) return { status: 'not_found' };
    if (!res.ok) return { status: 'unavailable' };
    const data = (await res.json()) as { content?: string; encoding?: string };
    if (data.encoding === 'base64' && typeof data.content === 'string') {
      return {
        status: 'ok',
        content: Buffer.from(data.content.replace(/\s+/g, ''), 'base64').toString('utf-8'),
      };
    }
    return { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  }
}
