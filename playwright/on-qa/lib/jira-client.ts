import { getJiraAuth } from './config';
import { scopeBlocksHeavySimplify, scopeKeepsFileUpload } from './str-scopes';

export { isBootableVolumeUploadToastCase } from './str-scopes';

/** Red Hat Jira "QA Contact" user-picker field. */
export const QA_CONTACT_FIELD = 'customfield_10470';

export interface JiraBug {
  key: string;
  summary: string;
  status: string;
  priority: string;
  /** Affects Version/s (originally reported). */
  affectsVersions: string[];
  fixVersions: string[];
  description?: string;
  /** QA Contact email when present on the issue. */
  qaContactEmail?: string | null;
  /** QA Contact accountId when present (fallback when email is hidden). */
  qaContactAccountId?: string | null;
}

export type JiraIssueRef = {
  key: string;
  summary: string;
  status: string;
  issueType: string;
};

/** QE feature task → parent Epic → sibling DEV story (+ QE subtasks). */
export type FeatureDevContext = {
  qe: JiraBug;
  qeIssueType: string;
  epic: JiraIssueRef;
  dev: JiraBug;
  subtasks: JiraIssueRef[];
};

type JiraUserField = {
  accountId?: string;
  emailAddress?: string;
  displayName?: string;
} | null;

