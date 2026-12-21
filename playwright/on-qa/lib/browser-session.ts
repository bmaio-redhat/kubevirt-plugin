import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { rewritePathForAcmFleet } from './acm-cluster';
import { getEnvDefaults } from './config';
import type { SessionConfig } from './types';

/** Stable playwright-cli session name for a Jira ticket. */
export function browserSessionName(ticketKey: string): string {
  return `cnv-${ticketKey}`;
}

export function artifactDir(ticketKey: string): string {
  const dir = path.join(process.cwd(), 'playwright', 'on-qa', '.sessions', ticketKey);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const BLOCKED_LIFECYCLE_SUBCOMMANDS = new Set([
  'open',
  'close',
  'close-all',
  'kill-all',
  'attach',
  'detach',
]);

function sleepSync(ms: number): void {
  const duration = Math.max(1, Math.floor(ms));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, duration);
}

/** Parse a legacy CLI string into argv tokens (supports JSON double-quoted strings) without /bin/sh. */
function tokenizeCliString(command: string): string[] {
  const trimmed = command.trim().replace(/^playwright-cli\s+/, '');
  const argv: string[] = [];
  let i = 0;
  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
    if (i >= trimmed.length) break;
    if (trimmed[i] === '"') {
      let j = i + 1;
      while (j < trimmed.length) {
        if (trimmed[j] === '\\') {
          j += 2;
          continue;
        }
        if (trimmed[j] === '"') break;
        j++;
      }
      const rawQuoted = trimmed.slice(i, j + 1);
      try {
        argv.push(JSON.parse(rawQuoted) as string);
      } catch {
        argv.push(trimmed.slice(i + 1, j));
      }
      i = j + 1;
    } else if (trimmed[i] === "'") {
      let j = i + 1;
      while (j < trimmed.length && trimmed[j] !== "'") j++;
      argv.push(trimmed.slice(i + 1, j));
      i = j + 1;
    } else {
      let j = i;
      while (j < trimmed.length && !/\s/.test(trimmed[j])) j++;
      argv.push(trimmed.slice(i, j));
      i = j;
    }
  }
  return argv;
}

