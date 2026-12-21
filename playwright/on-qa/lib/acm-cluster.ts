/**
 * ACM / Fleet Virtualization awareness for ON_QA — when the cluster under test
 * has ACM, the agent must use Fleet Virtualization + hub (not a managed spoke).
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { GithubPrDetails } from './github-client';
import type { JiraBug } from './jira-client';

/** Bound playwright-cli without importing browser-session (avoids cycle with rewritePath). */
function cli(browserSession: string, argv: string[], timeoutMs = 60_000): string {
  try {
    return execFileSync('playwright-cli', [`-s=${browserSession}`, ...argv], {
      encoding: 'utf-8',
      timeout: timeoutMs,
      cwd: process.cwd(),
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const error = err as { stderr?: string; stdout?: string; message: string };
    return `Error: ${(error.stderr || error.stdout || error.message || '').trim()}`;
  }
}

export type AcmClusterInfo = {
  enabled: boolean;
  /** Hub ManagedCluster name (often `local-cluster`). */
  hubClusterName: string;
  /** Spoke ManagedCluster names currently on the hub (excludes hub). */
  spokeClusterNames?: string[];
};

const DEFAULT_HUB = 'local-cluster';
const DEFAULT_MOCK_SPOKES = ['onqa-spoke-east', 'onqa-spoke-west'];

/** Ticket/PR text that needs spoke ManagedClusters visible in the UI. */
const MANAGED_CLUSTER_MENTION =
  /\bmanaged\s+clusters?\b|\bspoke\s+clusters?\b|\bremote\s+clusters?\b/i;

function envForcedAcm(): boolean {
  const raw = process.env.ON_ACM || process.env.ON_QA_ACM_CLUSTER || '';
  return raw === '1' || raw.toLowerCase() === 'true';
}

function envHubOverride(): string | null {
  const h = (process.env.ON_QA_ACM_HUB || process.env.ACM_HUB_CLUSTER || '').trim();
  return h || null;
}

function envMockManagedClustersDisabled(): boolean {
  const raw = process.env.ON_QA_MOCK_MANAGED_CLUSTERS || '';
  return raw === '0' || raw.toLowerCase() === 'false' || raw.toLowerCase() === 'off';
}

function envMockSpokeNames(): string[] {
  const raw = (process.env.ON_QA_MOCK_SPOKE_CLUSTERS || '').trim();
  if (!raw) return DEFAULT_MOCK_SPOKES;
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

type ManagedClusterMeta = {
  metadata?: { name?: string; labels?: Record<string, string> };
  status?: { conditions?: Array<{ type?: string; status?: string }> };
};

/** Fleet UI only surfaces Available ManagedClusters in the Cluster filter/tree. */
export function isManagedClusterAvailable(item: ManagedClusterMeta): boolean {
  return (item.status?.conditions || []).some(
    (c) => c.type === 'ManagedClusterConditionAvailable' && c.status === 'True',
  );
}

/** Resolve hub name from ManagedCluster list JSON (local-cluster label preferred). */
export function pickHubClusterName(managedClustersJson: string): string | null {
  try {
    const parsed = JSON.parse(managedClustersJson) as {
      items?: ManagedClusterMeta[];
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

/** Spoke names = ManagedClusters except the hub (optionally Available-only, matching Fleet UI). */
export function listSpokeClusterNames(
  managedClustersJson: string,
  hubName: string,
  options?: { availableOnly?: boolean },
): string[] {
  try {
    const parsed = JSON.parse(managedClustersJson) as { items?: ManagedClusterMeta[] };
    const hub = hubName.trim().toLowerCase();
    return (parsed.items || [])
      .filter((i) => {
        const n = i.metadata?.name || '';
        if (!n || n.toLowerCase() === hub) return false;
        return options?.availableOnly ? isManagedClusterAvailable(i) : true;
      })
      .map((i) => i.metadata!.name!);
  } catch {
    return [];
  }
}

function getManagedClustersJsonViaOc(): string | null {
  try {
    return execFileSync('oc', ['get', 'managedcluster', '-o', 'json'], {
      encoding: 'utf-8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
  } catch {
    return null;
  }
}

/** True when Jira summary/description or PR title/body mention managed/spoke clusters. */
export function ticketMentionsManagedClusters(
  ticket: Pick<JiraBug, 'summary' | 'description'>,
  prs: GithubPrDetails[] = [],
): { required: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const haystacks: Array<{ label: string; text: string }> = [
    { label: 'jira summary', text: ticket.summary || '' },
    { label: 'jira description', text: ticket.description || '' },
  ];
  for (const pr of prs) {
    haystacks.push({ label: `PR #${pr.number} title`, text: pr.title || '' });
    haystacks.push({ label: `PR #${pr.number} body`, text: pr.body || '' });
  }
  for (const { label, text } of haystacks) {
    const m = text.match(MANAGED_CLUSTER_MENTION);
    if (m) reasons.push(`${label}: matched "${m[0]}"`);
  }
  return { required: reasons.length > 0, reasons };
}

type MockClusterSpec = { name: string; isHub?: boolean; consoleUrl?: string };

/** Build a ManagedClusterList JSON the Fleet dropdown accepts (proxy label + Available). */
export function buildMockManagedClusterListJson(
  hub: string,
  spokes: string[],
  options?: { consoleBase?: string },
): string {
  const base = (
    options?.consoleBase || 'https://console-openshift-console.apps.example.com'
  ).replace(/\/$/, '');
  const specs: MockClusterSpec[] = [
    { name: hub, isHub: true, consoleUrl: base },
    ...spokes.map((name) => ({
      name,
      consoleUrl: `${base.replace(/\/\/console-/, `//console-${name}-`)}`,
    })),
  ];
  const items = specs.map((spec) => ({
    apiVersion: 'clusterview.open-cluster-management.io/v1',
    kind: 'ManagedCluster',
    metadata: {
      name: spec.name,
      labels: {
        ...(spec.isHub ? { 'local-cluster': 'true' } : {}),
        'feature.open-cluster-management.io/addon-cluster-proxy': 'available',
        'cluster.open-cluster-management.io/clusterset': 'default',
      },
    },
    status: {
      conditions: [{ type: 'ManagedClusterConditionAvailable', status: 'True' }],
      clusterClaims: [
        {
          name: 'consoleurl.cluster.open-cluster-management.io',
          value: spec.consoleUrl || base,
        },
      ],
    },
  }));
  return JSON.stringify({
    apiVersion: 'clusterview.open-cluster-management.io/v1',
    kind: 'ManagedClusterList',
    metadata: { resourceVersion: '1' },
    items,
  });
}

/**
 * When ACM hub has no spoke ManagedClusters but the ticket needs them, install
 * playwright-cli network mocks so the Cluster dropdown shows fake spokes.
 */
export function maybeInstallManagedClusterUiMock(
  browserSession: string,
  options: {
    hubClusterName: string;
    ticket: Pick<JiraBug, 'summary' | 'description'>;
    prs?: GithubPrDetails[];
    consoleUrl?: string;
    onEvent?: (msg: string) => void;
  },
): { installed: boolean; spokeNames: string[]; detail: string } {
  const log = options.onEvent || (() => undefined);
  if (envMockManagedClustersDisabled()) {
    return {
      installed: false,
      spokeNames: [],
      detail: 'disabled via ON_QA_MOCK_MANAGED_CLUSTERS=0',
    };
  }

  const mention = ticketMentionsManagedClusters(options.ticket, options.prs || []);
  if (!mention.required) {
    return {
      installed: false,
      spokeNames: [],
      detail: 'ticket does not mention managed/spoke clusters',
    };
  }

  const liveJson = getManagedClustersJsonViaOc();
  const hub = options.hubClusterName || DEFAULT_HUB;
  // Match Fleet UI: unavailable spokes (lease stopped / Unknown) do not appear in Cluster filter.
  const liveSpokes = liveJson ? listSpokeClusterNames(liveJson, hub, { availableOnly: true }) : [];
  if (liveSpokes.length > 0) {
    return {
      installed: false,
      spokeNames: liveSpokes,
      detail: `hub already has ${liveSpokes.length} Available spoke(s): ${liveSpokes
        .slice(0, 5)
        .join(', ')}`,
    };
  }

  const mockSpokes = envMockSpokeNames().filter((n) => n.toLowerCase() !== hub.toLowerCase());
  if (mockSpokes.length === 0) {
    return { installed: false, spokeNames: [], detail: 'no mock spoke names configured' };
  }

  const listJson = buildMockManagedClusterListJson(hub, mockSpokes, {
    consoleBase: options.consoleUrl,
  });
  // Write run-code snippet to a temp file (avoids shell escaping of large JSON).
  const scriptPath = path.join(
    os.tmpdir(),
    `onqa-mc-mock-${browserSession.replace(/[^\w.-]+/g, '_')}.js`,
  );
  const script = `async (page) => {
  const LIST = ${listJson};
  const match = (url) =>
    /\\/apis\\/(clusterview|cluster)\\.open-cluster-management\\.io\\/v1\\/managedclusters/.test(
      String(url),
    );
  await page.route(match, async (route) => {
    const u = route.request().url();
    if (/[?&]watch=true\\b/.test(u)) {
      const lines =
        (LIST.items || [])
          .map((obj) => JSON.stringify({ type: 'ADDED', object: obj }))
          .join('\\n') + '\\n';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: lines,
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(LIST),
    });
  });
  return { mocked: true, spokes: ${JSON.stringify(mockSpokes)} };
}`;
  fs.writeFileSync(scriptPath, script, 'utf-8');

  const routeOut = cli(browserSession, ['run-code', '--filename', scriptPath], 60_000);
  if (routeOut.startsWith('Error:')) {
    return {
      installed: false,
      spokeNames: [],
      detail: `run-code failed: ${routeOut.slice(0, 200)}`,
    };
  }
  cli(browserSession, ['reload'], 90_000);
  process.env.ON_QA_ACM_MOCK_SPOKES = mockSpokes.join(',');
  const detail = `mocked spokes [${mockSpokes.join(', ')}] (${mention.reasons
    .slice(0, 2)
    .join('; ')})`;
  log(`ACM UI mock: hub had no spokes — ${detail}`);
  return { installed: true, spokeNames: mockSpokes, detail };
}

/**
 * Detect ACM on the cluster under test (env force or ManagedCluster CRD present).
 * Sets ON_QA_ACM_ACTIVE / ON_QA_ACM_HUB for goto rewriting.
 */
export function detectAcmCluster(): AcmClusterInfo {
  const forced = envForcedAcm();
  const hubOverride = envHubOverride();
  const liveJson = getManagedClustersJsonViaOc();
  const hubFromOc = liveJson ? pickHubClusterName(liveJson) : null;

  if (forced || hubFromOc) {
    const hub = hubOverride || hubFromOc || DEFAULT_HUB;
    process.env.ON_QA_ACM_ACTIVE = '1';
    process.env.ON_QA_ACM_HUB = hub;
    const spokes = liveJson ? listSpokeClusterNames(liveJson, hub) : [];
    return { enabled: true, hubClusterName: hub, spokeClusterNames: spokes };
  }

  delete process.env.ON_QA_ACM_ACTIVE;
  // Keep ON_QA_ACM_HUB if user set it, but don't activate rewrite without ACM
  return { enabled: false, hubClusterName: hubOverride || DEFAULT_HUB, spokeClusterNames: [] };
}

export function isAcmClusterActive(): boolean {
  return process.env.ON_QA_ACM_ACTIVE === '1' || envForcedAcm();
}

export function getAcmHubClusterName(): string {
  return process.env.ON_QA_ACM_HUB?.trim() || envHubOverride() || DEFAULT_HUB;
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
  /** When set, Cluster dropdown is UI-mocked (hub had no real spokes). */
  mockedSpokeNames?: string[];
}): string {
  const hub = options.hubClusterName || DEFAULT_HUB;
  const ns = options.testNamespace || 'pw-test-ns';
  const mocked = options.mockedSpokeNames?.filter(Boolean) || [];
  const mockNote =
    mocked.length > 0
      ? [
          `## ACM spoke UI mock (hub had no real ManagedClusters)`,
          `Cluster dropdown includes mocked spokes: ${mocked.join(
            ', ',
          )} (network mock — not real clusters).`,
          'Use them only when STR requires selecting / comparing managed clusters. Prefer hub for default validation.',
          'Note in verdict: "Adjusted for cluster: mocked managed clusters in UI".',
        ]
      : [];
  return [
    '## ACM / Fleet Virtualization (cluster under test has ACM)',
    'Use Fleet Virtualization for ALL tickets on this cluster — even if the bug is not ACM-specific.',
    `1) Perspective switcher → select **Fleet Virtualization** (not plain "Virtualization")`,
    `2) Cluster dropdown [data-test="cluster-dropdown-menu-toggle"] → select hub **${hub}** (local-cluster / hub). Never pick a managed/spoke cluster unless STR explicitly requires it.`,
    `3) Prefer fleet URLs, e.g. /fleet-virtualization/kubevirt.io~v1~VirtualMachine/cluster/${hub}/ns/${ns}`,
    '4) goto of /k8s/ns/... is auto-rewritten to fleet+hub when ACM is active; if you land on All clusters or a spoke, switch Cluster dropdown back to the hub.',
    '5) In submit_verdict note: "Adjusted for cluster: Fleet Virtualization / hub ' + hub + '"',
    ...mockNote,
  ].join('\n');
}
