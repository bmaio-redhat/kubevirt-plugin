import type { GithubPrDetails } from './github-client';
import type { JiraBug } from './jira-client';

export type LimitedAuthKind = 'nonpriv' | 'readonly';

/**
 * Match ONLY explicit user/role/account/login permission phrases — never bare
 * "read-only" / "readonly" adjectives describing templates, disks, fields, or TS types.
 */
const NONPRIV_USER_HINT =
  /\bnon[-\s_]?priv(?:ileged)?\b|\b(?:unprivileged|non[-\s]?admin|regular)\s+(?:users?|roles?|accounts?|logins?)\b|@nonpriv\b|\bwithout\s+(?:cluster[-\s_]?)?admin\s+(?:permissions?|privileges?|rights?|roles?)\b|\blog(?:ged)?\s+in\s+as\s+(?:a\s+)?(?:non[-\s_]?priv(?:ileged)?|non[-\s]?admin|regular\s+user)\b|\b(?:users?|accounts?)\s+without\s+(?:permission|access|list)\b|\bwithout\s+(?:[`'"]?\w+[`'"]?\s+on\s+\w+|list\s+permission|permission\s+to)\b|\blacks?\s+(?:the\s+)?permission\b|\brestricted\s+users?\b|\blog\s+in\s+as\s+a\s+user\s+without\b/i;

/** Ticket-name (`summary`) / PR-title filter for `--acm` / ACM-only queue. */
const ACM_TICKET_NAME_HINT =
  /\b(?:acm|advanced\s+cluster\s+management|multi[-\s_]?cluster|multicluster|managed\s+cluster|hub\s+cluster|spoke\s+cluster|fleet\s+virtuali[sz]ation)\b/i;

/**
 * Jira description (body) only — "Fleet Virtualization" is an ACM-perspective signal.
 * Broader ACM/multi-cluster wording stays out of description to avoid false positives.
 */
const ACM_JIRA_BODY_HINT = /\bfleet\s+virtuali[sz]ation\b/i;

/** PR-body only — skip on non-ACM clusters when the fix text mentions multi-cluster. */
const PR_BODY_MULTICLUSTER_HINT = /\bmulti[-\s_]?cluster\b|\bmulticluster\b/i;

const S390X_HINT = /\b(?:s390x|s390|ibm\s*z|ibmz|z\/architecture|z\s*architecture|linuxone)\b/i;

const READONLY_USER_HINT =
  /\b(?:read[-\s_]?only|view[-\s_]?only)\s+(?:users?|roles?|accounts?|logins?|access|permissions?)\b|\b(?:cluster[-\s_]?reader|viewer\s+role)\b|\blog(?:ged)?\s+in\s+as\s+(?:a\s+)?(?:view[-\s_]?only|read[-\s_]?only|viewer)\b/i;

const CREATION_FLOW_FILE_RE =
  /(?:\/wizard\/|\/catalog\/|\/upload-pvc-form\/|CreateForm|NewForm|CloneVMModal)/i;

function stripCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]+`/g, ' ');
}

/** Drop bot noise that false-triggers scenario filters (CodeRabbit, HTML comments). */
function stripPrBodyNoise(text: string): string {
  return stripCodeBlocks(text)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/##\s*Summary by CodeRabbit\b[\s\S]*/i, ' ');
}

export type LimitedAuthDetection = {
  required: boolean;
  kind: LimitedAuthKind | null;
  reasons: string[];
};

/** Detect whether Jira/PR text explicitly calls for a non-priv or view-only UI user. */
export function detectRequiresNonPriv(
  ticket: JiraBug,
  prs: GithubPrDetails[],
): LimitedAuthDetection {
  const reasons: string[] = [];
  let sawReadonly = false;
  let sawNonPriv = false;

  const haystacks: Array<{ label: string; text: string }> = [
    { label: 'jira summary', text: ticket.summary || '' },
    { label: 'jira description', text: stripCodeBlocks(ticket.description || '') },
  ];
  for (const pr of prs) {
    haystacks.push({ label: `PR #${pr.number} title`, text: pr.title || '' });
    haystacks.push({ label: `PR #${pr.number} body`, text: stripCodeBlocks(pr.body || '') });
  }

  for (const { label, text } of haystacks) {
    const ro = text.match(READONLY_USER_HINT);
    if (ro) {
      sawReadonly = true;
      reasons.push(`${label}: matched "${ro[0]}"`);
    }
    const np = text.match(NONPRIV_USER_HINT);
    if (np) {
      sawNonPriv = true;
      reasons.push(`${label}: matched "${np[0]}"`);
    }
  }

  if (!sawReadonly && !sawNonPriv) {
    return { required: false, kind: null, reasons: [] };
  }

  // Never lock the session into view-only RBAC when the PR modifies a creation/wizard flow
  // unless the Jira summary itself explicitly targets a view-only/read-only user.
  const touchesCreationUi = prs.some((pr) =>
    (pr.files || []).some((f) => CREATION_FLOW_FILE_RE.test(f)),
  );
  const summaryExplicitReadonly = READONLY_USER_HINT.test(ticket.summary || '');
  if (sawReadonly && touchesCreationUi && !summaryExplicitReadonly) {
    return {
      required: sawNonPriv,
      kind: sawNonPriv ? 'nonpriv' : null,
      reasons: sawNonPriv ? reasons : [],
    };
  }

  const kind: LimitedAuthKind = sawReadonly ? 'readonly' : 'nonpriv';
  return { required: true, kind, reasons };
}

