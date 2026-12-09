import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionConfig } from "./types";

/** Stable playwright-cli session name for a Jira ticket. */
export function browserSessionName(ticketKey: string): string {
  return `cnv-${ticketKey}`;
}

export function artifactDir(ticketKey: string): string {
  const dir = path.join(process.cwd(), 'playwright', 'on-qa', '.sessions', ticketKey);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function buildCliCommand(browserSession: string, command: string): string {
  const trimmed = command.trim().replace(/^playwright-cli\s+/, "");
  if (/\s-s=|\s-s\s/.test(` ${trimmed}`) || trimmed.startsWith("-s=")) {
    throw new Error("Agent must not set -s=; the orchestrator binds the browser session");
  }
  if (/^(open|close|close-all|kill-all|attach|detach)\b/.test(trimmed)) {
    throw new Error(`Lifecycle command blocked for agent: ${trimmed}`);
  }
  return `playwright-cli -s=${browserSession} ${trimmed}`.trim();
}

/**
 * playwright-cli `click <target> [button]` treats the 2nd token as mouse button
 * (left|right|middle). Prefer snapshot refs; quote anything else.
 */
export function normalizeCliTarget(raw: string): string {
  const t = String(raw || '').trim();
  if (!t) return '';
  const ref = t.match(/\b(e\d+)\b/i);
  if (ref) return ref[1].toLowerCase();
  // Already a single token selector (e.g. #nav-toggle)
  if (!/\s/.test(t)) return t;
  return JSON.stringify(t);
}

export function buildClickCommand(target: string, button?: string): string {
  const normalized = normalizeCliTarget(target);
  if (!normalized) throw new Error('click requires a snapshot ref (e.g. e12)');
  const btn = String(button || '').toLowerCase();
  if (btn && ['left', 'right', 'middle'].includes(btn)) {
    return `click ${normalized} ${btn}`;
  }
  return `click ${normalized}`;
}

export function buildFillCommand(target: string, text: string): string {
  const normalized = normalizeCliTarget(target);
  if (!normalized) throw new Error('fill requires a snapshot ref (e.g. e12)');
  return `fill ${normalized} ${JSON.stringify(String(text ?? ''))}`;
}

export function executeBoundCommand(browserSession: string, command: string): string {
  const full = buildCliCommand(browserSession, command);
  try {
    return execSync(full, {
      encoding: "utf-8",
      timeout: 90_000,
      cwd: process.cwd(),
    }).trim();
  } catch (err) {
    const error = err as { stderr?: string; stdout?: string; message: string };
    return `Error: ${error.stderr || error.stdout || error.message}`;
  }
}

/**
 * Keep head + tail when trimming for the LLM. PatternFly menus/modals render in
 * portals near the end of the a11y tree — head-only truncation hides them.
 */
export function trimForAgent(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = '\n…(truncated mid; overlays/portals often at end)…\n';
  const budget = Math.max(80, max - marker.length);
  const head = Math.floor(budget * 0.55);
  const tail = budget - head;
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

/** ARIA roots for menus/dialogs/drawers (portals) — ticket-agnostic. */
export const OVERLAY_SNAPSHOT_TARGETS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
] as const;

function snapshotLooksEmpty(out: string): boolean {
  if (!out || out.startsWith('Error:')) return true;
  if (/no (?:matching )?element|not found|0 elements?/i.test(out)) return true;
  // Tiny stubs with no interactive roles
  if (out.length < 60 && !/\b(button|textbox|menuitem|checkbox|heading)\b/i.test(out)) {
    return true;
  }
  return false;
}

export function buildSnapshotCommand(options?: {
  target?: string;
  depth?: number;
}): string {
  const parts = ['snapshot'];
  const target = String(options?.target || '').trim();
  if (target) {
    // Prefer refs; quote selectors / names so CLI gets one arg
    const ref = target.match(/^(e\d+)$/i);
    parts.push(ref ? ref[1].toLowerCase() : JSON.stringify(target));
  }
  const depth = options?.depth;
  if (depth != null && Number.isFinite(depth) && depth > 0) {
    parts.push(`--depth ${Math.floor(depth)}`);
  }
  return parts.join(' ');
}

/** Snapshot open dialogs/menus only (small, always fits the tool budget). */
export function snapshotOpenOverlays(browserSession: string): string {
  const parts: string[] = [];
  for (const sel of OVERLAY_SNAPSHOT_TARGETS) {
    const out = executeBoundCommand(browserSession, buildSnapshotCommand({ target: sel }));
    if (snapshotLooksEmpty(out)) continue;
    parts.push(`### overlay ${sel}\n${out}`);
  }
  return parts.join('\n\n');
}

/**
 * Full page snapshot, with open overlays prepended so portals survive truncation.
 * Pass `target` to scope to one root (e.g. [role=dialog]) without the page body.
 */
export function captureAgentSnapshot(
  browserSession: string,
  options?: { target?: string; depth?: number; maxChars?: number },
): string {
  const maxChars = options?.maxChars ?? 12_000;
  const target = String(options?.target || '').trim();

  if (target) {
    const focused = executeBoundCommand(
      browserSession,
      buildSnapshotCommand({ target, depth: options?.depth }),
    );
    if (!snapshotLooksEmpty(focused)) {
      return trimForAgent(`### snapshot ${target}\n${focused}`, maxChars);
    }
    // Fall through: try overlays + page if the specific target missed
  }

  const page = executeBoundCommand(
    browserSession,
    buildSnapshotCommand({ depth: options?.depth }),
  );
  const overlays = snapshotOpenOverlays(browserSession);

  if (overlays) {
    // Overlays first — they are the validation surface for modals/menus
    const overlayBudget = Math.min(Math.floor(maxChars * 0.55), overlays.length + 64);
    const pageBudget = Math.max(1_500, maxChars - overlayBudget - 48);
    return (
      `### open overlays (menus/dialogs)\n${trimForAgent(overlays, overlayBudget)}\n\n` +
      `### page\n${trimForAgent(page, pageBudget)}`
    );
  }

  return trimForAgent(page, maxChars);
}

function execRaw(command: string): string {
  try {
    return execSync(command, { encoding: "utf-8", timeout: 60_000, cwd: process.cwd() }).trim();
  } catch (err) {
    const error = err as { stderr?: string; stdout?: string; message: string };
    throw new Error(error.stderr || error.stdout || error.message);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractRef(snapshot: string, keyword: string): string | null {
  for (const line of snapshot.split("\n")) {
    if (line.toLowerCase().includes(keyword.toLowerCase())) {
      const refMatch = line.match(/\b(e\d+)\b/);
      if (refMatch) return refMatch[1];
    }
  }
  return null;
}

/** Prefer role-bearing lines (textbox/button) over headings that share the same label. */
function extractRoleRef(snapshot: string, role: string, name: string): string | null {
  const re = new RegExp(`${role}\\s+"${name}"`, "i");
  for (const line of snapshot.split("\n")) {
    if (re.test(line)) {
      const refMatch = line.match(/\b(e\d+)\b/);
      if (refMatch) return refMatch[1];
    }
  }
  return null;
}

function looksLikeLogin(snapshot: string): boolean {
  const lower = snapshot.toLowerCase();
  return (
    lower.includes("textbox \"username\"") ||
    lower.includes("log in to your account") ||
    lower.includes("kube:admin") ||
    lower.includes("identity provider")
  );
}

function looksLikeConsole(snapshot: string): boolean {
  const lower = snapshot.toLowerCase();
  return (
    lower.includes("skip to content") ||
    lower.includes("virtualization") ||
    lower.includes("workloads") ||
    (lower.includes("overview") && lower.includes("navigation"))
  );
}

function looksLikeLoading(snapshot: string): boolean {
  const lower = snapshot.toLowerCase();
  if (lower.includes('taking longer than usual')) return true;
  if (lower.includes('still loading')) return true;
  if (/progressbar/i.test(snapshot) && !looksLikeLogin(snapshot) && !looksLikeConsole(snapshot)) {
    return true;
  }
  // Skeleton / empty shell right after nav — short a11y tree with no table/heading content
  if (snapshot.length < 500 && !looksLikeLogin(snapshot)) return true;
  return false;
}

export async function waitForRendered(
  browserSession: string,
  maxWaitMs = 45_000,
): Promise<string> {
  const start = Date.now();
  // Loading wait uses the raw full page (not overlay-augmented) so size/heuristics stay stable
  let snapshot = executeBoundCommand(browserSession, buildSnapshotCommand());
  while (
    (snapshot.length < 400 || looksLikeLoading(snapshot)) &&
    !snapshot.startsWith('Error:') &&
    Date.now() - start < maxWaitMs
  ) {
    await sleep(1500);
    snapshot = executeBoundCommand(browserSession, buildSnapshotCommand());
  }
  return snapshot;
}

export function waitSeconds(seconds: number): void {
  const clamped = Math.min(30, Math.max(1, Math.floor(seconds)));
  execSync(`sleep ${clamped}`, { timeout: (clamped + 2) * 1000 });
}

function writeCliConfig(browserSession: string, config: SessionConfig): string {
  const configDir = path.join(process.cwd(), 'playwright', 'on-qa', '.playwright');
  fs.mkdirSync(configDir, { recursive: true });
  const configPath = path.join(configDir, `cli.config.${browserSession}.json`);
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        browser: {
          browserName: config.browser,
          launchOptions: {
            headless: !config.headed,
            args: ["--ignore-certificate-errors", "--no-sandbox", "--disable-dev-shm-usage"],
          },
          contextOptions: {
            viewport: { width: config.viewportWidth, height: config.viewportHeight },
            ignoreHTTPSErrors: true,
          },
        },
        timeouts: { action: 60000, navigation: 90000 },
        testIdAttribute: "data-test",
      },
      null,
      2,
    ),
  );
  return configPath;
}

