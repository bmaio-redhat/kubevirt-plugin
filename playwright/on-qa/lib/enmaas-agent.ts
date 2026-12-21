import * as path from 'node:path';

import {
  artifactDir,
  captureAgentSnapshot,
  captureBrowserDiagnostics,
  captureToastSnapshot,
  captureUiObserveBundle,
  clickTarget,
  ensureOnQaUploadImage,
  ensureOnQaUploadIso,
  evalInBrowser,
  fillTarget,
  gotoConsoleUrl,
  hoverTarget,
  inspectDomSelector,
  markVideoChapter,
  pressKey,
  recoverVmWizardIfStuck,
  showOcOutputOnVideo,
  trimForAgent,
  uploadFileToPage,
  waitForRendered,
  waitSeconds,
} from './browser-session';
import {
  enmaasChatCompletion,
  enmaasOperatorDecide,
  imagePartFromPngFile,
  isVisionEnabled,
  messageContentToText,
  type ChatMessage,
} from './enmaas-client';
import {
  attachPvcDiskToVm,
  needsPvcBackedVm,
  needsRunningVm,
  seedBlankPvc,
  seedMinimalVm,
  type OcCleanupTracker,
} from './oc-runner';
import { isVmDeleteOwnedResourcesCase } from './e2e-playbooks';
import { formatVerifyLocatorToolResult } from './locator-codebase-check';
import { resolveStrScope } from './str-scopes';

export type ValidationVerdict = 'PASS' | 'FAIL' | 'BLOCKED';

/** User-facing label when the agent could not finish verification (internal verdict stays BLOCKED). */
export const UNABLE_TO_TEST_LABEL = 'Agent Unable to test, pending manual verification';

export function formatVerdictLabel(verdict: string): string {
  return verdict === 'BLOCKED' ? UNABLE_TO_TEST_LABEL : verdict;
}

/** Normalize summary wording for Jira/CLI: expand STR: and force Result line to match verdict. */
export function normalizeVerdictSummary(verdict: ValidationVerdict, summary: string): string {
  let text = String(summary || '')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/^(\s*)STR\s*:/gim, '$1Steps to Reproduce:')
    .trim();

  const resultLabel =
    verdict === 'BLOCKED' ? UNABLE_TO_TEST_LABEL : verdict === 'FAIL' ? 'FAIL' : 'PASS';

  if (/\bResult:\s*/i.test(text)) {
    text = text.replace(
      /\bResult:\s*(?:PASS|FAIL|BLOCKED|Agent Unable to test[^—\n]*)/gi,
      `Result: ${resultLabel}`,
    );
  } else if (text) {
    text = `${text}\nResult: ${resultLabel}`;
  }

  if (verdict === 'BLOCKED') {
    text = text.replace(/\bBLOCKED\s*[—–-]\s*/g, `${UNABLE_TO_TEST_LABEL} — `);
  }
  return text;
}

export interface ValidationResult {
  verdict: ValidationVerdict;
  summary: string;
  raw: string;
}

export interface SegmentHandoff {
  segment: number;
  completed: string;
  nextStep: string;
  actions: string[];
}

