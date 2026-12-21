import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  ensureKubeconfigAuthenticated,
  getDefaultKubeconfigPath,
  pinKubeconfigToProcess,
  redactOcCommand,
  resolveKubeconfig,
  runOcCommand,
} from '../../src/utils/cluster-oc';
import { EnvVariables } from '../../src/utils/env-variables';
import { grantNonPrivClusterRbac } from '../../src/utils/nonpriv-cluster-rbac';
import {
  ensureNonPrivUserExists,
  NONPRIV_IDP_NAME,
  restartOAuthServers,
  waitForOAuthRollout,
} from '../../src/utils/nonpriv-user-setup';
import { MINUTE, SECOND } from '../../src/utils/test-config';

import { detectRequiresNonPriv, type LimitedAuthKind } from './nonpriv-detect';
import type { SessionConfig } from './types';

export { detectRequiresNonPriv };
export type { LimitedAuthKind };

export type AuthMode = {
  nonPriv: boolean;
  /** True when UI user is view-only (read-only ticket wording). */
  readOnly: boolean;
  idp: string;
  username: string;
  password: string;
  testNamespace: string;
  reasons: string[];
};

/**
 * Resolve or create a kubeconfig, then `oc login` as kubeadmin with OPENSHIFT_* credentials.
 * Same pattern as Playwright non-priv global setup — does not require a pre-authed file.
 * Forces oc on even when the shell has IS_LOCAL / SKIP_OC_LOGIN (Playwright local-dev flags).
 */
export function ensureKubeadminOcSession(): string {
  process.env.ON_QA_VALIDATE = '1';
  if (!EnvVariables.password) {
    throw new Error(
      'OPENSHIFT_PASSWORD (or BRIDGE_KUBEADMIN_PASSWORD) is required for kubeadmin oc login',
    );
  }
  const kubePath = resolveKubeconfig() || getDefaultKubeconfigPath();
  fs.mkdirSync(path.dirname(path.resolve(kubePath)), { recursive: true });
  ensureKubeconfigAuthenticated(kubePath);
  pinKubeconfigToProcess(kubePath);
  return kubePath;
}

export function buildAuthMode(
  limited: boolean,
  reasons: string[] = [],
  kind: LimitedAuthKind | null = 'nonpriv',
): AuthMode {
  if (!limited) {
    return {
      nonPriv: false,
      readOnly: false,
      idp: process.env.KUBEADMIN_IDP || 'kube:admin',
      username: EnvVariables.username,
      password: EnvVariables.password,
      testNamespace: EnvVariables.testNamespace,
      reasons,
    };
  }

  const readOnly = kind === 'readonly';
  // Same Playwright test-users identity as NON_PRIV=1 (optional override via READONLY_USERNAME).
  const username =
    (readOnly && (process.env.READONLY_USERNAME || process.env.ON_QA_READONLY_USER)) ||
    EnvVariables.testUsername;

  return {
    nonPriv: true,
    readOnly,
    idp: process.env.TEST_IDP || NONPRIV_IDP_NAME,
    username,
    password: EnvVariables.testUserPassword,
    // Never empty — empty `-n` breaks RBAC grants and fixture project creation.
    testNamespace:
      EnvVariables.testNonprivNamespace || EnvVariables.testNamespace || 'pw-test-nonpriv-ns',
    reasons,
  };
}

/** Create the fixture project/namespace if missing (kept after the run). */
export function ensureTestNamespace(namespace: string, kubePath?: string): void {
  const ns = String(namespace || '').trim();
  if (!ns) {
    throw new Error(
      'ensureTestNamespace: namespace is empty (set TEST_NONPRIV_NS / TEST_NAMESPACE or use isolated pw-onqa-* ns)',
    );
  }
  const kube = kubePath || ensureKubeadminOcSession();
  try {
    runOcCommand(`oc get project ${ns}`, kube, 30 * SECOND);
  } catch {
    runOcCommand(`oc new-project ${ns} --display-name="${ns}"`, kube, MINUTE);
  }
}

/**
 * argv-based oc login into an isolated kubeconfig.
 * Clears env KUBECONFIG so login cannot overwrite the kubeadmin session file.
 */