export async function openBoundBrowser(browserSession: string, config: SessionConfig): Promise<void> {
  const configPath = writeCliConfig(browserSession, config);
  execRaw(
    `playwright-cli -s=${browserSession} open --config ${configPath} --browser ${config.browser} ${config.consoleUrl}`,
  );
  execRaw(
    `playwright-cli -s=${browserSession} resize ${config.viewportWidth} ${config.viewportHeight}`,
  );
}

function pickIdpRef(snapshot: string, preferredIdp?: string): string | null {
  if (preferredIdp) {
    const preferred =
      extractRef(snapshot, preferredIdp) ||
      extractRef(snapshot, `Log in with ${preferredIdp}`);
    if (preferred) return preferred;
  }
  // Fallbacks — prefer explicit providers over a generic "Log in with" heading
  return (
    extractRef(snapshot, 'test-users') ||
    extractRef(snapshot, 'kube:admin') ||
    extractRef(snapshot, 'htpasswd') ||
    extractRef(snapshot, 'Log in with')
  );
}

export async function loginBoundBrowser(browserSession: string, config: SessionConfig): Promise<string> {
  // Deep-link to IDP when known (same idea as Playwright navigateToIdpLogin)
  if (config.authMethod === 'credentials' && config.idp && config.consoleUrl) {
    const encoded = encodeURIComponent(config.idp);
    executeBoundCommand(
      browserSession,
      `goto ${config.consoleUrl.replace(/\/$/, '')}/auth/login?idp=${encoded}`,
    );
  }

  let snapshot = await waitForRendered(browserSession, 20_000);

  if (!looksLikeLogin(snapshot) || looksLikeConsole(snapshot)) {
    return snapshot;
  }

  // Identity provider chooser — prefer configured IDP (test-users for non-priv)
  if (!extractRef(snapshot, 'username') && !extractRoleRef(snapshot, 'textbox', 'Username')) {
    const idpRef = pickIdpRef(snapshot, config.idp);
    if (idpRef) {
      executeBoundCommand(browserSession, buildClickCommand(idpRef));
      snapshot = await waitForRendered(browserSession, 15_000);
    }
  }

  if (config.authMethod === 'credentials') {
    const usernameRef =
      extractRoleRef(snapshot, 'textbox', 'Username') || extractRef(snapshot, 'Username');
    const passwordRef =
      extractRoleRef(snapshot, 'textbox', 'Password') || extractRef(snapshot, 'Password');
    if (!usernameRef || !passwordRef) {
      throw new Error('Login form detected but username/password fields were not found');
    }
    executeBoundCommand(
      browserSession,
      buildFillCommand(usernameRef, config.username || ''),
    );
    executeBoundCommand(
      browserSession,
      buildFillCommand(passwordRef, config.password || ''),
    );
    // Prefer Enter — the Log in button starts disabled until fields are filled
    executeBoundCommand(browserSession, 'press Enter');
    snapshot = await waitForRendered(browserSession, 30_000);
  }

  if (looksLikeLogin(snapshot) && !looksLikeConsole(snapshot)) {
    const dir = artifactDir('login-failure');
    const shot = path.join(dir, `login-${Date.now()}.png`);
    executeBoundCommand(browserSession, `screenshot --filename ${shot}`);
    throw new Error(
      `Console login failed — still on login page after credentials (idp=${config.idp || 'default'}, user=${config.username}). Screenshot: ${shot}`,
    );
  }

  return snapshot;
}