type SegmentRunOutcome =
  | { kind: 'verdict'; result: ValidationResult; completedNotes: string[] }
  | { kind: 'handoff'; handoff: Omit<SegmentHandoff, 'segment'> };

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'snapshot',
      description:
        'Capture accessibility snapshot. Open menus/dialogs are prepended automatically. After opening a modal/dropdown/menu, pass target "[role=dialog]", "[role=alertdialog]", ".pf-v6-c-menu", or "[role=menu]" to snapshot only that overlay.',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description:
              'Optional root: snapshot ref (e12) or selector. Prefer [role=dialog], [role=alertdialog], .pf-v6-c-menu, [role=menu] for overlays.',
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
      name: 'inspect_dom',
      description:
        'Read-only CSS selector query on the live DOM (returns tag, id, class, checked, disabled, aria-*, data-test*, text, bounding rect for up to 12 matches). Use when verifying switches, dividers, classes, icons, or attributes not visible in snapshot.',
      parameters: {
        type: 'object',
        properties: {
          selector: {
            type: 'string',
            description:
              'Valid CSS selector, e.g. "#show-system-namespaces-switch", ".pf-v6-c-menu hr, .pf-v6-c-divider", "[data-test=\\"foo\\"]"',
          },
        },
        required: ['selector'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verify_locator',
      description:
        'Self-check a mapped/CSS/data-test locator against THIS checkout: greps src/ and playwright/ (E2E). Call before trusting a brief/map selector that is not already OK in the Locator codebase self-check block. If MISSING in both trees, click by visible STR label instead of inventing selectors.',
      parameters: {
        type: 'object',
        properties: {
          locator: {
            type: 'string',
            description:
              'Selector or token, e.g. [data-test="wizard-next-button"], wizard-next-button, #vm-name, cpu-memory',
          },
        },
        required: ['locator'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_browser_errors',
      description:
        'Check recent browser console errors and failed (HTTP >=400) network requests. Prefer observe_ui after interactions (includes this + snapshot + screenshot).',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'observe_ui',
      description:
        'Tight observe loop: route + accessibility snapshot + console/network diagnostics + screenshot (vision-analyzed when enabled). Call after important UI steps or when judging Expected. Optional target for modal/menu; optional CSS selector for DOM inspect.',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description:
              'Optional snapshot root e.g. [role=dialog], .pf-v6-c-modal-box, .pf-v6-c-menu',
          },
          selector: {
            type: 'string',
            description: 'Optional CSS selector for inspect_dom detail',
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
        'Brief wait for console loading (prefer 2–5s, max 8). Prefer snapshot after interactions; do not chain long waits.',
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
      description:
        'Navigate to a console route path (e.g. /k8s/ns/pw-test-ns/kubevirt.io~v1~VirtualMachine) or console https:// URL and return the rendered page snapshot automatically. Never pass javascript: URLs (use inspect_dom instead).',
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
        'Primary UI interaction. After snapshot, click by visible name/text ref (e.g. e12) or CSS selector. For TreeView/folder context menus use button "right". Never click Browse / Choose file — that opens a native File chooser and blocks all tools; use upload_file instead. Do not abandon STR to hunt data-test attributes.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Snapshot ref like e12 or CSS selector' },
          button: {
            type: 'string',
            enum: ['left', 'right', 'middle'],
            description: 'Use "right" when STR requires a context menu',
          },
        },
        required: ['target'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'hover',
      description:
        'Hover over a snapshot ref (e.g. e12) or CSS selector to reveal tooltips or popovers.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Snapshot ref like e12 or CSS selector' },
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
      description:
        'Fill text into an editable snapshot ref (e.g. e12). submit=true presses Enter after fill (hostname modal Enter STR / CNV-96404). Never use for file paths or input[type=file] — use upload_file instead.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Snapshot ref like e12' },
          text: { type: 'string' },
          submit: {
            type: 'boolean',
            description: 'If true, press Enter after fill (E2E input.press Enter)',
          },
        },
        required: ['target', 'text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'upload_file',
      description:
        'E2E setInputFiles for bootable volume / CD-ROM. Clears an open File chooser first (if Browse was clicked), else drops onto #tab-modal .pf-v6-c-file-upload / input[type=file]. Call this instead of Browse. kind=image (default) for Add volume; kind=iso for CD-ROM after Upload new ISO radio. After Save, call snapshot_toasts.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Optional absolute path to .img/.iso/.qcow2',
          },
          kind: {
            type: 'string',
            enum: ['image', 'iso'],
            description:
              'Default image for bootable volumes; use iso for CD-ROM Upload new ISO STR',
          },
          target: {
            type: 'string',
            description:
              'Optional drop target. Default tries disk-source-upload then #tab-modal input[type=file].',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'snapshot_toasts',
      description:
        'Inspect CDI upload toasts like E2E UploadProgressToastComponent: data-test upload-progress-toast/success/error/aborted, alert titles, upload-progress-link. Use after Save to judge volume name + project / View bootable volume.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'press',
      description:
        'Press a keyboard key. For hostname Enter STR: pass target=hostname input ref after fill (or use fill submit=true). Escape will NOT dismiss a native File chooser — use upload_file instead.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          target: {
            type: 'string',
            description: 'Optional snapshot ref / selector to focus before pressing',
          },
        },
        required: ['key'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_steps',
      description:
        'Execute a scripted sequence of 1-6 UI actions (goto, click, fill, press, hover, wait) in ONE turn using Playwright E2E selectors (e.g. [data-test="..."], e12, or text) and return the final rendered snapshot.',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                action: {
                  type: 'string',
                  enum: ['goto', 'click', 'fill', 'press', 'hover', 'wait'],
                },
                target: {
                  type: 'string',
                  description:
                    'URL for goto; ref/CSS selector/label for click/fill/hover; key for press',
                },
                value: { type: 'string', description: 'Text for fill, or seconds for wait' },
              },
              required: ['action'],
              additionalProperties: false,
            },
          },
        },
        required: ['steps'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'mark_step',
      description:
        'Optional milestone marker for video/progress (at most 1–2 per phase; never before every click).',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Short step label, e.g. "Verify network modal label"',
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
      name: 'seed_vm',
      description:
        'Create a minimal schema-valid VirtualMachine fixture (Halted emptyDisk by default). Set running=true for Network Interfaces / guest agent / Multus/NAD / VNC/serial / live migrate Expected. For storage migration STR set pvcDisk=true (blank DataVolume + Running) — emptyDisk is NOT migratable. For Delete owned-resources STR set attachStandalonePvc=true (or pvcDisk) to also Bound-attach a blank PVC without ownerReference. Verify via oc get and return the console route.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Optional pw-onqa-* VM name (defaults to brief sample name)',
          },
          namespace: {
            type: 'string',
            description: 'Optional namespace (defaults to brief test namespace)',
          },
          running: {
            type: 'boolean',
            description:
              'Default false (Halted). Set true for networking / guest-agent / console / live-migrate STR (required — Halted has no guest interfaces).',
          },
          pvcDisk: {
            type: 'boolean',
            description:
              'Use blank DataVolume/PVC root disk (required for storage migration / migratable disks). Implies running=true.',
          },
          attachStandalonePvc: {
            type: 'boolean',
            description:
              'Also create a Bound blank PVC (no ownerReference) and attach it as a data disk — for Delete-dialog owned vs unowned STR.',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'oc',
      description:
        'Always kubeadmin (even on non-priv tickets). Use for fixtures AND ticket RBAC: apply Role/ClusterRole/RoleBinding, oc adm policy add-*/remove-* so the UI user lacks only what STR requires. Prefer apply then UI. Never prove Expected with oc get alone; never explore the cluster.',
      parameters: {
        type: 'object',
        properties: {
          args: {
            type: 'string',
            description:
              'oc arguments — apply/create/patch/adm policy add-|remove-. Avoid get/describe except a single readiness check after apply.',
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
      name: 'handoff_segment',
      description:
        'Checkpoint progress and continue in Segment 2 ONLY when mid-way through the Jira STR. Do NOT call if Expected is already judged PASS/FAIL or infra blocks STR (call submit_verdict instead).',
      parameters: {
        type: 'object',
        properties: {
          completed: {
            type: 'string',
            description:
              'Concise summary of what is already done on the cluster/UI (include resource names and current screen state).',
          },
          next_step: {
            type: 'string',
            description: 'Exact remaining STR / Expected UI action to finish in Segment 2.',
          },
        },
        required: ['completed', 'next_step'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_verdict',
      description:
        'End validation once the primary Expected requirement was exercised and judged (via Steps to Reproduce or an adapted equivalent UI path). Use BLOCKED only if infra is missing or that primary surface has no remaining equivalent (shown to humans as Agent Unable to test, pending manual verification). Never PASS without observing Expected in the UI.',
      parameters: {
        type: 'object',
        properties: {
          verdict: { type: 'string', enum: ['PASS', 'FAIL', 'BLOCKED'] },
          summary: {
            type: 'string',
            description:
              'Natural-language report with real newlines. Pattern: "Setup: …\\nSteps to Reproduce: …\\nResult: PASS/FAIL/Agent Unable to test, pending manual verification — Expected …". When Fix Version ≠ Affects Version and controls inside the same module differ (e.g. preset CPU/memory pairs vs typed inputs), include: "Adjusted for <fix version under test>: <same module; control-pattern change only — never a different module>". Never write the abbreviation STR: — always write Steps to Reproduce:.',
          },
        },
        required: ['verdict', 'summary'],
        additionalProperties: false,
      },
    },
  },
] as const;

function systemPrompt(browserSession: string, segmentIndex: number, maxSegments: number): string {
  return `You are a CNV ON_QA bug validator for the OpenShift Virtualization console (segment ${segmentIndex}/${maxSegments}).
You control ONE persistent browser session (${browserSession}) via tools only. Video evidence is recorded automatically.

Core mandate — execute Jira Steps to Reproduce in the live UI, then judge Expected:
- Follow the brief's numbered STR in order (adapt names/namespaces to pw-onqa-* in the brief test namespace). Do not skip to a shorter check or to reading src/.
- Release UI: the brief's Codebase release branch (e.g. main) is the UX under test — labels/layout may differ from main or from Affects Version. Click what THIS console shows; do not invent newer catalog/InstanceType-first flows when STR names Templates.
- Turn 1: if the brief has a Mandatory Turn 1 / seeded console URL / Likely UI surface path, goto that exact URL first. Never start on /k8s/all-namespaces/kubevirt.io~v1~VirtualMachine unless STR says so.
- Locators: always reconcile map/data-test hints with the brief's **Locator codebase self-check** (src/ + playwright/). If unsure mid-run, call verify_locator before relying on a selector. MISSING in both trees → click by visible STR label; never invent data-test ids.
- Console/network noise is secondary: Missing i18n keys, Stopped-VM VMI/DV 404s, lightspeed/third-party plugin errors do NOT justify Unable-to-test when the Virtualization UI loaded and Expected was judged (e.g. no ReferenceError/TDZ/init crash, page usable). Prefer PASS/FAIL on live UI Expected; only Unable-to-test for real infra/auth gaps or unreachable STR surfaces. If Expected was confirmed on the live UI, submit_verdict(PASS) — never Unable-to-test with a Result that says Expected confirmed.
- Create-from-template (release-4.18): follow the brief **UI navigation map** and THIS branch's Playwright E2E (playwright/src/page-objects/catalog-page.ts, playwright/tests/catalog/*). /k8s/ns/<ns>/catalog only — not /vm-wizard. Project = test ns first. [data-test=creation-method-template] → select template tile → set VM name → quick-create or customize/review. Prefer verified E2E data-test / data-test-id selectors over guessed visible text.
- Open every surface the STR names before any verdict (modals, tabs, inline edit links, context menus, etc.). If STR lists multiple checks (e.g. Node selector then Tolerations), complete each in the UI. Sitting on a list/details page with data-test 0 matches is not STR — explore by visible labels until the named dialog/menu is open.
- Named examples in STR/Expected/comments (MetalLB, a specific VM, operator, keyword URL, etc.) are ILLUSTRATIVE unless the bug is uniquely about that one item. Use whatever equivalent rows/operators/resources THIS cluster actually shows and judge the general Expected behavior on those. Never FAIL only because a ticket example name is absent; note "Adjusted for cluster: used <live item> instead of <example>".
- Windows evaluation ISO / virtctl DV image-upload / sysprep / msiexec guest-agent STR: simplify with seed_vm({ running: true }) and open the Expected UI surface (e.g. Network Interfaces). Never Unable-to-test for missing Windows ISO paths. Mark "Adjusted for cluster: simplified fixture — skipped Windows ISO / virtctl DV".
- Scoped STR families (follow brief scoped guide): CD-ROM/BV upload toasts → upload_file (kind=iso for CD-ROM after Upload new ISO radio; image for bootable volume) + snapshot_toasts; hostname modal → fill(invalid, submit=true) or press Enter with target=hostname input (never only click Save); wizard CPU|Memory → reach Customization Details and open CPUMemoryModal (catalog tile "vCPU | Memory" readout is not the edit control); empty sysprep attach → Edit dropdown must show ConfigMap name; VM search exclusion empty state → empty text must contain -status:Stopped style tokens, not status:!Stopped. Never apply Windows heavy-setup skip to these. Never click Browse / fill(path) for uploads.
- ACM / Fleet Virtualization clusters (brief ACM guide or Environment shows ACM-hub): use perspective **Fleet Virtualization**, Cluster dropdown → hub/local-cluster only (never managed/spoke unless STR says so). Prefer /fleet-virtualization/.../cluster/<hub>/ns/... URLs; /k8s/ns/... gotos are rewritten to fleet+hub automatically.
- Never prove Expected/Actual by reading source, PR diffs, or code guards — only what you open and see in the console.
- Stay on the ticket's module. A seeded fixture that opens the correct page is enough — never BLOCKED because an alternate CRD/API name from the PR is missing.
- When Affects ≠ Fix Version, only the interaction pattern inside that same module may change. Use what the UI shows now; mark_step + "Adjusted for <fix version>: …". When versions match, follow STR closely (still substituting cluster-available examples as above).
- Description-list: label/term often opens help only — click the editable value / pencil for Edit. Context menus: right-click the tree/folder row from STR, then choose the named menu items by visible text.
- If "Add …" is shown, click it to reveal inputs; then use spinbuttons / Plus / Minus / radios / presets.
- Contract selectors / PR data-test ids are OPTIONAL hints — NEVER pass/fail/blocked criteria. If inspect_dom finds 0 matches, STOP hunting and continue STR by visible text / right-click.
- Non-priv / limited-user briefs: UI must stay as the named test user (confirm User menu ≠ kube:admin). oc is always kubeadmin — apply/remove RoleBindings and adm policy so the UI user matches the ticket permission gap, then reload and judge Expected in the UI only. Never PASS RBAC-hide Expected while logged in as admin.
- package.json / dependency-bump briefs: smoke the named Fleet/Virtualization surfaces; PASS if pages load without the bug. Do not Unable-to-test for unreproducible “large ACM” scale when hub smoke is clean.
- Create-from-template / RunStrategy briefs: OC already cloned template + runStrategy=Always. If bootstrap already Created the VM, go straight to VM YAML and judge. Else finish E2E path with wizard-next-button / [data-test=create-virtual-machine] (do not stall on catalog tile). Always=PASS, RerunOnFailure=FAIL. Never re-clone template in UI; never InstanceType catalog.
- Clone VirtualMachine briefs: OC seeded the source VM — UI only opens Clone and judges Expected.
- Seed with seed_vm / oc only when CR fixtures are needed (prefer Halted VMs unless Running is required). Networking / Network Interfaces / Multus/NAD / guest agent / guest IP / VNC/serial / live migrate Expected ALWAYS requires a Running VM — seed_vm({ running: true }) or Start the pre-seeded VM and wait until Running (Guest agent Connected when Expected needs guest NICs). Never judge empty Network Interfaces or "VirtualMachine is not running" as Unable-to-test / PASS / FAIL — start the VM first. If a seeded resource 404s, re-create once and re-navigate before BLOCKED.
- Storage migration cancel/orphan STR (e.g. CNV-91198): execute the brief's numbered Steps to Reproduce literally — (1) kebab → Migration → Migrate storage with pvcDisk VM + destination SC ≠ source until a plan is created, (2) wait for the plan on /storagemigrations, (3) cancel/delete the parent plan, (4) re-observe the list. PASS/FAIL only on step 4. Never Unable-to-test after skipping plan creation or by using oc get instead of the UI list. If "No migratable disks", reseed pvcDisk=true and retry.
- VM Delete owned-resources STR (e.g. CNV-97104): Halted VM is enough (do not wait for Running). On details page open [data-test="actions-dropdown"] → Delete (ignore list kebab). Leave Delete VirtualMachine? OPEN showing "Select the resources you want to permanently delete" when you submit_verdict. Snapshot owned DV vs unowned PVC checkboxes. If fixture missing, seed_vm({ pvcDisk: true, attachStandalonePvc: true }) without running:true.
- If STR/Expected needs precondition UI data (N saved searches, favorites, filters, rows, etc.), create that data in the console yourself and keep going until the count/state exists. Never submit_verdict while you would write "only N of M" or "overflow/scroll not triggered yet" — incomplete setup is not PASS/FAIL/BLOCKED.
- Preview features are pre-enabled. If a needed preview toggle still looks off, enable it under /k8s/all-namespaces/virtualization-settings/features once, then continue.
- goto already returns a snapshot — do NOT snapshot immediately after goto. After clicks that open dialogs/menus, prefer observe_ui (snapshot + console/network + screenshot) over separate check_browser_errors. Judge Expected from that observe loop, not from memory of earlier pages.
- Prefer click by visible control text / data-test / data-test-id from the live snapshot (right button for context menus). When Next/primary is disabled, do not loop observe — click the enabling control the UI exposes (Generate unique VM name, All/User templates radio, catalog TILE matching the seeded name). One retry on a stuck control, then another control still inside the same STR path.
- Routes: trust the brief **UI navigation map** for THIS release (Create entry, template details segment, migrations path). Shared: /k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine[/<name>], /bootablevolumes, /checkups, /virtualization-settings. Never invent /cnv/…. Template details Actions (Edit/Clone/Delete) are NOT Create-from-template — use the map's create entry.

Verdicts:
- PASS = Steps to Reproduce completed in UI (including required precondition data) and Expected confirmed on that path.
- FAIL = Steps to Reproduce completed in UI and bug / Actual still present (Expected missing on screen).
- BLOCKED = Infra/auth missing, OR after a real Steps to Reproduce attempt the named surface is unavailable (never from missing data-test, short setup counts, code reading, or list-page-only). In the summary Result line write "Agent Unable to test, pending manual verification" (not the word BLOCKED).

submit_verdict summary: plain English — Setup / Steps to Reproduce (same module) / Adjusted for <fix version>: <control-pattern change only> / Result vs Expected. Never abbreviate as STR:.`;
}

const TOOL_RESULT_MAX = 12_000;
const TOOL_RESULT_STALE = 800;

/** Shrink tool payloads so EnMaaS does not 400 on oversized chat bodies. */
function compactMessages(messages: ChatMessage[], aggressive = false): ChatMessage[] {
  const keepRecent = aggressive ? 6 : 10;
  return messages.map((m, i) => {
    if (aggressive && Array.isArray(m.content)) {
      return { ...m, content: messageContentToText(m.content) || '(compacted)' };
    }
    if (m.role !== 'tool' || typeof m.content !== 'string') return m;
    const fromEnd = messages.length - 1 - i;
    const max = fromEnd < keepRecent ? (aggressive ? 2000 : TOOL_RESULT_MAX) : TOOL_RESULT_STALE;
    if (m.content.length <= max) return m;
    return { ...m, content: trimForAgent(m.content, max) };
  });
}

/** Only emit video chapters on capstone verdict (mark_step and oc record their own). */
export function autoChapterTitle(name: string, args: Record<string, unknown>): string | null {
  if (name === 'submit_verdict') {
    return `verdict ${String(args.verdict || '').toUpperCase()}`;
  }
  return null;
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
    case 'handoff_segment': {
      const next = String(args.next_step || '').trim();
      return next ? `segment handoff → next: ${next.slice(0, 140)}` : 'segment handoff';
    }
    case 'goto': {
      const url = String(args.url || '').trim();
      if (!url) return null;
      return failed ? `goto failed: ${url}` : `navigated ${url.slice(0, 100)}`;
    }
    case 'seed_vm': {
      const vmName = String(args.name || 'default').trim();
      return failed ? `seed_vm failed (${vmName}): ${brief}` : `seed_vm ${vmName}`;
    }
    case 'upload_file':
      return failed
        ? `upload_file failed: ${brief}`
        : `upload_file ${String(args.path || 'bv-upload-cirros.img').slice(0, 80)}`;
    case 'snapshot_toasts':
      return failed ? `snapshot_toasts failed: ${brief}` : 'snapshot_toasts';
    case 'observe_ui':
      return failed ? `observe_ui failed: ${brief}` : 'observe_ui (DOM+console+screenshot)';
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
      const verdict = formatVerdictLabel(String(args.verdict || 'PASS').toUpperCase());
      const summary = String(args.summary || '')
        .replace(/\\n/g, '\n')
        .split('\n')
        .map((l) => l.trim())
        .find(Boolean);
      return summary ? `verdict ${verdict}: ${summary.slice(0, 160)}` : `verdict ${verdict}`;
    }
    default:
      if (failed && ['click', 'hover', 'fill', 'press', 'snapshot', 'inspect_dom'].includes(name)) {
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

/** Compact trace item recorded per tool call so the next segment sees exact prior actions. */
function formatActionTrace(
  name: string,
  args: Record<string, unknown>,
  resultContent: string,
): string | null {
  const failed = resultContent.startsWith('Error:');
  switch (name) {
    case 'oc':
      return `${formatOcCommandLabel(args)}${failed ? ' [failed]' : ''}`;
    case 'seed_vm':
      return `seed_vm ${String(args.name || 'default')}${failed ? ' [failed]' : ''}`;
    case 'goto':
      return `goto ${String(args.url || '').slice(0, 120)}${failed ? ' [failed]' : ''}`;
    case 'click':
      return `click ${String(args.target || '')}${failed ? ' [failed]' : ''}`;
    case 'hover':
      return `hover ${String(args.target || '')}${failed ? ' [failed]' : ''}`;
    case 'inspect_dom':
      return `inspect_dom ${String(args.selector || '').slice(0, 80)}${failed ? ' [failed]' : ''}`;
    case 'fill':
      return `fill ${String(args.target || '')}=${JSON.stringify(
        String(args.text || '').slice(0, 40),
      )}${failed ? ' [failed]' : ''}`;
    case 'upload_file':
      return `upload_file ${String(args.path || 'bv-upload-cirros.img').slice(0, 80)}${
        failed ? ' [failed]' : ''
      }`;
    case 'snapshot_toasts':
      return `snapshot_toasts${failed ? ' [failed]' : ''}`;
    case 'press':
      return `press ${String(args.key || '')}`;
    case 'run_steps':
      return `run_steps(${Array.isArray(args.steps) ? args.steps.length : 0})${
        failed ? ' [failed]' : ''
      }`;
    case 'mark_step':
      return `step: ${String(args.title || '')}${args.detail ? ` (${String(args.detail)})` : ''}`;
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
  testNamespace?: string,
  /** Brief / ticket text — auto-enables pvcDisk seed for storage-migration STR. */
  fixtureHint?: string,
): Promise<{
  content: string;
  verdict?: ValidationResult;
  handoff?: { completed: string; nextStep: string };
  screenshotPath?: string | null;
}> {
  const chapter = name === 'mark_step' || name === 'oc' ? null : autoChapterTitle(name, args);
  if (chapter) markVideoChapter(browserSession, chapter);

  switch (name) {
    case 'observe_ui': {
      const target = args.target != null ? String(args.target).trim() : undefined;
      const selector = args.selector != null ? String(args.selector).trim() : undefined;
      const shotPath = path.join(
        artifactDir(browserSession.replace(/^cnv-/, '') || 'observe'),
        `observe-${Date.now()}.png`,
      );
      const bundle = captureUiObserveBundle(browserSession, {
        target,
        selector,
        screenshotPath: shotPath,
        snapshotMaxChars: Math.min(TOOL_RESULT_MAX - 800, 5_000),
      });
      return {
        content: trimForAgent(bundle.text, TOOL_RESULT_MAX),
        screenshotPath: bundle.screenshotPath,
      };
    }
    case 'snapshot': {
      const target = args.target != null ? String(args.target).trim() : undefined;
      const depth =
        args.depth != null && Number.isFinite(Number(args.depth)) ? Number(args.depth) : undefined;
      if (target) {
        return {
          content: captureAgentSnapshot(browserSession, {
            target,
            depth,
            maxChars: TOOL_RESULT_MAX,
          }),
        };
      }
      const snapBudget = Math.min(
        20_000,
        Math.max(4_000, remainingMs == null ? 20_000 : remainingMs),
      );
      const preCapturedPage = await waitForRendered(browserSession, snapBudget);
      const snap = captureAgentSnapshot(browserSession, {
        depth,
        maxChars: TOOL_RESULT_MAX,
        preCapturedPage,
      });
      return { content: snap };
    }
    case 'inspect_dom': {
      const out = inspectDomSelector(browserSession, String(args.selector || ''));
      return { content: trimForAgent(out, TOOL_RESULT_MAX) };
    }
    case 'verify_locator': {
      return {
        content: trimForAgent(
          formatVerifyLocatorToolResult(String(args.locator || '')),
          TOOL_RESULT_MAX,
        ),
      };
    }
    case 'check_browser_errors': {
      return { content: captureBrowserDiagnostics(browserSession) };
    }
    case 'wait': {
      const requested = Math.min(8, Math.max(1, Number(args.seconds) || 3));
      const maxByBudget =
        remainingMs == null ? requested : Math.max(0, Math.floor(remainingMs / 1000));
      const seconds = Math.min(requested, maxByBudget);
      if (seconds <= 0) return { content: 'Wait skipped — segment slice ending' };
      waitSeconds(seconds);
      return { content: `Waited ${seconds}s` };
    }
    case 'goto': {
      const rawUrl = String(args.url || '');
      let nav: { resolvedUrl: string; output: string };
      try {
        nav = gotoConsoleUrl(browserSession, rawUrl);
      } catch (err) {
        return { content: `Error: ${(err as Error).message}` };
      }
      if (nav.output.startsWith('Error:')) return { content: nav.output };
      const snapBudget = Math.min(
        15_000,
        Math.max(3_000, remainingMs == null ? 15_000 : remainingMs),
      );
      const preCapturedPage = await waitForRendered(browserSession, snapBudget);
      const snap = captureAgentSnapshot(browserSession, {
        maxChars: TOOL_RESULT_MAX,
        preCapturedPage,
      });
      return { content: `Navigated to ${nav.resolvedUrl}\n\n${snap}` };
    }
    case 'click':
      return {
        content: clickTarget(
          browserSession,
          String(args.target || ''),
          args.button != null ? String(args.button) : undefined,
        ),
      };
    case 'hover':
      return {
        content: hoverTarget(browserSession, String(args.target || '')),
      };
    case 'fill':
      return {
        content: fillTarget(browserSession, String(args.target || ''), String(args.text || ''), {
          submit: Boolean(args.submit),
        }),
      };
    case 'upload_file': {
      const pathArg = args.path != null ? String(args.path).trim() : '';
      const targetArg = args.target != null ? String(args.target).trim() : '';
      const kindArg = String(args.kind || '').toLowerCase();
      const scope = resolveStrScope(fixtureHint || '');
      const kind: 'image' | 'iso' =
        kindArg === 'iso' || kindArg === 'image'
          ? kindArg
          : scope?.id === 'cdrom-upload-toast' || scope?.id === 'cdrom-upload-dv-name'
          ? 'iso'
          : 'image';
      const res = uploadFileToPage(browserSession, {
        path: pathArg || (kind === 'iso' ? ensureOnQaUploadIso() : ensureOnQaUploadImage()),
        kind,
        ...(targetArg ? { target: targetArg } : {}),
      });
      if (res.startsWith('Error:')) return { content: res };
      const toasts = captureToastSnapshot(browserSession);
      return { content: `${res}\n\n## Toasts after upload_file\n${toasts}` };
    }
    case 'snapshot_toasts':
      return { content: captureToastSnapshot(browserSession) };
    case 'press':
      return {
        content: pressKey(
          browserSession,
          String(args.key || ''),
          args.target != null ? String(args.target) : undefined,
        ),
      };
    case 'seed_vm': {
      // Use the brief's test namespace — never invent pw-onqa-<ticket> (that skips isolatedNamespace=false).
      const ns = String(args.namespace || '').trim() || testNamespace || 'pw-test-ns';
      const vmName =
        String(args.name || '').trim() || `pw-onqa-${Math.random().toString(36).slice(2, 8)}`;
      const deleteOwned = isVmDeleteOwnedResourcesCase(fixtureHint || '');
      const attachStandalone = Boolean(args.attachStandalonePvc) || deleteOwned;
      const pvcDisk =
        Boolean(args.pvcDisk) || needsPvcBackedVm(fixtureHint || '') || attachStandalone;
      // Delete-dialog: Halted + pvcDisk; storage migration / networking: Running
      const running =
        Boolean(args.running) ||
        (!attachStandalone &&
          ((pvcDisk && needsPvcBackedVm(fixtureHint || '')) || needsRunningVm(fixtureHint || '')));
      const res = seedMinimalVm({
        name: vmName,
        namespace: ns,
        running,
        pvcDisk,
        tracker: ocTracker,
      });
      if (!res.ok) return { content: res.output };

      let attachNote = '';
      if (attachStandalone) {
        const pvcName = `${vmName}-deltestpvc`;
        const pvcSeed = seedBlankPvc({ name: pvcName, namespace: ns, tracker: ocTracker });
        if (!pvcSeed.ok) {
          attachNote = `\nStandalone PVC seed failed: ${pvcSeed.output}`;
        } else {
          const attached = attachPvcDiskToVm({
            vmName,
            namespace: ns,
            pvcName,
            tracker: ocTracker,
          });
          attachNote = attached.ok
            ? `\nStandalone PVC ${pvcName} Bound+attached (no ownerReference) for Delete-dialog owned vs unowned check.`
            : `\nStandalone PVC attach failed: ${attached.output}`;
        }
      }

      showOcOutputOnVideo(
        browserSession,
        `seed_vm ${ns}/${vmName}${pvcDisk ? ' (pvcDisk)' : ''}${
          attachStandalone ? ' +standalonePVC' : ''
        }`,
        `${res.output}${attachNote}`,
      );
      return {
        content: `${res.output}\nConsole URL: ${res.consolePath}${
          pvcDisk && !attachStandalone
            ? '\nNote: PVC/DataVolume root disk seeded for storage migration (emptyDisk is not migratable).'
            : ''
        }${attachNote}`,
      };
    }
    case 'run_steps': {
      const steps = Array.isArray(args.steps)
        ? (args.steps as Array<{ action?: string; target?: string; value?: string }>).slice(0, 6)
        : [];
      if (steps.length === 0)
        return { content: 'Error: run_steps requires a non-empty steps array' };
      const stepLog: string[] = [];
      let lastSnap = '';
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i] || {};
        const act = String(s.action || '').toLowerCase();
        const tgt = String(s.target || '');
        const val = String(s.value || '');
        if (act === 'goto') {
          try {
            const nav = gotoConsoleUrl(browserSession, tgt);
            if (/^Error:/i.test(nav.output)) {
              stepLog.push(`${i + 1}. goto ${tgt} -> ${nav.output}`);
              break;
            }
            const page = await waitForRendered(browserSession, 12_000);
            lastSnap = captureAgentSnapshot(browserSession, {
              maxChars: TOOL_RESULT_MAX,
              preCapturedPage: page,
            });
            stepLog.push(`${i + 1}. goto ${nav.resolvedUrl} -> ok`);
          } catch (err) {
            stepLog.push(`${i + 1}. goto ${tgt} -> Error: ${(err as Error).message}`);
            break;
          }
        } else if (act === 'click') {
          const out = clickTarget(browserSession, tgt);
          stepLog.push(`${i + 1}. click ${tgt} -> ${out.split('\n')[0] || 'ok'}`);
          if (out.startsWith('Error:')) break;
        } else if (act === 'hover') {
          const out = hoverTarget(browserSession, tgt);
          stepLog.push(`${i + 1}. hover ${tgt} -> ${out.split('\n')[0] || 'ok'}`);
          if (out.startsWith('Error:')) break;
        } else if (act === 'fill') {
          const submit =
            Boolean(s.submit) ||
            /^(1|true|yes|submit|enter)$/i.test(String(s.submitFlag || s.flags || ''));
          const out = fillTarget(browserSession, tgt, val, { submit });
          stepLog.push(
            `${i + 1}. fill ${tgt}${submit ? ' +Enter' : ''} -> ${out.split('\n')[0] || 'ok'}`,
          );
          if (out.startsWith('Error:')) break;
        } else if (act === 'press') {
          // value=key, target=optional focus ref (hostname Enter STR)
          const key = val || tgt;
          const focus = val ? tgt : '';
          const out = pressKey(browserSession, key, focus || undefined);
          stepLog.push(
            `${i + 1}. press ${key}${focus ? ` @${focus}` : ''} -> ${out.split('\n')[0] || 'ok'}`,
          );
          if (out.startsWith('Error:')) break;
        } else if (act === 'wait') {
          const sec = Math.min(10, Math.max(1, Number(val || tgt) || 2));
          waitSeconds(sec);
          stepLog.push(`${i + 1}. wait ${sec}s -> ok`);
        } else {
          stepLog.push(`${i + 1}. unknown action ${act}`);
          break;
        }
      }
      const page = await waitForRendered(browserSession, 10_000);
      lastSnap = captureAgentSnapshot(browserSession, {
        maxChars: TOOL_RESULT_MAX,
        preCapturedPage: page,
      });
      return {
        content: trimForAgent(
          `Steps executed:\n${stepLog.join('\n')}\n\n${lastSnap}`,
          TOOL_RESULT_MAX,
        ),
      };
    }
    case 'mark_step': {
      const title = String(args.title || 'step');
      const detail = args.detail != null ? String(args.detail) : undefined;
      markVideoChapter(browserSession, title, detail, 1000);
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
        markVideoChapter(browserSession, label, content.slice(0, 500), 1000);
        showOcOutputOnVideo(browserSession, label, content, 1200);
        return { content };
      } catch (err) {
        const content = `Error: ${(err as Error).message}`;
        markVideoChapter(browserSession, label, content.slice(0, 500), 1000);
        showOcOutputOnVideo(browserSession, label, content, 1200);
        return { content };
      }
    }
    case 'handoff_segment': {
      const completed = String(args.completed || '').trim() || 'Completed partial setup/UI steps';
      const nextStep =
        String(args.next_step || '').trim() ||
        'Continue from the current browser screen and verify Expected behavior';
      return {
        content: 'Segment handoff recorded',
        handoff: { completed, nextStep },
      };
    }
    case 'submit_verdict': {
      const rawVerdict = String(args.verdict || 'BLOCKED').toUpperCase();
      const verdict: ValidationVerdict =
        rawVerdict === 'PASS' || rawVerdict === 'FAIL' ? rawVerdict : 'BLOCKED';
      const summary = normalizeVerdictSummary(verdict, String(args.summary || ''));
      const result: ValidationResult = {
        verdict,
        summary,
        raw: JSON.stringify(args),
      };
      return { content: 'Verdict recorded', verdict: result };
    }
    default:
      return { content: `Unknown tool: ${name}` };
  }
}

/** Turn slice per segment so LLM context stays small & fast (default 8). Override with ON_QA_MAX_TURNS. */
export const DEFAULT_MAX_TURNS = 8;

/**
 * Wall-clock budget per segment (default 2 min). Keeps tickets like CNV-103094 from
 * burning 40+ minutes on wrong-path exploration. Override with ON_QA_MAX_MS; `0`/`unlimited` = none.
 */
export const DEFAULT_MAX_VALIDATION_MS: number | null = 120_000;

/** Segment chain ceiling before mandatory adjudication (default 3, max 30). */
export const DEFAULT_MAX_SEGMENTS = 3;

export function resolveMaxTurns(override?: number): number {
  const HARD_CEILING = 200;
  if (override != null && Number.isFinite(override) && override > 0) {
    return Math.min(Math.floor(override), HARD_CEILING);
  }
  const fromEnv = process.env.ON_QA_MAX_TURNS;
  if (fromEnv === '0' || fromEnv?.toLowerCase() === 'unlimited') return HARD_CEILING;
  if (fromEnv && /^\d+$/.test(fromEnv)) {
    const n = parseInt(fromEnv, 10);
    if (n > 0) return Math.min(n, HARD_CEILING);
  }
  return DEFAULT_MAX_TURNS;
}

export function resolveMaxValidationMs(override?: number | null): number | null {
  if (override != null && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const fromEnv = process.env.ON_QA_MAX_MS;
  if (fromEnv === '0' || fromEnv?.toLowerCase() === 'unlimited') return null;
  if (fromEnv && /^\d+$/.test(fromEnv)) {
    const n = parseInt(fromEnv, 10);
    if (n > 0) return n;
  }
  return DEFAULT_MAX_VALIDATION_MS;
}

export function resolveMaxSegments(override?: number): number {
  const MAX_CAP = 30;
  if (override != null && Number.isFinite(override) && override > 0) {
    return Math.min(Math.floor(override), MAX_CAP);
  }
  const fromEnv = process.env.ON_QA_MAX_SEGMENTS;
  if (fromEnv === '0' || fromEnv?.toLowerCase() === 'unlimited') return MAX_CAP;
  if (fromEnv && /^\d+$/.test(fromEnv)) {
    const n = parseInt(fromEnv, 10);
    if (n > 0) return Math.min(n, MAX_CAP);
  }
  return DEFAULT_MAX_SEGMENTS;
}

const UI_TOOLS = new Set([
  'goto',
  'click',
  'hover',
  'fill',
  'press',
  'snapshot',
  'inspect_dom',
  'observe_ui',
  'upload_file',
  'snapshot_toasts',
]);
const INTERACT_TOOLS = new Set(['click', 'fill', 'press', 'hover', 'run_steps', 'upload_file']);
const OBSERVE_TOOLS = new Set(['snapshot', 'inspect_dom', 'snapshot_toasts', 'observe_ui']);
/**
 * After these, auto-attach a lean observe bundle (route + DOM + console/network, no screenshot).
 * `goto` already returns a full snapshot — skip. Full screenshot observe stays on `observe_ui`.
 */
const AUTO_OBSERVE_AFTER = new Set(['click', 'fill', 'press', 'upload_file', 'run_steps']);

/** Tools safe to run concurrently in one model turn (no shared browser mutation). */
const PARALLEL_SAFE_TOOLS = new Set(['oc', 'mark_step', 'check_browser_errors', 'verify_locator']);

function autoObserveMode(): 'off' | 'lean' | 'full' {
  const raw = (process.env.ON_QA_AUTO_OBSERVE || 'lean').trim().toLowerCase();
  if (raw === '0' || raw === 'off' || raw === 'false') return 'off';
  if (raw === 'full' || raw === 'every' || raw === '1') return 'full';
  return 'lean';
}

/** True when the agent is chaining oc reads instead of returning to the UI. */
export function shouldNudgeUiFocus(stats: {
  consecutiveOc: number;
  turnsSinceUi: number;
  hadUi: boolean;
  turn: number;
}): boolean {
  if (stats.consecutiveOc >= 3) return true;
  if (!stats.hadUi && stats.turn >= 4) return true;
  return false;
}

/** True when the agent keeps inspecting without clicking the primary control. */
export function shouldNudgeClickFocus(stats: {
  consecutiveObserve: number;
  hadInteract: boolean;
  turn: number;
}): boolean {
  if (stats.consecutiveObserve >= 3) return true;
  if (!stats.hadInteract && stats.turn >= 5) return true;
  return false;
}

function captureCurrentUrl(browserSession: string): string | null {
  const out = evalInBrowser(
    browserSession,
    '() => location.pathname + location.search + location.hash',
  );
  if (!out || out.startsWith('Error:')) return null;
  return out.replace(/^"+|"+$/g, '').trim() || null;
}

function buildAutoHandoff(
  reason: string,
  progressNotes: string[],
  actionLog: string[],
  lastProse?: string,
): Omit<SegmentHandoff, 'segment'> {
  const completedParts: string[] = [];
  if (progressNotes.length > 0) {
    completedParts.push(progressNotes.join('; '));
  }
  if (lastProse?.trim()) {
    completedParts.push(lastProse.trim().slice(0, 300));
  }
  if (completedParts.length === 0 && actionLog.length > 0) {
    completedParts.push(`Executed ${actionLog.slice(-5).join(' → ')}`);
  }
  return {
    completed: completedParts.join(' | ') || `Segment slice ended (${reason})`,
    nextStep:
      'Inspect the live browser snapshot below, continue directly from the current UI state without repeating setup, and confirm PASS/FAIL.',
    actions: actionLog.slice(-12),
  };
}

function buildContinuationPrompt(options: {
  basePrompt: string;
  segmentIndex: number;
  maxSegments: number;
  priorHandoffs: SegmentHandoff[];
  seededResources: string[];
  currentUrl: string | null;
  liveSnapshot: string;
}): string {
  const {
    basePrompt,
    segmentIndex,
    maxSegments,
    priorHandoffs,
    seededResources,
    currentUrl,
    liveSnapshot,
  } = options;
  const last = priorHandoffs[priorHandoffs.length - 1];

  const historyLines = priorHandoffs.map((h) => {
    const acts = h.actions.length ? `\n  Actions run: ${h.actions.join(' → ')}` : '';
    return `- Segment ${h.segment}: ${h.completed}${acts}`;
  });

  const seededBlock =
    seededResources.length > 0
      ? [
          '### Cluster fixtures ALREADY seeded (DO NOT re-create)',
          ...seededResources.map((r) => `- ${r}`),
        ].join('\n')
      : '### Cluster fixtures seeded so far\n- (none tracked via oc)';

  return [
    basePrompt,
    '',
    `## Resume from previous segment (Segment ${segmentIndex}/${maxSegments})`,
    'The browser session and cluster state are STILL OPEN right where the last segment stopped.',
    'DO NOT repeat completed `oc` setup or restart navigation from scratch — pick up directly from the live screen below.',
    '',
    '### Completed in earlier segments',
    ...historyLines,
    '',
    `### Next step to execute now`,
    last?.nextStep ||
      'Continue from the live browser state below and finish the remaining STR steps, then judge Expected.',
    '',
    'If Next step requires creating UI precondition data (many saved searches / favorites / rows), finish creating that data before submit_verdict.',
    'When calling submit_verdict, include a brief Setup line covering what earlier segments already set up so your final summary is complete on its own.',
    '',
    seededBlock,
    '',
    `### Live browser state right now${currentUrl ? ` (route: ${currentUrl})` : ''}`,
    '(Already captured — act directly on these refs without calling snapshot first unless opening an overlay)',
    liveSnapshot || '(snapshot unavailable — call snapshot or goto as needed)',
  ].join('\n');
}

function formatFinalSummaryWithHandoffs(
  _priorHandoffs: SegmentHandoff[],
  _completedNotes: string[],
  finalResult: ValidationResult,
): ValidationResult {
  // Return the agent's complete QA summary directly (without raw "Segment 1: Executed click e12" traces)
  return finalResult;
}

const SUBMIT_VERDICT_ONLY_TOOLS = TOOLS.filter((t) => t.function.name === 'submit_verdict');

/**
 * Mandatory final adjudication pass when segments stall on an identical screen or hit the
 * segment safety cap — guarantees the agent ALWAYS produces a complete, conclusive verdict
 * (never an incomplete "timed out / Remaining when stopped" dump).
 */
async function resolveMandatoryFinalVerdict(options: {
  browserSession: string;
  basePrompt: string;
  handoffs: SegmentHandoff[];
  ocTracker?: OcCleanupTracker;
  onEvent?: (msg: string) => void;
}): Promise<ValidationResult> {
  options.onEvent?.('resolving mandatory final verdict from collected evidence');
  const currentUrl = captureCurrentUrl(options.browserSession);
  const liveSnapshot = captureAgentSnapshot(options.browserSession, { maxChars: 6_000 });
  const diagnostics = captureBrowserDiagnostics(options.browserSession);
  const seededResources = options.ocTracker?.describeResources() || [];

  const historyText = options.handoffs
    .map((h) => {
      const acts = h.actions.length ? ` (actions: ${h.actions.join(' → ')})` : '';
      return `- Segment ${h.segment}: ${h.completed}${acts}`;
    })
    .join('\n');

  const adjudicationPrompt = [
    options.basePrompt,
    '',
    '## Final Verdict Adjudication (MANDATORY — test execution is complete)',
    'All interaction segments have finished. You MUST call `submit_verdict` now with a complete, self-contained QA verdict based strictly on what was actually executed and observed:',
    '- `PASS` ONLY if Jira STR was fully exercised in the UI and Expected is confirmed on screen.',
    '- `FAIL` ONLY if STR was fully exercised in the UI and the bug / Actual still appears. NEVER FAIL because Expected was "not observed" after skipping STR, selector hunting, or reading src/.',
    '- `BLOCKED` for real infra/auth gaps, or when STR could not be completed after a real attempt. NEVER PASS/FAIL/BLOCKED from missing data-test, code inference, list-page-only, or inspect-only sessions.',
    '',
    '### Completed across segments',
    historyText || '(none)',
    '',
    seededResources.length
      ? `### Seeded cluster fixtures\n${seededResources.map((r) => `- ${r}`).join('\n')}`
      : '',
    `### Final browser route: ${currentUrl || '(unknown)'}`,
    `### Browser diagnostics\n${diagnostics}`,
    `### Final live accessibility snapshot\n${liveSnapshot}`,
  ]
    .filter(Boolean)
    .join('\n');

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content:
        'You are the final QA verdict adjudicator for OpenShift Virtualization. You MUST call submit_verdict(PASS | FAIL | BLOCKED) with a complete, plain-English summary ("Setup: …\\nSteps to Reproduce: …\\nAdjusted for <fix version>: … (only if the path was adapted)\\nResult: PASS/FAIL/Agent Unable to test, pending manual verification — Expected …"). Never write STR: — always Steps to Reproduce:. Never leave a test incomplete or mention segment timeouts.',
    },
    { role: 'user', content: adjudicationPrompt },
  ];

  for (let attempt = 0; attempt < 2; attempt++) {
    const choice = await enmaasChatCompletion({
      role: 'operator',
      messages,
      tools: SUBMIT_VERDICT_ONLY_TOOLS,
      toolChoice: 'auto',
      temperature: 0.1,
    });
    messages.push(choice);

    const verdictCall = choice.tool_calls?.find((c) => c.function.name === 'submit_verdict');
    if (verdictCall) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(verdictCall.function.arguments || '{}');
      } catch {
        args = {};
      }
      const res = await runTool('submit_verdict', args, options.browserSession);
      if (res.verdict) {
        const sig = formatSignificantEvent('submit_verdict', args, res.content);
        if (sig) options.onEvent?.(sig);
        return res.verdict;
      }
    }

    messages.push({
      role: 'user',
      content:
        'Call the `submit_verdict` tool now (PASS, FAIL, or BLOCKED). Do not reply in plain text.',
    });
  }

  // Last-resort extraction if model replied in text instead of tool_calls
  const lastText = messageContentToText(messages[messages.length - 1]?.content).trim();
  const inferredVerdict: ValidationVerdict = /\bResult:\s*PASS\b/i.test(lastText)
    ? 'PASS'
    : /\bResult:\s*FAIL\b/i.test(lastText)
    ? 'FAIL'
    : 'BLOCKED';
  return {
    verdict: inferredVerdict,
    summary:
      lastText ||
      `Setup: Attempted Jira Steps to Reproduce validation on ${
        currentUrl || 'console'
      }.\nSteps to Reproduce: Could not complete reproduction steps on this cluster.\nResult: ${UNABLE_TO_TEST_LABEL} — Steps to Reproduce page or prerequisite cluster state was not reachable.`,
    raw: 'mandatory_adjudication',
  };
}

