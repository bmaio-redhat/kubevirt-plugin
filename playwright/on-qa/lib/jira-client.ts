import { getJiraAuth } from './config';

export interface JiraBug {
  key: string;
  summary: string;
  status: string;
  priority: string;
  fixVersions: string[];
  description?: string;
}

type JiraFields = {
  summary?: string;
  status?: { name?: string };
  priority?: { name?: string };
  fixVersions?: Array<{ name?: string }>;
  description?: unknown;
};

function authHeaders(json = true): HeadersInit {
  const auth = getJiraAuth();
  if (!auth) throw new Error('JIRA_EMAIL and JIRA_API_TOKEN are required');
  const headers: HeadersInit = {
    Accept: 'application/json',
    Authorization: `Basic ${Buffer.from(`${auth.email}:${auth.token}`).toString('base64')}`,
  };
  if (json) headers['Content-Type'] = 'application/json';
  return headers;
}

function baseUrl(): string {
  const auth = getJiraAuth();
  if (!auth) throw new Error('JIRA_EMAIL and JIRA_API_TOKEN are required');
  return auth.baseUrl;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${baseUrl()}/rest/api/3${path}`, {
    ...init,
    headers: { ...authHeaders(!(init.body instanceof FormData)), ...init.headers },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Jira API ${init.method || 'GET'} ${path} failed (${res.status}): ${text}`);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

function mapIssue(issue: { key: string; fields?: JiraFields }): JiraBug {
  const f = issue.fields || {};
  return {
    key: issue.key,
    summary: f.summary || '',
    status: f.status?.name || '',
    priority: f.priority?.name || '',
    fixVersions: (f.fixVersions || []).map((v) => v.name || '').filter(Boolean),
    description: extractDescriptionText(f.description),
  };
}

/**
 * ADF → plain text with paragraph/list breaks preserved so Steps to Reproduce
 * stay readable instead of one run-on line.
 */
export function extractDescriptionText(description: unknown): string {
  if (!description) return '';
  if (typeof description === 'string') return description;

  const walk = (node: unknown): string => {
    if (!node || typeof node !== 'object') return '';
    const n = node as {
      type?: string;
      text?: string;
      content?: unknown[];
      attrs?: { order?: number };
    };

    if (n.type === 'hardBreak') return '\n';
    if (n.type === 'text') return n.text || '';

    const kids = (n.content || []).map(walk).join('');

    switch (n.type) {
      case 'paragraph':
      case 'heading':
        return `${kids}\n\n`;
      case 'listItem':
        return `- ${kids.replace(/\n+$/, '')}\n`;
      case 'bulletList':
      case 'orderedList':
        return `${kids}\n`;
      case 'blockquote':
      case 'codeBlock':
        return `${kids}\n\n`;
      default:
        return kids;
    }
  };

  return walk(description)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Pull numbered / bulleted Steps to Reproduce into an explicit checklist for the agent. */
export function extractStepsToReproduce(description: string): string[] {
  if (!description) return [];
  const lower = description.toLowerCase();
  const start = lower.search(/steps?\s+to\s+reproduce|how\s+to\s+reproduce|\bstr\b\s*:/i);
  if (start < 0) return [];

  let section = description.slice(start);
  const end = section.search(
    /\n\s*(actual\s+results?|expected\s+results?|additional\s+info|workaround)\s*:/i,
  );
  if (end > 0) section = section.slice(0, end);

  const lines = section
    .split(/\n+/)
    .map((l) =>
      l
        .replace(/^[-*•]\s+/, '')
        .replace(/^\d+[.)]\s+/, '')
        .trim(),
    )
    .filter(Boolean)
    // drop the header line itself
    .filter((l) => !/^steps?\s+to\s+reproduce/i.test(l) && !/^how\s+to\s+reproduce/i.test(l));

  if (lines.length >= 1) return lines;

  // Fallback: single-paragraph STR after the header — split on sentence boundaries
  const afterHeader = section.replace(/^[^:]*:\s*/i, '').trim();
  if (!afterHeader) return [];
  return (afterHeader.match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g) || [afterHeader])
    .map((s) => s.trim())
    .filter((s) => s.length > 8);
}

