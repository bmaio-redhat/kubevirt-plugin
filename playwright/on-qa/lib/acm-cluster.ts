/**
 * ACM / Fleet Virtualization awareness for ON_QA — when the cluster under test
 * has ACM, the agent must use Fleet Virtualization + hub (not a managed spoke).
 */

import { execFileSync } from 'node:child_process';

export type AcmClusterInfo = {
  enabled: boolean;
  /** Hub ManagedCluster name (often `local-cluster`). */
  hubClusterName: string;
};

const DEFAULT_HUB = 'local-cluster';

function envForcedAcm(): boolean {
  const raw = process.env.ON_ACM || process.env.ON_QA_ACM_CLUSTER || '';
  return raw === '1' || raw.toLowerCase() === 'true';
}

function envHubOverride(): string | null {
  const h = (process.env.ON_QA_ACM_HUB || process.env.ACM_HUB_CLUSTER || '').trim();
  return h || null;
}

/** Resolve hub name from ManagedCluster list JSON (local-cluster label preferred). */
export function pickHubClusterName(managedClustersJson: string): string | null {
  try {
    const parsed = JSON.parse(managedClustersJson) as {
      items?: Array<{ metadata?: { name?: string; labels?: Record<string, string> } }>;
    };
    const items = parsed.items || [];
    if (items.length === 0) return null;
    const byLabel = items.find((i) => i.metadata?.labels?.['local-cluster'] === 'true');
    if (byLabel?.metadata?.name) return byLabel.metadata.name;
    const byName = items.find((i) => i.metadata?.name === 'local-cluster');
    if (byName?.metadata?.name) return byName.metadata.name;
    return items[0]?.metadata?.name || null;
  } catch {
    return null;
  }
}

function detectHubViaOc(): string | null {
  try {
    const out = execFileSync('oc', ['get', 'managedcluster', '-o', 'json'], {
      encoding: 'utf-8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    return pickHubClusterName(out);
  } catch {
    return null;
  }
}

/**
 * Detect ACM on the cluster under test (env force or ManagedCluster CRD present).
 * Sets ON_QA_ACM_ACTIVE / ON_QA_ACM_HUB for goto rewriting.
 */
export function detectAcmCluster(): AcmClusterInfo {
  const forced = envForcedAcm();
  const hubOverride = envHubOverride();
  const hubFromOc = detectHubViaOc();

  if (forced || hubFromOc) {
    const hub = hubOverride || hubFromOc || DEFAULT_HUB;
    process.env.ON_QA_ACM_ACTIVE = '1';
    process.env.ON_QA_ACM_HUB = hub;
    return { enabled: true, hubClusterName: hub };
  }

  delete process.env.ON_QA_ACM_ACTIVE;
  // Keep ON_QA_ACM_HUB if user set it, but don't activate rewrite without ACM
  return { enabled: false, hubClusterName: hubOverride || DEFAULT_HUB };
}

export function isAcmClusterActive(): boolean {
  return process.env.ON_QA_ACM_ACTIVE === '1' || envForcedAcm();
}

export function getAcmHubClusterName(): string {
  return (
    process.env.ON_QA_ACM_HUB?.trim() ||
    envHubOverride() ||
    DEFAULT_HUB
  );
}

/**
 * Rewrite classic Virtualization paths to Fleet Virtualization scoped to the hub.
 * /k8s/ns/{ns}/{resource...} → /fleet-virtualization/{resource...}/cluster/{hub}/ns/{ns}
 */
export function rewritePathForAcmFleet(pathOrUrl: string, hub = getAcmHubClusterName()): string {
  if (!pathOrUrl || !isAcmClusterActive()) return pathOrUrl;

  let pathPart = pathOrUrl;
  let origin = '';
  try {
    if (/^https?:\/\//i.test(pathOrUrl)) {
      const u = new URL(pathOrUrl);
      origin = `${u.protocol}//${u.host}`;
      pathPart = `${u.pathname}${u.search}${u.hash}`;
    }
  } catch {
    return pathOrUrl;
  }

  if (pathPart.startsWith('/fleet-virtualization')) {
    return pathOrUrl;
  }

  // /k8s/ns/{ns}/{rest}
  const nsMatch = pathPart.match(/^\/k8s\/ns\/([^/]+)\/(.+)$/);
  if (nsMatch) {
    const ns = nsMatch[1];
    const rest = nsMatch[2].replace(/\/$/, '');
    const fleet = `/fleet-virtualization/${rest}/cluster/${hub}/ns/${ns}`;
    return origin ? `${origin}${fleet}` : fleet;
  }

  // /k8s/all-namespaces/{rest}
  const allNs = pathPart.match(/^\/k8s\/all-namespaces\/(.+)$/);
  if (allNs) {
    const rest = allNs[1].replace(/\/$/, '');
    const fleet = `/fleet-virtualization/${rest}/cluster/${hub}/all-namespaces`;
    return origin ? `${origin}${fleet}` : fleet;
  }

  return pathOrUrl;
}

export function formatAcmFleetGuide(options: {
  hubClusterName: string;
  testNamespace?: string;
}): string {
  const hub = options.hubClusterName || DEFAULT_HUB;
  const ns = options.testNamespace || 'pw-test-ns';
  return [
    '## ACM / Fleet Virtualization (cluster under test has ACM)',
    'Use Fleet Virtualization for ALL tickets on this cluster — even if the bug is not ACM-specific.',
    `1) Perspective switcher → select **Fleet Virtualization** (not plain "Virtualization")`,
    `2) Cluster dropdown [data-test="cluster-dropdown-menu-toggle"] → select hub **${hub}** (local-cluster / hub). Never pick a managed/spoke cluster unless STR explicitly requires it.`,
    `3) Prefer fleet URLs, e.g. /fleet-virtualization/kubevirt.io~v1~VirtualMachine/cluster/${hub}/ns/${ns}`,
    '4) goto of /k8s/ns/... is auto-rewritten to fleet+hub when ACM is active; if you land on All clusters or a spoke, switch Cluster dropdown back to the hub.',
    '5) In submit_verdict note: "Adjusted for cluster: Fleet Virtualization / hub ' + hub + '"',
  ].join('\n');
}
