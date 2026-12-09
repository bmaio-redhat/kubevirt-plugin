import {
  buildClickCommand,
  buildFillCommand,
  captureAgentSnapshot,
  executeBoundCommand,
  markVideoChapter,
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
      description:
        'Wait for the console to finish loading (1–30 seconds). Use after navigation when UI is slow.',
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
        'Label the current validation step on the video recording (shown as a chapter card). Call before each major phase.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          detail: { type: 'string' },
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
        'Authenticated kubeadmin oc for ALL fixture setup (VMs/DVs/CMs/etc) unless the ticket explicitly requires UI create. Prefer yaml applies. Names: pw-onqa-<ticket>-<rand>. Use the brief test namespace (create it with oc new-project / create namespace if missing). Do not delete namespaces. oc get before delete; do not invent dependent CRs (e.g. migration needs a real VMI). Orchestrator also sweeps ai-on-qa labels.',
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
        'End validation with PASS, FAIL, or BLOCKED. Summary MUST use real newlines between steps (setup, UI actions, result) — never one run-on paragraph.',
      parameters: {
        type: 'object',
        properties: {
          verdict: { type: 'string', enum: ['PASS', 'FAIL', 'BLOCKED'] },
          summary: {
            type: 'string',
            description:
              'Newline-separated steps for the Jira report (e.g. "Setup: …\\nOpened VMs list\\nToggled X — saw Y").',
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

Primary mandate — follow the ticket Steps to Reproduce:
- Parse the Jira description for Steps to Reproduce / How to reproduce / STR (and Expected/Actual). Those steps are the validation script — execute them in order.
- Use the PR only to clarify which UI/control changed and which URLs/selectors apply — do NOT replace the STR with a shorter invented check, and do NOT browse GitHub in the browser.
- For each STR step: perform it (UI click/fill or oc when the step is cluster setup). mark_step with the STR step title before each major step.
- If a STR step says to create/configure something in the UI, do it in the UI. If it is cluster prerequisite text (YAML, CM, feature gate, pre-existing VM), use the oc tool instead of improvising a different path.
- Modals / dialogs / drawers / confirmations: if the description, STR, or Expected mentions a modal, confirmation, warning dialog, type-to-confirm, or similar overlay, you MUST trigger it (via the same action the STR describes), then snapshot with target "[role=dialog]" / "[role=alertdialog]" / "[role=menu]" while it is open, and validate its contents against Expected (title, body text, counts, checkboxes, confirm/cancel buttons, etc.). Do not stop at the page behind the modal — the modal is part of the validation. Close/cancel afterward unless Expected requires confirming.
- Snapshot truncation is NOT product evidence: large list pages truncate mid-table; portals (menus/modals) live at the end of the tree. If a control or modal is missing from a full-page snapshot, call snapshot again with an overlay target — do NOT submit_verdict BLOCKED for truncation alone.
- Adapt names/namespaces to the brief test namespace and pw-onqa-* naming; keep the STR intent.
- Efficiency (without skipping STR): prefer goto deep-links when the STR names a page; one retry on a stuck click then continue or BLOCKED; no extra side explorations beyond the STR. Wall clock ~15 minutes — if the full STR cannot be completed in time, submit_verdict BLOCKED (too complex / timed out mid-STR) and list which steps completed.

UI interaction rules (critical):
- Always snapshot, then locate controls by visible accessible name/text in the snapshot (button "Delete", "Create", "Save", menuitem, link, switch, checkbox, etc.) and click that ref. Open overlays are listed under "### open overlays" first when present.
- After opening Actions/kebab/dropdowns or confirmation flows, immediately snapshot({ target: "[role=menu]" }) or snapshot({ target: "[role=dialog]" }) so menuitem/dialog refs are readable.
- Prefer click over press. Do not drive the UI with Tab/Shift+Tab/Arrow key sequences to reach actions — if the control is not in the snapshot, take a targeted overlay snapshot, wait/snapshot again, or scroll via clicking visible UI, not keyboard traversal.
- press is only for Escape (dismiss) or Enter after fill when the field is already focused. Never use keyboard chords as a substitute for clicking labeled buttons.

How to work:
1. Read Jira STR + Expected result first; map each step to a tool action. Use PR files/body only as supporting context for where the fix lives.
2. Cluster fixtures via oc unless the STR explicitly requires the console create/wizard path. Naming: pw-onqa-<ticketkey-lower>-<short-rand>. Resources in the brief's test namespace (create ns with oc if missing). Never delete namespaces; never use default. oc get before delete. No dependent CRs without prerequisites. Orchestrator sweeps ai-on-qa labels after the run.
3. Keep the console left nav collapsed for evidence. If you expand it, collapse via #nav-toggle (click) before interacting.
4. Console is often slow — wait(5–15) and snapshot again until the page body is usable.
5. After finishing the STR (or the farthest step you can), compare Observed vs Expected from the ticket, then submit_verdict.
6. Before each major STR step, call mark_step with a short title.
7. submit_verdict summary: newline-separated — which STR steps ran, what you saw, PASS/FAIL vs Expected.

Verdict precision:
- PASS = STR followed (adapted only for ns/naming), including any required modal/dialog checks, and Expected behavior observed.
- FAIL = STR followed far enough to evaluate Expected (including opening a mentioned modal when applicable), but Actual still shows the bug / Expected missing.
- BLOCKED = cannot auth / cannot open Virtualization / an indispensable STR step failed for infra reasons / page never usable / timed out before Expected could be judged. Slow load or full-page snapshot truncation alone is NOT BLOCKED — use targeted overlay snapshots first.`;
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
      return args.yaml ? 'oc apply (yaml)' : `oc ${String(args.args || '').slice(0, 80)}`;
    case 'submit_verdict':
      return `verdict ${String(args.verdict || '').toUpperCase()}`;
    default:
      return null;
  }
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  browserSession: string,
  ocTracker?: OcCleanupTracker,
  remainingMs?: number,
): Promise<{ content: string; verdict?: ValidationResult }> {
  const chapter = name === 'mark_step' ? null : autoChapterTitle(name, args);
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
        args.depth != null && Number.isFinite(Number(args.depth)) ? Number(args.depth) : undefined;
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
      try {
        const out = ocTracker.run({
          args: args.args != null ? String(args.args) : undefined,
          yaml: args.yaml != null ? String(args.yaml) : undefined,
        });
        return { content: trimForAgent(out, TOOL_RESULT_MAX) || '(empty oc output)' };
      } catch (err) {
        return { content: `Error: ${(err as Error).message}` };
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

/** Wall-clock budget for one ticket (default 15 minutes). Override with ON_QA_MAX_MS. */
export const DEFAULT_MAX_VALIDATION_MS = 15 * 60 * 1000;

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

function tooComplexResult(elapsedMs: number, budgetMs: number): ValidationResult {
  const elapsedSec = Math.round(elapsedMs / 1000);
  const budgetSec = Math.round(budgetMs / 1000);
  return {
    verdict: 'BLOCKED',
    summary: `Too complex for agentic validation — exceeded ${budgetSec}s wall-clock budget (${elapsedSec}s elapsed) without a PASS/FAIL verdict.`,
    raw: `timeout:${budgetMs}`,
  };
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

  for (let turn = 0; turn < maxTurns; turn++) {
    const elapsed = Date.now() - startedAt;
    if (Date.now() >= deadline) {
      options.onEvent?.(`EnMaaS time budget exhausted (${Math.round(elapsed / 1000)}s)`);
      return tooComplexResult(elapsed, maxMs);
    }

    options.onEvent?.(`EnMaaS turn ${turn + 1}`);
    // Soft reminder every 15 turns — keep runs short
    if (turn > 0 && turn % 15 === 0) {
      messages.push({
        role: 'user',
        content:
          'Checkpoint: stay on the Jira Steps to Reproduce. Do not invent side checks or browse GitHub. If Expected can already be judged from completed STR steps, call submit_verdict; otherwise continue the next STR step.',
      });
    }
    const remaining = deadline - Date.now();
    if (!nudgedHalfway && remaining <= maxMs / 2) {
      nudgedHalfway = true;
      messages.push({
        role: 'user',
        content:
          'Halfway through the time budget. Continue the remaining Steps to Reproduce only — no extras. If you cannot finish the STR in time, prepare to BLOCKED listing completed vs remaining steps.',
      });
    }
    if (!nudgedFinalMinute && remaining <= 60_000) {
      nudgedFinalMinute = true;
      messages.push({
        role: 'user',
        content:
          'Time budget nearly exhausted (15 min max). Call submit_verdict NOW against Expected if possible; otherwise BLOCKED (timed out mid-STR) with which steps completed.',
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
      if (res.ok) break;
      lastErr = await res.text().catch(() => '');
      // Retry 400 once with aggressive truncation (oversized chat body)
      if (res.status === 400 && attempt === 0) continue;
      if (![502, 503, 429].includes(res.status)) break;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }

    if (!res?.ok) {
      const brief = lastErr
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
      throw new Error(`EnMaaS chat failed (${res?.status}): ${brief}`);
    }

    const data = await res.json();
    const choice = data.choices?.[0]?.message as ChatMessage | undefined;
    if (!choice) throw new Error('EnMaaS returned empty message');

    messages.push(choice);

    if (choice.tool_calls?.length) {
      for (const call of choice.tool_calls) {
        if (Date.now() >= deadline) {
          options.onEvent?.(
            `EnMaaS time budget exhausted (${Math.round((Date.now() - startedAt) / 1000)}s)`,
          );
          return tooComplexResult(Date.now() - startedAt, maxMs);
        }
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || '{}');
        } catch {
          args = {};
        }
        options.onEvent?.(`tool ${call.function.name}`);
        const result = await runTool(
          call.function.name,
          args,
          options.browserSession,
          options.ocTracker,
          deadline - Date.now(),
        );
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