function execPlaywrightCliRaw(argv: string[], timeoutMs = 60_000): string {
  try {
    return execFileSync('playwright-cli', argv, {
      encoding: 'utf-8',
      timeout: timeoutMs,
      cwd: process.cwd(),
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const error = err as { stderr?: string; stdout?: string; message: string };
    throw new Error((error.stderr || error.stdout || error.message || '').trim());
  }
}

/**
 * Execute playwright-cli bound to `browserSession` via execFileSync (never invokes /bin/sh).
 */
export function executeBoundArgv(
  browserSession: string,
  argv: string[],
  timeoutMs = 90_000,
): string {
  if (argv.length === 0) return 'Error: empty playwright-cli command';
  if (argv.some((t) => t === '-s' || t.startsWith('-s='))) {
    return 'Error: Agent must not set -s=; the orchestrator binds the browser session';
  }
  const sub = argv[0]?.toLowerCase() || '';
  if (BLOCKED_LIFECYCLE_SUBCOMMANDS.has(sub)) {
    return `Error: Lifecycle command blocked for agent: ${sub}`;
  }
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

/** String-based wrapper (parsed into argv; never runs /bin/sh). */
export function executeBoundCommand(browserSession: string, command: string): string {
  const argv = tokenizeCliString(command);
  return executeBoundArgv(browserSession, argv);
}

/**
 * Extract snapshot ref (e12) ONLY when the argument uses ref syntax (`e12`, `[e12]`, `ref=e12`,
 * or `e12 Submit`), leaving CSS selectors like `[data-test="...-e12"]` or `#step-e2` intact.
 */
export function normalizeTargetArg(raw: string): string {
  const t = String(raw || '').trim();
  if (!t) return '';
  if (/^[#.[:]/.test(t) && !/^\[(?:ref=)?e\d+\]$/i.test(t)) {
    return t;
  }
  const exactRef = t.match(/^(?:\[?(?:ref=)?(e\d+)\]?)$/i);
  if (exactRef) return exactRef[1].toLowerCase();
  const refWithLabel = t.match(/^(e\d+)\s+(?![+>~.#[])/i);
  if (refWithLabel) return refWithLabel[1].toLowerCase();
  return t;
}

export function clickTarget(browserSession: string, target: string, button?: string): string {
  const normalized = normalizeTargetArg(target);
  if (!normalized) return 'Error: click requires a snapshot ref (e.g. e12)';
  // Snapshot labels / selectors that open a native File chooser and wedge playwright-cli.
  if (
    /browse|choose\s*file|select\s*file|upload\s*file|input\[type=["']?file/i.test(normalized) ||
    /\bbrowse\b/i.test(String(target || ''))
  ) {
    return (
      'Error: do not click Browse / file chooser controls — that opens a native File chooser ' +
      'which blocks all tools. Call upload_file() instead (E2E uses setInputFiles on #tab-modal input[type=file]).'
    );
  }
  const btn = String(button || '').toLowerCase();
  const argv =
    btn && ['left', 'right', 'middle'].includes(btn)
      ? ['click', normalized, btn]
      : ['click', normalized];
  const out = executeBoundArgv(browserSession, argv);
  // Agent clicked Browse via ref — only `upload` clears the File chooser (eval/snapshot blocked).
  if (/File chooser|does not handle the modal state/i.test(out)) {
    const feed = uploadFileToPage(browserSession, { kind: 'image' });
    return `${out}\n\nAuto-recovered File chooser via upload_file (do not click Browse again):\n${feed}`;
  }
  return out;
}

export function hoverTarget(browserSession: string, target: string): string {
  const normalized = normalizeTargetArg(target);
  if (!normalized) return 'Error: hover requires a snapshot ref (e.g. e12) or selector';
  return executeBoundArgv(browserSession, ['hover', normalized]);
}

export function fillTarget(
  browserSession: string,
  target: string,
  text: string,
  options: { submit?: boolean } = {},
): string {
  const normalized = normalizeTargetArg(target);
  if (!normalized) return 'Error: fill requires a snapshot ref (e.g. e12)';
  const textStr = String(text ?? '');
  // Filling a path into <input type=file> opens a native File chooser and wedges playwright-cli.
  if (
    /input\[type=["']?file["']?\]|type=["']file["']/i.test(normalized) ||
    /\.(img|iso|qcow2?|raw|vmdk|gz|zip|tar)$/i.test(textStr) ||
    /^\/(?:tmp|home|var)\//i.test(textStr)
  ) {
    return (
      'Error: do not fill file paths into file inputs (opens a native File chooser that blocks automation). ' +
      'Call upload_file({ path }) or upload_file({ target: "input[type=file]", path }) instead.'
    );
  }
  // --submit = press Enter after fill (E2E: hostnameModalInput.press('Enter') / CNV-96404)
  const argv = ['fill', normalized, textStr];
  if (options.submit) argv.push('--submit');
  return executeBoundArgv(browserSession, argv);
}

/**
 * Same image basename E2E uses in bootable-volumes-upload.spec.ts
 * (`TestFileFactory.downloadCirrosImage('bv-upload-cirros.img')` → `.test-data/`).
 */
export const BV_UPLOAD_IMAGE_FILENAME = 'bv-upload-cirros.img';
/** Same idea as E2E `TestFileFactory.createSizedIsoFile` for CD-ROM upload toast STR. */
export const CDROM_UPLOAD_ISO_FILENAME = 'vm-cdrom-upload-test.iso';
const CIRROS_DOWNLOAD_URL = 'https://download.cirros-cloud.net/0.3.0/cirros-0.3.0-x86_64-disk.img';

/** 5MiB zero-filled file under `.test-data/` (E2E createSizedIsoFile pattern). */
export function ensureOnQaUploadIso(): string {
  const testDataDir = path.join(process.cwd(), '.test-data');
  fs.mkdirSync(testDataDir, { recursive: true });
  const fixturePath = path.join(testDataDir, CDROM_UPLOAD_ISO_FILENAME);
  const sizeBytes = 5 * 1024 * 1024;
  if (fs.existsSync(fixturePath) && fs.statSync(fixturePath).size >= sizeBytes) {
    return fixturePath;
  }
  const fd = fs.openSync(fixturePath, 'w');
  try {
    const chunk = Buffer.alloc(64 * 1024, 0);
    let written = 0;
    while (written < sizeBytes) {
      const n = Math.min(chunk.length, sizeBytes - written);
      fs.writeSync(fd, chunk, 0, n);
      written += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return fixturePath;
}

/**
 * Resolve a local disk image the way E2E does: reuse `.test-data/bv-upload-cirros.img`,
 * else copy Downloads cirros, else curl the same CirrOS URL TestFileFactory uses.
 * Falls back to a 5MiB placeholder so CDI upload toasts stay visible long enough (CD-ROM E2E pattern).
 */
export function ensureOnQaUploadImage(): string {
  const testDataDir = path.join(process.cwd(), '.test-data');
  fs.mkdirSync(testDataDir, { recursive: true });
  const fixturePath = path.join(testDataDir, BV_UPLOAD_IMAGE_FILENAME);
  if (fs.existsSync(fixturePath) && fs.statSync(fixturePath).size > 100_000) {
    return fixturePath;
  }

  const home = process.env.HOME || '';
  const cirrosCandidates = [
    path.join(home, 'Downloads', 'cirros-0.5.2-x86_64-disk.img'),
    path.join(home, 'Downloads', 'cirros-0.3.0-x86_64-disk.img'),
    '/tmp/cirros.img',
  ];
  const cirros = cirrosCandidates.find((p) => fs.existsSync(p) && fs.statSync(p).size > 100_000);
  if (cirros) {
    fs.copyFileSync(cirros, fixturePath);
    return fixturePath;
  }

  try {
    execFileSync('curl', ['-fsSL', '-o', fixturePath, CIRROS_DOWNLOAD_URL], {
      timeout: 120_000,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    if (fs.existsSync(fixturePath) && fs.statSync(fixturePath).size > 100_000) {
      return fixturePath;
    }
  } catch {
    // fall through to sized placeholder
  }

  // Mirror TestFileFactory.createSizedIsoFile (~5MiB) so upload toasts remain observable.
  const sizeBytes = 5 * 1024 * 1024;
  const fd = fs.openSync(fixturePath, 'w');
  try {
    const chunk = Buffer.alloc(64 * 1024, 0);
    let written = 0;
    while (written < sizeBytes) {
      const n = Math.min(chunk.length, sizeBytes - written);
      fs.writeSync(fd, chunk, 0, n);
      written += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return fixturePath;
}

function fileFieldValueHint(browserSession: string): string {
  return evalInBrowser(
    browserSession,
    `() => {
      const el = document.querySelector(
        '#tab-modal input[type="file"], [data-test="dialog-modal"] input[type="file"], [data-test="disk-source-upload"] input[type="file"], input#simple-file-filename',
      );
      if (el && 'files' in el && el.files && el.files.length) return el.files[0].name || '';
      if (el && 'value' in el) return String(el.value || '').slice(0, 120);
      return '';
    }`,
  ).trim();
}

/**
 * E2E equivalent of `#tab-modal input[type=file].setInputFiles(path)`.
 * When a native File chooser is already open, ONLY `upload` works (drop/snapshot/click are blocked).
 * Otherwise drop onto PatternFly FileUpload / the modal file input.
 */
export function uploadFileToPage(
  browserSession: string,
  options: { path?: string; target?: string; kind?: 'image' | 'iso' } = {},
): string {
  const kind = options.kind === 'iso' ? 'iso' : 'image';
  const defaultPath = kind === 'iso' ? ensureOnQaUploadIso() : ensureOnQaUploadImage();
  const filePath = path.resolve(options.path || defaultPath);
  if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
    return `Error: upload file missing or empty: ${filePath}`;
  }

  const errors: string[] = [];

  // 1) Open File chooser (from Browse) — must run FIRST; every other tool is blocked until cleared.
  const uploadOut = executeBoundArgv(browserSession, ['upload', filePath]);
  if (!uploadOut.startsWith('Error:')) {
    return (
      `Uploaded ${path.basename(filePath)} via open File chooser (cleared modal state)\n` +
      `file field: ${fileFieldValueHint(browserSession) || '(set)'}\n${uploadOut}`
    );
  }
  if (!isNoOpenFileChooserError(uploadOut)) {
    errors.push(`upload: ${uploadOut}`);
  }

  // CD-ROM E2E checks #cdrom-source-upload before setInputFiles on disk-source-upload.
  if (kind === 'iso') {
    evalInBrowser(
      browserSession,
      `() => {
        const r = document.querySelector('#cdrom-source-upload, input[id="cdrom-source-upload"]');
        if (r && r instanceof HTMLInputElement && !r.checked) {
          r.click();
          return 'checked-upload-radio';
        }
        return r ? 'already-checked' : 'radio-missing';
      }`,
    );
  }

  // 2) No chooser open — drop onto FileUpload / modal file input (E2E BV: #tab-modal input[type=file]).
  const targets = [
    String(options.target || '').trim(),
    '#tab-modal .pf-v6-c-file-upload',
    '#tab-modal .pf-v5-c-file-upload',
    '#tab-modal .pf-v6-c-file-upload__file-select',
    '[data-test="dialog-modal"] .pf-v6-c-file-upload',
    ...(kind === 'iso'
      ? [
          '[data-test="disk-source-upload"]',
          '[data-test="disk-source-upload"] input[type="file"]',
          '#tab-modal [data-test="disk-source-upload"]',
        ]
      : []),
    '#tab-modal input[type="file"]',
    '[data-test="dialog-modal"] input[type="file"]',
    '.pf-v6-c-modal-box input[type="file"]',
    '.pf-v6-c-file-upload',
    'input[type="file"]',
  ].filter(Boolean);

  for (const target of targets) {
    const normalized = normalizeTargetArg(target);
    const dropOut = executeBoundArgv(browserSession, ['drop', normalized, `--path=${filePath}`]);
    if (!dropOut.startsWith('Error:')) {
      return (
        `setInputFiles-equivalent: dropped ${path.basename(filePath)} onto ${normalized}\n` +
        `(kind=${kind}; file field: ${fileFieldValueHint(browserSession) || '(empty?)'})\n` +
        `${dropOut}`
      );
    }
    // Chooser opened mid-loop — feed it and stop.
    if (/File chooser|does not handle the modal state/i.test(dropOut)) {
      const retryUpload = executeBoundArgv(browserSession, ['upload', filePath]);
      if (!retryUpload.startsWith('Error:')) {
        return `File chooser appeared during drop — uploaded ${path.basename(
          filePath,
        )}\n${retryUpload}`;
      }
      errors.push(`drop(${normalized}): ${dropOut}`);
      errors.push(`upload-retry: ${retryUpload}`);
      break;
    }
    errors.push(`drop(${normalized}): ${dropOut}`);
  }

  return (
    `Error: could not set upload file (E2E: #tab-modal input[type=file].setInputFiles).\n` +
    `${errors.slice(0, 8).join('\n')}\n` +
    `Open Add volume / Add CD-ROM modal first, then upload_file again. Never click Browse.`
  );
}

/**
 * Snapshot CDI upload toasts the way E2E UploadProgressToastComponent does:
 * data-test=upload-progress-* + PatternFly alert titles/links.
 */
export function captureToastSnapshot(browserSession: string, maxChars = 6_000): string {
  const toastEval = evalInBrowser(
    browserSession,
    `() => {
      const alerts = Array.from(document.querySelectorAll('.pf-v6-c-alert, .pf-v5-c-alert, .pf-c-alert'));
      const rows = alerts.map((a) => {
        const title = a.querySelector('.pf-v6-c-alert__title, .pf-v5-c-alert__title, .pf-c-alert__title')?.textContent?.trim() || '';
        const body = a.querySelector('.pf-v6-c-alert__description, .pf-v5-c-alert__description, .pf-c-alert__description')?.textContent?.trim() || '';
        const tests = Array.from(a.querySelectorAll('[data-test]')).map((el) => el.getAttribute('data-test')).filter(Boolean);
        const links = Array.from(a.querySelectorAll('[data-test="upload-progress-link"], a')).map((el) => (el.textContent || '').trim()).filter(Boolean);
        return { title, body: body.slice(0, 240), dataTests: tests, links: links.slice(0, 6) };
      }).filter((r) => r.title || r.dataTests.length);
      const uploadRoots = ['upload-progress-toast','upload-progress-success-toast','upload-progress-error-toast','upload-progress-aborted-toast']
        .map((id) => ({ id, count: document.querySelectorAll('[data-test="'+id+'"]').length }));
      return JSON.stringify({ uploadRoots, alerts: rows.slice(0, 8) }, null, 2);
    }`,
  );

  const selectors = [
    '[data-test="upload-progress-toast"]',
    '[data-test="upload-progress-success-toast"]',
    '[data-test="upload-progress-error-toast"]',
    '[data-test="upload-progress-aborted-toast"]',
    '.pf-v6-c-alert-group',
    '.pf-v5-c-alert-group',
  ];
  const parts: string[] = [`### toast DOM inventory\n${toastEval.slice(0, maxChars)}`];
  for (const sel of selectors) {
    const out = executeBoundArgv(browserSession, ['snapshot', sel], 20_000);
    if (!out.startsWith('Error:') && out.trim().length > 20 && !/0 matches|not found/i.test(out)) {
      parts.push(`### ${sel}\n${out.slice(0, Math.floor(maxChars / 2))}`);
      break;
    }
  }
  return parts.join('\n\n');
}

/**
 * Press a key. Optional target focuses the control first (E2E: input.press('Enter')).
 */
export function pressKey(browserSession: string, key: string, target?: string): string {
  const k = String(key || '').trim();
  if (!k) return 'Error: press requires a key name (e.g. Enter, Escape)';
  const focusTarget = String(target || '').trim();
  if (focusTarget) {
    const normalized = normalizeTargetArg(focusTarget);
    const clickOut = executeBoundArgv(browserSession, ['click', normalized]);
    if (clickOut.startsWith('Error:')) {
      return `Error: could not focus ${normalized} before press: ${clickOut}`;
    }
  }
  return executeBoundArgv(browserSession, ['press', k]);
}

/**
 * playwright-cli `eval` wraps the value as:
 *   ### Result
 *   "value"
 *   ### Ran Playwright code
 *   ```js
 *   await page.evaluate('...')
 *   ```
 * Callers must not regex the raw dump — the echoed source can contain strings like kube:admin.
 */
export function extractEvalResult(cliOut: string): string {
  const raw = String(cliOut || '');
  if (!raw || raw.startsWith('Error:')) return raw;
  const m = raw.match(/###\s*Result\s*\r?\n([\s\S]*?)(?=\r?\n###\s|$)/i);
  const value = (m ? m[1] : raw.includes('###') ? '' : raw).trim();
  if (!value) return '';
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    try {
      return String(JSON.parse(value.startsWith("'") ? `"${value.slice(1, -1)}"` : value));
    } catch {
      return value.slice(1, -1);
    }
  }
  // JSON object/array from inspect_dom-style evals
  if (value.startsWith('{') || value.startsWith('[')) return value;
  return value;
}

export function evalInBrowser(browserSession: string, fnSource: string, target?: string): string {
  const argv = target ? ['eval', fnSource, normalizeTargetArg(target)] : ['eval', fnSource];
  return extractEvalResult(executeBoundArgv(browserSession, argv));
}

/**
 * Validate and resolve a console navigation URL. Blocks javascript:/data:/file: pseudo-URLs
 * and resolves relative paths (/k8s/...) against WEB_CONSOLE_URL.
 * On ACM clusters, rewrites /k8s/ns/... to Fleet Virtualization + hub cluster.
 */
export function resolveGotoUrl(rawUrl: string, consoleBaseUrl?: string): string {
  const trimmed = rewritePathForAcmFleet(String(rawUrl || '').trim());
  if (!trimmed) {
    throw new Error('goto requires a non-empty console path (e.g. /k8s/ns/...) or console URL');
  }
  if (/^(javascript|data|file|vbscript|about|chrome|blob):/i.test(trimmed)) {
    throw new Error(
      'goto only accepts console routes (/k8s/...) or https:// console URLs — never javascript:. Use snapshot or inspect_dom to inspect page elements.',
    );
  }

  const base = (consoleBaseUrl || getEnvDefaults().consoleUrl || '').trim().replace(/\/$/, '');
  if (/^https?:\/\//i.test(trimmed)) {
    if (base) {
      try {
        const targetHost = new URL(trimmed).host.toLowerCase();
        const consoleHost = new URL(base).host.toLowerCase();
        if (
          targetHost !== consoleHost &&
          !targetHost.includes('oauth-openshift') &&
          !consoleHost.endsWith(targetHost)
        ) {
          throw new Error(
            `External URL blocked (${targetHost}). Stay on the cluster console (${consoleHost}).`,
          );
        }
      } catch (err) {
        if ((err as Error).message.startsWith('External URL blocked')) throw err;
      }
    }
    return trimmed;
  }

  if (!base) return trimmed;
  const pathPart = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return `${base}${pathPart}`;
}

export function gotoConsoleUrl(
  browserSession: string,
  rawUrl: string,
  consoleBaseUrl?: string,
): { resolvedUrl: string; output: string } {
  const resolvedUrl = resolveGotoUrl(rawUrl, consoleBaseUrl);
  const output = executeBoundArgv(browserSession, ['goto', resolvedUrl]);
  return { resolvedUrl, output };
}

function clickByExactText(browserSession: string, label: string): string {
  return evalInBrowser(
    browserSession,
    `() => {
      const want = ${JSON.stringify(label)}.toLowerCase();
      const el = [...document.querySelectorAll('button, a, [role="button"], label')]
        .find((e) => {
          const t = (e.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          return t === want || t.startsWith(want + ' ');
        });
      if (!el) return 'not found: ' + want;
      el.click();
      return 'clicked';
    }`,
  );
}

/**
 * Wizard footer Next — same priority as E2E VmCreationWizardNavigationComponent.wizardNextButton
 * (data-test / data-testid, then PF primary in .pf-v6-c-wizard).
 */
function clickWizardNext(browserSession: string): string {
  return evalInBrowser(
    browserSession,
    `() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const candidates = [
        ...document.querySelectorAll('[data-test="wizard-next-button"], [data-testid="wizard-next-button"]'),
        ...document.querySelectorAll(
          '.pf-v6-c-wizard button.pf-m-primary, .vm-creation-wizard button.pf-m-primary',
        ),
      ];
      const next = candidates.find((b) => {
        const t = (b.textContent || '').replace(/\\s+/g, ' ').trim();
        return /^Next$/i.test(t);
      }) || candidates.find((b) => /next/i.test((b.textContent || '').trim()));
      if (!next) return 'not found: wizard-next-button';
      if ((next as HTMLButtonElement).disabled || next.getAttribute('aria-disabled') === 'true') {
        return 'disabled: wizard-next-button';
      }
      (next as HTMLElement).click();
      return 'clicked wizard-next-button';
    }`,
  );
}

/** Review Create — src data-test=create-virtual-machine; E2E clicks footer primary. */
function clickWizardCreate(browserSession: string): string {
  return evalInBrowser(
    browserSession,
    `() => {
      const candidates = [
        ...document.querySelectorAll(
          '[data-test="create-virtual-machine"] button, [data-test="create-virtual-machine"]',
        ),
        ...document.querySelectorAll(
          '[data-test="wizard-create-button"], [data-testid="wizard-create-button"]',
        ),
        ...document.querySelectorAll(
          '.pf-v6-c-wizard__footer button.pf-m-primary, .pf-v6-c-wizard button.pf-m-primary, .vm-creation-wizard button.pf-m-primary',
        ),
      ];
      const btn = candidates.find((b) =>
        /Create VirtualMachine|^Create$/i.test((b.textContent || '').replace(/\\s+/g, ' ').trim()),
      );
      if (!btn) return 'not found: wizard-create-button';
      if ((btn as HTMLButtonElement).disabled || btn.getAttribute('aria-disabled') === 'true') {
        return 'disabled: wizard-create-button';
      }
      (btn as HTMLElement).click();
      return 'clicked wizard-create-button';
    }`,
  );
}

function ensureStartAfterCreateChecked(browserSession: string): string {
  return evalInBrowser(
    browserSession,
    `() => {
      const box = document.querySelector('#start-after-create-checkbox') as HTMLInputElement | null;
      if (!box) {
        const label = [...document.querySelectorAll('label')].find((l) =>
          /Start this VirtualMachine after creation/i.test(l.textContent || ''),
        );
        if (!label) return 'not found: start-after-create';
        label.click();
        return 'clicked label start-after-create';
      }
      if (box.checked) return 'already checked';
      const lab = document.querySelector('label[for="start-after-create-checkbox"]') || box;
      (lab as HTMLElement).click();
      return box.checked ? 'checked' : 'clicked start-after-create';
    }`,
  );
}

/** Click first matching catalog control for a template name (tile, link, or text). */
export function clickTemplateCatalogItem(browserSession: string, templateName: string): string {
  return evalInBrowser(
    browserSession,
    `() => {
      const name = ${JSON.stringify(templateName)};
      // TemplatesCatalogTile uses data-test={templateName} (E2E testIdAttribute=data-test).
      const selectors = [
        '.templates-catalog-tile[data-test="' + name + '"]',
        '[data-test="' + name + '"].templates-catalog-tile',
        '[data-test="' + name + '"]',
        '[data-test-id="' + name + '"]',
        '[data-test="template-name-' + name + '"]',
        'tr.pf-m-clickable[data-test="' + name + '"]',
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && el instanceof HTMLElement) {
          el.click();
          return 'clicked ' + sel;
        }
      }
      const byText = [
        ...document.querySelectorAll(
          '.templates-catalog-tile, .pf-v6-c-card.templates-catalog-tile, tr.pf-m-clickable',
        ),
      ].find((e) => (e.textContent || '').includes(name));
      if (byText) {
        (byText as HTMLElement).click();
        return 'clicked text-match';
      }
      const tiles = [
        ...document.querySelectorAll('.templates-catalog-tile[data-test], [data-test-id]'),
      ]
        .slice(0, 8)
        .map((e) => e.getAttribute('data-test') || e.getAttribute('data-test-id') || '');
      return 'not found; visible=' + JSON.stringify(tiles);
    }`,
  );
}

function readWizardNextState(browserSession: string, templateName: string): string {
  return evalInBrowser(
    browserSession,
    `() => {
      const name = ${JSON.stringify(templateName)};
      const card =
        document.querySelector('.templates-catalog-tile[data-test="' + name + '"]') ||
        document.querySelector('[data-test="' + name + '"]') ||
        document.querySelector('[data-test-id="' + name + '"]');
      const selected =
        !!card &&
        (card.classList.contains('pf-m-selected') ||
          card.getAttribute('aria-selected') === 'true' ||
          !!document.querySelector('.vm-catalog-row--selected'));
      const next =
        document.querySelector('[data-test="wizard-next-button"], [data-testid="wizard-next-button"]') ||
        [...document.querySelectorAll('.pf-v6-c-wizard button.pf-m-primary, button')].find((b) =>
          /^\\s*Next\\s*$/i.test((b.textContent || '').trim()),
        );
      const disabled =
        next &&
        (Boolean((next as HTMLButtonElement).disabled) ||
          next.getAttribute('aria-disabled') === 'true');
      return JSON.stringify({
        selected,
        nextDisabled: next ? disabled : null,
        path: location.pathname + location.search,
        vmName: (document.querySelector('#vm-name') as HTMLInputElement | null)?.value || '',
      });
    }`,
  );
}

/**
 * Wizard Deployment details → Location → Project = test namespace.
 * Bare /vm-wizard defaults to "default"; E2E always calls selectLocationProject(testNs).
 */
export function selectWizardLocationProject(browserSession: string, namespace: string): string {
  const ns = String(namespace || '').trim();
  if (!ns) return 'Error: selectWizardLocationProject requires namespace';

  const already = evalInBrowser(
    browserSession,
    `() => {
      const ns = ${JSON.stringify(ns)};
      const wizard = document.querySelector('.vm-creation-wizard') || document;
      const toggle = wizard.querySelector('[data-test="namespace-dropdown-menu-toggle"]');
      const toggleText = (toggle?.textContent || '').replace(/\\s+/g, ' ').trim();
      if (toggleText.includes(ns)) return 'already=' + toggleText;
      const display = document.querySelector('.vm-creation-location-display__content');
      const displayText = (display?.textContent || '').replace(/\\s+/g, ' ').trim();
      if (displayText.includes(ns)) return 'already-display=' + displayText;
      return 'current=' + (toggleText || displayText || '(empty)');
    }`,
  );
  if (/^already/.test(already)) return already;

  // Open Location edit when only the summary is shown (Edit pencil / "Edit VM creation location").
  const toggleVisible = evalInBrowser(
    browserSession,
    `() => {
      const t = document.querySelector(
        '.vm-creation-wizard [data-test="namespace-dropdown-menu-toggle"], [data-test="namespace-dropdown-menu-toggle"]',
      );
      return t ? 'visible' : 'hidden';
    }`,
  );
  if (toggleVisible !== 'visible') {
    let edit = clickTarget(browserSession, 'button[aria-label="Edit VM creation location"]');
    if (edit.startsWith('Error:')) {
      edit = clickByExactText(browserSession, 'Edit');
    }
    waitSeconds(1);
    if (edit.startsWith('Error:') && edit !== 'not found: edit') {
      // clickByExactText returns "not found" without Error: prefix
    }
  }

  let out = clickTarget(
    browserSession,
    '.vm-creation-wizard [data-test="namespace-dropdown-menu-toggle"]',
  );
  if (out.startsWith('Error:')) {
    out = clickTarget(browserSession, '[data-test="namespace-dropdown-menu-toggle"]');
  }
  if (out.startsWith('Error:')) return `Error: Location project toggle: ${out}`;
  waitSeconds(1);

  out = fillTarget(browserSession, '[data-test="dropdown-text-filter"]', ns);
  if (out.startsWith('Error:')) {
    // Some builds use a plain search input inside the menu.
    out = fillTarget(
      browserSession,
      '[role="menu"] input, .pf-v6-c-menu input, input[aria-label*="ilter" i]',
      ns,
    );
  }
  waitSeconds(1);

  const picked = evalInBrowser(
    browserSession,
    `() => {
      const ns = ${JSON.stringify(ns)};
      const items = [...document.querySelectorAll('[role="menuitem"], [role="option"]')];
      const exact = items.find((e) => (e.textContent || '').replace(/\\s+/g, ' ').trim() === ns);
      const fuzzy = exact || items.find((e) => (e.textContent || '').includes(ns));
      if (!fuzzy) {
        return 'not found; items=' + JSON.stringify(items.slice(0, 8).map((e) => (e.textContent || '').trim()));
      }
      (fuzzy as HTMLElement).click();
      return 'selected=' + ns;
    }`,
  );
  waitSeconds(1);

  const verify = evalInBrowser(
    browserSession,
    `() => {
      const ns = ${JSON.stringify(ns)};
      const toggle = document.querySelector(
        '.vm-creation-wizard [data-test="namespace-dropdown-menu-toggle"], [data-test="namespace-dropdown-menu-toggle"]',
      );
      const text = (toggle?.textContent || '').replace(/\\s+/g, ' ').trim();
      return text.includes(ns) ? 'ok=' + text : 'mismatch=' + (text || '(empty)');
    }`,
  );
  return `${already}; ${picked}; ${verify}`;
}

/**
 * After catalog tile is selected: E2E path Next → Customization → Next → Review →
 * start-after-create → Create (VmCreationWizard* components).
 */
async function advanceWizardPastCatalogToCreate(browserSession: string): Promise<string[]> {
  const notes: string[] = [];
  let out = clickWizardNext(browserSession);
  notes.push(`Next(catalog→customization): ${out}`);
  await waitForRendered(browserSession, 20_000);
  waitSeconds(1);

  out = clickWizardNext(browserSession);
  notes.push(`Next(customization→review): ${out}`);
  await waitForRendered(browserSession, 20_000);
  waitSeconds(1);

  out = ensureStartAfterCreateChecked(browserSession);
  notes.push(`start-after-create: ${out}`);
  waitSeconds(1);

  out = clickWizardCreate(browserSession);
  notes.push(`Create VirtualMachine: ${out}`);
  await waitForRendered(browserSession, 30_000);
  return notes;
}

/**
 * Deterministic Create-from-template bootstrap (main) — mirrors Playwright E2E:
 * /vm-wizard → Location project → Template method → generate name → Next → All/User → tile
 * → Next → Customization → Next → Review → start-after-create → Create VirtualMachine
 */
export async function bootstrapVmWizardTemplateSelect(
  browserSession: string,
  options: { namespace: string; templateName: string; releaseBranch?: string | null },
): Promise<string> {
  const ns = options.namespace;
  const name = options.templateName;
  const notes: string[] = [];

  const { resolveUiNavMap } = await import('./ui-nav-map');
  const map = resolveUiNavMap(options.releaseBranch);
  const entry = map.createVmEntry(ns);

  const nav = gotoConsoleUrl(browserSession, entry);
  if (nav.output.startsWith('Error:')) {
    return `Error: goto create entry failed: ${nav.output}`;
  }
  notes.push(`goto ${nav.resolvedUrl} (${map.eraLabel})`);
  await waitForRendered(browserSession, 20_000);

  // Bare /vm-wizard lands on default — always pin Location → Project to the test namespace first.
  {
    const loc = selectWizardLocationProject(browserSession, ns);
    notes.push(`location project: ${loc}`);
    waitSeconds(1);
  }

  // Deployment details: select Template creation method (id="template")
  let out = clickTarget(browserSession, '#template');
  if (out.startsWith('Error:')) {
    out = clickTarget(browserSession, '[data-test="creation-method-template"]');
  }
  if (out.startsWith('Error:')) {
    out = clickByExactText(browserSession, 'Template');
  }
  notes.push(`creationMethod template: ${out.slice(0, 120)}`);
  waitSeconds(1);

  // All wizard versions: Next stays disabled until a DNS1123 VM name exists.
  out = clickTarget(browserSession, '[data-test="generate-vm-name-button"]');
  if (out.startsWith('Error:')) {
    out = clickTarget(browserSession, 'button[aria-label="Generate unique VM name"]');
  }
  if (out.startsWith('Error:')) {
    const fallbackName = `${name}-vm`
      .replace(/[^a-z0-9-]/gi, '')
      .toLowerCase()
      .slice(0, 63);
    out = fillTarget(browserSession, '#vm-name', fallbackName || `pw-onqa-${Date.now()}`);
    notes.push(`vm-name fill fallback: ${out.slice(0, 120)}`);
  } else {
    notes.push(`generate unique VM name: ${out.slice(0, 120)}`);
  }
  waitSeconds(1);

  out = clickWizardNext(browserSession);
  if (out.startsWith('not found') || out.startsWith('disabled')) {
    out = clickByExactText(browserSession, 'Next');
  }
  notes.push(`Next(method→catalog): ${out}`);
  await waitForRendered(browserSession, 25_000);

  // Prefer All templates first: clones may still look "default" until labels scrub lands.
  // Then User templates. Always set search query so the tile is findable.
  let tileSelected = false;
  for (const filter of [
    { sel: '[data-test="catalog-template-filter-all-items"]', label: 'All templates' },
    { sel: '[data-test="catalog-template-filter-user"]', label: 'User templates' },
  ] as const) {
    out = clickTarget(browserSession, filter.sel);
    if (out.startsWith('Error:')) out = clickByExactText(browserSession, filter.label);
    notes.push(`${filter.label}: ${out.slice(0, 100)}`);
    waitSeconds(1);

    // Search box (debounced in UI) — fill and wait.
    const searchFilled = evalInBrowser(
      browserSession,
      `() => {
        const input = document.querySelector(
          'input[aria-label*="ilter" i], input[placeholder*="ilter" i], input[type="search"], .co-text-filter input, input.pf-v6-c-text-input-group__text-input',
        ) as HTMLInputElement | null;
        if (!input) return 'no search input';
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, ${JSON.stringify(name)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return 'search=' + input.value;
      }`,
    );
    notes.push(`search: ${searchFilled}`);
    waitSeconds(2);

    // Poll for tile / text match (catalog can be slow to load sources).
    for (let attempt = 1; attempt <= 5; attempt++) {
      out = clickTemplateCatalogItem(browserSession, name);
      notes.push(`select attempt ${attempt}: ${out}`);
      waitSeconds(1);
      const state = readWizardNextState(browserSession, name);
      notes.push(`state: ${state}`);
      if (/"selected":true/.test(state) || /"nextDisabled":false/.test(state)) {
        tileSelected = true;
        break;
      }
      if (!/not found/i.test(out)) {
        // Click registered but selection flag flaky — try Next enable via second click.
        clickTemplateCatalogItem(browserSession, name);
        waitSeconds(1);
        const state2 = readWizardNextState(browserSession, name);
        notes.push(`state2: ${state2}`);
        if (/"selected":true/.test(state2) || /"nextDisabled":false/.test(state2)) {
          tileSelected = true;
          break;
        }
      }
      waitSeconds(2);
    }
    if (tileSelected) break;
  }

  if (!tileSelected) {
    notes.push(
      'WARN: template tile not selected after All/User + search — agent must click the visible tile matching the seeded name before Next',
    );
    return notes.join('\n');
  }

  // Finish wizard the way E2E does (catalog was where agents stalled).
  notes.push(...(await advanceWizardPastCatalogToCreate(browserSession)));
  notes.push(
    'Bootstrap finished Create VirtualMachine — agent: open VM YAML/details and judge spec.runStrategy Always vs RerunOnFailure',
  );
  return notes.join('\n');
}

/**
 * Mid-run recovery when the operator is stuck on /vm-wizard Template step.
 * Selects the tile via data-test={name} and advances ONE Next → Customization.
 * Does not Create — CPU|Memory / hostname / RunStrategy STR continue from Customization.
 */
export function recoverVmWizardIfStuck(
  browserSession: string,
  templateName: string,
  testNamespace?: string,
): string {
  let name = String(templateName || '').trim();
  const path = evalInBrowser(browserSession, '() => location.pathname + location.search');
  if (!/vm-wizard/i.test(path)) return `recover skipped: not on vm-wizard (${path})`;

  const notes: string[] = [`path=${path}`];
  const ns = String(testNamespace || '').trim();
  if (ns) {
    notes.push(`location: ${selectWizardLocationProject(browserSession, ns)}`);
  }
  const gen = clickTarget(browserSession, '[data-test="generate-vm-name-button"]');
  if (!gen.startsWith('Error:')) notes.push(`generate-name: ok`);

  // Prefer All templates (common openshift tiles like rhel9-server-small).
  clickTarget(browserSession, '[data-test="catalog-template-filter-all-items"]');
  clickByExactText(browserSession, 'All templates');

  if (!name) {
    // URL ?name=rhel9 or sole visible tile.
    const inferred = evalInBrowser(
      browserSession,
      `() => {
        const q = new URLSearchParams(location.search).get('name') || '';
        const tiles = [...document.querySelectorAll('.templates-catalog-tile[data-test]')].map(
          (e) => e.getAttribute('data-test') || '',
        );
        if (tiles.length === 1) return tiles[0];
        if (q) {
          const hit = tiles.find((t) => t.includes(q) || q.includes(t));
          if (hit) return hit;
        }
        return tiles[0] || '';
      }`,
    );
    name = String(inferred || '').trim();
    notes.push(`inferred-tile=${name || '(none)'}`);
  }
  if (!name) return notes.concat('recover skipped: no template name').join('; ');

  // Search then click data-test tile (not data-test-id — that never matches).
  evalInBrowser(
    browserSession,
    `() => {
      const input = document.querySelector(
        'input[aria-label*="ilter" i], input[placeholder*="ilter" i], input[type="search"], .co-text-filter input, input.pf-v6-c-text-input-group__text-input',
      ) as HTMLInputElement | null;
      if (!input) return 'no search';
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, ${JSON.stringify(name)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return 'search=' + input.value;
    }`,
  );
  waitSeconds(1);

  notes.push(`tile: ${clickTemplateCatalogItem(browserSession, name)}`);
  if (/not found/i.test(notes[notes.length - 1] || '')) {
    clickTarget(browserSession, '[data-test="catalog-template-filter-user"]');
    notes.push(`tile-user: ${clickTemplateCatalogItem(browserSession, name)}`);
  }
  // Second click if first registered but form selection flaky.
  const state = readWizardNextState(browserSession, name);
  notes.push(`state: ${state}`);
  if (/"nextDisabled":true/.test(state) || /"selected":false/.test(state)) {
    clickTemplateCatalogItem(browserSession, name);
    waitSeconds(1);
    notes.push(`state2: ${readWizardNextState(browserSession, name)}`);
  }

  const next = clickWizardNext(browserSession);
  notes.push(`wizard-next→Customization: ${next}`);
  if (/disabled/i.test(next)) {
    // Last resort: click the only visible tile again then Next.
    evalInBrowser(
      browserSession,
      `() => {
        const tile = document.querySelector('.templates-catalog-tile[data-test]') as HTMLElement | null;
        tile?.click();
        return tile ? 'clicked-first-tile=' + tile.getAttribute('data-test') : 'no-tile';
      }`,
    );
    waitSeconds(1);
    notes.push(`wizard-next-retry: ${clickWizardNext(browserSession)}`);
  }
  return notes.join('; ');
}

/**
 * Read-only DOM inspection via playwright-cli eval for attributes/classes/switches/dividers
 * that are not visible in the ARIA accessibility snapshot.
 */
export function inspectDomSelector(browserSession: string, selector: string): string {
  const sel = String(selector || '').trim();
  if (!sel) return 'Error: inspect_dom requires a CSS selector';
  const script = `() => {
    const sel = ${JSON.stringify(sel)};
    let nodes;
    try {
      nodes = Array.from(document.querySelectorAll(sel));
    } catch (e) {
      return { error: 'Invalid CSS selector: ' + (e && e.message ? e.message : String(e)) };
    }
    return {
      selector: sel,
      totalMatches: nodes.length,
      matches: nodes.slice(0, 12).map((el) => {
        const rect = el.getBoundingClientRect();
        const attrs = {};
        for (const name of el.getAttributeNames()) {
          if (
            name === 'id' ||
            name === 'class' ||
            name === 'role' ||
            name === 'type' ||
            name === 'href' ||
            name === 'disabled' ||
            name === 'checked' ||
            name.startsWith('aria-') ||
            name.startsWith('data-test') ||
            name.startsWith('data-ouia')
          ) {
            attrs[name] = (el.getAttribute(name) || '').slice(0, 160);
          }
        }
        const inputEl = el instanceof HTMLInputElement ? el : null;
        return {
          tag: el.tagName.toLowerCase(),
          visible: rect.width > 0 && rect.height > 0,
          rect: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            w: Math.round(rect.width),
            h: Math.round(rect.height),
          },
          checked: inputEl ? inputEl.checked : undefined,
          disabled: 'disabled' in el ? Boolean(el.disabled) : undefined,
          attrs,
          text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 240),
        };
      }),
    };
  }`;
  return evalInBrowser(browserSession, script);
}

const BENIGN_CONSOLE_RE =
  /(?:favicon\.ico|ResizeObserver loop|Download the React DevTools|\[HMR\]|WebSocket connection to .* failed|Missing i18n key|i18next::|lightspeed|Lightspeed|Failed to load resource: the server responded with a status of 404|net::ERR_|Download the Apollo)/i;

/** Expected K8s 404s for Stopped VMs / optional plugins — not plugin-init failures. */
const BENIGN_HTTP_404_RE =
  /\/(virtualmachineinstances|datavolumes|persistentvolumeclaims|lightspeed|console-plugin)/i;

/** Best-effort console masthead / user-menu username (for non-priv auth checks). */
export function captureMastheadUsername(browserSession: string): string {
  // Avoid embedding "kube:admin" in the evaluate source — playwright-cli echoes it in ### Ran Playwright code.
  const out = evalInBrowser(
    browserSession,
    `() => {
      const pick = (el) => {
        if (!el) return '';
        return (el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      };
      const candidates = [
        document.querySelector('[data-test="username"]'),
        document.querySelector('[data-test="user-dropdown"] [data-test="username"]'),
        document.querySelector('[data-test="user-dropdown"]'),
        document.querySelector('#user-dropdown, button[data-test="user-dropdown-toggle"]'),
        document.querySelector('button[aria-label*="User menu" i]'),
      ].filter(Boolean);
      for (const el of candidates) {
        const t = pick(el);
        if (t && t.length > 0 && t.length < 80) return t;
      }
      return '';
    }`,
  );
  if (!out || out.startsWith('Error:')) return '';
  return out.replace(/^"+|"+$/g, '').trim();
}

/**
 * Capture recent browser console errors and HTTP >=400 API requests via playwright-cli
 * so runtime React crashes or K8s 403/422/500 responses surface clearly.
 */
export function captureBrowserDiagnostics(browserSession: string): string {
  const sections: string[] = [];

  const mastheadUser = captureMastheadUsername(browserSession);
  if (mastheadUser) sections.push(`Masthead / User menu: ${mastheadUser}`);

  const consoleOut = executeBoundArgv(browserSession, ['console', 'error'], 15_000);
  if (consoleOut && !consoleOut.startsWith('Error:')) {
    const errLines = consoleOut
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !BENIGN_CONSOLE_RE.test(l) && !/^no console/i.test(l))
      .slice(-10);
    if (errLines.length > 0) {
      sections.push(
        `Console errors (benign i18n/HMR/favicon filtered — do not Unable-to-test for noise alone):\n${errLines.join(
          '\n',
        )}`,
      );
    }
  }

  const reqOut = executeBoundArgv(browserSession, ['requests'], 15_000);
  if (reqOut && !reqOut.startsWith('Error:')) {
    const failedReqs = reqOut
      .split('\n')
      .map((l) => l.trim())
      .filter(
        (l) =>
          /\b(4\d\d|5\d\d)\b/.test(l) &&
          !/favicon\.ico/i.test(l) &&
          !(/\b404\b/.test(l) && BENIGN_HTTP_404_RE.test(l)),
      )
      .slice(-10);
    if (failedReqs.length > 0) {
      sections.push(
        `HTTP >=400 requests (Stopped-VM VMI/DV 404s filtered — judge live UI Expected, not noise):\n${failedReqs.join(
          '\n',
        )}`,
      );
    }
  }

  if (sections.length === 0) {
    return '(no actionable console / HTTP errors — benign i18n & Stopped-VM 404s ignored)';
  }
  return `${sections.join(
    '\n\n',
  )}\n\n(Reminder: benign console/network noise is not Unable-to-test when the Virtualization UI loaded and Expected was judged.)`;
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

/**
 * Portal roots for modals, drawers, and PatternFly Popper menus (.pf-v6-c-menu wraps
 * MenuSearch / Switch / Filter siblings that sit outside <ul role="menu">).
 */
export const OVERLAY_SNAPSHOT_TARGETS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '.pf-v6-c-menu',
  '[role="menu"]',
  '[role="listbox"]',
] as const;

function snapshotLooksEmpty(out: string): boolean {
  if (!out || out.startsWith('Error:')) return true;
  if (/no (?:matching )?element|not found|0 elements?/i.test(out)) return true;
  if (out.length < 60 && !/\b(button|textbox|menuitem|checkbox|switch|heading)\b/i.test(out)) {
    return true;
  }
  return false;
}

export function buildSnapshotArgv(options?: { target?: string; depth?: number }): string[] {
  const argv = ['snapshot'];
  const target = String(options?.target || '').trim();
  if (target) {
    argv.push(normalizeTargetArg(target));
  }
  const depth = options?.depth;
  if (depth != null && Number.isFinite(depth) && depth > 0) {
    argv.push('--depth', String(Math.floor(depth)));
  }
  return argv;
}

/** Inspect raw ARIA tree for open portal roles so we never spawn CLI probes on plain pages. */
export function detectOverlayTargetsInSnapshot(
  pageSnapshot: string,
): Array<typeof OVERLAY_SNAPSHOT_TARGETS[number]> {
  if (!pageSnapshot) return [];
  const targets: Array<typeof OVERLAY_SNAPSHOT_TARGETS[number]> = [];
  if (/(?:^|\n)\s*-\s*dialog\b/i.test(pageSnapshot)) {
    targets.push('[role="dialog"]');
  }
  if (/(?:^|\n)\s*-\s*alertdialog\b/i.test(pageSnapshot)) {
    targets.push('[role="alertdialog"]');
  }
  if (/(?:^|\n)\s*-\s*(?:menu|menuitem|listbox)\b/i.test(pageSnapshot)) {
    targets.push('.pf-v6-c-menu', '[role="menu"]', '[role="listbox"]');
  }
  return targets;
}

/** Snapshot open dialogs/menus only (small, always fits the tool budget). */
export function snapshotOpenOverlays(
  browserSession: string,
  targets: readonly string[] = OVERLAY_SNAPSHOT_TARGETS,
): string {
  const parts: string[] = [];
  for (const sel of targets) {
    const out = executeBoundArgv(browserSession, buildSnapshotArgv({ target: sel }));
    if (snapshotLooksEmpty(out)) continue;
    parts.push(`### overlay ${sel}\n${out}`);
    // Skip redundant [role="menu"] if .pf-v6-c-menu already captured the full popper
    if (sel === '.pf-v6-c-menu') break;
  }
  return parts.join('\n\n');
}

/**
 * Full page snapshot, with open overlays prepended when truncation could hide portals.
 * Pass `target` to scope to one root (e.g. [role=dialog] or .pf-v6-c-menu) without the page body,
 * or `preCapturedPage` from `waitForRendered` to avoid spawning a second full snapshot.
 */
/** If playwright-cli is wedged on File chooser, upload a fixture then retry once. */
function withFileChooserClearRetry(browserSession: string, run: () => string): string {
  const out = run();
  if (!isModalStateBlock(out)) return out;
  const cleared = clearPlaywrightModalState(browserSession);
  const retry = run();
  const note = `Note: cleared File chooser/modal (${cleared}). Prefer upload_file() — never click Browse.\n`;
  return isModalStateBlock(retry) ? `${note}${out}\n${retry}` : `${note}${retry}`;
}

export function captureAgentSnapshot(
  browserSession: string,
  options?: {
    target?: string;
    depth?: number;
    maxChars?: number;
    preCapturedPage?: string;
  },
): string {
  const maxChars = options?.maxChars ?? 12_000;
  const target = String(options?.target || '').trim();

  return withFileChooserClearRetry(browserSession, () => {
    if (target) {
      // When agent asks for [role=menu], try .pf-v6-c-menu first so PF MenuSearch/Switch headers are included
      const candidates =
        target === '[role=menu]' || target === '[role="menu"]'
          ? ['.pf-v6-c-menu', target]
          : [target];
      for (const candidate of candidates) {
        const focused = executeBoundArgv(
          browserSession,
          buildSnapshotArgv({ target: candidate, depth: options?.depth }),
        );
        if (!snapshotLooksEmpty(focused) && !isModalStateBlock(focused)) {
          return trimForAgent(`### snapshot ${candidate}\n${focused}`, maxChars);
        }
        if (isModalStateBlock(focused)) return focused;
      }
    }

    const page =
      options?.preCapturedPage != null &&
      options?.depth == null &&
      !isModalStateBlock(options.preCapturedPage)
        ? options.preCapturedPage
        : executeBoundArgv(browserSession, buildSnapshotArgv({ depth: options?.depth }));

    if (isModalStateBlock(page)) return page;

    const matchedTargets = page.length > maxChars ? detectOverlayTargetsInSnapshot(page) : [];
    const overlays =
      matchedTargets.length > 0 ? snapshotOpenOverlays(browserSession, matchedTargets) : '';

    if (overlays) {
      const overlayBudget = Math.min(Math.floor(maxChars * 0.55), overlays.length + 64);
      const pageBudget = Math.max(1_500, maxChars - overlayBudget - 48);
      return (
        `### open overlays (menus/dialogs)\n${trimForAgent(overlays, overlayBudget)}\n\n` +
        `### page\n${trimForAgent(page, pageBudget)}`
      );
    }

    return trimForAgent(page, maxChars);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractRef(snapshot: string, keyword: string): string | null {
  for (const line of snapshot.split('\n')) {
    if (line.toLowerCase().includes(keyword.toLowerCase())) {
      const refMatch = line.match(/\b(e\d+)\b/);
      if (refMatch) return refMatch[1];
    }
  }
  return null;
}

/** Prefer role-bearing lines (textbox/button) over headings that share the same label. */
function extractRoleRef(snapshot: string, role: string, name: string): string | null {
  const re = new RegExp(`${role}\\s+"${name}"`, 'i');
  for (const line of snapshot.split('\n')) {
    if (re.test(line)) {
      const refMatch = line.match(/\b(e\d+)\b/);
      if (refMatch) return refMatch[1];
    }
  }
  return null;
}

function looksLikeLogin(snapshot: string): boolean {
  const lower = snapshot.toLowerCase();
  // Do not treat a lone "kube:admin" masthead/string as login — post-login pages can mention it.
  return (
    lower.includes('textbox "username"') ||
    lower.includes('log in to your account') ||
    lower.includes('log in with') ||
    lower.includes('#inputusername') ||
    lower.includes('identity provider') ||
    (/kube:admin/i.test(snapshot) && /test-users|htpasswd|log in/i.test(snapshot))
  );
}

function looksLikeConsole(snapshot: string): boolean {
  const lower = snapshot.toLowerCase();
  return (
    lower.includes('skip to content') ||
    lower.includes('virtualization') ||
    lower.includes('workloads') ||
    (lower.includes('overview') && lower.includes('navigation'))
  );
}

function looksLikeLoading(snapshot: string): boolean {
  const lower = snapshot.toLowerCase();
  if (lower.includes('taking longer than usual')) return true;
  if (lower.includes('still loading')) return true;
  if (/progressbar\s+"contents"/i.test(snapshot)) return true;
  if (/progressbar/i.test(snapshot) && !looksLikeLogin(snapshot) && !looksLikeConsole(snapshot)) {
    return true;
  }
  if (snapshot.length < 500 && !looksLikeLogin(snapshot)) return true;
  return false;
}

export async function waitForRendered(browserSession: string, maxWaitMs = 25_000): Promise<string> {
  const start = Date.now();
  let snapshot = executeBoundArgv(browserSession, buildSnapshotArgv());
  while (
    (snapshot.length < 400 || looksLikeLoading(snapshot)) &&
    !snapshot.startsWith('Error:') &&
    Date.now() - start < maxWaitMs
  ) {
    await sleep(800);
    snapshot = executeBoundArgv(browserSession, buildSnapshotArgv());
  }
  return snapshot;
}

export function waitSeconds(seconds: number): void {
  const clamped = Math.min(30, Math.max(1, Math.floor(seconds)));
  sleepSync(clamped * 1000);
}

function writeCliConfig(browserSession: string, config: SessionConfig): string {
  const configDir = path.join(process.cwd(), 'playwright', 'on-qa', '.playwright');
  fs.mkdirSync(configDir, { recursive: true });
  const configPath = path.join(configDir, `cli.config.${browserSession}.json`);
  const baseURL = config.consoleUrl ? config.consoleUrl.replace(/\/$/, '') : undefined;
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        browser: {
          browserName: config.browser,
          launchOptions: {
            headless: !config.headed,
            args: ['--ignore-certificate-errors', '--no-sandbox', '--disable-dev-shm-usage'],
          },
          contextOptions: {
            ...(baseURL ? { baseURL } : {}),
            viewport: { width: config.viewportWidth, height: config.viewportHeight },
            ignoreHTTPSErrors: true,
          },
        },
        timeouts: { action: 60000, navigation: 90000 },
        testIdAttribute: 'data-test',
      },
      null,
      2,
    ),
  );
  return configPath;
}

export async function openBoundBrowser(
  browserSession: string,
  config: SessionConfig,
): Promise<void> {
  const configPath = writeCliConfig(browserSession, config);
  execPlaywrightCliRaw([
    `-s=${browserSession}`,
    'open',
    '--config',
    configPath,
    '--browser',
    config.browser,
    config.consoleUrl,
  ]);
  execPlaywrightCliRaw([
    `-s=${browserSession}`,
    'resize',
    String(config.viewportWidth),
    String(config.viewportHeight),
  ]);
}

function pickIdpRef(snapshot: string, preferredIdp?: string): string | null {
  if (preferredIdp) {
    const preferred =
      extractRef(snapshot, preferredIdp) || extractRef(snapshot, `Log in with ${preferredIdp}`);
    if (preferred) return preferred;
  }
  return (
    extractRef(snapshot, 'test-users') ||
    extractRef(snapshot, 'kube:admin') ||
    extractRef(snapshot, 'htpasswd') ||
    extractRef(snapshot, 'Log in with')
  );
}

function snapshotHasLoginFields(snapshot: string): boolean {
  return Boolean(
    extractRoleRef(snapshot, 'textbox', 'Username') ||
      extractRef(snapshot, 'Username') ||
      /#inputUsername|inputUsername/i.test(snapshot),
  );
}

/** Click first selector that works (playwright-cli rejects comma-or lists). */
function clickFirstSelector(browserSession: string, selectors: string[]): boolean {
  for (const sel of selectors) {
    const out = clickTarget(browserSession, sel);
    if (!out.startsWith('Error:')) return true;
  }
  return false;
}

/**
 * OpenShift OAuth credential form — same stable ids as E2E LoginPage
 * (`#inputUsername` / `#inputPassword` / `#co-login-button`). Prefer CSS over
 * aria snapshot refs (refs drift / can target the wrong control on 4.19 oauth).
 */
function fillOauthCredentialForm(
  browserSession: string,
  _snapshot: string,
  username: string,
  password: string,
): { ok: boolean; detail: string } {
  void _snapshot;
  const userFill = fillTarget(browserSession, '#inputUsername', username);
  if (userFill.startsWith('Error:')) {
    return { ok: false, detail: `username (#inputUsername): ${userFill}` };
  }
  const passFill = fillTarget(browserSession, '#inputPassword', password);
  if (passFill.startsWith('Error:')) {
    return { ok: false, detail: `password (#inputPassword): ${passFill}` };
  }
  if (
    !clickFirstSelector(browserSession, [
      '#co-login-button',
      'button[type="submit"]',
      'button:has-text("Log in")',
    ])
  ) {
    pressKey(browserSession, 'Enter');
  }
  return { ok: true, detail: 'filled #inputUsername/#inputPassword' };
}

function extractLoginError(snapshot: string): string {
  const alert =
    snapshot.match(
      /(?:alert|Login error|An authentication error occurred|Invalid username or password)[^\n]{0,160}/i,
    )?.[0] || '';
  return alert.replace(/\s+/g, ' ').trim().slice(0, 200);
}

async function pollForConsoleAfterLogin(
  browserSession: string,
  maxWaitMs = 45_000,
): Promise<string> {
  const start = Date.now();
  let snapshot = executeBoundArgv(browserSession, buildSnapshotArgv());
  while (Date.now() - start < maxWaitMs) {
    if (looksLikeConsole(snapshot) && !looksLikeLogin(snapshot)) {
      return snapshot;
    }
    const err = extractLoginError(snapshot);
    if (err && /invalid username or password|authentication error/i.test(err)) {
      return snapshot;
    }
    await sleep(1_000);
    snapshot = executeBoundArgv(browserSession, buildSnapshotArgv());
  }
  return snapshot;
}

export async function loginBoundBrowser(
  browserSession: string,
  config: SessionConfig,
): Promise<string> {
  const attempts = config.nonPriv ? 3 : 1;
  let lastDetail = '';

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (config.authMethod === 'credentials' && config.idp && config.consoleUrl) {
      const encoded = encodeURIComponent(config.idp);
      executeBoundArgv(browserSession, [
        'goto',
        `${config.consoleUrl.replace(/\/$/, '')}/auth/login?idp=${encoded}`,
      ]);
    } else if (config.consoleUrl && attempt > 1) {
      executeBoundArgv(browserSession, ['goto', config.consoleUrl.replace(/\/$/, '')]);
    }

    let snapshot = await waitForRendered(browserSession, 20_000);

    if (!looksLikeLogin(snapshot) || looksLikeConsole(snapshot)) {
      return snapshot;
    }

    if (config.authMethod === 'credentials') {
      if (!snapshotHasLoginFields(snapshot)) {
        const idpRef = pickIdpRef(snapshot, config.idp);
        if (idpRef) {
          clickTarget(browserSession, idpRef);
          snapshot = await waitForRendered(browserSession, 15_000);
        } else if (config.idp) {
          const encoded = encodeURIComponent(config.idp);
          clickFirstSelector(browserSession, [
            `[title="Log in with ${config.idp}"]`,
            `a[href*="idp=${encoded}"]`,
            `a[href*="idp=${config.idp}"]`,
            `text=${config.idp}`,
          ]);
          snapshot = await waitForRendered(browserSession, 15_000);
        }
      }

      // Wait until the oauth credential fields exist (chooser → form can lag on 4.19).
      {
        const formWaitStart = Date.now();
        while (Date.now() - formWaitStart < 20_000) {
          const probe = fillTarget(browserSession, '#inputUsername', '');
          if (!probe.startsWith('Error:')) break;
          if (!snapshotHasLoginFields(snapshot)) {
            const idpRef = pickIdpRef(snapshot, config.idp);
            if (idpRef) clickTarget(browserSession, idpRef);
          }
          await sleep(1_000);
          snapshot = executeBoundArgv(browserSession, buildSnapshotArgv());
        }
      }

      const filled = fillOauthCredentialForm(
        browserSession,
        snapshot,
        config.username || '',
        config.password || '',
      );
      if (!filled.ok) {
        lastDetail = filled.detail;
        if (attempt < attempts) {
          await sleep(5_000);
          continue;
        }
        throw new Error(
          `Login form detected but username/password fields were not found (${filled.detail})`,
        );
      }
      // Prefer CSS submit (aria refs drift); then wait for console shell, not just "rendered".
      clickFirstSelector(browserSession, ['#co-login-button', 'button[type="submit"]']);
      snapshot = await pollForConsoleAfterLogin(browserSession, 45_000);
    }

    if (!looksLikeLogin(snapshot) || looksLikeConsole(snapshot)) {
      return snapshot;
    }

    lastDetail = extractLoginError(snapshot) || 'still on login page';
    if (attempt < attempts) {
      await sleep(8_000);
    }
  }

  throw new Error(
    `Console login failed — ${lastDetail} (idp=${config.idp || 'default'}, user=${
      config.username
    }).`,
  );
}

/** Video is off by default — evidence is screenshot + DOM/console/network observe loop. */
export function isVideoEnabled(): boolean {
  const raw = process.env.ON_QA_VIDEO || '';
  return raw === '1' || raw.toLowerCase() === 'true';
}

export function startVideo(
  browserSession: string,
  videoPath: string,
  size?: { width: number; height: number },
): void {
  if (!isVideoEnabled()) return;
  fs.mkdirSync(path.dirname(videoPath), { recursive: true });
  const w = size?.width || 1920;
  const h = size?.height || 1080;
  execPlaywrightCliRaw([`-s=${browserSession}`, 'video-start', '--size', `${w}x${h}`, videoPath]);
}

/** On-screen chapter card in the recording (no-op when video disabled). */
export function markVideoChapter(
  browserSession: string,
  title: string,
  description?: string,
  durationMs = 1000,
): void {
  if (!isVideoEnabled()) return;
  const safeTitle =
    title
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 120) || 'step';
  const argv = [
    `-s=${browserSession}`,
    'video-chapter',
    safeTitle,
    '--duration',
    String(durationMs),
  ];
  if (description) {
    argv.push('--description', description.replace(/[\r\n]+/g, ' ').slice(0, 500));
  }
  try {
    execPlaywrightCliRaw(argv);
  } catch {
    // best effort — do not break validation if chapter fails
  }
}

/**
 * Paint an oc command + stdout/stderr panel onto the page so the recording
 * shows what the cluster call returned.
 */
export function showOcOutputOnVideo(
  browserSession: string,
  command: string,
  output: string,
  holdMs = 1200,
): void {
  if (!isVideoEnabled()) return;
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
    evalInBrowser(browserSession, script);
    sleepSync(holdMs);
  } catch {
    // best effort
  } finally {
    try {
      evalInBrowser(
        browserSession,
        `() => { document.getElementById('on-qa-oc-overlay')?.remove(); return 'cleared'; }`,
      );
    } catch {
      // best effort
    }
  }
}

export function stopVideo(browserSession: string): void {
  if (!isVideoEnabled()) return;
  try {
    execPlaywrightCliRaw([`-s=${browserSession}`, 'video-stop']);
  } catch {
    // best effort
  }
}

/**
 * Tight UI observe loop: route + a11y snapshot + DOM optional + console/network + screenshot.
 * Prefer this over separate snapshot/check_browser_errors after interactions.
 */
export function captureUiObserveBundle(
  browserSession: string,
  options?: {
    target?: string;
    selector?: string;
    screenshotPath?: string;
    snapshotMaxChars?: number;
    /** Skip screenshot + shrink snap — for post-click auto-observe (fast path). */
    lean?: boolean;
  },
): { text: string; screenshotPath: string | null } {
  const lean = Boolean(options?.lean);
  const snapshotMax = options?.snapshotMaxChars ?? (lean ? 2_500 : 5_000);
  const parts: string[] = [];

  const url = evalInBrowser(
    browserSession,
    '() => location.pathname + location.search + location.hash',
  );
  parts.push(`## Route\n${url || '(unknown)'}`);

  const snap = captureAgentSnapshot(browserSession, {
    target: options?.target,
    maxChars: snapshotMax,
  });
  parts.push(`## Accessibility snapshot\n${snap}`);

  if (options?.selector?.trim()) {
    parts.push(
      `## DOM ${options.selector.trim()}\n${inspectDomSelector(browserSession, options.selector)}`,
    );
  }

  parts.push(`## Console / network\n${captureBrowserDiagnostics(browserSession)}`);

  let screenshotPath: string | null = null;
  if (!lean) {
    const shotPath =
      options?.screenshotPath ||
      path.join(os.tmpdir(), `on-qa-observe-${browserSession}-${Date.now()}.png`);
    try {
      clearPlaywrightModalState(browserSession);
      const out = executeBoundArgv(browserSession, ['screenshot', '--filename', shotPath]);
      if (fs.existsSync(shotPath) && fs.statSync(shotPath).size > 0) {
        screenshotPath = shotPath;
        parts.push(`## Screenshot\n${shotPath}`);
      } else if (out) {
        parts.push(`## Screenshot\n(failed: ${out.slice(0, 200)})`);
      }
    } catch (err) {
      parts.push(`## Screenshot\n(error: ${(err as Error).message})`);
    }
  }

  return { text: parts.join('\n\n'), screenshotPath };
}

export function closeBoundBrowser(browserSession: string): void {
  try {
    execPlaywrightCliRaw([`-s=${browserSession}`, 'close']);
  } catch {
    // best effort
  }
}

const PAGE_SETTLED_JS = `() => {
  if (document.readyState !== 'complete') return 'loading';
  // Prefer capturing while validation overlays are still open (Delete dialog, upload toasts).
  const overlay = document.querySelector(
    '[data-test="dialog-modal"], .pf-v6-c-modal-box, [role="dialog"], [data-test="upload-progress-toast"], [data-test="upload-progress-success-toast"], .pf-v6-c-alert-group .pf-v6-c-alert',
  );
  if (overlay) {
    const style = window.getComputedStyle(overlay);
    if (style.display !== 'none' && style.visibility !== 'hidden') return 'ready-overlay';
  }
  const spinners = document.querySelectorAll('.pf-v6-c-spinner, .pf-v5-c-spinner, .co-m-loader, [role="progressbar"]');
  for (const s of spinners) {
    const style = window.getComputedStyle(s);
    if (style.display !== 'none' && style.visibility !== 'hidden' && s.getClientRects().length > 0) {
      return 'spinner';
    }
  }
  const textLen = (document.body?.innerText || '').trim().length;
  if (/not\\s+found|404|does not exist/i.test(document.body?.innerText || '')) return 'not-found';
  return textLen > 20 ? 'ready' : 'empty';
}`;

/** playwright-cli `upload` when no File chooser is open (wording varies by CLI version). */
function isNoOpenFileChooserError(output: string): boolean {
  return /no file chooser|requires an open file chooser|no open file chooser|file chooser is not open|related modal state|can only be used when/i.test(
    output,
  );
}

/**
 * playwright-cli blocks almost every tool (incl. screenshot) while a File chooser or
 * JS dialog modal state is open. Clear those so evidence capture can proceed.
 * File chooser: only `upload` clears it (Escape does not). Prefer satisfying with a
 * fixture file over cancel (CLI upload always requires a path).
 */
export function clearPlaywrightModalState(browserSession: string): string {
  const notes: string[] = [];
  const dismiss = executeBoundArgv(browserSession, ['dialog-dismiss']);
  if (!dismiss.startsWith('Error:')) {
    notes.push('dismissed JS dialog');
  }
  // Probe/satisfy open File chooser — no-op when none is open (do not log that as failure).
  const filePath = ensureOnQaUploadImage();
  const uploadOut = executeBoundArgv(browserSession, ['upload', filePath]);
  if (!uploadOut.startsWith('Error:')) {
    notes.push(`cleared File chooser via upload(${path.basename(filePath)})`);
  } else if (!isNoOpenFileChooserError(uploadOut)) {
    notes.push(`upload: ${uploadOut.replace(/\s+/g, ' ').slice(0, 160)}`);
  }
  return notes.join('; ') || 'no modal cleared';
}

function isModalStateBlock(output: string): boolean {
  return /does not handle the modal state|File chooser|modal state/i.test(output);
}

/**
 * Capture a still of the current validation UI. Call while fixtures / dialogs / toasts
 * are still on screen — before oc cleanup deletes resources (post-cleanup shots are often 404).
 */
export async function takeBoundScreenshot(
  browserSession: string,
  ticketKey: string,
  filepath = path.join(artifactDir(ticketKey), 'evidence.png'),
): Promise<string | null> {
  // Unwedge File chooser / alert before settle + screenshot (both are blocked otherwise).
  const cleared = clearPlaywrightModalState(browserSession);
  if (cleared !== 'no modal cleared') {
    console.log(`[on-qa] evidence screenshot: ${cleared}`);
  }

  // Settle may fail under modal state — ignore and still attempt screenshot.
  try {
    await waitForRendered(browserSession, 8_000);
    const deadline = Date.now() + 6_000;
    let lastStatus = '';
    while (Date.now() < deadline) {
      lastStatus = evalInBrowser(browserSession, PAGE_SETTLED_JS);
      if (/ready/.test(lastStatus) || /Error:/.test(lastStatus)) break;
      if (/not-found/.test(lastStatus)) break;
      await sleep(400);
    }
    if (/not-found/i.test(lastStatus)) {
      console.warn(
        `[on-qa] evidence screenshot: page looks like Not Found — prefer capturing before cleanup`,
      );
    }
  } catch {
    // best effort
  }
  await sleep(200);

  fs.mkdirSync(path.dirname(filepath), { recursive: true });
  let out = executeBoundArgv(browserSession, ['screenshot', '--filename', filepath]);
  if (fs.existsSync(filepath) && fs.statSync(filepath).size > 0) return filepath;

  if (isModalStateBlock(out)) {
    console.warn(`[on-qa] screenshot blocked by modal state — clearing and retrying once`);
    clearPlaywrightModalState(browserSession);
    await sleep(300);
    out = executeBoundArgv(browserSession, ['screenshot', '--filename', filepath]);
    if (fs.existsSync(filepath) && fs.statSync(filepath).size > 0) return filepath;
  }

  console.error(`[on-qa] screenshot failed: ${out}`);
  return null;
}