/**
 * Run a single short validation segment. Returns either a final PASS/FAIL verdict
 * or a non-blocking handoff checkpoint for the next segment to resume from.
 */
async function runSegment(options: {
  browserSession: string;
  userPrompt: string;
  segmentIndex: number;
  maxSegments: number;
  ocTracker?: OcCleanupTracker;
  testNamespace?: string;
  maxTurns: number;
  maxMs: number | null;
  onEvent?: (msg: string) => void;
}): Promise<SegmentRunOutcome> {
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: systemPrompt(options.browserSession, options.segmentIndex, options.maxSegments),
    },
    { role: 'user', content: options.userPrompt },
  ];

  const { maxTurns, maxMs } = options;
  const startedAt = Date.now();
  const deadline = maxMs != null ? startedAt + maxMs : null;
  let nudgedForVerdict = false;
  let nudgedWrapUp = false;
  let nudgedUiFocus = false;
  let nudgedClickFocus = false;
  let wizardRecovered = false;
  let consecutiveOc = 0;
  let consecutiveObserve = 0;
  let turnsSinceUi = 0;
  let hadUi = options.segmentIndex > 1;
  let hadInteract = options.segmentIndex > 1;
  let lastCallSignature = '';
  let consecutive404 = 0;
  const progressNotes: string[] = [];
  const actionLog: string[] = [];

  for (let turn = 0; turn < maxTurns; turn++) {
    const elapsed = Date.now() - startedAt;
    if (deadline != null && Date.now() >= deadline) {
      options.onEvent?.(
        `segment ${options.segmentIndex} slice complete (${Math.round(
          elapsed / 1000,
        )}s) — handing off`,
      );
      return {
        kind: 'handoff',
        handoff: buildAutoHandoff('time slice', progressNotes, actionLog),
      };
    }

    if (!nudgedUiFocus && shouldNudgeUiFocus({ consecutiveOc, turnsSinceUi, hadUi, turn })) {
      nudgedUiFocus = true;
      options.onEvent?.('nudge: finish oc seed and open target UI');
      messages.push({
        role: 'user',
        content:
          'Do not chain oc commands — seed only what STR needs, then continue the Jira Steps to Reproduce in the UI and judge Expected.',
      });
    }

    if (!nudgedClickFocus && shouldNudgeClickFocus({ consecutiveObserve, hadInteract, turn })) {
      nudgedClickFocus = true;
      options.onEvent?.('nudge: continue Jira STR in the UI');
      messages.push({
        role: 'user',
        content:
          'Stop inspect_dom / selector hunting / reading src. Continue the numbered Steps to Reproduce from the brief on this page: open each STR-named control by visible text (inline edit links, Add buttons, menus). Explore until those surfaces are open and exercised. Only then PASS/FAIL on Expected.',
      });
    }

    const remaining = deadline != null ? deadline - Date.now() : undefined;
    const isNearSliceEnd = turn >= maxTurns - 2 || (remaining != null && remaining <= 25_000);
    if (!nudgedWrapUp && isNearSliceEnd) {
      nudgedWrapUp = true;
      messages.push({
        role: 'user',
        content:
          options.segmentIndex < options.maxSegments
            ? 'Segment turn slice ending soon: if Expected is ALREADY proven after full STR on screen, call submit_verdict(PASS or FAIL) now; if precondition UI data is still short (e.g. need more saved searches), handoff_segment with next_step = create the remaining items; if missing infra blocks STR, call submit_verdict(BLOCKED); otherwise handoff_segment({ completed, next_step }) with the next STR step.'
            : 'Final segment ending: call submit_verdict NOW — PASS/FAIL only if STR including required precondition data was completed and Expected judged; if setup counts are still short, BLOCKED naming exactly what data remains (Critic will bounce back to create it).',
      });
    }

    const choice = await enmaasOperatorDecide({
      messages,
      tools: TOOLS,
      toolChoice: 'auto',
      compactFn: compactMessages,
      onEvent: options.onEvent,
    });

    messages.push(choice);

    if (choice.tool_calls?.length) {
      const observeMode = autoObserveMode();
      type CallWork = {
        call: typeof choice.tool_calls[number];
        toolName: string;
        args: Record<string, unknown>;
        isRepeatedUiCall: boolean;
      };

      const prepareCall = (call: typeof choice.tool_calls[number]): CallWork => {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || '{}');
        } catch {
          args = {};
        }
        const toolName = call.function.name;
        const callSignature = `${toolName}:${JSON.stringify(args)}`;
        const isRepeatedUiCall = UI_TOOLS.has(toolName) && callSignature === lastCallSignature;
        lastCallSignature = callSignature;
        return { call, toolName, args, isRepeatedUiCall };
      };

      const applyCallStats = (toolName: string) => {
        if (toolName === 'oc') {
          consecutiveOc += 1;
          turnsSinceUi += 1;
        } else if (UI_TOOLS.has(toolName)) {
          consecutiveOc = 0;
          turnsSinceUi = 0;
          hadUi = true;
          if (nudgedUiFocus && toolName !== 'snapshot') nudgedUiFocus = false;
          if (OBSERVE_TOOLS.has(toolName)) {
            consecutiveObserve += 1;
          } else if (INTERACT_TOOLS.has(toolName)) {
            consecutiveObserve = 0;
            hadInteract = true;
            nudgedClickFocus = false;
          } else if (toolName === 'goto') {
            consecutiveObserve = 0;
          }
        } else if (toolName === 'wait') {
          turnsSinceUi += 1;
        }
      };

      const executeOne = async (
        work: CallWork,
      ): Promise<{
        work: CallWork;
        result: Awaited<ReturnType<typeof runTool>>;
      }> => {
        applyCallStats(work.toolName);
        let result = await runTool(
          work.toolName,
          work.args,
          options.browserSession,
          options.ocTracker,
          deadline != null ? deadline - Date.now() : undefined,
          options.testNamespace,
          options.userPrompt,
        );

        if (
          observeMode !== 'off' &&
          AUTO_OBSERVE_AFTER.has(work.toolName) &&
          !result.verdict &&
          !result.handoff
        ) {
          const lean = observeMode === 'lean';
          const shotPath = lean
            ? undefined
            : path.join(
                artifactDir(options.browserSession.replace(/^cnv-/i, '') || 'observe'),
                `auto-${Date.now()}.png`,
              );
          const bundle = captureUiObserveBundle(options.browserSession, {
            screenshotPath: shotPath,
            snapshotMaxChars: lean ? 2_500 : 3_500,
            lean,
          });
          let observeExtra = '';
          // One-shot auto-unstick on /vm-wizard Template step (Next disabled / tile not selected).
          if (!wizardRecovered && /vm-wizard/i.test(bundle.text)) {
            const stuckCatalog =
              /wizard-next|Next.*(disabled|is disabled)|Template catalog|templates-catalog|select.*template/i.test(
                bundle.text,
              ) || /Next remained disabled|nextDisabled/i.test(bundle.text);
            const tmplMatch =
              options.userPrompt.match(/\[data-test(?:-id)?=["']([a-z0-9][a-z0-9-]*)["']\]/i) ||
              options.userPrompt.match(/\b(pw-onqa-[a-z0-9-]+)\b/i) ||
              options.userPrompt.match(/\b(rhel\d+[a-z0-9-]*)\b/i) ||
              options.userPrompt.match(/\b((?:fedora|centos|windows)\d+[a-z0-9-]*)\b/i) ||
              options.userPrompt.match(/\/(?:vm-)?templates\/([a-z0-9-]+)/i) ||
              bundle.text.match(/\b(rhel\d+-server-[a-z0-9]+)\b/i);
            const tmplName = tmplMatch?.[1] || '';
            if (stuckCatalog || tmplName) {
              wizardRecovered = true;
              const recoverNs =
                options.testNamespace ||
                options.userPrompt.match(/Test namespace[^:]*:\s*([a-z0-9-]+)/i)?.[1] ||
                options.userPrompt.match(/\/k8s\/ns\/(pw-[a-z0-9-]+)\//i)?.[1] ||
                undefined;
              const recover = recoverVmWizardIfStuck(options.browserSession, tmplName, recoverNs);
              observeExtra =
                `\n\n## Auto-recover vm-wizard (select tile → Customization)\n${recover}\n` +
                'Continue STR on Customization (e.g. edit CPU | Memory / hostname). ' +
                'Do not submit Unable-to-test while still on the Template step with Next disabled.';
              options.onEvent?.(
                `auto-recover vm-wizard${tmplName ? ` for ${tmplName}` : ' (inferred tile)'}`,
              );
            }
          }
          result = {
            ...result,
            content: trimForAgent(
              `${result.content}\n\n## Auto-observe (post-${work.toolName})\n${bundle.text}${observeExtra}`,
              TOOL_RESULT_MAX,
            ),
            screenshotPath: bundle.screenshotPath || result.screenshotPath,
          };
        }
        return { work, result };
      };

      const finishOne = (work: CallWork, result: Awaited<ReturnType<typeof runTool>>) => {
        const trace = formatActionTrace(work.toolName, work.args, result.content);
        if (trace) actionLog.push(trace);

        const significant = formatSignificantEvent(work.toolName, work.args, result.content);
        if (significant) options.onEvent?.(significant);
        if (work.toolName === 'mark_step') {
          const note =
            formatSignificantEvent('mark_step', work.args) || String(work.args.title || '');
          if (note) progressNotes.push(note);
        }

        if (work.toolName === 'oc') {
          consecutive404 = 0;
        } else if (
          work.toolName === 'goto' &&
          /404:\s*Page Not Found|Page Not Found/i.test(result.content)
        ) {
          consecutive404 += 1;
        } else if (work.toolName === 'goto') {
          consecutive404 = 0;
        }

        const stallHint = work.isRepeatedUiCall
          ? '\n\n[Note: repeated identical UI tool call — if an overlay/menu is open, pass target ".pf-v6-c-menu" or "[role=dialog]", use inspect_dom on specific selectors, or verify you are not on an anti-target.]'
          : consecutive404 >= 2
          ? '\n\n[Note: route returned 404 twice — either apply 1 minimal fixture YAML via oc or call submit_verdict("BLOCKED", ...) immediately if the resource/CRD is unavailable on this cluster. Do NOT keep revisiting a 404 URL.]'
          : '';

        messages.push({
          role: 'tool',
          tool_call_id: work.call.id,
          content: trimForAgent(`${result.content}${stallHint}`, TOOL_RESULT_MAX),
        });

        if (isVisionEnabled() && result.screenshotPath && work.toolName === 'observe_ui') {
          const img = imagePartFromPngFile(result.screenshotPath);
          if (img) {
            messages.push({
              role: 'user',
              content: [
                {
                  type: 'text',
                  text:
                    'Screenshot of the live console (with DOM/console/network above). ' +
                    'Use it with the accessibility snapshot to confirm STR progress and Expected — do not ignore visible errors/toasts/dialogs.',
                },
                img,
              ],
            });
          }
        }

        if (result.verdict) {
          return {
            kind: 'verdict' as const,
            result: result.verdict,
            completedNotes: progressNotes,
          };
        }
        if (result.handoff) {
          return {
            kind: 'handoff' as const,
            handoff: {
              completed: result.handoff.completed,
              nextStep: result.handoff.nextStep,
              actions: actionLog.slice(-12),
            },
          };
        }
        return null;
      };

      // Parallelize consecutive oc/mark_step/check_browser_errors; UI tools stay serial.
      let idx = 0;
      const calls = choice.tool_calls;
      while (idx < calls.length) {
        if (deadline != null && Date.now() >= deadline) {
          options.onEvent?.(
            `segment ${options.segmentIndex} slice complete (${Math.round(
              (Date.now() - startedAt) / 1000,
            )}s) — handing off`,
          );
          return {
            kind: 'handoff',
            handoff: buildAutoHandoff('time slice', progressNotes, actionLog),
          };
        }

        const head = prepareCall(calls[idx]);
        if (PARALLEL_SAFE_TOOLS.has(head.toolName)) {
          const batch: CallWork[] = [head];
          idx += 1;
          while (idx < calls.length && PARALLEL_SAFE_TOOLS.has(calls[idx].function.name)) {
            batch.push(prepareCall(calls[idx]));
            idx += 1;
          }
          const settled = await Promise.all(batch.map((w) => executeOne(w)));
          for (const { work, result } of settled) {
            const early = finishOne(work, result);
            if (early) return early;
          }
          continue;
        }

        idx += 1;
        const { work, result } = await executeOne(head);
        const early = finishOne(work, result);
        if (early) return early;
      }
      continue;
    }

    // Model replied in prose without tool call — nudge once for verdict or handoff
    if (!nudgedForVerdict) {
      nudgedForVerdict = true;
      messages.push({
        role: 'user',
        content:
          'Do not stop in prose. Call submit_verdict(PASS/FAIL) if Expected vs Actual is proven on screen, or call handoff_segment({ completed, next_step }) to continue in the next segment.',
      });
      continue;
    }

    return {
      kind: 'handoff',
      handoff: buildAutoHandoff(
        'prose pause',
        progressNotes,
        actionLog,
        messageContentToText(choice.content),
      ),
    };
  }

  options.onEvent?.(
    `segment ${options.segmentIndex} reached ${maxTurns} turns — handing off to next segment`,
  );
  return {
    kind: 'handoff',
    handoff: buildAutoHandoff(`${maxTurns} turns`, progressNotes, actionLog),
  };
}

/**
 * Single-segment convenience wrapper (preserves public API).
 */
export async function runEnmaasValidation(options: {
  browserSession: string;
  userPrompt: string;
  ocTracker?: OcCleanupTracker;
  testNamespace?: string;
  maxTurns?: number;
  maxMs?: number;
  onEvent?: (msg: string) => void;
}): Promise<ValidationResult> {
  return runEnmaasValidationSegmented({ ...options, maxSegments: 1 });
}

/**
 * Run validation in short, non-blocking segments. Simple tickets finish in Segment 1;
 * longer flows hand off live browser state + seeded fixtures to the next segment
 * and pick up right where the previous segment stopped.
 */
export async function runEnmaasValidationSegmented(options: {
  browserSession: string;
  userPrompt: string;
  ocTracker?: OcCleanupTracker;
  /** Brief test namespace — seed_vm defaults here when the model omits namespace. */
  testNamespace?: string;
  maxTurns?: number;
  maxMs?: number;
  maxSegments?: number;
  /** Optional Critic bounce-back instruction to resume directly on the open live browser. */
  initialContextNote?: string;
  onEvent?: (msg: string) => void;
}): Promise<ValidationResult> {
  const maxSegments = resolveMaxSegments(options.maxSegments);
  const maxTurns = resolveMaxTurns(options.maxTurns);
  const maxMs = resolveMaxValidationMs(options.maxMs);
  const handoffs: SegmentHandoff[] = [];
  let lastStateSignature = '';
  let stagnantSegments = 0;

  if (options.initialContextNote) {
    handoffs.push({
      segment: 0,
      completed: 'Initial validation pass reviewed by Critic',
      nextStep: options.initialContextNote,
      actions: [],
    });
  }

  for (let seg = 1; seg <= maxSegments; seg++) {
    let userPrompt = options.userPrompt;
    if (seg > 1 || handoffs.length > 0) {
      const currentUrl = captureCurrentUrl(options.browserSession);
      const liveSnapshot = captureAgentSnapshot(options.browserSession, { maxChars: 6_000 });
      const seededResources = options.ocTracker?.describeResources() || [];
      const stateSignature = `${currentUrl || ''}|${seededResources.join(',')}|${liveSnapshot.slice(
        0,
        1200,
      )}`;
      if (seg > 1 && stateSignature === lastStateSignature) {
        stagnantSegments += 1;
      } else {
        stagnantSegments = 0;
      }
      lastStateSignature = stateSignature;

      // If a segment made zero UI/cluster state progress, resolve final verdict immediately
      if (stagnantSegments >= 1) {
        options.onEvent?.(
          `no UI/cluster progress across ${stagnantSegments} segments — resolving final verdict now`,
        );
        break;
      }

      options.onEvent?.(
        `resuming segment ${seg}/${maxSegments}${currentUrl ? ` at ${currentUrl}` : ''} — next: ${
          handoffs[handoffs.length - 1]?.nextStep.slice(0, 120) || 'continue UI validation'
        }`,
      );
      userPrompt = buildContinuationPrompt({
        basePrompt: options.userPrompt,
        segmentIndex: seg,
        maxSegments,
        priorHandoffs: handoffs,
        seededResources,
        currentUrl,
        liveSnapshot,
      });
    } else {
      options.onEvent?.(`validation segment ${seg}/${maxSegments}`);
    }

    const outcome = await runSegment({
      browserSession: options.browserSession,
      userPrompt,
      segmentIndex: seg,
      maxSegments,
      ocTracker: options.ocTracker,
      testNamespace: options.testNamespace,
      maxTurns,
      maxMs,
      onEvent: options.onEvent,
    });

    if (outcome.kind === 'verdict') {
      return formatFinalSummaryWithHandoffs(handoffs, outcome.completedNotes, outcome.result);
    }

    handoffs.push({
      segment: seg,
      ...outcome.handoff,
    });

    if (seg < maxSegments) {
      markVideoChapter(
        options.browserSession,
        `segment ${seg} → ${seg + 1}`,
        outcome.handoff.nextStep.slice(0, 240),
        900,
      );
    }
  }

  // Never exit with an incomplete timeout dump — force the agent to adjudicate a final verdict
  return resolveMandatoryFinalVerdict({
    browserSession: options.browserSession,
    basePrompt: options.userPrompt,
    handoffs,
    ocTracker: options.ocTracker,
    onEvent: options.onEvent,
  });
}
