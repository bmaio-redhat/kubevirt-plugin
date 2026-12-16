import * as fs from 'node:fs';

import { kubeconfigMatchesClusterUrl } from '../../src/utils/cluster-kubernetes-api';
import { EnvVariables } from '../../src/utils/env-variables';

import type { BrowserEngine, SessionConfig } from './types';

/**
 * Prefer API URL derived from the console host so a stale CLUSTER_URL in `.env`
 * cannot keep oc pointed at a previous UIT cluster after WEB_CONSOLE_URL changes.
 */
export function syncClusterUrlFromConsole(consoleUrl: string): string | null {
  try {
    const url = new URL(consoleUrl);
    const appsMarker = '.apps.';
    const appsIdx = url.hostname.indexOf(appsMarker);
    if (appsIdx === -1) return null;
    const clusterHost = url.hostname.slice(appsIdx + appsMarker.length);
    const api = `https://api.${clusterHost}:6443`;
    const prev = process.env.CLUSTER_URL || process.env.OPENSHIFT_CLUSTER_URL || '';
    if (prev && !prev.includes(clusterHost)) {
      console.warn(`[on-qa] overriding stale CLUSTER_URL (${prev}) to match console → ${api}`);
    }
    process.env.CLUSTER_URL = api;
    delete process.env.OPENSHIFT_CLUSTER_URL;
    if (
      process.env.KUBECONFIG &&
      (!fs.existsSync(process.env.KUBECONFIG) ||
        !kubeconfigMatchesClusterUrl(process.env.KUBECONFIG, api))
    ) {
      console.warn(
        `[on-qa] clearing stale KUBECONFIG (${process.env.KUBECONFIG}) that does not match ${api}`,
      );
      delete process.env.KUBECONFIG;
    }
    return api;
  } catch {
    return null;
  }
}

/** Default EnMaaS model for every role when env overrides are unset. */
export const DEFAULT_ENMAAS_MODEL =
  'rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4';

export type EnmaasEnv = {
  consoleUrl: string;
  enmaasBaseUrl: string;
  enmaasApiKey: string;
  enmaasModel: string;
  enmaasPlannerModel: string;
  enmaasOperatorModel: string;
  enmaasCriticModel: string;
};

export function getJiraAuth(): { email: string; token: string; baseUrl: string } | null {
  const email = process.env.JIRA_EMAIL || '';
  const token = process.env.JIRA_API_TOKEN || '';
  if (!email || !token) return null;
  return {
    email,
    token,
    baseUrl: (process.env.JIRA_BASE_URL || 'https://redhat.atlassian.net').replace(/\/$/, ''),
  };
}

export function getEnvDefaults(): EnmaasEnv {
  return {
    consoleUrl: EnvVariables.webConsoleUrl,
    // Trim — a leading space in .env (e.g. " ENMAAS_BASE_URL=…") breaks fetch with "fetch failed"
    enmaasBaseUrl: (process.env.ENMAAS_BASE_URL || '').trim(),
    enmaasApiKey: (process.env.ENMAAS_API_KEY || '').trim(),
    enmaasModel: (process.env.ENMAAS_MODEL || '').trim() || DEFAULT_ENMAAS_MODEL,
    enmaasPlannerModel: (process.env.ENMAAS_PLANNER_MODEL || '').trim(),
    enmaasOperatorModel: (process.env.ENMAAS_OPERATOR_MODEL || '').trim(),
    enmaasCriticModel: (process.env.ENMAAS_CRITIC_MODEL || '').trim(),
  };
}

/** Model id for Jira/report (strip OpenCode-style enmaas/ prefix). */
export function getEnmaasModelLabel(): string {
  const model = (process.env.ENMAAS_MODEL || DEFAULT_ENMAAS_MODEL)
    .replace(/^enmaas\//, '')
    .trim();
  return model || DEFAULT_ENMAAS_MODEL;
}

function parseViewport(overrides: Partial<SessionConfig>): { width: number; height: number } {
  if (overrides.viewportWidth && overrides.viewportHeight) {
    return { width: overrides.viewportWidth, height: overrides.viewportHeight };
  }
  const raw = process.env.PLAYWRIGHT_VIEWPORT || '1280x800';
  const m = raw.match(/^(\d+)\s*[xX]\s*(\d+)$/);
  if (m) return { width: parseInt(m[1], 10), height: parseInt(m[2], 10) };
  return { width: 1280, height: 800 };
}

export function buildSessionConfig(overrides: Partial<SessionConfig> = {}): SessionConfig {
  const token = process.env.OPENSHIFT_TOKEN || '';
  const viewport = parseViewport(overrides);
  return {
    consoleUrl: overrides.consoleUrl || EnvVariables.webConsoleUrl,
    authMethod: overrides.authMethod || (token ? 'token' : 'credentials'),
    username: overrides.username || EnvVariables.username,
    password: overrides.password || EnvVariables.password,
    token: overrides.token || token,
    browser: overrides.browser || (process.env.PLAYWRIGHT_BROWSER as BrowserEngine) || 'chromium',
    headed:
      overrides.headed ??
      (process.env.PLAYWRIGHT_HEADED === 'true' || process.env.HEADLESS === 'false'),
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
  };
}
