import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { CodebaseContext } from './codebase-context';
import { resolveE2ePlaybook } from './e2e-playbooks';
import {
  enmaasChatCompletion,
  extractJsonObject,
  messageContentToText,
  type ChatMessage,
} from './enmaas-client';
import type { GithubPrDetails } from './github-client';
import type { JiraBug } from './jira-client';

export interface ValidationContract {
  goal: string;
  requiresUiCreation: boolean;
  minimalFixtures: string[];
  targetSurface: string;
  antiTargets: string[];
  checkpoints: string[];
  passSignals: string[];
  failSignals: string[];
  domSelectorsToVerify: string[];
}

const NOISE_FILE_RE =
  /(?:\.(?:test|spec)\.[jt]sx?$|^locales\/|\.po$|\.snap$|\.md$|^playwright\/|^i18n-scripts\/|__tests__|__mocks__)/i;

function execGit(argv: string[], timeoutMs = 8_000): string | null {
  try {
    return execFileSync('git', argv, {
      encoding: 'utf-8',
      timeout: timeoutMs,
      cwd: process.cwd(),
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

function sanitizeRepoPath(rawPath: string): string | null {
  const normalized = path.posix.normalize(
    String(rawPath || '')
      .trim()
      .replace(/^\/+/, ''),
  );
  if (!normalized || normalized.startsWith('..') || normalized.includes('\0')) return null;
  return normalized;
}

/**
 * Prefer reading code from the target release branch git ref when available locally,
 * falling back cleanly to HEAD when unfetched.
 */
export function resolveGitReadRef(releaseBranch: string | null): {
  ref: string;
  exactReleaseRef: boolean;
} {
  if (releaseBranch && /^[\w./-]+$/.test(releaseBranch)) {
    for (const candidate of [`origin/${releaseBranch}`, releaseBranch]) {
      const sha = execGit(['rev-parse', '--verify', '--quiet', candidate]);
      if (sha) {
        return { ref: candidate, exactReleaseRef: true };
      }
    }
  }
  return { ref: 'HEAD', exactReleaseRef: false };
}

function readRepoFileLines(repoPath: string, gitRef: string, startLine = 1, endLine = 160): string {
  const safePath = sanitizeRepoPath(repoPath);
  if (!safePath) return 'Error: invalid repository path';

  let raw = execGit(['show', `${gitRef}:${safePath}`]);
  if (raw == null) {
    const abs = path.resolve(process.cwd(), safePath);
    if (abs.startsWith(process.cwd()) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      raw = fs.readFileSync(abs, 'utf-8');
    }
  }
  if (raw == null) return `Error: file not found at ${gitRef}:${safePath}`;

  const lines = raw.split('\n');
  const from = Math.max(1, Math.floor(startLine || 1));
  const to = Math.min(
    lines.length,
    Math.max(from, Math.min(from + 220, Math.floor(endLine || 160))),
  );
  return lines
    .slice(from - 1, to)
    .map((l, idx) => `${from + idx}: ${l}`)
    .join('\n')
    .slice(0, 5_000);
}

function searchRepo(pattern: string, gitRef: string, pathPrefix = 'src/'): string {
  const pat = String(pattern || '').trim();
  if (!pat || pat.length < 2) return 'Error: pattern must be at least 2 characters';
  const safePrefix = sanitizeRepoPath(pathPrefix) || 'src';
  const out = execGit([
    'grep',
    '-n',
    '-I',
    '-F',
    pat,
    gitRef,
    '--',
    safePrefix,
    'plugin-extensions.ts',
  ]);
  if (!out) return '(no matches)';
  return out.split('\n').slice(0, 35).join('\n').slice(0, 3_500);
}

function extractPathFromGrepLine(line: string): string {
  const m = line.match(/^[^:]+:([^:]+):\d+:/);
  return m ? m[1] : line;
}

/**
 * Deterministic 2-hop reverse-import & selector/flag trace from changed PR files
 * so simple bugfix PRs can emit an accurate contract in 1 LLM call (0 tool turns).
 */
export function traceChangedComponentMounts(files: string[], gitRef: string): string {
  const functional = files.filter((f) => f && !NOISE_FILE_RE.test(f)).slice(0, 8);
  if (functional.length === 0) return '(no functional source files in PR)';

  const sections: string[] = [];
  const hop2Candidates = new Set<string>();

  for (const file of functional) {
    const base = path.posix.basename(file).replace(/\.[jt]sx?$/, '');
    const parentDir = path.posix.basename(path.posix.dirname(file));
    const searchToken =
      base && base !== 'index' && base !== 'utils' && base !== 'types' && base !== 'constants'
        ? base
        : parentDir;
    if (!searchToken || searchToken.length < 3) continue;

    const hits = execGit([
      'grep',
      '-n',
      '-I',
      '-F',
      searchToken,
      gitRef,
      '--',
      'src/',
      'plugin-extensions.ts',
    ]);
    if (hits) {
      const lines = hits
        .split('\n')
        .filter((l) => {
          const hitPath = extractPathFromGrepLine(l);
          return hitPath !== file && !NOISE_FILE_RE.test(hitPath);
        })
        .slice(0, 12);
      if (lines.length) {
        sections.push(`Importers/usages of "${searchToken}" (${file}):\n${lines.join('\n')}`);
        for (const l of lines) {
          const hitPath = extractPathFromGrepLine(l);
          if (hitPath.startsWith('src/') && !hitPath.startsWith('src/views/')) {
            hop2Candidates.add(hitPath);
          }
        }
      }
    }
  }

  // Second hop from shared src/utils/components/* wrappers up to src/views/*
  for (const hopFile of [...hop2Candidates].slice(0, 4)) {
    const token = path.posix.basename(hopFile).replace(/\.[jt]sx?$/, '');
    if (!token || token === 'index' || token.length < 3) continue;
    const viewHits = execGit([
      'grep',
      '-n',
      '-I',
      '-F',
      token,
      gitRef,
      '--',
      'src/views/',
      'plugin-extensions.ts',
    ]);
    if (viewHits) {
      const lines = viewHits
        .split('\n')
        .filter((l) => !NOISE_FILE_RE.test(extractPathFromGrepLine(l)))
        .slice(0, 10);
      if (lines.length) {
        sections.push(`Mounted in views via "${token}" (${hopFile}):\n${lines.join('\n')}`);
      }
    }
  }

  // Scan changed files on gitRef for feature flags, RBAC checks, and DOM test-ids/ids
  const gatingHits = execGit([
    'grep',
    '-n',
    '-I',
    '-E',
    'FLAGS\\.|kubevirt-ui-features|useAccessReview|canCreate|data-test|id=',
    gitRef,
    '--',
    ...functional,
  ]);
  if (gatingHits) {
    const lines = gatingHits.split('\n').slice(0, 12);
    if (lines.length) {
      sections.push(`Flags / RBAC / DOM ids in changed files:\n${lines.join('\n')}`);
    }
  }

  return sections.join('\n\n').slice(0, 3_200) || '(no reverse-import matches found)';
}

function extractPatchSelectorHints(prs: GithubPrDetails[]): string[] {
  const found = new Set<string>();
  const idOrTestRe = /\b(?:id|data-test(?:-id)?)\s*=\s*["'`]([a-zA-Z0-9_-]{3,80})["'`]/g;
  for (const pr of prs) {
    for (const fc of pr.fileChanges || []) {
      if (!fc.patch || NOISE_FILE_RE.test(fc.filename)) continue;
      let m: RegExpExecArray | null;
      while ((m = idOrTestRe.exec(fc.patch))) {
        const attrLine = m[0];
        const val = m[1];
        if (attrLine.startsWith('id')) found.add(`#${val}`);
        else if (attrLine.startsWith('data-test-id')) found.add(`[data-test-id="${val}"]`);
        else found.add(`[data-test="${val}"]`);
      }
    }
  }
  return [...found].slice(0, 6);
}

function fallbackContract(options: {
  ticket?: JiraBug;
  prs: GithubPrDetails[];
  sampleName: string;
  testNamespace: string;
}): ValidationContract {
  const title =
    options.ticket?.summary ||
    options.prs[0]?.title ||
    'Validate changed UI functionality on cluster';
  const files = options.prs.flatMap((p) => p.files || []).filter((f) => !NOISE_FILE_RE.test(f));
  const requiresUiCreation = files.some((f) =>
    /\/(?:catalog|wizard|upload-pvc-form)\/|CreateForm|NewForm/i.test(f),
  );
  return {
    goal: title,
    requiresUiCreation,
    minimalFixtures: requiresUiCreation
      ? []
      : [`Seed minimal pw-onqa-* fixture in ${options.testNamespace} via oc only if missing`],
    targetSurface: files.length
      ? `Console UI surface rendered by: ${files.slice(0, 4).join(', ')}`
      : 'Target Virtualization console view described in ticket/PR',
    antiTargets: [],
    checkpoints: [
      'Follow Jira Steps to Reproduce (seed minimally via oc only if STR needs existing data)',
      'Confirm Expected results on screen (or FAIL if Actual/bug still present)',
    ],
    passSignals: ['Jira Expected results are visible after STR'],
    failSignals: ['Jira Actual / bug behavior still reproduces after STR'],
    domSelectorsToVerify: extractPatchSelectorHints(options.prs),
  };
}

const SCOUT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_repo_file',
      description: 'Read lines from a repository source file on the target release ref.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Repo-relative path, e.g. src/views/...' },
          startLine: { type: 'number' },
          endLine: { type: 'number' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_repo',
      description: 'Literal grep for a component/route/selector identifier under src/.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          pathPrefix: { type: 'string', description: 'Optional directory prefix under repo root' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
  },
] as const;

/** Replace planner placeholders with the concrete fixture name/namespace. */
export function materializeContractNames(
  contract: ValidationContract,
  testNamespace: string,
  sampleName: string,
): ValidationContract {
  const sub = (s: string): string =>
    String(s || '')
      .replace(/<\/?(?:ns|namespace)>|\{ns\}|\{namespace\}/gi, testNamespace)
      .replace(
        /<\/?(?:template-name|tmpl|name|vm-name|resource-name)>|\{(?:template(-name)?|tmpl|name|vmName)\}/gi,
        sampleName,
      );
  return {
    ...contract,
    goal: sub(contract.goal),
    targetSurface: sub(contract.targetSurface),
    antiTargets: contract.antiTargets.map(sub),
    checkpoints: contract.checkpoints.map(sub),
    passSignals: contract.passSignals.map(sub),
    failSignals: contract.failSignals.map(sub),
    minimalFixtures: contract.minimalFixtures.map(sub),
  };
}

function normalizeContract(
  parsed: Partial<ValidationContract> | null,
  fallback: ValidationContract,
): ValidationContract {
  if (!parsed || typeof parsed !== 'object') return fallback;
  const asList = (v: unknown, fb: string[]): string[] =>
    Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean) : fb;

  const parsedSelectors = asList(parsed.domSelectorsToVerify, []);
  return {
    goal: String(parsed.goal || '').trim() || fallback.goal,
    requiresUiCreation:
      typeof parsed.requiresUiCreation === 'boolean'
        ? parsed.requiresUiCreation
        : fallback.requiresUiCreation,
    minimalFixtures: asList(parsed.minimalFixtures, fallback.minimalFixtures).slice(0, 3),
    targetSurface: String(parsed.targetSurface || '').trim() || fallback.targetSurface,
    antiTargets: asList(parsed.antiTargets, fallback.antiTargets).slice(0, 4),
    checkpoints: asList(parsed.checkpoints, fallback.checkpoints).slice(0, 4),
    passSignals: asList(parsed.passSignals, fallback.passSignals).slice(0, 2),
    failSignals: asList(parsed.failSignals, fallback.failSignals).slice(0, 2),
    domSelectorsToVerify: (parsedSelectors.length
      ? parsedSelectors
      : fallback.domSelectorsToVerify
    ).slice(0, 5),
  };
}

/**
 * Stage 1 & 2: Ground the ticket/PR against the repository component mount tree
 * and emit a concise ValidationContract JSON. Safe to run in parallel with browser login.
 */
export async function buildValidationContract(options: {
  ticket?: JiraBug;
  prs: GithubPrDetails[];
  codebase: CodebaseContext;
  testNamespace: string;
  sampleName: string;
  onEvent?: (msg: string) => void;
}): Promise<ValidationContract> {
  const fb = fallbackContract(options);
  const allFiles = [...new Set(options.prs.flatMap((p) => p.files || []))];
  const { ref: gitRef, exactReleaseRef } = resolveGitReadRef(options.codebase.releaseBranch);
  const mountTrace = traceChangedComponentMounts(allFiles, gitRef);
  const e2ePlaybook = resolveE2ePlaybook({
    prs: options.prs,
    title: options.ticket?.summary,
    testNamespace: options.testNamespace,
  });

  const diffSnippets: string[] = [];
  let diffChars = 0;
  for (const pr of options.prs) {
    for (const fc of pr.fileChanges || []) {
      if (!fc.patch || NOISE_FILE_RE.test(fc.filename) || diffChars >= 2_800) continue;
      const chunk = fc.patch.slice(0, Math.min(800, 2_800 - diffChars));
      diffSnippets.push(`### ${fc.filename}\n${chunk}`);
      diffChars += chunk.length;
    }
  }

  const system = `You are a kubevirt-plugin code & QE planner.
Output ONLY a JSON ValidationContract that helps an operator reproduce the Jira Steps to Reproduce and judge Expected results — never invent a shorter substitute test.

Rules:
- When the Jira description includes Steps to Reproduce / Expected results, checkpoints SHOULD mirror STR intent, and passSignals/failSignals MUST paraphrase Expected vs Actual — do not replace them with a PR-diff-only check.
- Keep quantity-dependent UI setup from STR (e.g. create 15+ saved searches + favorites to trigger overflow) — never compress that away as "redundant".
- Named items in STR/Expected (MetalLB, specific operators, sample URLs) are usually examples: phrase passSignals/failSignals as the general UI behavior, not as requiring that exact name on every cluster.
- Storage migration cancel/orphan tickets (ownerReference / migrateVMs / Storage Migrations list): checkpoints MUST be the STR sequence — seed pvcDisk VM → start migrate-storage until plan exists → open Storage Migrations list → cancel/delete parent → observe list for orphans. passSignals = no orphans after cancel; failSignals = orphans remain. Never compress to "open empty storagemigrations list".
- Upload/ISO/Windows-heavy STR (virtctl image-upload, evaluation ISO, msiexec): checkpoints must simplify to seed_vm Running + open Expected UI surface — never require literal ISO upload as a checkpoint.
- Template / RunStrategy Create-from-template: targetSurface MUST be /vm-wizard (TemplateStep). Template details are /k8s/ns/<ns>/templates/<name>. Details Actions have no Create VirtualMachine — antiTarget that dead-end. Never use main's /vm-templates on this 4.22 map.
- targetSurface MUST use the Example fixture name and Test namespace literally (never placeholders like <template-name>, <name>, <ns>).
- Ground routes/labels in THIS checkout (release-4.22) via the brief UI navigation map.
- PR + mount trace identify the console route (targetSurface) and lookalike antiTargets.
- NEVER invent secondary filter permutations, negative tests, or artificial error-injection (no forced 403/500 / RBAC breakage).
- Use ONLY real kubevirt-plugin routes for targetSurface (never invent /cnv/vms): /vm-wizard, /k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine/<name>, /templates/<name>, /bootablevolumes, /checkups, /virtualization-migrations (or /storagemigrations), /virtualization-settings/cluster.
- Output the JSON immediately with zero tool calls whenever the reverse-import trace is clear (at most 1 read_repo_file/search_repo call if genuinely ambiguous).
- Output strict JSON matching:
{
  "goal": "reproduce STR and confirm Expected (one sentence)",
  "requiresUiCreation": boolean,
  "minimalFixtures": ["oc YAML if STR needs an existing CR, and/or UI setup like 'create 15+ saved searches with 2-3 favorites via Save search' when Expected depends on that state; else []"],
  "targetSurface": "exact console route/bar/tab/modal where STR is exercised",
  "antiTargets": ["lookalike UI controls NOT under test"],
  "checkpoints": ["max 4 steps aligned with Jira STR — include quantity setup when Expected needs it"],
  "passSignals": ["1-2 observable UI facts from Expected results"],
  "failSignals": ["1-2 observable UI facts showing the bug / Actual still happens"],
  "domSelectorsToVerify": ["optional discovery-only CSS selectors — never required for PASS/FAIL"]
}`;

  const user = [
    options.ticket
      ? `Jira ${options.ticket.key}: ${options.ticket.summary}\nDescription:\n${(
          options.ticket.description || ''
        ).slice(0, 1_800)}`
      : '(Standalone PR validation — no Jira description)',
    '',
    `Release codebase: ${options.codebase.releaseBranch || 'HEAD'} (git read ref: ${gitRef}${
      exactReleaseRef ? '' : ' — release ref not local, reading HEAD'
    })`,
    `Test namespace: ${options.testNamespace} · Example fixture name: ${options.sampleName}`,
    ...(e2ePlaybook.formattedBlock ? ['', e2ePlaybook.formattedBlock] : []),
    '',
    'PR titles & bodies:',
    ...options.prs.map((p) => `- PR #${p.number}: ${p.title}\n  ${(p.body || '').slice(0, 600)}`),
    '',
    'Changed functional files & diff excerpts:',
    diffSnippets.join('\n\n') || allFiles.join('\n') || '(no files)',
    '',
    'Reverse-import & mount trace in src/:',
    mountTrace,
  ].join('\n');

  const messages: ChatMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];

  try {
    for (let round = 0; round < 3; round++) {
      const allowTools = round === 0;
      const reply = await enmaasChatCompletion({
        role: 'planner',
        messages,
        tools: allowTools ? SCOUT_TOOLS : undefined,
        toolChoice: allowTools ? 'auto' : undefined,
        temperature: 0.1,
      });
      messages.push(reply);

      if (reply.tool_calls?.length && allowTools) {
        for (const call of reply.tool_calls) {
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(call.function.arguments || '{}');
          } catch {
            args = {};
          }
          let out = 'Unknown tool';
          if (call.function.name === 'read_repo_file') {
            out = readRepoFileLines(
              String(args.path || ''),
              gitRef,
              Number(args.startLine) || 1,
              Number(args.endLine) || 160,
            );
          } else if (call.function.name === 'search_repo') {
            out = searchRepo(
              String(args.pattern || ''),
              gitRef,
              args.pathPrefix ? String(args.pathPrefix) : 'src/',
            );
          }
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: out,
          });
        }
        if (round === 0) {
          messages.push({
            role: 'user',
            content: 'Now output ONLY the final JSON ValidationContract object.',
          });
        }
        continue;
      }

      const parsed = extractJsonObject<Partial<ValidationContract>>(
        messageContentToText(reply.content),
      );
      if (parsed) {
        const contract = materializeContractNames(
          normalizeContract(parsed, fb),
          options.testNamespace,
          options.sampleName,
        );
        options.onEvent?.(
          `Validation contract ready — surface: ${contract.targetSurface.slice(0, 110)}`,
        );
        return contract;
      }
      messages.push({
        role: 'user',
        content: 'Respond with ONLY a valid JSON object matching ValidationContract.',
      });
    }
  } catch (err) {
    options.onEvent?.(
      `Planner fallback (${(err as Error).message.slice(0, 120)}) — using diff contract`,
    );
  }

  return materializeContractNames(fb, options.testNamespace, options.sampleName);
}