/** Normalize fix version input: "5.1.0" → "CNV v5.1.0", leave "CNV v5.1.0" as-is. */
export function normalizeFixVersionName(version: string): string {
  const trimmed = version.trim();
  if (/^CNV\s/i.test(trimmed)) return trimmed;
  return `CNV v${trimmed.replace(/^v/i, '')}`;
}

export async function searchOnQaBugs(fixVersion: string, limit = 50): Promise<JiraBug[]> {
  const fv = normalizeFixVersionName(fixVersion);
  const jql =
    [
      'project = CNV',
      'component = "CNV User Interface"',
      'type = Bug',
      'status = "ON_QA"',
      `fixVersion = "${fv}"`,
    ].join(' AND ') + ' ORDER BY key ASC';

  const fields = 'key,summary,status,priority,fixVersions,description';
  const data = await request<{ issues?: Array<{ key: string; fields?: JiraFields }> }>(
    `/search/jql?jql=${encodeURIComponent(jql)}&fields=${fields}&maxResults=${limit}`,
  );
  return (data.issues || []).map(mapIssue);
}

export async function getIssue(key: string): Promise<JiraBug> {
  const issue = await request<{ key: string; fields?: JiraFields }>(
    `/issue/${encodeURIComponent(key)}?fields=key,summary,status,priority,fixVersions,description`,
  );
  return mapIssue(issue);
}

/** Keyword search used by module explorations (authenticated when creds exist). */
export async function searchModuleBugs(keywords: string[]): Promise<JiraBug[]> {
  if (!getJiraAuth()) return [];
  const textClause = keywords.map((k) => `text ~ "${k}"`).join(' OR ');
  const jql = [
    'project = CNV',
    'component = "CNV User Interface"',
    'type = Bug',
    'status NOT IN (Closed)',
    `(${textClause})`,
    'ORDER BY updated DESC',
  ].join(' AND ');

  try {
    const fields = 'key,summary,status,priority,fixVersions';
    const data = await request<{ issues?: Array<{ key: string; fields?: JiraFields }> }>(
      `/search/jql?jql=${encodeURIComponent(jql)}&fields=${fields}&maxResults=10`,
    );
    return (data.issues || []).map(mapIssue);
  } catch {
    return [];
  }
}

/**
 * Turn walls of prose into paragraph-sized chunks for Jira ADF.
 * Honors real newlines; also splits on literal `\n` and long sentence runs.
 */
export function normalizeCommentParagraphs(bodyText: string): string[] {
  const withNewlines = String(bodyText || '')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n');

  const lines = withNewlines
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

  const blocks: string[] = [];
  for (const line of lines) {
    const sentenceHits = line.match(/[.!?]\s+[A-Z0-9]/g);
    // Already one step, or only a single sentence — keep as-is
    if (!sentenceHits || sentenceHits.length < 1 || line.length < 80) {
      blocks.push(line);
      continue;
    }
    const sentences = line.match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g) || [line];
    for (const raw of sentences) {
      const sentence = raw.trim();
      if (sentence) blocks.push(sentence);
    }
  }
  return blocks;
}

/** One ADF paragraph per block (no blank spacer paragraphs). */
export function buildCommentAdf(bodyText: string): {
  type: 'doc';
  version: 1;
  content: Array<{ type: 'paragraph'; content: Array<{ type: 'text'; text: string }> }>;
} {
  const blocks = normalizeCommentParagraphs(bodyText);

  if (blocks.length === 0) {
    return {
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '' }] }],
    };
  }

  return {
    type: 'doc',
    version: 1,
    content: blocks.map((text) => ({
      type: 'paragraph' as const,
      content: [{ type: 'text' as const, text }],
    })),
  };
}

