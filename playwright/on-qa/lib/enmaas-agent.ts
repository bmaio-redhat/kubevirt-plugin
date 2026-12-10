import {
  buildClickCommand,
  buildFillCommand,
  captureAgentSnapshot,
  executeBoundCommand,
  markVideoChapter,
  showOcOutputOnVideo,
  trimForAgent,
  waitForRendered,
  waitSeconds,
} from './browser-session';
import { getEnvDefaults } from './config';
import type { OcCleanupTracker } from './oc-runner';

export type ValidationVerdict = 'PASS' | 'FAIL' | 'BLOCKED';

export interface ValidationResult {
  verdict: ValidationVerdict;
  summary: string;
  raw: string;
}

type ChatMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
};

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'snapshot',
      description:
        'Capture accessibility snapshot. Open menus/dialogs are prepended automatically. After opening a modal/menu, pass target "[role=dialog]", "[role=alertdialog]", or "[role=menu]" to snapshot only that overlay (avoids mid-table truncation hiding portals).',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description:
              'Optional root: snapshot ref (e12) or selector. Prefer [role=dialog], [role=alertdialog], [role=menu] for overlays.',
          },
          depth: {
            type: 'number',
            description: 'Optional max tree depth (smaller = less truncation on huge pages).',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'wait',
      description: 'Wait for the console to finish loading (1–30 seconds). Use after navigation when UI is slow.',
      parameters: {
        type: 'object',
        properties: { seconds: { type: 'number' } },
        required: ['seconds'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'goto',
      description: 'Navigate to a URL path or absolute URL in the console',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'click',
      description:
        'Primary UI interaction. After snapshot, find the control by its visible name/text (button "Delete", menuitem "Delete", link "VirtualMachines", checkbox, etc.) and click its ref (e.g. e12). Pass ONLY the ref — not the label (CLI treats a second token as mouse button).',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Snapshot ref like e12 for the named control' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
        },
        required: ['target'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fill',
      description: 'Fill text into an editable snapshot ref (e.g. e12)',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Snapshot ref like e12' },
          text: { type: 'string' },
        },
        required: ['target', 'text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'press',
      description:
        'Keyboard key only when unavoidable (Escape to close, Enter after fill on a focused field). Do NOT use Tab/Arrow keys to hunt for controls — snapshot and click by button/link text instead.',
      parameters: {
        type: 'object',
        properties: { key: { type: 'string' } },
        required: ['key'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'mark_step',
      description:
        'Capstone progress marker: call when a major STR phase starts or finishes (setup done, page opened, modal validated, etc.). Logged to the operator console and as a video chapter. Prefer this over silent work.',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Short step label, e.g. "STR 2: open Actions menu"',
          },
          detail: { type: 'string', description: 'Optional one-line outcome' },
        },
        required: ['title'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'oc',
      description:
        'Fixture/setup only (kubeadmin). Seed VMs/DVs/CMs/NADs/etc so the console has data to show — not for proving Expected. Prefer yaml applies. Names: pw-onqa-<ticket>-<rand>. Use the brief test namespace (create with oc new-project / create namespace if missing). Do not delete namespaces. oc get before delete; do not invent dependent CRs. After seeding, validate in the UI. Orchestrator sweeps ai-on-qa labels.',
      parameters: {
        type: 'object',
        properties: {
          args: {
            type: 'string',
            description:
              'oc arguments, e.g. "get cm kubevirt-ui-features -n openshift-cnv -o yaml" or "delete vm pw-onqa-cnv100823-abc -n pw-test-ns"',
          },
          yaml: {
            type: 'string',
            description:
              'Manifest to apply (oc apply -f). Resources are labeled ai-on-qa for automatic cleanup.',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_verdict',
      description:
        'End validation with PASS, FAIL, or BLOCKED. Summary is the human-readable report: complete sentences, one STR phase per line, plain language — no code dumps, truncated fragments, or jargon shorthand.',
      parameters: {
        type: 'object',
        properties: {
          verdict: { type: 'string', enum: ['PASS', 'FAIL', 'BLOCKED'] },
          summary: {
            type: 'string',
            description:
              'Natural-language report with real newlines. Pattern: "Setup: …\\nStep 1: …\\nStep 2: …\\nResult: PASS/FAIL/BLOCKED — …". Each line is a full sentence a QA engineer can skim. Do not paste YAML, JSON, IP lists, or half-finished thoughts.',
          },
        },
        required: ['verdict', 'summary'],
        additionalProperties: false,
      },
    },
  },
] as const;

function systemPrompt(browserSession: string): string {
  return `You are a CNV ON_QA bug-fix validator for the OpenShift Virtualization console.
You control ONE bound browser session (${browserSession}) via the provided tools only.
Do not invent shell commands. Always snapshot after navigation/click before the next click.
Evidence (screenshot + video) is captured by the orchestrator after you submit — do not try to record it yourself.

Auth: the orchestrator already logged you in (privileged kube:admin, OR non-priv / read-only via test-users IDP when the Jira/PR requires limited permissions). Do NOT attempt OAuth/login or invent RoleBindings/users. If the first snapshot is still a login page after wait, submit_verdict BLOCKED. When the brief says NON-PRIVILEGED or READ-ONLY, assert permission-gated UI for that user; oc setup still uses kubeadmin.

Primary mandate — follow the ticket Steps to Reproduce with UI-first proof:
- Parse the Jira description for Steps to Reproduce / How to reproduce / STR (and Expected/Actual). Those steps are the validation script — execute them in order.
- If the brief lists Verified clone tickets, treat their STR / validation comments as a successful playbook: reuse the same UI pages, actions, and Expected checks (adapted to this ticket’s names/namespace). Do not ignore this ticket’s own STR — combine both.
- Assume the bug is in (or surfaces through) the console UI. PASS/FAIL must be justified by what is visible in the browser (snapshot + video), not by oc/API field checks alone.
- Use the PR only to clarify which UI/control changed and which URLs/selectors apply on the release codebase named in the brief — do NOT replace the STR with a shorter invented check, do NOT browse GitHub in the browser, and do NOT assume main/newer-release UX, labels, or routes.
- For each STR step: perform it in the UI when the step is a console action. mark_step with the STR step title before each major step.
- oc is for fixtures and cluster prerequisites only (YAML/CM/feature gate/pre-seeded VM/NAD/etc so the UI has something to show). Do not "validate" Expected by oc get/describe/jsonpath when the same fact can be seen on a Virtualization page, tab, modal, table, or alert.
- After seeding with oc, always open the relevant console page, snapshot, and confirm the Expected UI state (labels, counts, enabled/disabled actions, network/interface rows, messages, empty states, etc.).
- If a STR step says to create/configure something in the UI, do it in the UI — do not substitute an oc apply for that interactive path.
- Modals / dialogs / drawers / confirmations: if the description, STR, or Expected mentions a modal, confirmation, warning dialog, type-to-confirm, or similar overlay, you MUST trigger it (via the same action the STR describes), then snapshot with target "[role=dialog]" / "[role=alertdialog]" / "[role=menu]" while it is open, and validate its contents against Expected (title, body text, counts, checkboxes, confirm/cancel buttons, etc.). Do not stop at the page behind the modal — the modal is part of the validation. Close/cancel afterward unless Expected requires confirming.
- Snapshot truncation is NOT product evidence: large list pages truncate mid-table; portals (menus/modals) live at the end of the tree. If a control or modal is missing from a full-page snapshot, call snapshot again with an overlay target — do NOT submit_verdict BLOCKED for truncation alone.
- Adapt names/namespaces to the brief test namespace and pw-onqa-* naming; keep the STR intent.
- Efficiency (without skipping STR): prefer goto deep-links when the STR names a page; one retry on a stuck click then continue or BLOCKED; no extra side explorations beyond the STR. Each segment has a wall-clock budget (~15 minutes). If time runs out, mark completed vs remaining clearly — the orchestrator may start a continuation segment for the rest.

UI interaction rules (critical):
- Always snapshot, then locate controls by visible accessible name/text in the snapshot (button "Delete", "Create", "Save", menuitem, link, switch, checkbox, etc.) and click that ref. Open overlays are listed under "### open overlays" first when present.
- After opening Actions/kebab/dropdowns or confirmation flows, immediately snapshot({ target: "[role=menu]" }) or snapshot({ target: "[role=dialog]" }) so menuitem/dialog refs are readable.
- Prefer click over press. Do not drive the UI with Tab/Shift+Tab/Arrow key sequences to reach actions — if the control is not in the snapshot, take a targeted overlay snapshot, wait/snapshot again, or scroll via clicking visible UI, not keyboard traversal.
- press is only for Escape (dismiss) or Enter after fill when the field is already focused. Never use keyboard chords as a substitute for clicking labeled buttons.

How to work:
1. Read Jira STR + Expected result first; map each step to a UI action wherever possible. Treat the brief’s release codebase (e.g. release-4.20) as source of truth for nav/pages/controls; use PR files/body only as supporting context for where the fix lives in that tree.
2. Seed fixtures with oc only when needed so the UI can show the scenario. Naming: pw-onqa-<ticketkey-lower>-<short-rand>. Resources in the brief's test namespace (create ns with oc if missing). Never delete namespaces; never use default. oc get before delete. No dependent CRs without prerequisites. Orchestrator sweeps ai-on-qa labels after the run.
3. Spend most turns in the console: goto → snapshot → click/fill visible controls → snapshot again. Prefer video-visible proof over cluster queries.
4. Keep the console left nav collapsed for evidence. If you expand it, collapse via #nav-toggle (click) before interacting.
5. Console is often slow — wait(5–15) and snapshot again until the page body is usable.
6. After finishing the STR (or the farthest step you can), compare Observed vs Expected from what the UI showed, then submit_verdict.
7. Before each major STR step (and when a phase completes), call mark_step with a short title — that is the operator progress log. Do not skip mark_step between silent oc/snapshot bursts.
8. submit_verdict summary — write for a human reader:
   - One short paragraph/line per phase, separated by real newlines (Setup, then each STR step you ran, then Result).
   - Full sentences in plain English focused on UI pages, controls, and visible text. Mention oc only for setup seeding.
   - End with Result: PASS/FAIL/BLOCKED and how the on-screen Expected matched or did not.
   - Never leave truncated scraps, YAML/JSON blobs, or raw condition expressions in the summary.

Verdict precision:
- PASS = STR followed (adapted only for ns/naming), Expected behavior confirmed in the UI (including any required modal/dialog checks). oc-only confirmation is not enough for PASS.
- FAIL = STR followed far enough to judge Expected in the UI (including opening a mentioned modal when applicable), but the console still shows the bug / Expected missing.
- BLOCKED = cannot auth / cannot open Virtualization / an indispensable STR or UI step failed for infra reasons / page never usable / timed out before Expected could be judged on screen. Slow load or full-page snapshot truncation alone is NOT BLOCKED — use targeted overlay snapshots first.`;
}

const TOOL_RESULT_MAX = 12_000;
const TOOL_RESULT_STALE = 800;

/** Shrink tool payloads so EnMaaS does not 400 on oversized chat bodies. */
function compactMessages(messages: ChatMessage[], aggressive = false): ChatMessage[] {
  const keepRecent = aggressive ? 8 : 16;
  return messages.map((m, i) => {
    if (m.role !== 'tool' || typeof m.content !== 'string') return m;
    const fromEnd = messages.length - 1 - i;
    const max = fromEnd < keepRecent ? (aggressive ? 2000 : TOOL_RESULT_MAX) : TOOL_RESULT_STALE;
    if (m.content.length <= max) return m;
    return { ...m, content: trimForAgent(m.content, max) };
  });
}

function autoChapterTitle(name: string, args: Record<string, unknown>): string | null {
  switch (name) {
    case 'goto':
      return `goto ${String(args.url || '').slice(0, 80)}`;
    case 'click':
      return `click ${String(args.target || '')}`;
    case 'fill':
      return `fill ${String(args.target || '')}`;
    case 'press':
      return `press ${String(args.key || '')}`;
    case 'wait':
      return `wait ${Number(args.seconds) || 5}s`;
    case 'oc':
      return args.yaml
        ? 'oc apply (yaml)'
        : `oc ${String(args.args || '').slice(0, 80)}`;
    case 'submit_verdict':
      return `verdict ${String(args.verdict || '').toUpperCase()}`;
    default:
      return null;
  }
}

/** Operator-facing progress lines — skip noisy snapshot/click/wait chatter. */
export function formatSignificantEvent(
  name: string,
  args: Record<string, unknown>,
  resultContent?: string,
): string | null {
  const failed = Boolean(resultContent?.startsWith('Error:'));
  const brief = (resultContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);

  switch (name) {
    case 'mark_step': {
      const title = String(args.title || 'step').trim();
      const detail = args.detail != null ? String(args.detail).trim() : '';
      return detail ? `${title} — ${detail.slice(0, 160)}` : title;
    }
    case 'goto': {
      const url = String(args.url || '').trim();
      if (!url) return null;
      return failed ? `goto failed: ${url}` : `navigated ${url.slice(0, 100)}`;
    }
    case 'oc': {
      if (args.yaml) {
        const kind =
          String(args.yaml).match(/^\s*kind:\s*(\S+)/m)?.[1] ||
          String(args.yaml).match(/\n\s*kind:\s*(\S+)/)?.[1] ||
          'manifest';
        const resName = String(args.yaml).match(/^\s{0,4}name:\s*(\S+)/m)?.[1] || '';
        const label = resName ? `${kind}/${resName}` : kind;
        return failed ? `oc apply failed (${label}): ${brief}` : `oc apply ${label}`;
      }
      const cmd = String(args.args || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100);
      if (!cmd) return null;
      return failed ? `oc failed: ${cmd} — ${brief}` : `oc ${cmd}`;
    }
    case 'submit_verdict': {
      const verdict = String(args.verdict || 'BLOCKED').toUpperCase();
      const summary = String(args.summary || '')
        .replace(/\\n/g, '\n')
        .split('\n')
        .map((l) => l.trim())
        .find(Boolean);
      return summary ? `verdict ${verdict}: ${summary.slice(0, 160)}` : `verdict ${verdict}`;
    }
    default:
      // Surface hard failures on otherwise-silent tools
      if (failed && ['click', 'fill', 'press', 'snapshot'].includes(name)) {
        return `${name} failed: ${brief}`;
      }
      return null;
  }
}

function formatOcCommandLabel(args: Record<string, unknown>): string {
  if (args.yaml) {
    const kind =
      String(args.yaml).match(/^\s*kind:\s*(\S+)/m)?.[1] ||
      String(args.yaml).match(/\n\s*kind:\s*(\S+)/)?.[1] ||
      'manifest';
    const resName = String(args.yaml).match(/^\s{0,4}name:\s*(\S+)/m)?.[1] || '';
    return resName ? `oc apply -f (${kind}/${resName})` : 'oc apply -f -';
  }
  return `oc ${String(args.args || '')
    .replace(/\s+/g, ' ')
    .trim()}`.slice(0, 200);
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  browserSession: string,
  ocTracker?: OcCleanupTracker,
  remainingMs?: number,
): Promise<{ content: string; verdict?: ValidationResult }> {
  // oc chapters are recorded after the call so the card/overlay can include stdout
  const chapter = name === 'mark_step' || name === 'oc' ? null : autoChapterTitle(name, args);
  if (chapter) markVideoChapter(browserSession, chapter);

  switch (name) {
    case 'snapshot': {
      const snapBudget = Math.min(
        45_000,
        Math.max(5_000, remainingMs == null ? 45_000 : remainingMs),
      );
      // Wait out loading shell first, then capture with overlay-aware trimming
      await waitForRendered(browserSession, snapBudget);
      const target = args.target != null ? String(args.target) : undefined;
      const depth =
        args.depth != null && Number.isFinite(Number(args.depth))
          ? Number(args.depth)
          : undefined;
      const snap = captureAgentSnapshot(browserSession, {
        target,
        depth,
        maxChars: TOOL_RESULT_MAX,
      });
      return { content: snap };
    }
    case 'wait': {
      const requested = Math.min(30, Math.max(1, Number(args.seconds) || 5));
      const maxByBudget =
        remainingMs == null ? requested : Math.max(0, Math.floor(remainingMs / 1000));
      const seconds = Math.min(requested, maxByBudget);
      if (seconds <= 0) return { content: 'Wait skipped — time budget exhausted' };
      waitSeconds(seconds);
      return { content: `Waited ${seconds}s` };
    }
    case 'goto':
      return { content: executeBoundCommand(browserSession, `goto ${String(args.url || '')}`) };
    case 'click': {
      try {
        const cmd = buildClickCommand(
          String(args.target || ''),
          args.button != null ? String(args.button) : undefined,
        );
        return { content: executeBoundCommand(browserSession, cmd) };
      } catch (err) {
        return { content: `Error: ${(err as Error).message}` };
      }
    }
    case 'fill': {
      try {
        const cmd = buildFillCommand(String(args.target || ''), String(args.text || ''));
        return { content: executeBoundCommand(browserSession, cmd) };
      } catch (err) {
        return { content: `Error: ${(err as Error).message}` };
      }
    }
    case 'press':
      return { content: executeBoundCommand(browserSession, `press ${String(args.key || '')}`) };
    case 'mark_step': {
      const title = String(args.title || 'step');
      const detail = args.detail != null ? String(args.detail) : undefined;
      markVideoChapter(browserSession, title, detail, 3000);
      return { content: `Marked step: ${title}` };
    }
    case 'oc': {
      if (!args.args && !args.yaml) {
        return { content: 'Error: oc requires args and/or yaml' };
      }
      if (!ocTracker) {
        return { content: 'Error: oc tracker unavailable' };
      }
      const label = formatOcCommandLabel(args);
      try {
        const out = ocTracker.run({
          args: args.args != null ? String(args.args) : undefined,
          yaml: args.yaml != null ? String(args.yaml) : undefined,
        });
        const content = trimForAgent(out, TOOL_RESULT_MAX) || '(empty oc output)';
        markVideoChapter(browserSession, label, content.slice(0, 500), 4000);
        showOcOutputOnVideo(browserSession, label, content);
        return { content };
      } catch (err) {
        const content = `Error: ${(err as Error).message}`;
        markVideoChapter(browserSession, label, content.slice(0, 500), 4000);
        showOcOutputOnVideo(browserSession, label, content);
        return { content };
      }
    }
    case 'submit_verdict': {
      const verdict = String(args.verdict || 'BLOCKED').toUpperCase() as ValidationVerdict;
      const summary = String(args.summary || '')
        .replace(/\\r\\n/g, '\n')
        .replace(/\\n/g, '\n');
      const result: ValidationResult = {
        verdict: ['PASS', 'FAIL', 'BLOCKED'].includes(verdict) ? verdict : 'BLOCKED',
        summary,
        raw: JSON.stringify(args),
      };
      return { content: 'Verdict recorded', verdict: result };
    }
    default:
      return { content: `Unknown tool: ${name}` };
  }
}

/** Optional cap via options / ON_QA_MAX_TURNS; default unlimited (safety ceiling only). */
export function resolveMaxTurns(override?: number): number {
  const HARD_CEILING = 1000;
  if (override != null && Number.isFinite(override) && override > 0) {
    return Math.min(Math.floor(override), HARD_CEILING);
  }
  const fromEnv = process.env.ON_QA_MAX_TURNS;
  if (fromEnv === '0' || fromEnv?.toLowerCase() === 'unlimited') return HARD_CEILING;
  if (fromEnv && /^\d+$/.test(fromEnv)) {
    const n = parseInt(fromEnv, 10);
    if (n > 0) return Math.min(n, HARD_CEILING);
  }
  // No product limit — only a runaway safety ceiling
  return HARD_CEILING;
}

/** Wall-clock budget per validation segment (default 15 minutes). Override with ON_QA_MAX_MS. */
export const DEFAULT_MAX_VALIDATION_MS = 15 * 60 * 1000;

/** Max continuation segments after a budget timeout (default 3). Override with ON_QA_MAX_SEGMENTS. */
export const DEFAULT_MAX_SEGMENTS = 3;

export function resolveMaxValidationMs(override?: number): number {
  if (override != null && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const fromEnv = process.env.ON_QA_MAX_MS;
  if (fromEnv && /^\d+$/.test(fromEnv)) {
    const n = parseInt(fromEnv, 10);
    if (n > 0) return n;
  }
  return DEFAULT_MAX_VALIDATION_MS;
}

export function resolveMaxSegments(override?: number): number {
  if (override != null && Number.isFinite(override) && override > 0) {
    return Math.min(Math.floor(override), 10);
  }
  const fromEnv = process.env.ON_QA_MAX_SEGMENTS;
  if (fromEnv && /^\d+$/.test(fromEnv)) {
    const n = parseInt(fromEnv, 10);
    if (n > 0) return Math.min(n, 10);
  }
  return DEFAULT_MAX_SEGMENTS;
}

export function isBudgetTimeoutResult(result: ValidationResult): boolean {
  return result.verdict === 'BLOCKED' && String(result.raw || '').startsWith('timeout:');
}

function tooComplexResult(
  elapsedMs: number,
  budgetMs: number,
  progressNotes: string[] = [],
): ValidationResult {
  const elapsedSec = Math.round(elapsedMs / 1000);
  const budgetSec = Math.round(budgetMs / 1000);
  const progress =
    progressNotes.length > 0
      ? `Completed so far:\n${progressNotes.map((n) => `- ${n}`).join('\n')}`
      : 'No mark_step progress was recorded before the timeout.';
  return {
    verdict: 'BLOCKED',
    summary: [
      `Segment timed out after ${elapsedSec}s (budget ${budgetSec}s) without PASS/FAIL.`,
      progress,
      'Remaining STR steps should continue in the next segment if available.',
    ].join('\n'),
    raw: `timeout:${budgetMs}`,
  };
}

/** Merge per-segment summaries into one report. */
export function mergeSegmentResults(segments: ValidationResult[]): ValidationResult {
  if (segments.length === 0) {
    return { verdict: 'BLOCKED', summary: 'No validation segments ran.', raw: '' };
  }
  const last = segments[segments.length - 1];
  const body = segments
    .map((s, i) => `### Segment ${i + 1} (${s.verdict})\n${s.summary}`)
    .join('\n\n');
  if (segments.some((s) => s.verdict === 'FAIL')) {
    return { verdict: 'FAIL', summary: body, raw: last.raw };
  }
  if (last.verdict === 'PASS') {
    return { verdict: 'PASS', summary: body, raw: last.raw };
  }
  return { verdict: 'BLOCKED', summary: body, raw: last.raw };
}

function buildContinuationPrompt(
  basePrompt: string,
  segmentIndex: number,
  prior: ValidationResult[],
): string {
  const covered = prior
    .map((p, i) => `Segment ${i + 1} (${p.verdict}):\n${p.summary}`)
    .join('\n\n');
  return [
    basePrompt,
    '',
    `## Continuation segment ${segmentIndex}`,
    'The previous segment hit the time budget. Do NOT redo finished setup or completed STR steps.',
    'Continue only the remaining Steps to Reproduce and finish Expected checks in the UI.',
    'Call mark_step for each remaining phase. Prefer a PASS/FAIL verdict this segment.',
    '',
    'Already covered:',
    covered || '(no prior progress notes)',
  ].join('\n');
}

/**
 * EnMaaS OpenAI-compatible tool loop bound to a playwright-cli session.
 */
export async function runEnmaasValidation(options: {
  browserSession: string;
  userPrompt: string;
  ocTracker?: OcCleanupTracker;
  /** Optional turn cap (default: unlimited up to safety ceiling; override with ON_QA_MAX_TURNS). */
  maxTurns?: number;
  /** Wall-clock budget in ms (default 15 minutes; override with ON_QA_MAX_MS). */
  maxMs?: number;
  onEvent?: (msg: string) => void;
}): Promise<ValidationResult> {
  const env = getEnvDefaults();
  if (!env.enmaasBaseUrl || !env.enmaasApiKey || !env.enmaasModel) {
    throw new Error('ENMAAS_BASE_URL, ENMAAS_API_KEY, and ENMAAS_MODEL are required');
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt(options.browserSession) },
    { role: 'user', content: options.userPrompt },
  ];

  const base = env.enmaasBaseUrl.replace(/\/$/, '').replace(/\/v1$/, '');
  const endpoint = `${base}/v1/chat/completions`;
  const model = env.enmaasModel.replace(/^enmaas\//, '');
  const maxTurns = resolveMaxTurns(options.maxTurns);
  const maxMs = resolveMaxValidationMs(options.maxMs);
  const startedAt = Date.now();
  const deadline = startedAt + maxMs;
  let nudgedForVerdict = false;
  let nudgedHalfway = false;
  let nudgedFinalMinute = false;
  const progressNotes: string[] = [];

  for (let turn = 0; turn < maxTurns; turn++) {
    const elapsed = Date.now() - startedAt;
    if (Date.now() >= deadline) {
      options.onEvent?.(`EnMaaS time budget exhausted (${Math.round(elapsed / 1000)}s)`);
      return tooComplexResult(elapsed, maxMs, progressNotes);
    }

    // Soft reminder every 15 turns — keep runs short
    if (turn > 0 && turn % 15 === 0) {
      options.onEvent?.(
        `still running (${Math.round((Date.now() - startedAt) / 1000)}s, turn ${
          turn + 1
        }) — use mark_step for STR progress`,
      );
      messages.push({
        role: 'user',
        content:
          'Checkpoint: stay on the Jira Steps to Reproduce. Call mark_step for each major STR phase. Do not invent side checks or browse GitHub. If Expected can already be judged from completed STR steps, call submit_verdict; otherwise continue the next STR step.',
      });
    }
    const remaining = deadline - Date.now();
    if (!nudgedHalfway && remaining <= maxMs / 2) {
      nudgedHalfway = true;
      options.onEvent?.('halfway through time budget');
      messages.push({
        role: 'user',
        content:
          'Halfway through this segment budget. Finish the current STR phase cleanly and mark_step what is done. A continuation segment may pick up remaining steps if time runs out.',
      });
    }
    if (!nudgedFinalMinute && remaining <= 60_000) {
      nudgedFinalMinute = true;
      options.onEvent?.('final minute — submit_verdict soon');
      messages.push({
        role: 'user',
        content:
          'Segment budget nearly exhausted. Call submit_verdict NOW with PASS/FAIL if Expected can be judged; otherwise BLOCKED listing completed vs remaining STR steps so a continuation segment can resume.',
      });
    }
    if (turn === maxTurns - 1) {
      messages.push({
        role: 'user',
        content:
          'Safety turn limit reached. Call submit_verdict now with PASS, FAIL, or BLOCKED based on evidence so far.',
      });
    }

    let res: Response | null = null;
    let lastErr = '';
    let compacted = compactMessages(messages);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt === 1) compacted = compactMessages(messages, true);
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.enmaasApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages: compacted,
            tools: TOOLS,
            tool_choice: 'auto',
          }),
        });
      } catch (err) {
        const e = err as { message?: string; cause?: { code?: string; message?: string } };
        const cause = e.cause?.code || e.cause?.message || '';
        lastErr = [e.message || 'fetch failed', cause].filter(Boolean).join(' — ');
        res = null;
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      if (res.ok) break;
      lastErr = await res.text().catch(() => '');
      // Retry 400 once with aggressive truncation (oversized chat body)
      if (res.status === 400 && attempt === 0) continue;
      if (![502, 503, 429].includes(res.status)) break;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }

    if (!res?.ok) {
      const brief = lastErr.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
      throw new Error(
        `EnMaaS chat failed (${res?.status ?? 'network'}) at ${endpoint}: ${brief}`,
      );
    }

    const data = await res.json();
    const choice = data.choices?.[0]?.message as ChatMessage | undefined;
    if (!choice) throw new Error('EnMaaS returned empty message');
    // Some models return content:null with tool_calls / reasoning — normalize for the chat log
    if (choice.content == null) choice.content = '';

    messages.push(choice);

    if (choice.tool_calls?.length) {
      for (const call of choice.tool_calls) {
        if (Date.now() >= deadline) {
          options.onEvent?.(
            `EnMaaS time budget exhausted (${Math.round((Date.now() - startedAt) / 1000)}s)`,
          );
          return tooComplexResult(Date.now() - startedAt, maxMs, progressNotes);
        }
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || '{}');
        } catch {
          args = {};
        }
        const result = await runTool(
          call.function.name,
          args,
          options.browserSession,
          options.ocTracker,
          deadline - Date.now(),
        );
        const significant = formatSignificantEvent(call.function.name, args, result.content);
        if (significant) options.onEvent?.(significant);
        if (call.function.name === 'mark_step') {
          const note = formatSignificantEvent('mark_step', args) || String(args.title || '');
          if (note) progressNotes.push(note);
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: trimForAgent(result.content, TOOL_RESULT_MAX),
        });
        if (result.verdict) return result.verdict;
      }
      continue;
    }

    // Model replied in prose without submit_verdict — nudge once, then BLOCKED
    if (!nudgedForVerdict) {
      nudgedForVerdict = true;
      messages.push({
        role: 'user',
        content:
          'Do not stop in prose. Call submit_verdict now. Prefer PASS/FAIL from what you interacted with on the target page; BLOCKED only if it never became usable.',
      });
      continue;
    }

    return {
      verdict: 'BLOCKED',
      summary: choice.content || 'Model ended without submit_verdict',
      raw: choice.content || '',
    };
  }

  return {
    verdict: 'BLOCKED',
    summary: `Exceeded max turns (${maxTurns}) without verdict`,
    raw: '',
  };
}

