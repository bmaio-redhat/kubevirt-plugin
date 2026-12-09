export type BrowserEngine = 'chromium' | 'firefox' | 'webkit';

export type SessionConfig = {
  consoleUrl: string;
  authMethod: 'credentials' | 'token';
  username?: string;
  password?: string;
  token?: string;
  /** OAuth IDP name for console login (e.g. kube:admin, test-users). */
  idp?: string;
  /** True when validating as Playwright non-priv test user. */
  nonPriv?: boolean;
  browser: BrowserEngine;
  headed: boolean;
  viewportWidth: number;
  viewportHeight: number;
};