export function startVideo(
  browserSession: string,
  videoPath: string,
  size?: { width: number; height: number },
): void {
  fs.mkdirSync(path.dirname(videoPath), { recursive: true });
  const w = size?.width || 1920;
  const h = size?.height || 1080;
  execRaw(
    `playwright-cli -s=${browserSession} video-start --size ${w}x${h} ${JSON.stringify(videoPath)}`,
  );
}

/** On-screen chapter card in the recording (best-effort). */
export function markVideoChapter(
  browserSession: string,
  title: string,
  description?: string,
  durationMs = 2500,
): void {
  const safeTitle = title.replace(/[\r\n]+/g, ' ').trim().slice(0, 120) || 'step';
  const parts = [
    `playwright-cli -s=${browserSession} video-chapter ${JSON.stringify(safeTitle)}`,
    `--duration ${durationMs}`,
  ];
  if (description) {
    parts.push(
      `--description ${JSON.stringify(description.replace(/[\r\n]+/g, ' ').slice(0, 500))}`,
    );
  }
  try {
    execRaw(parts.join(' '));
  } catch {
    // best effort — do not break validation if chapter fails
  }
}

/**
 * Paint an oc command + stdout/stderr panel onto the page so the recording
 * shows what the cluster call returned (chapter cards alone are too short).
 */
