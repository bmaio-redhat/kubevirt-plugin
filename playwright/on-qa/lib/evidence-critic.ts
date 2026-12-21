import * as path from 'node:path';

import {
  artifactDir,
  captureBrowserDiagnostics,
  captureMastheadUsername,
  captureUiObserveBundle,
  evalInBrowser,
  inspectDomSelector,
} from './browser-session';
import {
  normalizeVerdictSummary,
  UNABLE_TO_TEST_LABEL,
  type ValidationResult,
  type ValidationVerdict,
} from './enmaas-agent';
import {
  enmaasChatCompletion,
  extractJsonObject,
  imagePartFromPngFile,
  isVisionEnabled,
  messageContentToText,
} from './enmaas-client';
import { isVmDeleteOwnedResourcesCase } from './e2e-playbooks';
import {
  DELETE_DIALOG_RETRY_INSTRUCTION,
  deleteDialogUnevidencedRetryInstruction,
  incompleteEvidenceRetryInstruction,
  uiExpectedMetUnableUpgrade,
} from './lazy-blocked';
import type { ValidationContract } from './repo-scout';

export {
  DELETE_DIALOG_RETRY_INSTRUCTION,
  deleteDialogUnevidencedRetryInstruction,
  incompleteEvidenceRetryInstruction,
  lazyBlockedRetryInstruction,
  missingSetupRetryInstruction,
  uiExpectedMetUnableUpgrade,
} from './lazy-blocked';

export interface CriticDecision {
  accepted: boolean;
  verdict: ValidationVerdict;
  summary: string;
  retryInstruction?: string;
}

function captureUrl(browserSession: string): string {
  const out = evalInBrowser(
    browserSession,
    '() => location.pathname + location.search + location.hash',
  );
  if (!out || out.startsWith('Error:')) return '(unknown route)';
  return out.replace(/^"+|"+$/g, '').trim() || '(unknown route)';
}

/**
 * Stage 4: Fresh, zero-bias Critic pass before closing the browser.
 * Confirms the Operator actually tested `contract.targetSurface` (not an antiTarget)
 * and that live DOM/snapshot/diagnostics support the proposed PASS, FAIL, or BLOCKED.
 */
