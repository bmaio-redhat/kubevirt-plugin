import { detectClusterEnv, type ClusterEnv } from './cluster-version';
import { getJiraAuth } from './config';
import { findMergedPrForTicket, type GithubPrSummary } from './github-client';
import {
  getIssue,
  hasForeignQaContact,
  isValidatableBugStatus,
  VALIDATABLE_BUG_STATUSES,
  type JiraBug,
} from './jira-client';
import type { SessionConfig } from './types';

export type GateResult =
  | { ok: true; ticket: JiraBug; prs: GithubPrSummary[]; clusterEnv: ClusterEnv }
  | { ok: false; ticket?: JiraBug; reason: string };

/** Extract comparable X.Y from "5.1.0", "CNV v5.1.0", "v4.22.z". */
export function fixVersionToClusterId(fixVersion: string): string {
  const m = fixVersion.match(/(\d+)\.(\d+)/);
  if (!m) return fixVersion;
  return `${m[1]}.${m[2]}`;
}

export async function gateTicket(
  ticketKey: string,
  targetFixVersion: string,
  config: SessionConfig,
  cachedClusterEnv?: ClusterEnv,
  allowedStatuses: readonly string[] = VALIDATABLE_BUG_STATUSES,
): Promise<GateResult> {
  const ticket = await getIssue(ticketKey);

  if (!isValidatableBugStatus(ticket.status, allowedStatuses)) {
    return {
      ok: false,
      ticket,
      reason: `Status is ${ticket.status}, expected ${allowedStatuses.join(' or ')}`,
    };
  }

  const runnerEmail = getJiraAuth()?.email;
  if (hasForeignQaContact(ticket, runnerEmail)) {
    const who = ticket.qaContactEmail || ticket.qaContactAccountId || 'another user';
    return {
      ok: false,
      ticket,
      reason: `QA Contact is ${who} (not ${
        runnerEmail || 'JIRA_EMAIL'
      }) — skipping ON_QA agent validation`,
    };
  }

  const clusterEnv = cachedClusterEnv || (await detectClusterEnv(config));

  const prs = await findMergedPrForTicket(ticketKey);
  if (prs.length === 0) {
    return { ok: false, ticket, reason: 'No merged PR found for ticket in kubevirt-plugin' };
  }

  return { ok: true, ticket, prs, clusterEnv };
}
