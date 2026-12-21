import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Self-check: UI-map / brief locators must exist in THIS checkout's src/ and/or
 * playwright/ (E2E page objects + specs). Stale map entries → prefer live labels.
 */

export type LocatorCodebaseHit = {
  /** Human label from the map / agent. */
  label: string;
  /** Primary token grepped (data-test id, #id, or path fragment). */
  needle: string;
  inSrc: boolean;
  inPlaywright: boolean;
  srcSample: string[];
  playwrightSample: string[];
};

/** Canonical map locators for release-4.23 create-from-template / wizard path. */
export const MAPPED_LOCATOR_NEEDLES: Array<{ label: string; needle: string }> = [
  { label: '[data-test=wizard-next-button]', needle: 'wizard-next-button' },
  // Review footer uses create-virtual-machine (not legacy wizard-create-button).
  { label: '[data-test=create-virtual-machine]', needle: 'create-virtual-machine' },
  { label: '[data-test=generate-vm-name-button]', needle: 'generate-vm-name-button' },
  // CreationMethodTile id={creationMethod} with TEMPLATE='template'
  { label: '#template (Create from Template)', needle: 'VMCreationMethod.TEMPLATE' },
  { label: '#vm-name', needle: 'id="vm-name"' },
  { label: '#start-after-create-checkbox', needle: 'start-after-create-checkbox' },
  {
    label: '[data-test=namespace-dropdown-menu-toggle]',
    needle: 'namespace-dropdown-menu-toggle',
  },
  {
    label: '[data-test=catalog-template-filter-all-items]',
    needle: 'catalog-template-filter-all-items',
  },
  {
    label: '[data-test=catalog-template-filter-user]',
    needle: 'catalog-template-filter-user',
  },
  { label: 'TemplatesCatalogTile data-test={name}', needle: 'templates-catalog-tile' },
  { label: 'route /vm-wizard', needle: '/vm-wizard' },
  { label: 'route /templates (details)', needle: '/templates' },
  { label: 'route virtualization-migrations', needle: 'virtualization-migrations' },
  { label: 'CPU | Memory edit data-test=*-cpu-memory', needle: 'cpu-memory' },
];

function repoRoot(): string {
  return process.cwd();
}

