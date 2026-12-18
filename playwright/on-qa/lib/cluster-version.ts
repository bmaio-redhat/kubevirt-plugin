import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  ensureKubeconfigAuthenticated,
  getDefaultKubeconfigPath,
  pinKubeconfigToProcess,
  resolveKubeconfig,
} from '../../src/utils/cluster-oc';
import { EnvVariables } from '../../src/utils/env-variables';

import { detectAcmCluster, type AcmClusterInfo } from './acm-cluster';
import type { SessionConfig } from './types';

export type ClusterCnvVersion = {
  full: string;
  major: number;
  minor: number;
};

/** Labels for reports / Jira, e.g. OCP-5.0.3 and CNV-v5.0.1.rhel9-26 */
export type ClusterEnv = {
  ocpLabel: string | null;
  cnvLabel: string | null;
  cnv: ClusterCnvVersion | null;
  /** Present when the cluster under test has ACM / Fleet Virtualization. */
  acm?: AcmClusterInfo;
};

type HcoCsv = {
  metadata?: {
    name?: string;
    annotations?: Record<string, string>;
  };
  spec?: {
    version?: string;
    relatedImages?: Array<{ name?: string; image?: string }>;
  };
};

function resolveApiUrl(config: SessionConfig): string | null {
  if (EnvVariables.clusterUrl && !EnvVariables.clusterUrl.includes('cluster.local')) {
    return EnvVariables.clusterUrl.replace(/\/$/, '');
  }
  try {
    const url = new URL(config.consoleUrl);
    const appsMarker = '.apps.';
    const appsIdx = url.hostname.indexOf(appsMarker);
    if (appsIdx === -1) return null;
    return `https://api.${url.hostname.slice(appsIdx + appsMarker.length)}:6443`;
  } catch {
    return null;
  }
}

function parseCnvVersion(versionStr: string): ClusterCnvVersion | null {
  const m = versionStr.match(/(\d+)\.(\d+)/);
  if (!m) return null;
  return { full: versionStr, major: parseInt(m[1], 10), minor: parseInt(m[2], 10) };
}

function shortDigest(image: string | undefined): string | null {
  const m = image?.match(/@sha256:([a-f0-9]{12,})/i);
  return m ? m[1].slice(0, 12) : null;
}

function ocEnv(): NodeJS.ProcessEnv {
  return { ...process.env };
}

/** Ensure kubeadmin oc works against the active CLUSTER_URL before version probes. */
function ensureOcSessionForDetect(): boolean {
  process.env.ON_QA_VALIDATE = '1';
  if (!EnvVariables.password) return false;
  const kubePath = resolveKubeconfig() || getDefaultKubeconfigPath();
  fs.mkdirSync(path.dirname(path.resolve(kubePath)), { recursive: true });
  ensureKubeconfigAuthenticated(kubePath);
  pinKubeconfigToProcess(kubePath);
  return true;
}

