import {
  detectClusterEnv,
  formatClusterEnv,
  versionMatchesCluster,
  type ClusterEnv,
} from './cluster-version';
import { findMergedPrForTicket, type GithubPrSummary } from './github-client';
import { getIssue, type JiraBug } from './jira-client';
import type { SessionConfig } from './types';

export type GateResult =
  | { ok: true; ticket: JiraBug; prs: GithubPrSummary[]; clusterEnv: ClusterEnv }
  | { ok: false; ticket?: JiraBug; reason: string };

/** Extract comparable X.Y from "5.1.0", "CNV v5.1.0", "v4.22.z". */
/** Bypass kubevirt-plugin merged-PR discovery (fix landed in another repo, STR-only validation). */
export function isSkipPrEnabled(flag?: boolean): boolean {
  if (flag) return true;
  const raw = process.env.ON_QA_SKIP_PR || '';
  return raw === '1' || raw.toLowerCase() === 'true';
}


export function fixVersionToClusterId(fixVersion: string): string {
  const m = fixVersion.match(/(\d+)\.(\d+)/);
  if (!m) return fixVersion;
  return `${m[1]}.${m[2]}`;
}

export async function gateTicket(
  ticketKey: string,
  targetFixVersion: string,
  config: SessionConfig,
  options: { skipPr?: boolean } = {},
): Promise<GateResult> {
  const ticket = await getIssue(ticketKey);

  if (ticket.status !== 'ON_QA') {
    return { ok: false, ticket, reason: `Status is ${ticket.status}, expected ON_QA` };
  }

  const targetId = fixVersionToClusterId(targetFixVersion);
  const clusterEnv = await detectClusterEnv(config);
  if (clusterEnv.cnv && !versionMatchesCluster(targetId, clusterEnv.cnv)) {
    return {
      ok: false,
      ticket,
      reason: `Cluster ${formatClusterEnv(
        clusterEnv,
      )} does not match fix version ${targetFixVersion}`,
    };
  }

  const prs = await findMergedPrForTicket(ticketKey);
  if (prs.length === 0) {
    if (isSkipPrEnabled(options.skipPr)) {
      return { ok: true, ticket, prs: [], clusterEnv };
    }
    return { ok: false, ticket, reason: 'No merged PR found for ticket in kubevirt-plugin' };
  }

  return { ok: true, ticket, prs, clusterEnv };
}