export async function addComment(issueKey: string, bodyText: string): Promise<void> {
  await request(`/issue/${encodeURIComponent(issueKey)}/comment`, {
    method: 'POST',
    body: JSON.stringify({ body: buildCommentAdf(bodyText) }),
  });
}

/** Red Hat Jira "QA Contact" user-picker field. */
export const QA_CONTACT_FIELD = 'customfield_10470';

async function resolveAccountIdByEmail(email: string): Promise<string | null> {
  const data = await request<Array<{ accountId?: string; emailAddress?: string }>>(
    `/user/search?query=${encodeURIComponent(email)}&maxResults=10`,
  );
  const exact = data.find((u) => u.emailAddress?.toLowerCase() === email.toLowerCase());
  return exact?.accountId || data[0]?.accountId || null;
}

/** Set QA Contact to JIRA_EMAIL when the field is empty. No-op if already set. */
export async function ensureQaContact(issueKey: string): Promise<boolean> {
  const auth = getJiraAuth();
  if (!auth?.email) return false;

  const issue = await request<{
    fields?: Record<string, { accountId?: string; emailAddress?: string } | null>;
  }>(`/issue/${encodeURIComponent(issueKey)}?fields=${QA_CONTACT_FIELD}`);

  const current = issue.fields?.[QA_CONTACT_FIELD];
  if (current?.accountId) return false;

  const accountId = await resolveAccountIdByEmail(auth.email);
  if (!accountId) {
    throw new Error(`Could not resolve Jira accountId for ${auth.email}`);
  }

  await request(`/issue/${encodeURIComponent(issueKey)}`, {
    method: 'PUT',
    body: JSON.stringify({ fields: { [QA_CONTACT_FIELD]: { accountId } } }),
  });
  return true;
}

export async function addAttachment(issueKey: string, filePath: string): Promise<void> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const auth = getJiraAuth();
  if (!auth) throw new Error('JIRA_EMAIL and JIRA_API_TOKEN are required');

  const form = new FormData();
  const bytes = fs.readFileSync(filePath);
  form.append('file', new Blob([new Uint8Array(bytes)]), path.basename(filePath));

  const res = await fetch(
    `${auth.baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}/attachments`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Basic ${Buffer.from(`${auth.email}:${auth.token}`).toString('base64')}`,
        'X-Atlassian-Token': 'no-check',
      },
      body: form,
    },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Jira attachment upload failed (${res.status}): ${text}`);
  }
}

export function pickVerifiedTransitionId(
  transitions: Array<{ id: string; name: string }>,
): string | null {
  const match = transitions.find((t) => /^verified$/i.test(t.name.trim()));
  return match?.id ?? null;
}

export async function transitionToVerified(issueKey: string): Promise<void> {
  const data = await request<{ transitions?: Array<{ id: string; name: string }> }>(
    `/issue/${encodeURIComponent(issueKey)}/transitions`,
  );
  const id = pickVerifiedTransitionId(data.transitions || []);
  if (!id) {
    throw new Error(`No "Verified" transition available for ${issueKey}`);
  }
  await request(`/issue/${encodeURIComponent(issueKey)}/transitions`, {
    method: 'POST',
    body: JSON.stringify({ transition: { id } }),
  });
}

export const AI_VERIFIED_LABEL = 'ai-verified';

/** Add a label if missing (idempotent). */
export async function addIssueLabel(issueKey: string, label: string): Promise<boolean> {
  const issue = await request<{ fields?: { labels?: string[] } }>(
    `/issue/${encodeURIComponent(issueKey)}?fields=labels`,
  );
  const labels = issue.fields?.labels || [];
  if (labels.includes(label)) return false;

  await request(`/issue/${encodeURIComponent(issueKey)}`, {
    method: 'PUT',
    body: JSON.stringify({ update: { labels: [{ add: label }] } }),
  });
  return true;
}