export function formatContractForPrompt(contract: ValidationContract): string {
  const lines: string[] = [
    '## Route & fixture hints (secondary — STR + Expected above win)',
    `- Goal (hint): ${contract.goal}`,
    `- Likely UI surface: ${contract.targetSurface}`,
    `- UI creation flow required: ${
      contract.requiresUiCreation
        ? 'YES (STR involves Catalog/Wizard create — do it in the UI)'
        : 'NO (seed via oc/seed_vm if STR needs an existing CR, then continue STR)'
    }`,
  ];

  if (contract.antiTargets.length > 0) {
    lines.push(`- DO NOT CONFUSE WITH (anti-targets): ${contract.antiTargets.join(' | ')}`);
  }
  if (contract.minimalFixtures.length > 0) {
    lines.push(`- Minimal fixtures: ${contract.minimalFixtures.join('; ')}`);
  }
  if (contract.checkpoints.length > 0) {
    lines.push('- Suggested checkpoints (align with STR, do not replace it):');
    for (const [i, step] of contract.checkpoints.entries()) {
      lines.push(`  ${i + 1}. ${step}`);
    }
  }
  if (contract.passSignals.length > 0) {
    lines.push(`- Expected-aligned PASS signals: ${contract.passSignals.join('; ')}`);
  }
  if (contract.failSignals.length > 0) {
    lines.push(`- FAIL signals (bug still present): ${contract.failSignals.join('; ')}`);
  }
  if (contract.domSelectorsToVerify.length > 0) {
    lines.push(
      `- Optional inspect_dom hints (NOT required — if missing, click by visible label instead): ${contract.domSelectorsToVerify.join(
        ', ',
      )}`,
    );
  }
  return lines.join('\n');
}
