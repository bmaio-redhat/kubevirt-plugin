import type { GithubPrDetails } from './github-client';
import type { JiraBug } from './jira-client';

export type LimitedAuthKind = 'nonpriv' | 'readonly';

const NONPRIV_HINT =
  /non[-\s_]?priv|unprivileged|limited\s+permissions?|without\s+(cluster\s+)?admin|non[-\s]?admin|@nonpriv|\bnonpriv\b|regular\s+user|insufficient\s+permissions?|permission[-\s]?gated/i;

/** Tickets that require a view-only console user (not namespace admin). */
const READONLY_HINT =
  /read[-\s_]?only(\s+users?)?|view[-\s_]?only(\s+users?)?|\breadonly\b|cluster[-\s_]?reader|viewer\s+role/i;

export type LimitedAuthDetection = {
  required: boolean;
  kind: LimitedAuthKind | null;
  reasons: string[];
};

/** Detect whether Jira/PR text calls for limited-permission / read-only / non-priv validation. */
export function detectRequiresNonPriv(
  ticket: JiraBug,
  prs: GithubPrDetails[],
): LimitedAuthDetection {
  const reasons: string[] = [];
  let sawReadonly = false;
  let sawNonPriv = false;

  const haystacks: Array<{ label: string; text: string }> = [
    { label: 'jira summary', text: ticket.summary || '' },
    { label: 'jira description', text: ticket.description || '' },
  ];
  for (const pr of prs) {
    haystacks.push({ label: `PR #${pr.number} title`, text: pr.title || '' });
    haystacks.push({ label: `PR #${pr.number} body`, text: pr.body || '' });
    haystacks.push({ label: `PR #${pr.number} files`, text: pr.files.join('\n') });
  }

  for (const { label, text } of haystacks) {
    const ro = text.match(READONLY_HINT);
    if (ro) {
      sawReadonly = true;
      reasons.push(`${label}: matched "${ro[0]}"`);
    }
    const np = text.match(NONPRIV_HINT);
    if (np) {
      sawNonPriv = true;
      reasons.push(`${label}: matched "${np[0]}"`);
    }
  }

  if (!sawReadonly && !sawNonPriv) {
    return { required: false, kind: null, reasons: [] };
  }

  // Prefer read-only when that wording is present (stricter UI identity).
  const kind: LimitedAuthKind = sawReadonly ? 'readonly' : 'nonpriv';
  return { required: true, kind, reasons };
}
