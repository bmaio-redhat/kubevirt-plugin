import {
  patchConsoleUserSettings,
  patchKubevirtUserSettingsHideWelcomeForUser,
} from '../../src/utils/cluster-oc';
import { EnvVariables } from '../../src/utils/env-variables';

import { evalInBrowser } from './browser-session';
import { ensureKubeadminOcSession } from './nonpriv-auth';
import { consoleSettingsKey } from './sidebar';

/**
 * Hide virtualization welcome modal + guided tour for the UI user (and kube-admin)
 * via kubeadmin oc — works for admin and non-priv / read-only lanes.
 */
export function ensureWelcomeHiddenViaOc(uiUsername: string): void {
  const kubePath = ensureKubeadminOcSession();
  const user = uiUsername || EnvVariables.username || 'kubeadmin';
  // Console CM key for kubeadmin is kube-admin; OpenShift User name is often kubeadmin.
  const consoleKey = consoleSettingsKey(user);
  try {
    patchKubevirtUserSettingsHideWelcomeForUser(kubePath, user, EnvVariables.cnvNamespace);
    patchConsoleUserSettings(kubePath, consoleKey);
  } catch (err) {
    console.error(`[on-qa] welcome oc patch failed for ${user}:`, (err as Error).message);
  }
  if (consoleKey !== user) {
    try {
      patchKubevirtUserSettingsHideWelcomeForUser(kubePath, consoleKey, EnvVariables.cnvNamespace);
      patchConsoleUserSettings(kubePath, consoleKey);
    } catch {
      /* best-effort */
    }
  }
}

/** Best-effort UI dismiss if the welcome modal still appears after login. */
export function dismissWelcomeModalViaUi(browserSession: string): boolean {
  const script = `(() => {
    const modal = document.querySelector('[data-test="welcome-modal"]');
    if (!modal) return 'absent';
    const cb = document.querySelector('#welcome-modal-checkbox');
    if (cb instanceof HTMLInputElement && !cb.checked) cb.click();
    const close =
      modal.querySelector('[aria-label="Welcome modal"] .pf-v6-c-modal-box__close button') ||
      modal.querySelector('.pf-v6-c-modal-box__close button') ||
      modal.querySelector('[aria-label="Close"]');
    if (close instanceof HTMLElement) {
      close.click();
      return 'closed';
    }
    return 'visible-no-close';
  })()`;

  const out = evalInBrowser(browserSession, script);
  return /absent|closed/i.test(out);
}