function ripgrep(needle: string, roots: string[], maxHits = 6): string[] {
  const cwd = repoRoot();
  const absRoots = roots
    .map((r) => path.join(cwd, r))
    .filter((p) => fs.existsSync(p));
  if (!absRoots.length || !needle.trim()) return [];

  try {
    const out = execFileSync(
      'rg',
      [
        '-n',
        '-F',
        '--glob',
        '!**/node_modules/**',
        '--glob',
        '!**/*.map',
        '--glob',
        '!**/locales/**',
        '-m',
        '8',
        needle,
        ...absRoots,
      ],
      {
        encoding: 'utf-8',
        timeout: 8_000,
        maxBuffer: 2 * 1024 * 1024,
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, maxHits)
      .map((l) => {
        // Make paths repo-relative for the brief.
        const rel = l.startsWith(cwd) ? l.slice(cwd.length).replace(/^\//, '') : l;
        return rel.length > 160 ? `${rel.slice(0, 160)}…` : rel;
      });
  } catch (err) {
    const e = err as { status?: number; stdout?: string };
    // rg exit 1 = no matches
    if (e.status === 1) return [];
    if (typeof e.stdout === 'string' && e.stdout.trim()) {
      return e.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, maxHits);
    }
    return [];
  }
}

export function checkLocatorAgainstCodebase(needleOrLocator: string): LocatorCodebaseHit {
  const raw = String(needleOrLocator || '').trim();
  // Prefer attribute value if a CSS selector was passed.
  const attr =
    raw.match(/\[data-test(?:-id)?=["']([^"']+)["']\]/)?.[1] ||
    raw.match(/\[data-test(?:-id)?=([^\s\]]+)\]/)?.[1] ||
    raw.match(/testId\(\s*['"`]([^'"`]+)['"`]\s*\)/)?.[1] ||
    raw.match(/^#([A-Za-z][\w-]*)/)?.[1] ||
    raw.replace(/^\[|\]$/g, '').trim();
  const needle = attr || raw;
  const label = raw.includes('[') || raw.startsWith('#') ? raw : needle;

  // E2E page objects + specs only — never count playwright/on-qa map docs as hits.
  const srcSample = ripgrep(needle, ['src']);
  const playwrightSample = ripgrep(needle, ['playwright/src', 'playwright/tests']);
  return {
    label,
    needle,
    inSrc: srcSample.length > 0,
    inPlaywright: playwrightSample.length > 0,
    srcSample,
    playwrightSample,
  };
}

export function checkMappedLocators(
  needles: Array<{ label: string; needle: string }> = MAPPED_LOCATOR_NEEDLES,
): LocatorCodebaseHit[] {
  return needles.map(({ label, needle }) => {
    const hit = checkLocatorAgainstCodebase(needle);
    return { ...hit, label, needle };
  });
}

/** Prompt block — always injected with the UI nav map. */
export function formatLocatorCodebaseCheckForPrompt(
  options?: { maxLines?: number },
): string {
  const maxLines = options?.maxLines ?? 40;
  const hits = checkMappedLocators();
  const ok = hits.filter((h) => h.inSrc || h.inPlaywright);
  const missing = hits.filter((h) => !h.inSrc && !h.inPlaywright);
  const lines: string[] = [
    '## Locator codebase self-check (src/ + playwright/ — THIS checkout)',
    'Before trusting a map/data-test, confirm it appears below (or call verify_locator). If MISSING in both trees, click by visible label from STR — do not invent selectors.',
    `Checked ${hits.length}: ${ok.length} found · ${missing.length} missing`,
  ];

  for (const h of hits) {
    const where = [
      h.inSrc ? 'src' : null,
      h.inPlaywright ? 'playwright' : null,
    ]
      .filter(Boolean)
      .join('+');
    if (!where) {
      lines.push(`- MISSING ${h.label} (needle=${h.needle})`);
      continue;
    }
    const sample = (h.inSrc ? h.srcSample[0] : h.playwrightSample[0]) || '';
    lines.push(`- OK [${where}] ${h.label}${sample ? ` ← ${sample}` : ''}`);
  }

  if (missing.length) {
    lines.push(
      'Rule: MISSING locators are stale for this branch — never FAIL/BLOCKED solely because they are absent in the live DOM; continue STR with visible text.',
    );
  } else {
    lines.push(
      'Rule: Prefer these verified locators; if live DOM has 0 matches, fall back to visible labels (map can lag UI drift).',
    );
  }

  const text = lines.join('\n');
  return text.split('\n').slice(0, maxLines).join('\n');
}

/** Compact tool response for the Segment Operator. */
export function formatVerifyLocatorToolResult(locator: string): string {
  const hit = checkLocatorAgainstCodebase(locator);
  const lines = [
    `locator: ${hit.label}`,
    `needle: ${hit.needle}`,
    `in src/: ${hit.inSrc ? 'yes' : 'no'}`,
    `in playwright/: ${hit.inPlaywright ? 'yes' : 'no'}`,
  ];
  if (hit.srcSample.length) {
    lines.push('src hits:');
    lines.push(...hit.srcSample.map((s) => `  ${s}`));
  }
  if (hit.playwrightSample.length) {
    lines.push('playwright hits:');
    lines.push(...hit.playwrightSample.map((s) => `  ${s}`));
  }
  if (!hit.inSrc && !hit.inPlaywright) {
    lines.push(
      'MISSING in both trees — do not trust this selector; click by visible STR label instead.',
    );
  } else if (!hit.inSrc) {
    lines.push('Present in Playwright only — E2E selector; confirm live DOM before relying on it.');
  } else if (!hit.inPlaywright) {
    lines.push('Present in src only — no E2E mirror yet; still valid if live DOM matches.');
  }
  return lines.join('\n');
}

/** Load-time assert: core wizard locators must exist somewhere in the checkout. */
export function assertMappedLocatorsInCodebase(): void {
  const required = [
    'wizard-next-button',
    'create-virtual-machine',
    'generate-vm-name-button',
    'templates-catalog-tile',
    '/vm-wizard',
  ];
  for (const needle of required) {
    const hit = checkLocatorAgainstCodebase(needle);
    if (!hit.inSrc && !hit.inPlaywright) {
      throw new Error(`locator-codebase-check: required needle missing: ${needle}`);
    }
  }
}

assertMappedLocatorsInCodebase();