type JiraFields = {
  summary?: string;
  status?: { name?: string };
  priority?: { name?: string };
  versions?: Array<{ name?: string }>;
  fixVersions?: Array<{ name?: string }>;
  description?: unknown;
  [QA_CONTACT_FIELD]?: JiraUserField;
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

const JIRA_RETRY_ATTEMPTS = Math.max(
  1,
  Number.parseInt(process.env.JIRA_RETRY_ATTEMPTS || '6', 10) || 6,
);
const JIRA_RETRY_BASE_MS = Math.max(
  100,
  Number.parseInt(process.env.JIRA_RETRY_BASE_MS || '1000', 10) || 1000,
);
const JIRA_FETCH_TIMEOUT_MS = Math.max(
  5_000,
  Number.parseInt(process.env.JIRA_FETCH_TIMEOUT_MS || '25000', 10) || 25_000,
);

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Flatten Error + cause chain (undici often nests the real reason). */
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

/** Network blips + rate-limit / gateway errors — not 4xx client mistakes. */
function isRetryableJiraFailure(err: unknown, status?: number): boolean {
  if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network|UND_ERR|timed?\s*out|AbortError|aborted/i.test(
    errorChainText(err),
  );
}

async function withJiraRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= JIRA_RETRY_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const statusMatch = /\((\d{3})\)/.exec(errorChainText(err));
      const status = statusMatch ? Number.parseInt(statusMatch[1], 10) : undefined;
      if (!isRetryableJiraFailure(err, status) || attempt >= JIRA_RETRY_ATTEMPTS) {
        throw err;
      }
      const delay = JIRA_RETRY_BASE_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 400);
      const brief = errorChainText(err).replace(/\s+/g, ' ').slice(0, 180);
      console.warn(
        `[on-qa] Jira ${label} attempt ${attempt}/${JIRA_RETRY_ATTEMPTS} failed — retry in ${delay}ms: ${brief}`,
      );
      await sleepMs(delay);
    }
  }
  throw lastErr;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  return withJiraRetry(`${init.method || 'GET'} ${path}`, async () => {
    let res: Response;
    const method = init.method || 'GET';
    try {
      const userSignal = init.signal;
      const timeout = AbortSignal.timeout(JIRA_FETCH_TIMEOUT_MS);
      const signal =
        userSignal && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([userSignal, timeout])
          : timeout;
      res = await fetch(`${baseUrl()}/rest/api/3${path}`, {
        ...init,
        signal,
        headers: { ...authHeaders(!(init.body instanceof FormData)), ...init.headers },
      });
    } catch (err) {
      throw new Error(`Jira API ${method} ${path} fetch failed: ${errorChainText(err)}`, {
        cause: err,
      });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Jira API ${method} ${path} failed (${res.status}): ${text}`);
    }
    if (res.status === 204) return undefined as T;
    return res.json() as Promise<T>;
  });
}

function mapIssue(issue: { key: string; fields?: JiraFields }): JiraBug {
  const f = issue.fields || {};
  const qa = f[QA_CONTACT_FIELD];
  return {
    key: issue.key,
    summary: f.summary || '',
    status: f.status?.name || '',
    priority: f.priority?.name || '',
    affectsVersions: (f.versions || []).map((v) => v.name || '').filter(Boolean),
    fixVersions: (f.fixVersions || []).map((v) => v.name || '').filter(Boolean),
    description: extractDescriptionText(f.description),
    qaContactEmail: qa?.emailAddress || null,
    qaContactAccountId: qa?.accountId || null,
  };
}

/** Comparable X.Y id from "CNV v5.1.0", "5.0.z", "v4.22". */
export function versionToMinorId(version: string): string | null {
  const m = String(version || '').match(/(\d+)\.(\d+)/);
  return m ? `${m[1]}.${m[2]}` : null;
}

/**
 * True when the target/fix version minor (X.Y) is not among Affects Version minors —
 * STR may describe an older UI than the build under test.
 */
export function fixVersionDiffersFromAffects(
  ticket: Pick<JiraBug, 'affectsVersions' | 'fixVersions'>,
  targetFixVersion?: string,
): boolean {
  const affectIds = new Set(
    ticket.affectsVersions.map(versionToMinorId).filter((v): v is string => Boolean(v)),
  );
  if (!affectIds.size) return false;

  const fixCandidates = [...(targetFixVersion ? [targetFixVersion] : []), ...ticket.fixVersions];
  const fixIds = new Set(
    fixCandidates.map(versionToMinorId).filter((v): v is string => Boolean(v)),
  );
  if (!fixIds.size) return false;

  for (const id of fixIds) {
    if (affectIds.has(id)) return false;
  }
  return true;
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

/** YAML / shell / msiexec noise that should not become separate STR checklist items. */
function isStrYamlOrCodeNoise(line: string): boolean {
  const l = line.trim();
  if (!l || l.length < 3) return true;
  if (/^[{}[\]"',\\|]+$/.test(l)) return true;
  if (/^```/.test(l)) return true;
  if (/^\.\.\.?$/.test(l)) return true;
  // bare yaml keys / inline yaml maps / flag continuations
  if (
    /^[A-Za-z0-9_.-]+:(\s|$)/i.test(l) &&
    !/^(create|upload|install|wait|setup|go to|open|click)\b/i.test(l)
  ) {
    return true;
  }
  if (/^-\s+\S/.test(l) && !/^(create|upload|install|wait|setup|go to|open|click)/i.test(l)) {
    return true;
  }
  if (/^--[\w-]+/.test(l) || /\\$/.test(l)) return true;
  if (
    /^(apiVersion|kind|metadata|spec|config|template|domain|devices|volumes|networks|labels|resources|source|storage|msiexec|virtctl|oc\s+get)\b/i.test(
      l,
    )
  ) {
    return true;
  }
  // oc get table dumps (NAME READY STATUS AGE / NAME STATUS VOLUME CAPACITY …)
  if (/^(NAME|NAMESPACE)\s+\S+/i.test(l) && /\b(READY|STATUS|AGE|CAPACITY|VOLUME)\b/i.test(l)) {
    return true;
  }
  if (
    /^[a-z0-9][a-z0-9._-]{2,}\s+(True|False|Bound|Pending|Running|Succeeded|Failed|Available)\b/i.test(
      l,
    )
  ) {
    return true;
  }
  // indented YAML fragments / JSON pieces
  if (/^\s*[{}"]/.test(l) || /^"[A-Za-z0-9._-]+"\s*:/.test(l)) return true;
  if (/^-\s*\{/.test(l) || /^-\s*name:/.test(l)) return true;
  return false;
}

/**
 * Heavy guest/OS setup (Windows evaluation ISO, virtctl DV upload of Windows, msiexec guest-agent).
 * Does NOT match scoped UI bugs (bootable/CD-ROM upload toast, empty sysprep attach, etc.).
 */
export function needsSimplifiedHeavySetup(text: string): boolean {
  if (scopeBlocksHeavySimplify(text) || scopeKeepsFileUpload(text)) return false;
  return /\b(virtctl\s+image-upload|image-upload\s+dv|upload\s+a?\s*windows|evaluation\s+iso|msiexec|virtio-win-gt|guest-agent\\\\qemu-ga|install\s+virtio\s+drivers|qemu guest agent)\b/i.test(
    text,
  );
}

/** True only for Windows/evaluation-ISO / virtctl DV heavy paths — not CDI wizard uploads. */
function isHeavyIsoOrWindowsUploadLine(line: string): boolean {
  return /\b(virtctl\s+image-upload|image-upload\s+dv|upload\s+a?\s*windows|evaluation\s+iso|windows\s+iso)\b/i.test(
    line,
  );
}

/**
 * Compress STR lines: drop YAML/code dumps, rewrite Windows/guest-agent install into
 * simplified fixture intents. Never rewrite scoped upload/sysprep-UI/search STR steps.
 */
export function compressStepsToReproduce(rawSteps: string[]): string[] {
  const out: string[] = [];
  const joined = rawSteps.join('\n');
  const keepScoped = scopeKeepsFileUpload(joined) || scopeBlocksHeavySimplify(joined);

  for (const raw of rawSteps) {
    const line = String(raw || '').trim();
    if (!line || isStrYamlOrCodeNoise(line)) continue;
    if (/^steps?\s+to\s+reproduce/i.test(line) || /^how\s+to\s+reproduce/i.test(line)) continue;

    let next = line;
    if (!keepScoped && isHeavyIsoOrWindowsUploadLine(line)) {
      next =
        'Skip Windows evaluation ISO / virtctl DV image-upload — seed a simple Running VM via seed_vm (or use an existing Running VM) that can open the Expected UI surface';
    } else if (
      !keepScoped &&
      /\b(install\s+virtio|msiexec|guest agent|qemu-ga|install iso with virtio)\b/i.test(line)
    ) {
      next =
        'Skip Windows/guest-agent install — use a simplified Running VM fixture; go to the Expected UI surface (e.g. Network Interfaces) and judge Expected there';
    } else if (
      !keepScoped &&
      /\bcreate the vm\b/i.test(line) &&
      /\b(windows|iso|multus|sata|sysprep)\b/i.test(line)
    ) {
      next =
        'Create/seed a simplified Running VM (seed_vm) matching the ticket’s UI concern — do not rebuild the full Windows Multus ISO manifest';
    } else {
      next = line.length > 220 ? `${line.slice(0, 217)}…` : line;
    }

    // Keep human intent lines; drop exact duplicates
    if (out.some((s) => s.toLowerCase() === next.toLowerCase())) continue;
    out.push(next);
    if (out.length >= 8) break;
  }
  return out;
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

  const compressed = compressStepsToReproduce(lines);
  if (compressed.length >= 1) return compressed;

  // Fallback: single-paragraph STR after the header — split on sentence boundaries
  const afterHeader = section.replace(/^[^:]*:\s*/i, '').trim();
  if (!afterHeader) return [];
  return compressStepsToReproduce(
    (afterHeader.match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g) || [afterHeader])
      .map((s) => s.trim())
      .filter((s) => s.length > 8),
  );
}

/** Pull Expected results text used as the PASS/FAIL criterion (not a substitute STR). */
export function extractExpectedResults(description: string): string {
  if (!description) return '';
  const lower = description.toLowerCase();
  const start = lower.search(/expected\s+results?\s*:/i);
  if (start < 0) return '';

  let section = description.slice(start);
  const end = section.search(
    /\n\s*(actual\s+results?|steps?\s+to\s+reproduce|how\s+to\s+reproduce|additional\s+info|workaround)\s*:/i,
  );
  if (end > 0) section = section.slice(0, end);

  return section
    .replace(/^expected\s+results?\s*:?\s*/i, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 1_500);
}

export const VALIDATABLE_BUG_STATUSES = ['ON_QA', 'MODIFIED'] as const;
export type ValidatableBugStatus = typeof VALIDATABLE_BUG_STATUSES[number];

export function isValidatableBugStatus(
  status: string | null | undefined,
  allowed: readonly string[] = VALIDATABLE_BUG_STATUSES,
): boolean {
  const normalized = String(status || '')
    .trim()
    .toUpperCase();
  if (!normalized) return false;
  return allowed.some((s) => s.trim().toUpperCase() === normalized);
}

/** Normalize fix version input: "5.1.0" → "CNV v5.1.0", leave "CNV v5.1.0" as-is. */
export function normalizeFixVersionName(version: string): string {
  const trimmed = version.trim();
  if (/^CNV\s/i.test(trimmed)) return trimmed;
  return `CNV v${trimmed.replace(/^v/i, '')}`;
}

export async function searchOnQaBugs(
  fixVersion: string,
  limit?: number,
  statuses: readonly string[] = VALIDATABLE_BUG_STATUSES,
): Promise<JiraBug[]> {
  const fv = normalizeFixVersionName(fixVersion);
  const cleanStatuses = statuses.map((s) => s.trim().toUpperCase()).filter(Boolean);
  const effectiveStatuses = cleanStatuses.length ? cleanStatuses : [...VALIDATABLE_BUG_STATUSES];
  const statusClause =
    effectiveStatuses.length === 1
      ? `status = "${effectiveStatuses[0]}"`
      : `status IN (${effectiveStatuses.map((s) => `"${s}"`).join(', ')})`;

  const jql =
    [
      'project = CNV',
      'component = "CNV User Interface"',
      'type = Bug',
      statusClause,
      `fixVersion = "${fv}"`,
    ].join(' AND ') + ' ORDER BY key ASC';

  const fields = `key,summary,status,priority,versions,fixVersions,description,${QA_CONTACT_FIELD}`;
  const collected: JiraBug[] = [];
  let nextPageToken: string | undefined;

  for (;;) {
    const remaining = limit && limit > 0 ? limit - collected.length : 100;
    const pageSize = Math.min(100, Math.max(1, remaining));
    const tokenParam = nextPageToken ? `&nextPageToken=${encodeURIComponent(nextPageToken)}` : '';
    const data = await request<{
      issues?: Array<{ key: string; fields?: JiraFields }>;
      nextPageToken?: string;
      isLast?: boolean;
    }>(
      `/search/jql?jql=${encodeURIComponent(
        jql,
      )}&fields=${fields}&maxResults=${pageSize}${tokenParam}`,
    );
    const batch = (data.issues || []).map(mapIssue);
    collected.push(...batch);
    if ((limit && limit > 0 && collected.length >= limit) || data.isLast || !data.nextPageToken) {
      break;
    }
    nextPageToken = data.nextPageToken;
  }

  return limit && limit > 0 ? collected.slice(0, limit) : collected;
}

export async function getIssue(key: string): Promise<JiraBug> {
  const issue = await request<{ key: string; fields?: JiraFields }>(
    `/issue/${encodeURIComponent(
      key,
    )}?fields=key,summary,status,priority,versions,fixVersions,description,${QA_CONTACT_FIELD}`,
  );
  return mapIssue(issue);
}

/** True for titles like `DEV: …` or `[DEV] …`. */
export function isDevStoryTitle(summary: string): boolean {
  return /(?:^|[\s([])(?:\[DEV\]|DEV:)/i.test(String(summary || '').trim());
}

/** True for titles like `QE: …` or `[QE] …`. */
export function isQeStoryTitle(summary: string): boolean {
  return /(?:^|[\s([])(?:\[QE\]|QE:)/i.test(String(summary || '').trim());
}

function mapIssueRef(issue: {
  key?: string;
  fields?: {
    summary?: string;
    status?: { name?: string };
    issuetype?: { name?: string };
  };
}): JiraIssueRef | null {
  if (!issue?.key) return null;
  return {
    key: issue.key,
    summary: issue.fields?.summary || '',
    status: issue.fields?.status?.name || '',
    issueType: issue.fields?.issuetype?.name || '',
  };
}

export async function listEpicChildren(epicKey: string): Promise<JiraIssueRef[]> {
  const jql = `parent = ${epicKey} OR "Epic Link" = ${epicKey} ORDER BY key ASC`;
  const data = await request<{
    issues?: Array<{
      key: string;
      fields?: {
        summary?: string;
        status?: { name?: string };
        issuetype?: { name?: string };
      };
    }>;
  }>(`/search/jql?jql=${encodeURIComponent(jql)}&fields=summary,status,issuetype&maxResults=50`);
  return (data.issues || [])
    .map((i) => mapIssueRef(i))
    .filter((r): r is JiraIssueRef => Boolean(r));
}

/**
 * For a QE feature ticket: walk to parent Epic, find sibling story titled DEV:/[DEV],
 * and return QE subtasks to close after validation.
 */
export async function resolveFeatureDevContext(qeTicketKey: string): Promise<FeatureDevContext> {
  const raw = await request<{
    key: string;
    fields?: JiraFields & {
      issuetype?: { name?: string };
      parent?: {
        key?: string;
        fields?: {
          summary?: string;
          status?: { name?: string };
          issuetype?: { name?: string };
        };
      };
      subtasks?: Array<{
        key?: string;
        fields?: {
          summary?: string;
          status?: { name?: string };
          issuetype?: { name?: string };
        };
      }>;
    };
  }>(
    `/issue/${encodeURIComponent(
      qeTicketKey,
    )}?fields=key,summary,status,priority,versions,fixVersions,description,issuetype,parent,subtasks,${QA_CONTACT_FIELD}`,
  );

  const qe = mapIssue(raw);
  const qeIssueType = raw.fields?.issuetype?.name || '';
  const parent = mapIssueRef(raw.fields?.parent || {});
  if (!parent) {
    throw new Error(
      `${qeTicketKey} has no parent Epic — --feature requires a QE story under an Epic`,
    );
  }

  const children = await listEpicChildren(parent.key);
  const devRef =
    children.find((c) => isDevStoryTitle(c.summary) && c.key !== qe.key) ||
    children.find((c) => isDevStoryTitle(c.summary));
  if (!devRef) {
    throw new Error(
      `No DEV story ([DEV]/DEV:) found under Epic ${parent.key} for QE ticket ${qeTicketKey}`,
    );
  }

  const dev = await getIssue(devRef.key);
  const subtasks = (raw.fields?.subtasks || [])
    .map((s) => mapIssueRef(s))
    .filter((r): r is JiraIssueRef => Boolean(r));

  return { qe, qeIssueType, epic: parent, dev, subtasks };
}

export type JiraIssueLinkRef = {
  key: string;
  summary: string;
  status: string;
  /** e.g. "clones" / "is cloned by" */
  relation: string;
};

type RawIssueLink = {
  type?: { name?: string; inward?: string; outward?: string };
  inwardIssue?: { key?: string; fields?: { summary?: string; status?: { name?: string } } };
  outwardIssue?: { key?: string; fields?: { summary?: string; status?: { name?: string } } };
};

/** True for Cloners / clone-style link types (not duplicates/blocks). */
export function isCloneLinkType(link: {
  type?: { name?: string; inward?: string; outward?: string };
}): boolean {
  const hay = [link.type?.name, link.type?.inward, link.type?.outward]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return /\bclon/.test(hay);
}

export function extractCloneLinks(issuelinks: RawIssueLink[] | undefined): JiraIssueLinkRef[] {
  const out: JiraIssueLinkRef[] = [];
  for (const link of issuelinks || []) {
    if (!isCloneLinkType(link)) continue;
    if (link.outwardIssue?.key) {
      out.push({
        key: link.outwardIssue.key,
        summary: link.outwardIssue.fields?.summary || '',
        status: link.outwardIssue.fields?.status?.name || '',
        relation: link.type?.outward || 'clones',
      });
    }
    if (link.inwardIssue?.key) {
      out.push({
        key: link.inwardIssue.key,
        summary: link.inwardIssue.fields?.summary || '',
        status: link.inwardIssue.fields?.status?.name || '',
        relation: link.type?.inward || 'is cloned by',
      });
    }
  }
  return out;
}

export function isVerifiedStatus(status: string | null | undefined): boolean {
  return /^verified$/i.test(String(status || '').trim());
}

export type VerifiedCloneContext = {
  key: string;
  summary: string;
  status: string;
  relation: string;
  description: string;
  steps: string[];
  /** Recent comment bodies (newest first), already plain text. */
  recentComments: string[];
  /**
   * ON_QA / EnMaaS validation scripts extracted from Verified comments
   * (Setup / Steps to Reproduce / Result) — reuse adapted for the current release.
   */
  agentValidationScripts: string[];
};

/** True when a Jira comment looks like an ON_QA agent validation report. */
export function isAgentValidationComment(text: string): boolean {
  const t = String(text || '');
  if (/ON_QA automated validation/i.test(t)) return true;
  if (/Runner:\s*EnMaaS/i.test(t) && /Steps to Reproduce:/i.test(t)) return true;
  return (
    /^Setup:/im.test(t) &&
    /^Steps to Reproduce:/im.test(t) &&
    /^Result:\s*(PASS|FAIL|Agent Unable)/im.test(t)
  );
}

/**
 * Pull the reusable Setup / Steps to Reproduce / Result block from an agent comment.
 * Returns null when the comment is not an ON_QA validation script.
 */
export function extractAgentValidationScript(text: string): string | null {
  if (!isAgentValidationComment(text)) return null;
  const raw = String(text || '').trim();
  if (!raw) return null;

  const setupIdx = raw.search(/^Setup:/im);
  if (setupIdx >= 0) {
    let body = raw.slice(setupIdx);
    // Stop before following comment separators / ticket metadata walls.
    body = body.replace(/\n---+\n[\s\S]*$/m, '\n').trim();
    if (body.length > 80) return body.slice(0, 4_000);
  }

  const strIdx = raw.search(/^Steps to Reproduce:/im);
  if (strIdx >= 0) {
    const body = raw
      .slice(strIdx)
      .replace(/\n---+\n[\s\S]*$/m, '\n')
      .trim();
    if (body.length > 80) return body.slice(0, 4_000);
  }

  // Fallback: whole comment truncated (still useful as a mirror hint).
  return raw.slice(0, 3_000);
}

/** Assert-based self-check for ON_QA agent script extraction from Verified clones. */
export function assertAgentValidationScriptExtract(): void {
  const pass = [
    'Setup: ns=pw-test',
    'Steps to Reproduce:',
    '1. Open VM list',
    'Adjusted for main/cluster: …',
    'Result: PASS — Expected toast visible',
  ].join('\n');
  const failNoise = 'LGTM, verified manually on cluster.';
  if (!isAgentValidationComment(pass)) {
    throw new Error('agent-script: expected PASS comment detected');
  }
  if (isAgentValidationComment(failNoise)) {
    throw new Error('agent-script: noise comment must not match');
  }
  const extracted = extractAgentValidationScript(pass);
  if (!extracted || !/^Setup:/m.test(extracted) || !/Result:\s*PASS/i.test(extracted)) {
    throw new Error(`agent-script: bad extract ${JSON.stringify(extracted?.slice(0, 80))}`);
  }
  if (extractAgentValidationScript(failNoise) !== null) {
    throw new Error('agent-script: noise must extract null');
  }
}

assertAgentValidationScriptExtract();

async function listIssueComments(issueKey: string, max = 8): Promise<string[]> {
  try {
    const data = await request<{
      comments?: Array<{ body?: unknown; created?: string }>;
    }>(`/issue/${encodeURIComponent(issueKey)}/comment?orderBy=-created&maxResults=${max}`);
    return (data.comments || [])
      .map((c) => extractDescriptionText(c.body).trim())
      .filter(Boolean)
      .slice(0, max);
  } catch {
    return [];
  }
}

/**
 * Load clone links on `issueKey`, keep those already Verified, and pull STR +
 * recent comments so the agent can mirror a successful validation path.
 */
export async function getVerifiedCloneContexts(
  issueKey: string,
  limit = 5,
): Promise<VerifiedCloneContext[]> {
  const issue = await request<{
    fields?: { issuelinks?: RawIssueLink[] };
  }>(`/issue/${encodeURIComponent(issueKey)}?fields=issuelinks`);

  const clones = extractCloneLinks(issue.fields?.issuelinks).filter((c) =>
    isVerifiedStatus(c.status),
  );
  const selected = clones.slice(0, limit);
  const contexts: VerifiedCloneContext[] = [];

  for (const clone of selected) {
    try {
      // Pull enough comments to find ON_QA agent scripts (PASS reports).
      const full = await getIssue(clone.key);
      const comments = await listIssueComments(clone.key, 12);
      const agentValidationScripts = comments
        .map((c) => extractAgentValidationScript(c))
        .filter((s): s is string => Boolean(s))
        // Prefer PASS scripts first (successful path to mirror).
        .sort((a, b) => {
          const aPass = /\bResult:\s*PASS\b/i.test(a) ? 0 : 1;
          const bPass = /\bResult:\s*PASS\b/i.test(b) ? 0 : 1;
          return aPass - bPass;
        })
        .slice(0, 3);
      contexts.push({
        key: clone.key,
        summary: full.summary || clone.summary,
        status: full.status || clone.status,
        relation: clone.relation,
        description: full.description || '',
        steps: extractStepsToReproduce(full.description || ''),
        recentComments: comments,
        agentValidationScripts,
      });
    } catch {
      contexts.push({
        key: clone.key,
        summary: clone.summary,
        status: clone.status,
        relation: clone.relation,
        description: '',
        steps: [],
        recentComments: [],
        agentValidationScripts: [],
      });
    }
  }

  return contexts;
}

export function formatVerifiedCloneBlock(clones: VerifiedCloneContext[]): string {
  if (!clones.length) {
    return ['## Verified clones', '(none — no Verified clone links on this ticket)'].join('\n');
  }

  const parts = [
    '## Verified clones (mirror their validation approach)',
    'These linked clones are already Verified. Prefer the same UI path / checks they used when adapting STR to this ticket (names/namespaces still follow this brief).',
    'When an ON_QA agent validation script is present below, reuse those Setup / Steps to Reproduce / Result steps — rewrite routes and selectors for THIS release UI map.',
  ];

  for (const c of clones) {
    parts.push('');
    parts.push(`### ${c.key} — ${c.summary}`);
    parts.push(`Relation: ${c.relation} · Status: ${c.status}`);
    if (c.agentValidationScripts.length) {
      parts.push(
        `ON_QA agent validation script(s) found (${c.agentValidationScripts.length}) — reuse adapted for this version:`,
      );
      for (const script of c.agentValidationScripts.slice(0, 2)) {
        parts.push('---');
        parts.push(script.slice(0, 2_500) + (script.length > 2_500 ? '\n…(truncated)' : ''));
      }
    }
    if (c.steps.length) {
      parts.push('Clone Jira Steps to Reproduce:');
      parts.push(...c.steps.map((s, i) => `${i + 1}. ${s}`));
    } else if (c.description && !c.agentValidationScripts.length) {
      parts.push('Clone description excerpt:');
      parts.push(
        c.description.slice(0, 2500) + (c.description.length > 2500 ? '\n…(truncated)' : ''),
      );
    }
    if (!c.agentValidationScripts.length) {
      const useful = c.recentComments.filter(
        (t) =>
          /on_qa|validation|pass|fail|verified|steps? to reproduce|expected/i.test(t) ||
          t.length > 80,
      );
      if (useful.length) {
        parts.push('Recent comments (validation hints — no agent script detected):');
        for (const comment of useful.slice(0, 3)) {
          parts.push('---');
          parts.push(comment.slice(0, 1500) + (comment.length > 1500 ? '\n…(truncated)' : ''));
        }
      }
    }
  }

  return parts.join('\n');
}

/** Shared Jenkins/ON_QA bot — either as runner or as ticket QA Contact, never blocks. */
export const AUTOMATION_QA_CONTACT_EMAILS = new Set(['cnv-qe-jira@redhat.com']);

/**
 * True when a human QA Contact owns the ticket and the runner is not that person
 * (and not the shared automation bot). Empty contact, automation contact, or
 * runner === cnv-qe-jira@redhat.com → false (always allow automation runs).
 */
export function hasForeignQaContact(
  ticket: Pick<JiraBug, 'qaContactEmail' | 'qaContactAccountId'>,
  runnerEmail: string | null | undefined,
  runnerAccountId?: string | null,
): boolean {
  const contactEmail = ticket.qaContactEmail?.trim();
  const contactId = ticket.qaContactAccountId?.trim();
  if (!contactEmail && !contactId) return false;

  const email = runnerEmail?.trim().toLowerCase() || '';
  // Jenkins bot may run with JIRA_EMAIL=cnv-qe-jira while tickets are assigned to humans.
  if (email && AUTOMATION_QA_CONTACT_EMAILS.has(email)) {
    return false;
  }
  if (contactEmail && AUTOMATION_QA_CONTACT_EMAILS.has(contactEmail.toLowerCase())) {
    return false;
  }

  if (contactEmail && email) {
    return contactEmail.toLowerCase() !== email;
  }
  if (contactId && runnerAccountId) {
    return contactId !== runnerAccountId;
  }
  // Assigned, but email hidden and no accountId to compare — do not skip
  return false;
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

  const bytes = fs.readFileSync(filePath);
  const name = path.basename(filePath);

  await withJiraRetry(`POST attachment ${issueKey}`, async () => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)]), name);

    let res: Response;
    try {
      res = await fetch(
        `${auth.baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}/attachments`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            Authorization: `Basic ${Buffer.from(`${auth.email}:${auth.token}`).toString('base64')}`,
            'X-Atlassian-Token': 'no-check',
          },
          body: form,
          signal: AbortSignal.timeout(JIRA_FETCH_TIMEOUT_MS),
        },
      );
    } catch (err) {
      throw new Error(`Jira attachment upload fetch failed: ${errorChainText(err)}`, {
        cause: err,
      });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Jira attachment upload failed (${res.status}): ${text}`);
    }
  });
}

type JiraTransition = { id: string; name: string; to?: { name?: string } };

export function pickVerifiedTransitionId(transitions: JiraTransition[]): string | null {
  const match = transitions.find(
    (t) => /^verified$/i.test(t.name.trim()) || /^verified$/i.test((t.to?.name || '').trim()),
  );
  return match?.id ?? null;
}

export function pickOnQaTransitionId(transitions: JiraTransition[]): string | null {
  const match = transitions.find(
    (t) => /^on[\s_]?qa$/i.test(t.name.trim()) || /^on[\s_]?qa$/i.test((t.to?.name || '').trim()),
  );
  return match?.id ?? null;
}

export function pickClosedTransitionId(transitions: JiraTransition[]): string | null {
  const match = transitions.find((t) => {
    const name = t.name.trim();
    const to = (t.to?.name || '').trim();
    return (
      /^closed$/i.test(name) || /^closed$/i.test(to) || /^done$/i.test(name) || /^done$/i.test(to)
    );
  });
  return match?.id ?? null;
}

async function transitionIssue(
  issueKey: string,
  picker: (transitions: JiraTransition[]) => string | null,
  targetLabel: string,
): Promise<void> {
  const data = await request<{ transitions?: JiraTransition[] }>(
    `/issue/${encodeURIComponent(issueKey)}/transitions`,
  );
  const id = picker(data.transitions || []);
  if (!id) {
    throw new Error(`No "${targetLabel}" transition available for ${issueKey}`);
  }
  await request(`/issue/${encodeURIComponent(issueKey)}/transitions`, {
    method: 'POST',
    body: JSON.stringify({ transition: { id } }),
  });
}

export async function transitionToVerified(issueKey: string): Promise<void> {
  return transitionIssue(issueKey, pickVerifiedTransitionId, 'Verified');
}

export async function transitionToOnQa(issueKey: string): Promise<void> {
  return transitionIssue(issueKey, pickOnQaTransitionId, 'ON_QA');
}

export async function transitionToClosed(issueKey: string): Promise<void> {
  return transitionIssue(issueKey, pickClosedTransitionId, 'Closed');
}

/** Close QE subtasks that are not already Closed/Done. Returns keys that were transitioned. */
export async function closeOpenSubtasks(
  subtasks: JiraIssueRef[],
  onEvent?: (msg: string) => void,
): Promise<string[]> {
  const closed: string[] = [];
  for (const st of subtasks) {
    if (/^(closed|done|resolved|verified)$/i.test(st.status.trim())) {
      onEvent?.(`Subtask ${st.key} already ${st.status} — skip`);
      continue;
    }
    try {
      await transitionToClosed(st.key);
      closed.push(st.key);
      onEvent?.(`Closed subtask ${st.key} (${st.summary})`);
    } catch (err) {
      onEvent?.(
        `Could not close subtask ${st.key}: ${((err as Error).message || '').slice(0, 120)}`,
      );
    }
  }
  return closed;
}

export const AI_VERIFIED_LABEL = 'ai-verified';
export const MODIFIED_AI_CHECK_LABEL = 'modified-ai-check';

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
