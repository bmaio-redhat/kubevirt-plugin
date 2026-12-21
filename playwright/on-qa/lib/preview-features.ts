import { execFileSync } from 'node:child_process';

import { EnvVariables } from '../../src/utils/env-variables';

import type { ClusterEnv } from './cluster-version';
import { ensureKubeadminOcSession } from './nonpriv-auth';

const FEATURES_CM_NAME = 'kubevirt-ui-features';
const PASST_ANNOTATION = 'kubevirt.kubevirt.io/passt';
const KUBEVIRT_JSONPATCH_ANNOTATION = 'kubevirt.kubevirt.io/jsonpatch';
const TEMPLATE_FEATURE_GATE_PATCH = {
  op: 'add',
  path: '/spec/configuration/developerConfiguration/featureGates/-',
  value: 'Template',
};

type VersionFeatureProfile = {
  label: string;
  configMapFlags: Record<string, string>;
  enablePasst: boolean;
  enableTemplateGate: boolean;
};

function parseMajorMinor(raw?: string): { major: number; minor: number } | null {
  const m = String(raw || '').match(/(?:^|[^\d])(\d+)\.(\d+)(?!\d)/);
  if (!m) return null;
  return { major: parseInt(m[1], 10), minor: parseInt(m[2], 10) };
}

/**
 * Match the release-branch preview feature matrix (4.17 → 5.x/main) used by
 * Playwright global setup (`setup-rules.ts`) and `PreviewFeaturesTab`.
 */
export function resolvePreviewFeatureProfile(versionHint?: string): VersionFeatureProfile {
  const ver = parseMajorMinor(versionHint);
  if (ver && ver.major === 4 && ver.minor <= 17) {
    return {
      label: '4.17',
      configMapFlags: { treeView: 'true' },
      enablePasst: false,
      enableTemplateGate: false,
    };
  }
  if (ver && ver.major === 4 && ver.minor === 18) {
    return {
      label: '4.18',
      configMapFlags: { treeView: 'true', treeViewFolders: 'true' },
      enablePasst: false,
      enableTemplateGate: false,
    };
  }
  if (ver && ver.major === 4 && ver.minor === 19) {
    return {
      label: '4.19',
      configMapFlags: { treeViewFolders: 'true', advancedSearch: 'true' },
      enablePasst: false,
      enableTemplateGate: false,
    };
  }
  if (ver && ver.major === 4 && ver.minor <= 21) {
    return {
      label: `4.${ver.minor}`,
      configMapFlags: {
        treeViewFolders: 'true',
        kubevirtCrossClusterMigration: 'true',
        advancedCDROMFeatures: 'true',
      },
      enablePasst: true,
      enableTemplateGate: false,
    };
  }
  if (ver && ver.major === 4 && ver.minor === 22) {
    return {
      label: '4.22',
      configMapFlags: {
        treeViewFolders: 'true',
        vmTemplates: 'true',
        disabledInstanceTypeFamilies: '[]',
      },
      enablePasst: true,
      enableTemplateGate: true,
    };
  }

  return {
    label: ver ? `${ver.major}.${ver.minor}` : 'latest',
    configMapFlags: {
      treeViewFolders: 'true',
      vmTemplates: 'true',
      controlDefaultVirtualizationPermissions: 'true',
      disabledInstanceTypeFamilies: '[]',
    },
    enablePasst: true,
    enableTemplateGate: true,
  };
}