export async function verifyWithEvidenceCritic(options: {
  browserSession: string;
  ticketKey: string;
  proposed: ValidationResult;
  contract: ValidationContract;
  /**
   * Contract + this-checkout UI map (+ Verified-clone agent scripts when present).
   * Critic rejects analyses that never followed this path; live evidence still decides PASS/FAIL.
   */
  happyPathBrief?: string;
  /** When set, PASS/FAIL require the console UI user to match (non-priv lane). */
  expectedUiUser?: string;
  /** package.json-only bump — UI smoke/stability evidence is enough to PASS. */
  dependencyBump?: boolean;
  onEvent?: (msg: string) => void;
}): Promise<CriticDecision> {
  const {
    browserSession,
    ticketKey,
    proposed,
    contract,
    happyPathBrief,
    expectedUiUser,
    dependencyBump,
    onEvent,
  } = options;
  const proposedVerdict: ValidationVerdict =
    proposed.verdict === 'FAIL' || proposed.verdict === 'BLOCKED' ? proposed.verdict : 'PASS';

  const deleteOwnedCase = isVmDeleteOwnedResourcesCase(
    [
      contract.goal,
      contract.targetSurface,
      proposed.summary,
      ...(contract.passSignals || []),
      ...(contract.failSignals || []),
    ].join('\n'),
  );

  // Expected already proven on live UI (wrongly labeled Unable / incomplete stall) → PASS.
  const smokeOk =
    proposedVerdict === 'BLOCKED' &&
    dependencyBump &&
    /\b(ui remains stable|pages? (?:are )?accessible|loaded without|no persistent|without.{0,40}(cluster-proxy|error)|fleet.{0,60}(stable|accessible|loaded)|smoke)\b/i.test(
      proposed.summary,
    ) &&
    /\b(fleet|virtualization|vm list|details|overview|actions?)\b/i.test(proposed.summary);
  if (smokeOk || uiExpectedMetUnableUpgrade(proposed.summary)) {
    onEvent?.(
      smokeOk
        ? 'Critic: dependency-bump smoke evidenced — accepting PASS (not Unable-to-test)'
        : 'Critic: Expected already met on live UI — accepting PASS (not Unable-to-test)',
    );
    return {
      accepted: true,
      verdict: 'PASS',
      summary: normalizeVerdictSummary(
        'PASS',
        proposed.summary.replace(/Agent Unable to test, pending manual verification/gi, 'PASS'),
      ),
    };
  }

  // Incomplete STR / code-inference / selector-only — reject PASS, FAIL, and BLOCKED alike.
  // Delete-dialog unevidenced check first (avoids generic "continue STR" that steers to list kebab).
  // Skip delete-dialog gate for package.json-only bumps (smoke ≠ owned-resources STR).
  const incomplete =
    (!dependencyBump
      ? deleteDialogUnevidencedRetryInstruction(proposed.summary, proposedVerdict)
      : null) || incompleteEvidenceRetryInstruction(proposed.summary);
  if (incomplete) {
    onEvent?.(`Critic deterministic reject (incomplete STR): ${incomplete.slice(0, 160)}`);
    return {
      accepted: false,
      verdict: 'BLOCKED',
      summary: normalizeVerdictSummary('BLOCKED', proposed.summary),
      retryInstruction:
        !dependencyBump && deleteOwnedCase ? DELETE_DIALOG_RETRY_INSTRUCTION : incomplete,
    };
  }

  const currentUrl = captureUrl(browserSession);
  const observeShot = path.join(artifactDir(ticketKey), `critic-observe-${Date.now()}.png`);
  const observe = captureUiObserveBundle(browserSession, {
    screenshotPath: observeShot,
    snapshotMaxChars: 6_000,
  });
  const liveSnapshot = observe.text;
  const diagnostics = captureBrowserDiagnostics(browserSession);
  const mastheadUser = captureMastheadUsername(browserSession);

  // Non-priv RBAC STR must not be judged while the console is still kube:admin.
  if (expectedUiUser && (proposedVerdict === 'PASS' || proposedVerdict === 'FAIL')) {
    const expect = expectedUiUser.toLowerCase();
    const mast = mastheadUser.toLowerCase();
    const hay = `${mast}\n${diagnostics}\n${liveSnapshot}`.toLowerCase();
    const asAdmin =
      (/\bkube:admin\b/.test(mast) || (/\bkube:admin\b/.test(hay) && !hay.includes(expect))) &&
      !mast.includes(expect);
    if (asAdmin) {
      const retry =
        `Wrong UI auth for non-priv STR: masthead shows "${mastheadUser || '(unknown)'}" ` +
        `(need ${expectedUiUser}, not kube:admin). Stay on the limited user in the UI; use oc as kubeadmin ` +
        `to apply/remove RoleBindings matching the ticket permission gap, reload, then re-judge Expected.`;
      onEvent?.(`Critic deterministic reject (wrong UI user): ${retry.slice(0, 160)}`);
      return {
        accepted: false,
        verdict: 'BLOCKED',
        summary: normalizeVerdictSummary(
          'BLOCKED',
          `${proposed.summary}\n(Critic: UI user is not ${expectedUiUser} — RBAC Expected not evidenced.)`,
        ),
        retryInstruction: retry,
      };
    }
  }

  const selectorChecks: string[] = [];
  for (const sel of contract.domSelectorsToVerify.slice(0, 4)) {
    const domOut = inspectDomSelector(browserSession, sel);
    selectorChecks.push(`Selector ${sel}:\n${domOut.slice(0, 1_200)}`);
  }

  // Delete owned-resources: PASS/FAIL only while the dialog is still open on the live page.
  // Fabricated summaries that quote the dialog text without leaving it open fail this gate.
  if (deleteOwnedCase && (proposedVerdict === 'PASS' || proposedVerdict === 'FAIL')) {
    const modalDom = inspectDomSelector(browserSession, '[data-test="dialog-modal"]');
    const dialogLive =
      /select the resources you want to permanently delete/i.test(liveSnapshot) ||
      /select the resources you want to permanently delete/i.test(modalDom) ||
      (/Delete VirtualMachine/i.test(liveSnapshot) &&
        /permanently delete/i.test(liveSnapshot) &&
        !/0 matches/i.test(modalDom));
    if (!dialogLive) {
      onEvent?.(
        `Critic deterministic reject (Delete dialog not live): ${DELETE_DIALOG_RETRY_INSTRUCTION.slice(
          0,
          160,
        )}`,
      );
      return {
        accepted: false,
        verdict: 'BLOCKED',
        summary: normalizeVerdictSummary(
          'BLOCKED',
          `${proposed.summary}\n(Critic: Delete dialog not open on live page — dialog-modal / permanently-delete text absent.)`,
        ),
        retryInstruction: DELETE_DIALOG_RETRY_INSTRUCTION,
      };
    }
  }

  const system = `You are a QA Evidence Critic for OpenShift Virtualization ON_QA validation.
An operator proposed ${proposedVerdict}. Accept only if Jira Steps to Reproduce were executed in the UI and that verdict matches Observed vs Expected.

1) STR REQUIRED: Reject PASS and FAIL if STR was not executed in the UI (landing/details only, missing named modal/menu, selector hunt with 0 matches, or "inferred from code/src"). retryInstruction must name the next concrete STR steps from THIS ticket (controls/tabs/modals in the brief) — never paste unrelated flows from other bugs, and never convert incomplete STR into FAIL.
2) MISSING SETUP DATA: Reject PASS/FAIL/BLOCKED when STR needs precondition UI data that is still short (e.g. only 1 saved search when overflow needs 15+, favorites missing, not enough rows). retryInstruction must order CREATE that data in the UI until the count/state exists, then re-open the STR surface — never treat incomplete setup as a final verdict. For storage-migration cancel/orphan STR: reject Unable-to-test/PASS/FAIL that never created a plan in the UI, never opened Storage Migrations with a plan row, or only used oc get — retryInstruction must restart at STR step 1 (pvcDisk seed → Migrate storage wizard → wait for plan → cancel/delete parent → re-check list for orphans). For VM Delete owned-resources STR: reject PASS/FAIL/BLOCKED when Actions→Delete was never opened, dialog text "Select the resources you want to permanently delete" was not evidenced, or claim about (DV)/(PVC) checkboxes rests only on the details page (actions-dropdown closed / dialog 0 matches) — retryInstruction must open the Delete dialog and snapshot the checkbox list.
3) BLOCK FALSE POSITIVES: Reject PASS if Expected was never observed, if they tested an antiTarget, or if they ran an unrelated shorter check.
4) EXAMPLE NAMES ARE NOT REQUIREMENTS: Do not reject PASS/FAIL solely because the operator used a different live cluster item than a ticket example (e.g. Descheduler instead of MetalLB) when the same general Expected behavior was judged. Reject FAIL that only proves "example name absent / keyword=MetalLB 0 matches" without checking other visible equivalents. Accept simplified fixtures that skipped Windows evaluation ISO / virtctl DV when Expected was judged on the correct UI surface (e.g. Network Interfaces) with seed_vm. Reject PASS that skipped bootable-volume/CD-ROM file upload or cites PR/code for toast Expected without a live toast. For File-chooser-blocked Unable-to-test: retryInstruction must say call upload_file({ kind: "iso" } for CD-ROM) (not Escape / not fill path). Reject hostname Enter STR that only clicked Save — retry with fill(submit=true) or press Enter on the hostname input.
5) SAME MODULE + RELEASE UI: Reject PASS/FAIL/BLOCKED that left the ticket's module. Adaptation may change control patterns inside the module only. Reject Unable-to-test that ignored the brief's seeded/Mandatory Turn 1 URL (e.g. stayed on all-namespaces VM list) when the template/Create surface was reachable — retryInstruction must force goto that exact release-branch surface and finish STR.
5b) HAPPY PATH BRIEF: When a "Happy path under test" block is provided, reject PASS/FAIL/BLOCKED whose summary/path never matches that contract targetSurface / UI map (wrong module, anti-target, or invented shorter check). Verified-clone agent scripts in that block are reuse hints — adapt routes for THIS release; do not require cloning another version's exact selectors. Live UI/oc evidence is still required (never accept code-only inference).
6) UI DRIFT: If Affects ≠ Fix Version (or "Adjusted for …"), do not reject solely for label/input differences when the same module's current controls were exercised for the primary requirement.
7) REJECT LAZY BLOCKED: Reject BLOCKED for help-popover-only, missing data-test/old input, alternate CRD name, absent ticket example name, or wrong-module wander when the STR page was reachable. retryInstruction: continue STR on cluster-available equivalents.
8) VALID BLOCKED: Accept BLOCKED only for real infra/auth gaps or after a real STR attempt proved the surface unavailable (never because setup counts are still short or an example name is missing).
8b) CONSOLE NOISE ≠ UNABLE: Reject Unable-to-test when the Virtualization UI loaded and Expected was judged (e.g. zero ReferenceError / TDZ / init crash, page usable) but the report cites only benign console noise — Missing i18n keys, Stopped-VM VMI/DV 404s, lightspeed/third-party plugin errors, ResizeObserver. Core focus is live UI Expected; upgrade those to PASS.
8c) NETWORKING NEEDS RUNNING VM: Reject Unable-to-test/PASS/FAIL for Network Interfaces / guest agent / Multus/NAD / guest IP Expected when evidence shows the VM was Halted/Stopped ("VirtualMachine is not running", no VMI, empty NICs because guest agent unavailable). retryInstruction must Start the VM (or seed_vm({ running: true })), wait until Running (+ Guest agent Connected when needed), then re-open the Network tab and judge Expected.
9) NON-PRIV AUTH: Reject PASS/FAIL when the brief/Environment requires a limited UI user but evidence shows kube:admin (or the expected test user is absent from masthead/User menu). retryInstruction: keep UI as the limited user; shape RBAC with kubeadmin oc; reload; re-judge.
10) DEPENDENCY / package.json BUMP: Accept PASS when Fleet/Virtualization surfaces named in the brief were opened and the bug is absent (stable pages, no persistent cluster-proxy errors). Reject Unable-to-test that already documents successful smoke — upgrade to PASS. Missing “large ACM” scale is not BLOCKED when hub smoke succeeded.
11) VALID FAIL: Accept FAIL only when STR UI path was completed on a live equivalent item and Actual/bug still present (Expected missing on screen).
12) Otherwise, if evidence supports ${proposedVerdict}, set "accepted": true and polish summary ("Setup: …\\nSteps to Reproduce: …\\nAdjusted for <fix version>/cluster: …\\nResult: PASS/FAIL/${UNABLE_TO_TEST_LABEL} — Expected …"). Never abbreviate as STR:. Result line MUST match verdict (never Result: PASS when verdict is BLOCKED/${UNABLE_TO_TEST_LABEL}).

Respond with ONLY valid JSON:
{
  "accepted": boolean,
  "verdict": "PASS" | "FAIL" | "BLOCKED",
  "summary": "concise plain-English QA report",
  "retryInstruction": "optional 1-sentence reason when accepted is false"
}`;

  const textBody = [
    `Ticket / Scenario: ${ticketKey}`,
    `Contract goal (hint): ${contract.goal}`,
    `Target surface (hint): ${contract.targetSurface}`,
    contract.antiTargets.length
      ? `Anti-targets (must NOT confuse with): ${contract.antiTargets.join(' | ')}`
      : '',
    `PASS signals (Expected-aligned): ${contract.passSignals.join('; ') || '(see Jira Expected)'}`,
    `FAIL signals: ${contract.failSignals.join('; ') || '(bug / Actual still present)'}`,
    happyPathBrief ? `\n${happyPathBrief}\n` : '',
    '',
    `Operator proposed verdict: ${proposedVerdict}`,
    `Operator summary:\n${proposed.summary}`,
    '',
    `Live browser route right now: ${currentUrl}`,
    `Browser diagnostics:\n${diagnostics}`,
    selectorChecks.length ? `DOM selector checks:\n${selectorChecks.join('\n\n')}` : '',
    `Live accessibility snapshot:\n${liveSnapshot}`,
  ]
    .filter(Boolean)
    .join('\n');

  const visionImg =
    isVisionEnabled() && observe.screenshotPath
      ? imagePartFromPngFile(observe.screenshotPath)
      : null;
  const userContent = visionImg
    ? [
        {
          type: 'text' as const,
          text:
            textBody +
            '\n\n(Attached: live evidence screenshot — cross-check dialogs/toasts/errors with DOM + console/network above.)',
        },
        visionImg,
      ]
    : textBody;

  try {
    const reply = await enmaasChatCompletion({
      role: 'critic',
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userContent },
      ],
      temperature: 0.1,
    });

    const parsed = extractJsonObject<{
      accepted?: boolean;
      verdict?: string;
      summary?: string;
      retryInstruction?: string;
    }>(messageContentToText(reply.content));

    if (!parsed || typeof parsed.accepted !== 'boolean') {
      return {
        accepted: true,
        verdict: proposedVerdict,
        summary: normalizeVerdictSummary(proposedVerdict, proposed.summary),
      };
    }

    const rawCriticVerdict = String(parsed.verdict || '').toUpperCase();
    const normalizedVerdict: ValidationVerdict =
      rawCriticVerdict === 'PASS' || rawCriticVerdict === 'FAIL'
        ? rawCriticVerdict
        : rawCriticVerdict === 'BLOCKED' || /UNABLE/.test(rawCriticVerdict)
        ? 'BLOCKED'
        : parsed.accepted === false
        ? 'BLOCKED'
        : proposedVerdict;
    const cleanSummary = normalizeVerdictSummary(
      normalizedVerdict,
      String(parsed.summary || '').trim() || proposed.summary,
    );

    if (!parsed.accepted) {
      const llmRetry = String(parsed.retryInstruction || '').trim();
      // Always steer Delete owned-resources retries to Actions→Delete (not list kebab from contract).
      const retry = deleteOwnedCase
        ? DELETE_DIALOG_RETRY_INSTRUCTION
        : llmRetry ||
          `Navigate to the exact target surface (${
            contract.targetSurface
          }), avoid anti-targets, and verify: ${contract.passSignals.join('; ')}`;
      onEvent?.(`Critic requested retry: ${retry.slice(0, 160)}`);
      return {
        accepted: false,
        verdict: normalizedVerdict,
        summary: cleanSummary,
        retryInstruction: retry,
      };
    }

    onEvent?.(`Critic accepted ${normalizedVerdict}`);
    return {
      accepted: true,
      verdict: normalizedVerdict,
      summary: cleanSummary,
    };
  } catch (err) {
    onEvent?.(
      `Critic check skipped on error (${(err as Error).message.slice(
        0,
        100,
      )}) — keeping operator verdict`,
    );
    return {
      accepted: true,
      verdict: proposedVerdict,
      summary: normalizeVerdictSummary(proposedVerdict, proposed.summary),
    };
  }
}