function collectHintMatches(ticket: JiraBug, prs: GithubPrDetails[], hint: RegExp): string[] {
  const reasons: string[] = [];
  const haystacks: Array<{ label: string; text: string }> = [
    { label: 'jira summary', text: ticket.summary || '' },
    { label: 'jira description', text: stripCodeBlocks(ticket.description || '') },
  ];
  for (const pr of prs) {
    haystacks.push({ label: `PR #${pr.number} title`, text: pr.title || '' });
    haystacks.push({ label: `PR #${pr.number} body`, text: stripCodeBlocks(pr.body || '') });
  }
  for (const { label, text } of haystacks) {
    const m = text.match(hint);
    if (m) reasons.push(`${label}: matched "${m[0]}"`);
  }
  return reasons;
}

/**
 * ACM ticket opt-in (`--acm`): Jira summary + PR title (ACM / multi-cluster / Fleet
 * Virtualization) and Jira description for **Fleet Virtualization** only.
 * Generic ACM wording in description / PR body is ignored here (false positives).
 */
export function detectRequiresAcm(
  ticket: JiraBug,
  prs: GithubPrDetails[] = [],
): { required: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const summary = ticket.summary || '';
  const sm = summary.match(ACM_TICKET_NAME_HINT);
  if (sm) reasons.push(`jira summary: matched "${sm[0]}"`);
  const body = stripCodeBlocks(ticket.description || '');
  const bm = body.match(ACM_JIRA_BODY_HINT);
  if (bm) reasons.push(`jira description: matched "${bm[0]}"`);
  for (const pr of prs) {
    const tm = String(pr.title || '').match(ACM_TICKET_NAME_HINT);
    if (tm) reasons.push(`PR #${pr.number} title: matched "${tm[0]}"`);
  }
  return { required: reasons.length > 0, reasons };
}

/** True when any linked PR body mentions multi-cluster (needs an ACM cluster under test). */
export function detectPrBodyMultiCluster(prs: GithubPrDetails[]): {
  required: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  for (const pr of prs) {
    const m = stripPrBodyNoise(pr.body || '').match(PR_BODY_MULTICLUSTER_HINT);
    if (m) reasons.push(`PR #${pr.number} body: matched "${m[0]}"`);
  }
  return { required: reasons.length > 0, reasons };
}

/** Detect whether Jira/PR text mentions s390x / IBM Z scenarios. */
export function detectRequiresS390x(
  ticket: JiraBug,
  prs: GithubPrDetails[],
): { required: boolean; reasons: string[] } {
  const reasons = collectHintMatches(ticket, prs, S390X_HINT);
  return { required: reasons.length > 0, reasons };
}