function catalogIibTag(): string | null {
  try {
    const image = execFileSync(
      'oc',
      [
        'get',
        'catalogsource',
        'hco-catalogsource',
        '-n',
        'openshift-marketplace',
        '-o',
        'jsonpath={.spec.image}',
      ],
      { encoding: 'utf-8', timeout: 10_000, env: ocEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    const m = image.match(/:(iib[:\w.-]+|\d+)$/i) || image.match(/\/(iib:\d+)/i);
    if (m) return m[1].startsWith('iib') ? m[1] : `iib:${m[1]}`;
    // brew.registry.../iib:1258950
    const brew = image.match(/iib:(\d+)/);
    return brew ? `iib:${brew[1]}` : null;
  } catch {
    return null;
  }
}

/**
 * Prefer brew-style CNV-vX.Y.Z.rhel9-N when CSV/name/tags expose it.
 * Otherwise disambiguate with HCO digest and/or catalog IIB id.
 */
export function buildCnvLabel(hco: HcoCsv): string | null {
  const csvName = hco.metadata?.name || '';
  const specVersion = (hco.spec?.version || '').replace(/^v/, '');
  const containerImage =
    hco.metadata?.annotations?.containerImage ||
    hco.spec?.relatedImages?.find((r) =>
      (r.image || r.name || '').includes('hyperconverged-cluster-operator'),
    )?.image;

  const refs = [
    csvName,
    containerImage,
    ...(hco.spec?.relatedImages || []).flatMap((r) => [r.image, r.name]),
  ].filter(Boolean) as string[];

  // 1) CSV already carries brew id: kubevirt-hyperconverged-operator.v5.0.1.rhel9-28
  const fromCsv = csvName.match(/kubevirt-hyperconverged-operator\.(v[\w.-]*rhel9-\d+)/i);
  if (fromCsv) return `CNV-${fromCsv[1]}`;

  // 2) Image tags like :v5.0.1-28 or :v5.0.1.rhel9-28
  for (const ref of refs) {
    const rhel = ref.match(/:v?(\d+\.\d+\.\d+)\.rhel9-(\d+)\b/i);
    if (rhel) return `CNV-v${rhel[1]}.rhel9-${rhel[2]}`;
    if (specVersion) {
      const dash = ref.match(new RegExp(`:v?${specVersion.replace(/\./g, '\\.')}-(\\d+)\\b`));
      if (dash) return `CNV-v${specVersion}.rhel9-${dash[1]}`;
    }
  }

  // 3) Generic CSV / version — add digest + catalog IIB when available for uniqueness
  let base: string | null = null;
  if (csvName.startsWith('kubevirt-hyperconverged-operator.')) {
    base = `CNV-${csvName.slice('kubevirt-hyperconverged-operator.'.length)}`;
  } else if (specVersion) {
    base = `CNV-v${specVersion}`;
  }
  if (!base) return null;

  // Already precise enough
  if (/\.rhel9-\d+/i.test(base)) return base;

  // No brew rhel9-N on this CSV — disambiguate with HCO digest and/or catalog IIB
  const digest = shortDigest(containerImage);
  const iib = catalogIibTag();
  if (digest && iib) return `${base}@${digest}+${iib}`;
  if (digest) return `${base}@${digest}`;
  if (iib) return `${base}+${iib}`;
  return base;
}

function detectOcpViaOc(): string | null {
  try {
    const version = execFileSync(
      'oc',
      ['get', 'clusterversion', 'version', '-o', 'jsonpath={.status.desired.version}'],
      { encoding: 'utf-8', timeout: 15_000, env: ocEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    return version ? `OCP-${version}` : null;
  } catch {
    return null;
  }
}

function detectCnvViaOc(): { label: string | null; parsed: ClusterCnvVersion | null } {
  const cnvNs = EnvVariables.cnvNamespace;
  try {
    const raw = execFileSync('oc', ['get', 'csv', '-n', cnvNs, '-o', 'json'], {
      encoding: 'utf-8',
      timeout: 15_000,
      env: ocEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const data = JSON.parse(raw) as { items?: HcoCsv[] };
    const hco = data.items?.find((i) =>
      i.metadata?.name?.startsWith('kubevirt-hyperconverged-operator'),
    );
    if (!hco) return { label: null, parsed: null };
    const label = buildCnvLabel(hco);
    const parsed = parseCnvVersion(hco.spec?.version || hco.metadata?.name || '');
    return { label, parsed };
  } catch {
    return { label: null, parsed: null };
  }
}

async function detectViaApi(config: SessionConfig): Promise<ClusterEnv> {
  const apiUrl = resolveApiUrl(config);
  if (!apiUrl || !config.token) {
    return { ocpLabel: null, cnvLabel: null, cnv: null };
  }

  const headers: HeadersInit = {
    Accept: 'application/json',
    Authorization: `Bearer ${config.token}`,
  };

  let ocpLabel: string | null = null;
  let cnvLabel: string | null = null;
  let cnv: ClusterCnvVersion | null = null;

  try {
    const res = await fetch(`${apiUrl}/apis/config.openshift.io/v1/clusterversions/version`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) {
      const data = await res.json();
      const version = data.status?.desired?.version as string | undefined;
      if (version) ocpLabel = `OCP-${version}`;
    }
  } catch {
    /* fall through */
  }

  const cnvNs = EnvVariables.cnvNamespace;
  try {
    const res = await fetch(
      `${apiUrl}/apis/operators.coreos.com/v1alpha1/namespaces/${cnvNs}/clusterserviceversions`,
      { headers, signal: AbortSignal.timeout(10000) },
    );
    if (res.ok) {
      const data = await res.json();
      const items = data.items as HcoCsv[];
      const hco = items?.find((i) =>
        i.metadata?.name?.startsWith('kubevirt-hyperconverged-operator'),
      );
      if (hco) {
        cnvLabel = buildCnvLabel(hco);
        cnv = parseCnvVersion(hco.spec?.version || hco.metadata?.name || '');
      }
    }
  } catch {
    /* fall through */
  }

  if (!cnv) {
    try {
      const res = await fetch(
        `${apiUrl}/apis/hco.kubevirt.io/v1beta1/namespaces/${cnvNs}/hyperconvergeds/kubevirt-hyperconverged`,
        { headers, signal: AbortSignal.timeout(10000) },
      );
      if (res.ok) {
        const data = await res.json();
        const version = data.status?.versions?.find(
          (v: { name: string; version: string }) => v.name === 'operator',
        )?.version;
        if (version) {
          cnv = parseCnvVersion(version);
          cnvLabel = cnvLabel || `CNV-v${version.replace(/^v/, '')}`;
        }
      }
    } catch {
      /* give up */
    }
  }

  return { ocpLabel, cnvLabel, cnv };
}

export async function detectClusterEnv(config: SessionConfig): Promise<ClusterEnv> {
  let ocReady = false;
  try {
    ocReady = ensureOcSessionForDetect();
  } catch (err) {
    console.warn(
      `[on-qa] oc login for cluster detection failed (${
        (err as Error).message
      }) — falling back to console/API`,
    );
  }

  let ocpLabel = ocReady ? detectOcpViaOc() : null;
  let viaOc = ocReady ? detectCnvViaOc() : { label: null, parsed: null };

  if (!ocpLabel || !viaOc.label) {
    const viaApi = await detectViaApi(config);
    ocpLabel = ocpLabel || viaApi.ocpLabel;
    viaOc = {
      label: viaOc.label || viaApi.cnvLabel,
      parsed: viaOc.parsed || viaApi.cnv,
    };
  }

  const acm = detectAcmCluster();
  return {
    ocpLabel,
    cnvLabel: viaOc.label,
    cnv: viaOc.parsed,
    ...(acm.enabled ? { acm } : {}),
  };
}

export function formatClusterEnv(env: ClusterEnv): string {
  const base = [env.ocpLabel || 'OCP-unknown', env.cnvLabel || 'CNV-unknown'].join(' / ');
  if (env.acm?.enabled) {
    return `${base} / ACM-hub:${env.acm.hubClusterName}`;
  }
  return base;
}

function normalizeCnvFlagLabel(raw: string): string {
  const trimmed = raw.trim();
  if (/^cnv-/i.test(trimmed)) return trimmed;
  return `CNV-v${trimmed.replace(/^v/i, '')}`;
}

/**
 * Format the Cluster/Version line for Jira & report summaries.
 * When `--cnv-version` is provided (or when cluster CNV detection did not find an operator version),
 * use the specified CNV version and omit the OCP version.
 */
export function formatSummaryClusterLabel(
  env: ClusterEnv,
  cnvVersionFlag?: string,
  fixVersion?: string,
): string {
  const explicit = (cnvVersionFlag || process.env.ON_QA_CNV_VERSION || '').trim();
  if (explicit) return normalizeCnvFlagLabel(explicit);
  if (env.cnvLabel) return formatClusterEnv(env);
  if (fixVersion?.trim()) return normalizeCnvFlagLabel(fixVersion);
  return 'CNV-unknown';
}