function ocLoginArgv(
  clusterUrl: string,
  username: string,
  password: string,
  kubeconfigOut: string,
): void {
  const env = { ...process.env, KUBECONFIG: kubeconfigOut };
  try {
    execFileSync(
      'oc',
      [
        'login',
        clusterUrl,
        '-u',
        username,
        '-p',
        password,
        '--insecure-skip-tls-verify=true',
        `--kubeconfig=${kubeconfigOut}`,
      ],
      {
        encoding: 'utf-8',
        timeout: 2 * MINUTE,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    throw new Error(redactOcCommand(e.stderr || e.stdout || e.message || String(err)));
  }
}

/** Prove htpasswd credentials work before spending time on the console UI. */
async function verifyLimitedUserOcLogin(
  username: string,
  password: string,
  kubeadminPath: string,
): Promise<void> {
  const clusterUrl = EnvVariables.clusterUrl;
  let lastErr = '';
  for (let attempt = 1; attempt <= 4; attempt++) {
    const tmp = path.join(os.tmpdir(), `pw-onqa-verify-${Date.now()}-${attempt}.kube`);
    try {
      ocLoginArgv(clusterUrl, username, password, tmp);
      const who = execFileSync('oc', ['whoami', `--kubeconfig=${tmp}`], {
        encoding: 'utf-8',
        timeout: 30_000,
        env: { ...process.env, KUBECONFIG: tmp },
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (who !== username) {
        throw new Error(`oc whoami returned "${who}", expected "${username}"`);
      }
      return;
    } catch (err) {
      lastErr = redactOcCommand((err as Error).message || String(err));
      if (attempt < 4) await new Promise((r) => setTimeout(r, 10_000));
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      // Always restore kubeadmin as the process default after the probe.
      pinKubeconfigToProcess(kubeadminPath);
    }
  }
  throw new Error(
    `test-users login failed for "${username}" after retries (check TEST_PASSWORD / htpasswd): ${lastErr}`,
  );
}

let nonPrivSetupLock: Promise<void> = Promise.resolve();

/**
 * Ensure HTPasswd test IDP user + baseline RBAC exist (reuse existing test IDP when present).
 * IDP reuse never skips RBAC — grants always target the resolved IDP username.
 * Serialized across concurrent ticket workers so OAuth restarts and RBAC grants never race.
 */
export async function prepareNonPrivCluster(auth: AuthMode): Promise<void> {
  const run = nonPrivSetupLock.then(() => prepareNonPrivClusterInner(auth));
  nonPrivSetupLock = run.catch(() => undefined);
  return run;
}

async function prepareNonPrivClusterInner(auth: AuthMode): Promise<void> {
  if (!auth.password) {
    throw new Error(
      'TEST_PASSWORD (or TEST_USER_PASSWORD) is required for non-priv / read-only ON_QA login',
    );
  }
  const kubePath = ensureKubeadminOcSession();

  const { changed, idpName } = ensureNonPrivUserExists(auth.username, auth.password, kubePath);
  auth.idp = idpName;
  if (changed) {
    // Secret apply does not remount into running oauth pods — restart then wait.
    restartOAuthServers(kubePath);
    await waitForOAuthRollout(kubePath);
    // Console OAuth often needs longer than oc login after a rollout.
    await new Promise((r) => setTimeout(r, 35_000));
  } else {
    await waitForOAuthRollout(kubePath, 90_000);
    await new Promise((r) => setTimeout(r, 8_000));
  }

  const testNs =
    String(auth.testNamespace || '').trim() ||
    EnvVariables.testNonprivNamespace ||
    'pw-test-nonpriv-ns';
  auth.testNamespace = testNs;
  ensureTestNamespace(testNs, kubePath);
  await verifyLimitedUserOcLogin(auth.username, auth.password, kubePath);
  // Probe can leave tokens stale — re-assert kubeadmin before RBAC / agent oc.
  ensureKubeconfigAuthenticated(kubePath);
  pinKubeconfigToProcess(kubePath);

  // Always grant — including when the test IDP was reused and htpasswd was unchanged.
  await grantNonPrivClusterRbac({
    kubeconfigPath: kubePath,
    cnvNamespace: EnvVariables.cnvNamespace,
    testNamespace: testNs,
    username: auth.username,
    viewOnly: auth.readOnly,
  });
}

export function applyAuthToSessionConfig(config: SessionConfig, auth: AuthMode): SessionConfig {
  return {
    ...config,
    authMethod: 'credentials',
    username: auth.username,
    password: auth.password,
    idp: auth.idp,
    nonPriv: auth.nonPriv,
  };
}

export function formatAuthModeForPrompt(auth: AuthMode): string {
  if (!auth.nonPriv) {
    return [
      '- Auth: cluster-admin (kube:admin / privileged)',
      '- oc CRUD uses the same kubeadmin kubeconfig as Playwright E2E',
    ].join('\n');
  }
  const shared = [
    '## Non-priv / limited-user split (mandatory)',
    `- UI session ONLY: ${auth.username} via IDP ${auth.idp} — open User menu and confirm before judging Expected. If masthead shows kube:admin / cluster-admin, STOP and BLOCKED (wrong auth).`,
    `- Baseline RBAC for ${auth.username} is already applied (view + kubevirt/CDI/IT + ns admin on ${auth.testNamespace}) even when IDP ${auth.idp} was reused.`,
    `- oc tool ALWAYS runs as kubeadmin (not the UI user). Use oc to apply/remove RoleBindings and \`oc adm policy add-*\` / \`remove-*\` so the UI user matches the ticket's permission gap.`,
    `- Default non-priv grants include cluster \`view\` — if STR needs a user WITHOUT list/get on a resource, remove or replace that grant via oc before opening the UI surface, then reload the page.`,
    `- Example (storage migration plans list denied): oc apply a ClusterRole without migrations.kubevirt.io/multinamespacevirtualmachinestoragemigrationplans list, bind it to ${auth.username}, then \`oc adm policy remove-cluster-role-from-user view ${auth.username}\` (keep compute/VM access the STR still needs). Label Role/RoleBinding with ai-on-qa for cleanup.`,
    `- Never use the UI as kube:admin for this ticket. Never prove RBAC Expected while logged in as admin.`,
    `- Test namespace: ${auth.testNamespace}`,
    `- Detection: ${auth.reasons.slice(0, 5).join('; ') || 'explicit'}`,
  ];
  if (auth.readOnly) {
    return [
      '- Auth: READ-ONLY — HTPasswd test IDP with view-only baseline RBAC',
      `- UI user: ${auth.username} (view permissions only)`,
      ...shared,
      '- Validate view-only / permission-gated UI; do not expect create/edit/delete controls',
    ].join('\n');
  }
  return [
    '- Auth: NON-PRIVILEGED — limited UI user + kubeadmin oc',
    `- UI user: ${auth.username} via IDP ${auth.idp}`,
    ...shared,
    '- Validate permission-gated UI as this user; do not expect cluster-admin-only controls',
  ].join('\n');
}