export function showOcOutputOnVideo(
  browserSession: string,
  command: string,
  output: string,
  holdMs = 4500,
): void {
  const payload = JSON.stringify({
    cmd: String(command || '').slice(0, 240),
    out: String(output || '').slice(0, 3500),
  });
  const script = `() => {
  const data = ${payload};
  const id = 'on-qa-oc-overlay';
  document.getElementById(id)?.remove();
  const el = document.createElement('div');
  el.id = id;
  el.setAttribute('data-test', 'on-qa-oc-overlay');
  el.style.cssText = [
    'position:fixed',
    'inset:auto 16px 16px 16px',
    'z-index:2147483647',
    'max-height:42vh',
    'overflow:auto',
    'padding:12px 14px',
    'border-radius:8px',
    'background:rgba(12,12,12,0.92)',
    'color:#e8e8e8',
    'font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace',
    'box-shadow:0 8px 24px rgba(0,0,0,0.45)',
    'white-space:pre-wrap',
    'word-break:break-word',
    'pointer-events:none',
  ].join(';');
  const title = document.createElement('div');
  title.textContent = 'oc (fixture)';
  title.style.cssText = 'font-weight:700;color:#7ee787;margin-bottom:6px;font-size:13px';
  const cmdEl = document.createElement('div');
  cmdEl.textContent = '$ ' + data.cmd;
  cmdEl.style.cssText = 'color:#79c0ff;margin-bottom:8px';
  const outEl = document.createElement('div');
  outEl.textContent = data.out || '(empty output)';
  outEl.style.color = '#d0d0d0';
  el.append(title, cmdEl, outEl);
  document.documentElement.appendChild(el);
  return 'shown';
}`;
  try {
    executeBoundCommand(browserSession, `eval ${JSON.stringify(script)}`);
    execSync(`sleep ${Math.max(1, Math.ceil(holdMs / 1000))}`, {
      timeout: holdMs + 3000,
    });
  } catch {
    // best effort
  } finally {
    try {
      executeBoundCommand(
        browserSession,
        `eval ${JSON.stringify(
          `() => { document.getElementById('on-qa-oc-overlay')?.remove(); return 'cleared'; }`,
        )}`,
      );
    } catch {
      // best effort
    }
  }
}

export function stopVideo(browserSession: string): void {
  try {
    execRaw(`playwright-cli -s=${browserSession} video-stop`);
  } catch {
    // best effort
  }
}

export function closeBoundBrowser(browserSession: string): void {
  try {
    execRaw(`playwright-cli -s=${browserSession} close`);
  } catch {
    // best effort
  }
}

export function takeBoundScreenshot(
  browserSession: string,
  ticketKey: string,
  filepath = path.join(artifactDir(ticketKey), 'evidence.png'),
): string | null {
  fs.mkdirSync(path.dirname(filepath), { recursive: true });
  // positional arg is an element target; path must use --filename
  const out = executeBoundCommand(browserSession, `screenshot --filename ${filepath}`);
  if (fs.existsSync(filepath) && fs.statSync(filepath).size > 0) return filepath;
  console.error(`[on-qa] screenshot failed: ${out}`);
  return null;
}