function runOcJson(argv: string[], timeoutMs = 20_000): string {
  return execFileSync('oc', argv, {
    encoding: 'utf-8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function resolveCnvNamespace(): string {
  return EnvVariables.cnvNamespace || 'openshift-cnv';
}

function ensureUiFeaturesConfigMapEnabled(ns: string, desired: Record<string, string>): string[] {
  const enabled: string[] = [];

  let existing: { data?: Record<string, string> } | null = null;
  try {
    const raw = runOcJson(['get', 'configmap', FEATURES_CM_NAME, '-n', ns, '-o', 'json']);
    existing = JSON.parse(raw) as { data?: Record<string, string> };
  } catch {
    existing = null;
  }

  if (!existing) {
    const literals = Object.entries(desired).map(([k, v]) => `--from-literal=${k}=${v}`);
    runOcJson(['create', 'configmap', FEATURES_CM_NAME, '-n', ns, ...literals]);
    return Object.keys(desired);
  }

  const patchData: Record<string, string> = {};
  for (const [k, v] of Object.entries(desired)) {
    if (existing.data?.[k] !== v) {
      patchData[k] = v;
      enabled.push(k);
    }
  }
  if (enabled.length > 0) {
    runOcJson([
      'patch',
      'configmap',
      FEATURES_CM_NAME,
      '-n',
      ns,
      '--type=merge',
      '-p',
      JSON.stringify({ data: patchData }),
    ]);
  }
  return enabled;
}

type JsonPatchOp = { op?: string; path?: string; value?: unknown };

function hasTemplatePatch(ops: JsonPatchOp[]): boolean {
  return ops.some(
    (p) =>
      p?.op === TEMPLATE_FEATURE_GATE_PATCH.op &&
      p?.path === TEMPLATE_FEATURE_GATE_PATCH.path &&
      p?.value === TEMPLATE_FEATURE_GATE_PATCH.value,
  );
}

function isTemplateActiveInKubeVirt(ns: string): boolean {
  try {
    const raw = runOcJson(['get', 'kubevirt.kubevirt.io', '-n', ns, '-o', 'json']);
    const list = JSON.parse(raw) as {
      items?: Array<{
        spec?: { configuration?: { developerConfiguration?: { featureGates?: string[] } } };
      }>;
    };
    const gates = list.items?.[0]?.spec?.configuration?.developerConfiguration?.featureGates;
    return Array.isArray(gates) && gates.includes('Template');
  } catch {
    return false;
  }
}

function ensureHyperConvergedPreviewFeatures(
  ns: string,
  profile: VersionFeatureProfile,
): {
  found: boolean;
  namespace: string;
  enabled: string[];
  waitForTemplateCrd: boolean;
} {
  const enabled: string[] = [];
  let waitForTemplateCrd = false;

  let hcoList: {
    items?: Array<{
      apiVersion?: string;
      metadata?: { name?: string; namespace?: string; annotations?: Record<string, string> };
    }>;
  } = {};
  try {
    const raw = runOcJson(['get', 'hyperconverged.hco.kubevirt.io', '-n', ns, '-o', 'json']);
    hcoList = JSON.parse(raw) as typeof hcoList;
  } catch {
    hcoList = {};
  }

  if (!hcoList.items?.length) {
    try {
      const rawAll = runOcJson(['get', 'hyperconverged.hco.kubevirt.io', '-A', '-o', 'json']);
      hcoList = JSON.parse(rawAll) as typeof hcoList;
    } catch {
      return { found: false, namespace: ns, enabled, waitForTemplateCrd };
    }
  }

  const hco = hcoList.items?.[0];
  const hcoName = hco?.metadata?.name;
  const hcoNs = hco?.metadata?.namespace || ns;
  if (!hcoName) return { found: false, namespace: ns, enabled, waitForTemplateCrd };

  const annotations = hco.metadata?.annotations;
  const hasAnnotations = Boolean(annotations && Object.keys(annotations).length > 0);
  const jsonPatchOps: Array<{ op: 'add' | 'replace'; path: string; value: unknown }> = [];

  if (!hasAnnotations) {
    jsonPatchOps.push({ op: 'add', path: '/metadata/annotations', value: {} });
  }

  if (profile.enablePasst && annotations?.[PASST_ANNOTATION] !== 'true') {
    jsonPatchOps.push({
      op: annotations && PASST_ANNOTATION in annotations ? 'replace' : 'add',
      path: `/metadata/annotations/${PASST_ANNOTATION.replace(/\//g, '~1')}`,
      value: 'true',
    });
    enabled.push('passtUDNNetwork');
  }

  if (profile.enableTemplateGate) {
    let ops: JsonPatchOp[] = [];
    try {
      const parsed = annotations?.[KUBEVIRT_JSONPATCH_ANNOTATION]
        ? JSON.parse(annotations[KUBEVIRT_JSONPATCH_ANNOTATION])
        : [];
      if (Array.isArray(parsed)) ops = parsed as JsonPatchOp[];
    } catch {
      ops = [];
    }

    if (!hasTemplatePatch(ops) && !isTemplateActiveInKubeVirt(hcoNs)) {
      ops.push(TEMPLATE_FEATURE_GATE_PATCH);
      jsonPatchOps.push({
        op: annotations && KUBEVIRT_JSONPATCH_ANNOTATION in annotations ? 'replace' : 'add',
        path: `/metadata/annotations/${KUBEVIRT_JSONPATCH_ANNOTATION.replace(/\//g, '~1')}`,
        value: JSON.stringify(ops),
      });
      enabled.push('vmTemplates(TemplateGate)');
      waitForTemplateCrd = true;
    }
  }

  if (jsonPatchOps.length > (hasAnnotations ? 0 : 1)) {
    runOcJson([
      'patch',
      'hyperconverged.hco.kubevirt.io',
      hcoName,
      '-n',
      hcoNs,
      '--type=json',
      '-p',
      JSON.stringify(jsonPatchOps),
    ]);
  }

  return { found: true, namespace: hcoNs, enabled, waitForTemplateCrd };
}

function waitForCrd(crdName: string, timeoutMs = 15_000): boolean {
  const deadline = Date.now() + timeoutMs;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    try {
      runOcJson(['get', 'crd', crdName, '-o', 'name'], 5_000);
      return true;
    } catch {
      Atomics.wait(sleeper, 0, 0, 2_000);
    }
  }
  return false;
}

const completedPreviewProfiles = new Set<string>();

/**
 * Enable all CNV Preview features matching the cluster / target release version (4.17 → 5.x/main)
 * via kubeadmin `oc` before browser validation begins (idempotent per process/version).
 */
export function ensureAllPreviewFeaturesEnabled(options?: {
  fixVersion?: string;
  clusterEnv?: ClusterEnv;
  onEvent?: (msg: string) => void;
}): void {
  const log = options?.onEvent || (() => undefined);
  const versionHint =
    options?.fixVersion ||
    options?.clusterEnv?.cnv?.full ||
    options?.clusterEnv?.cnvLabel ||
    options?.clusterEnv?.ocpLabel ||
    undefined;
  const profile = resolvePreviewFeatureProfile(versionHint);
  if (completedPreviewProfiles.has(profile.label)) {
    return;
  }
  const ns = resolveCnvNamespace();

  try {
    ensureKubeadminOcSession();
  } catch (err) {
    log(`Preview features pre-flight skipped (oc auth unavailable: ${(err as Error).message})`);
    return;
  }

  const enabledAll: string[] = [];
  let targetNs = ns;
  let hcoFound = false;
  let shouldWaitTemplateCrd = false;

  if (profile.enablePasst || profile.enableTemplateGate) {
    try {
      const hcoRes = ensureHyperConvergedPreviewFeatures(ns, profile);
      hcoFound = hcoRes.found;
      targetNs = hcoRes.namespace;
      enabledAll.push(...hcoRes.enabled);
      shouldWaitTemplateCrd = hcoRes.waitForTemplateCrd;
    } catch (err) {
      log(
        `Warning: failed to patch HyperConverged preview features in ${ns}: ${
          (err as Error).message
        }`,
      );
    }
  }

  try {
    enabledAll.push(...ensureUiFeaturesConfigMapEnabled(targetNs, profile.configMapFlags));
  } catch (err) {
    log(`Warning: failed to patch ${FEATURES_CM_NAME} in ${targetNs}: ${(err as Error).message}`);
  }

  if (shouldWaitTemplateCrd) {
    const ready = waitForCrd('virtualmachinetemplates.template.kubevirt.io', 15_000);
    log(
      ready
        ? 'VirtualMachineTemplate CRD (template.kubevirt.io) is ready'
        : 'VirtualMachineTemplate CRD did not register within 15s (continuing)',
    );
  }

  if (enabledAll.length > 0) {
    completedPreviewProfiles.add(profile.label);
    log(`Enabled CNV preview features (${profile.label}, ${targetNs}): ${enabledAll.join(', ')}`);
  } else if (hcoFound || (!profile.enablePasst && !profile.enableTemplateGate)) {
    completedPreviewProfiles.add(profile.label);
    log(`All CNV preview features already enabled (${profile.label}, ${targetNs})`);
  } else {
    log(`Warning: HyperConverged CR not found via oc in ${ns}`);
  }
}
