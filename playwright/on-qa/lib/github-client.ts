const GITHUB_API = 'https://api.github.com';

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

  const res = await fetch(url, { headers: getHeaders() });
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
}

export type GithubPrDetails = GithubPrSummary & {
  body: string;
  files: string[];
  /** Branch the PR merged into (e.g. release-4.20, main). */
  baseBranch: string | null;
};

/** Full PR body + changed paths for agent validation planning. */
export async function getPrDetails(prNumber: number): Promise<GithubPrDetails> {
  const repo = getRepo();
  const headers = getHeaders();

  const [prRes, filesRes] = await Promise.all([
    fetch(`${GITHUB_API}/repos/${repo}/pulls/${prNumber}`, { headers }),
    fetch(`${GITHUB_API}/repos/${repo}/pulls/${prNumber}/files?per_page=100`, { headers }),
  ]);

  if (!prRes.ok) {
    const text = await prRes.text().catch(() => '');
    throw new Error(`GitHub PR ${prNumber} failed (${prRes.status}): ${text}`);
  }

  const pr = await prRes.json();
  const files = filesRes.ok
    ? ((await filesRes.json()) as Array<{ filename: string }>).map((f) => f.filename)
    : [];

  return {
    number: pr.number as number,
    title: (pr.title as string) || '',
    state: pr.merged_at ? 'merged' : (pr.state as string),
    author: (pr.user as { login: string })?.login || '',
    mergedAt: (pr.merged_at as string) || null,
    url: pr.html_url as string,
    body: ((pr.body as string) || '').trim(),
    files,
    baseBranch: (pr.base as { ref?: string } | undefined)?.ref || null,
  };
}
