import { execFileSync } from 'node:child_process';

import { EnvVariables } from '../../src/utils/env-variables';

import { executeBoundCommand } from './browser-session';

/** Console / kubevirt user-settings data key for kubeadmin-style users. */
export function consoleSettingsKey(username?: string): string {
  const u = (username || EnvVariables.username || 'kubeadmin').trim();
  if (/^kube:?admin$/i.test(u) || u === 'kubeadmin') return 'kube-admin';
  return u.replace(/[^a-zA-Z0-9._-]/g, '-');
}

function mergePrefs(existing: string | undefined, patch: Record<string, unknown>): string {
  let current: Record<string, unknown> = {};
  try {
    current = existing ? (JSON.parse(existing) as Record<string, unknown>) : {};
  } catch {
    current = {};
  }
  const onboarding = {
    ...((current.onboardingPopoversHidden as Record<string, unknown>) || {}),
    ...((patch.onboardingPopoversHidden as Record<string, unknown>) || {}),
  };
  const navigation = {
    ...((current.navigation as Record<string, unknown>) || {}),
    ...((patch.navigation as Record<string, unknown>) || {}),
  };
  return JSON.stringify({
    ...current,
    ...patch,
    onboardingPopoversHidden: onboarding,
    navigation,
  });
}

function ocCapture(argv: string[], input?: string): { ok: boolean; out: string } {
  try {
    const out = execFileSync('oc', argv, {
      encoding: 'utf-8',
      timeout: 30_000,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      input,
    });
    return { ok: true, out: (out || '').trim() };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message: string };
    return { ok: false, out: (e.stderr || e.stdout || e.message || '').trim() };
  }
}

function patchSettingsConfigMap(
  name: string,
  namespace: string,
  settingsKey: string,
  patch: Record<string, unknown>,
): void {
  const get = ocCapture(['get', 'cm', name, '-n', namespace, '-o', 'json']);
  let cm: {
    apiVersion?: string;
    kind?: string;
    metadata: { name: string; namespace?: string };
    data?: Record<string, string>;
  };

  if (!get.ok || /NotFound/i.test(get.out)) {
    cm = {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name, namespace },
      data: {},
    };
  } else {
    cm = JSON.parse(get.out) as typeof cm;
    cm.data = cm.data || {};
  }

  cm.data = cm.data || {};
  cm.data[settingsKey] = mergePrefs(cm.data[settingsKey], patch);
  const applied = ocCapture(['apply', '-f', '-'], JSON.stringify(cm));
  if (!applied.ok) {
    throw new Error(applied.out || 'oc apply user-settings failed');
  }
}

/**
 * Prefer auto-hide + dismiss nav-collapse onboarding via user-settings ConfigMaps.
 * Creates the CM when missing so first-login noise is avoided.
 */
export function ensureSidebarClosedViaConfigMap(username?: string): void {
  const settingsKey = consoleSettingsKey(username);
  const prefs = {
    onboardingPopoversHidden: {
      catalog: true,
      createProject: true,
      navCollapse: true,
      vmsTab: true,
    },
    navigation: { autoHideNav: true },
    quickStart: { activeQuickStartID: '', dontShowWelcomeModal: true },
  };

  try {
    patchSettingsConfigMap(
      `user-settings-${settingsKey}`,
      'openshift-console-user-settings',
      settingsKey,
      prefs,
    );
  } catch {
    /* best-effort */
  }

  try {
    patchSettingsConfigMap(
      'kubevirt-user-settings',
      EnvVariables.cnvNamespace,
      settingsKey,
      prefs,
    );
  } catch {
    /* optional */
  }
}

/**
 * Collapse the PatternFly page sidebar via the masthead nav toggle if it is open.
 * Returns true when the sidebar appears collapsed afterward.
 */
export function ensureSidebarClosedViaUi(browserSession: string): boolean {
  const script = `(() => {
    const sidebar = document.querySelector('.pf-v6-c-page__sidebar, #page-sidebar');
    if (!sidebar) return 'no-sidebar';
    if (sidebar.classList.contains('pf-m-collapsed')) return 'already-collapsed';
    const toggle = document.querySelector('#nav-toggle, button.pf-v6-c-masthead__toggle, .pf-v6-c-masthead__toggle button');
    if (!toggle) return 'no-toggle';
    toggle.click();
    return sidebar.classList.contains('pf-m-collapsed') ? 'collapsed' : 'clicked';
  })()`;

  const out = executeBoundCommand(
    browserSession,
    `eval ${JSON.stringify(script)}`,
  );
  return /collapsed|already-collapsed|clicked/i.test(out);
}

/** ConfigMap prefs (best-effort) then UI toggle. */
export function ensureSidebarClosed(
  browserSession: string,
  username?: string,
): void {
  try {
    ensureSidebarClosedViaConfigMap(username);
  } catch (err) {
    console.error(`[on-qa] sidebar ConfigMap patch failed:`, (err as Error).message);
  }
  ensureSidebarClosedViaUi(browserSession);
}