/**
 * Run validation in wall-clock segments. On budget timeout, continue remaining
 * STR work in a fresh segment (up to ON_QA_MAX_SEGMENTS) instead of stopping cold.
 */
export async function runEnmaasValidationSegmented(options: {
  browserSession: string;
  userPrompt: string;
  ocTracker?: OcCleanupTracker;
  maxTurns?: number;
  maxMs?: number;
  maxSegments?: number;
  onEvent?: (msg: string) => void;
}): Promise<ValidationResult> {
  const maxSegments = resolveMaxSegments(options.maxSegments);
  const segmentResults: ValidationResult[] = [];

  for (let seg = 1; seg <= maxSegments; seg++) {
    options.onEvent?.(
      seg === 1
        ? `validation segment ${seg}/${maxSegments}`
        : `continuation segment ${seg}/${maxSegments} (prior segment timed out)`,
    );

    const userPrompt =
      seg === 1
        ? options.userPrompt
        : buildContinuationPrompt(options.userPrompt, seg, segmentResults);

    const result = await runEnmaasValidation({
      browserSession: options.browserSession,
      userPrompt,
      ocTracker: options.ocTracker,
      maxTurns: options.maxTurns,
      maxMs: options.maxMs,
      onEvent: options.onEvent,
    });
    segmentResults.push(result);

    if (result.verdict === 'PASS' || result.verdict === 'FAIL') {
      return mergeSegmentResults(segmentResults);
    }

    if (isBudgetTimeoutResult(result) && seg < maxSegments) {
      markVideoChapter(
        options.browserSession,
        `segment ${seg} timed out — continuing`,
        result.summary.slice(0, 400),
        3500,
      );
      continue;
    }

    return mergeSegmentResults(segmentResults);
  }

  return mergeSegmentResults(segmentResults);
}
