/**
 * Deterministic rejection of verdicts that did not exercise Jira STR in the UI.
 * Module-agnostic. Applies to PASS, FAIL, and BLOCKED.
 * Retry text stays generic — never steer toward a different ticket's surfaces.
 */

/**
 * STR started but Required precondition UI data is still missing
 * (e.g. only 1 saved search when overflow needs 15+). Keep creating data — not a final verdict.
 */
export function missingSetupRetryInstruction(summary: string): string | null {
  const text = String(summary || '');
  if (!text.trim()) return null;

  const migrationFixtureBad =
    /\b(no migratable disks|emptyDisk|unbound\s+datavolume|failed instancetype)\b/i.test(text) ||
    (/\b(storage\s*migrat|storagemigrations|migplan|orphaned?)\b/i.test(text) &&
      /\b(empty list|initial state|no parent plan|never created|could not be exercised|unable to test)\b/i.test(
        text,
      ));
  if (
    migrationFixtureBad &&
    /\b(storage\s*migrat|migrat|migplan|orphan|unable to test|blocked|could not)\b/i.test(text)
  ) {
    return (
      'Incomplete storage-migration Steps to Reproduce rejected: (1) seed_vm({ pvcDisk: true, running: true }), ' +
      '(2) kebab → Migration → Migrate storage with destination SC ≠ source until a plan exists, ' +
      '(3) wait for the plan on Storage Migrations list, (4) cancel/delete the parent plan, ' +
      '(5) re-check the list for orphans. Do NOT submit_verdict on empty list without a prior plan or for No migratable disks.'
    );
  }

  const quantityShort =
    /\bonly\s+\d+\b.{0,80}\b(saved search|favorite|item|row|entr|filter|vm|volume|template)/i.test(
      text,
    ) ||
    /\b(need|needs|require|requires|create|seed|add)\b.{0,60}\b(\d{2,}|many|15\+|enough)\b.{0,60}\b(saved search|favorite|item|row)/i.test(
      text,
    ) ||
    /\b(15\+|15-20|many saved|seed many|insufficient|not enough|too few)\b/i.test(text);

  const effectNotTriggered =
    /\b(overflow|max-?height|scroll(?:able)?|divider|favorite).{0,80}\b(not |never |un).{0,20}(exercis|test|observ|trigger|present|visible)/i.test(
      text,
    ) ||
    /\b(so|because|therefore).{0,40}(overflow|scroll|divider|max-?height).{0,40}(not |never )/i.test(
      text,
    ) ||
    /\bfavorites? divider not testable\b/i.test(text);

  const setupIncompletePhrase =
    /\b(str not completed|incomplete str|precondition|setup (?:incomplete|missing)|data (?:missing|not (?:yet )?available))\b/i.test(
      text,
    ) && /\b(saved search|favorite|seed|create|overflow|scroll)\b/i.test(text);

  if (!(quantityShort || effectNotTriggered || setupIncompletePhrase)) {
    return null;
  }

  return (
    'Incomplete STR setup rejected: create the STR-required precondition data in the live UI first ' +
    '(e.g. enough saved searches / favorites / rows named in the brief) until that state exists, then ' +
    're-open the STR-named control and judge Expected. Do NOT submit_verdict while counts are still short ' +
    'or overflow/scroll/divider cannot fire — incomplete setup is not PASS, FAIL, or BLOCKED.'
  );
}

/** Retry text when Delete owned-resources dialog was not left open for the critic. */
export const DELETE_DIALOG_RETRY_INSTRUCTION =
  'Incomplete Delete-dialog STR: on the VM details page click [data-test="actions-dropdown"] → Delete ' +
  '(visible text; ignore list kebab-button). Leave the Delete VirtualMachine? dialog OPEN showing ' +
  '"Select the resources you want to permanently delete", snapshot the (DV)/(PVC) checkbox list, then ' +
  'submit_verdict while the dialog is still visible. Do not PASS from details with actions closed.';

/**
 * PASS/FAIL on Delete owned-resources without evidencing the open dialog → reject.
 * Catches fabricated PASS from details page alone (CNV-97104 inconsistency).
 */
export function deleteDialogUnevidencedRetryInstruction(
  summary: string,
  verdict?: string,
): string | null {
  if (verdict !== 'PASS' && verdict !== 'FAIL') return null;
  const s = String(summary || '');
  const looksLikeDeleteOwned =
    /\b(permanently delete|select the resources|owned resources?|\(dv\)|\(pvc\)|deltestpvc|ownerReference)\b/i.test(
      s,
    ) ||
    (/\bdelete\b/i.test(s) &&
      /\b(virtualmachine|vm\b|data.?volume|rootdisk)\b/i.test(s) &&
      /\b(pvc|checkbox|owned)\b/i.test(s));
  if (!looksLikeDeleteOwned) return null;

  const dialogEvidenced =
    /select the resources you want to permanently delete/i.test(s) ||
    (/\b(dialog|modal)\b/i.test(s) &&
      /\b(open|opened|visible|showed|showing)\b/i.test(s) &&
      /\b(checkbox|checkboxes|\(dv\)|\(pvc\)|rootdisk)\b/i.test(s));
  if (dialogEvidenced) return null;

  return DELETE_DIALOG_RETRY_INSTRUCTION;
}

export function incompleteEvidenceRetryInstruction(summary: string): string | null {
  const missingSetup = missingSetupRetryInstruction(summary);
  if (missingSetup) return missingSetup;

  const noPrimaryClick =
    /no click on|never clicked|no typing|no increment|not captured|could not be exercised|never tried|not.*open(ed)? (the )?(edit|dialog|modal|drawer|wizard|menu)/i.test(
      summary,
    );
  const selectorOnly =
    /(data-test|selector|inspect(?:_dom)?)/i.test(summary) &&
    /(0 matches|not found|missing|inspected for|hunting|could not)/i.test(summary) &&
    !/(clicked|opened|typed|filled|increment|toggled|selected|right-?click)/i.test(summary);
  const openedButNotExercised =
    /(only open[- ]clicks|open-clicks with no|0 \w+ inputs|no typing\/increment|help text|popover)/i.test(
      summary,
    ) &&
    !/(typed|filled|plus|minus|incremented|add cpu|add memory|spinbutton|right-?click)/i.test(
      summary,
    );
  const fixtureKindExcuse =
    /(seeded fixture|already created|resource kind|crd).{0,120}(failed|missing|unavailable|could not|differ)/i.test(
      summary,
    ) ||
    /(oc get|crd).{0,80}(failed|not found|no resources).{0,120}(seeded|fixture|ui surface)/i.test(
      summary,
    );
  const leftModule =
    /(unrelated module|anti-?target|wrong module|different module)/i.test(summary) ||
    (/final live route/i.test(summary) &&
      /404/i.test(summary) &&
      /(unrelated|no snapshot|could not be reached)/i.test(summary));

  const neverReachedStrSurface =
    /(live route is only|not the .+ modal|no context menu|no screenshot\/dom of|remains unproven|expected not (observed|proven)|primary requirement.{0,40}unproven|was not exercised|str not evidenced|dialog content not evidenced|dialog not open|aria-expanded="false")/i.test(
      summary,
    );
  const deleteDialogIncomplete =
    /\b(permanently delete|delete virtualmachine|owned resources?|\(dv\)|\(pvc\))\b/i.test(
      summary,
    ) &&
    /\b(dialog not open|0 matches|actions-dropdown.{0,40}false|details page|not evidenced|unverified)\b/i.test(
      summary,
    );
  const codeInference =
    /(inferred from code|code presence (does not prove|proves)|(?:^|[^\w/])src\/\S+\.(tsx?|jsx?|ts)|looked at the (source|code|pr)\b)/i.test(
      summary,
    ) ||
    /\b(fix pr\s*#?\d+|pr\s*#\d+.{0,40}(merged|adds?|fix)|merged main|present in CNV).{0,80}\b(toast|upload|link|context)\b/i.test(
      summary,
    ) ||
    /\b(get\w*ContextLink|get\w*ListUrl|buildUploadTrackMetadata|createBootableVolumeFromUpload)\b/i.test(
      summary,
    );

  const skippedUploadToast =
    /\b(bootable\s+volume|upload toast|view bootable volume|cd-?rom|upload(?:ing)?\s+iso)\b/i.test(
      summary,
    ) &&
    /\b(skipped?\s+(iso\s+)?upload|skip(?:ped)?\s+.*upload|without file|next remains disabled|literal file selection|could not (?:select|upload|attach) (?:a )?file)\b/i.test(
      summary,
    );
  const fileChooserWedged =
    /\b(file chooser|native file|\[File chooser\]|does not handle the modal state)\b/i.test(
      summary,
    ) ||
    (/\b(upload|bootable volume|cd-?rom|toast)\b/i.test(summary) &&
      /\b(blocking|blocked|wedge|stuck|modal state)\b/i.test(summary));
  const pressedHostnameEnter =
    /\b(press(?:ed|ing)?\s+enter|hit\s+enter|keyboard\s+enter|fill.{0,60}submit(?:\s*[:=]\s*true)?|submit:\s*true)\b/i.test(
      summary,
    );
  const skippedHostnameEnter =
    /\bhostname\b/i.test(summary) &&
    /\b(invalid|validation|propagat|keyboard|enter)\b/i.test(summary) &&
    !pressedHostnameEnter &&
    /\b(clicked?\s+save|only\s+click|without\s+enter|did not press|not pressed|save button|unable to (?:confirm|verify|test))\b/i.test(
      summary,
    );
  // Mid-path "0 matches" / "Next disabled" must not override a finished Expected judgment.
  const runStrategyExpectedJudged =
    /\b(Always|RerunOnFailure)\b/i.test(summary) &&
    /\b(spec\.runStrategy|status\.runStrategy|oc\s+get\s+vm|yaml)\b/i.test(summary) &&
    /\b(created|create(?:d)?\s+vm|retains?|observ|confirm|shows?|contains?|PASS|Expected\s+met)\b/i.test(
      summary,
    );
  // Wizard/parameters Expected already judged on live UI — not a catalog stall.
  const wizardExpectedJudged =
    /\b(Expected.{0,160}(confirmed|met|observed|validated)|confirmed on live UI)\b/i.test(
      summary,
    ) ||
    (/\b(Customization|Required parameters|password|min(?:imum)?[- ]?length|masked|Save disabled)\b/i.test(
      summary,
    ) &&
      /\b(confirmed|validated|shows?|restor(?:ed|es)|clears? error)\b/i.test(summary));
  const skippedTemplateCreate =
    /\b(template|run\s*strateg|TemplateStep|create\s+(?:vm\s+)?from\s+template|vm-templates?|vm-wizard)\b/i.test(
      summary,
    ) &&
    // Stall excuses only — not successful "Generate unique VM name" / Parameters /templates/ URLs.
    /\b(all-namespaces.*VirtualMachine|vm list|0 matches|only landing|Template Details|Actions menu visible|never.*(wizard|Create)|no completion of the Create|remains reachable|did not open Create|Next remained disabled|Next (?:is |still )?disabled|radio not checked|no VM was created|selection\/NEXT|VM name is required|empty.*vm.?name|could not generate|failed to generate)\b/i.test(
      summary,
    ) &&
    !runStrategyExpectedJudged &&
    !wizardExpectedJudged;

  if (
    !(
      noPrimaryClick ||
      selectorOnly ||
      openedButNotExercised ||
      fixtureKindExcuse ||
      leftModule ||
      neverReachedStrSurface ||
      deleteDialogIncomplete ||
      codeInference ||
      skippedUploadToast ||
      fileChooserWedged ||
      skippedHostnameEnter ||
      skippedTemplateCreate
    )
  ) {
    return null;
  }

  if (deleteDialogIncomplete) {
    return DELETE_DIALOG_RETRY_INSTRUCTION;
  }

  if (skippedHostnameEnter) {
    return (
      'Incomplete hostname Enter STR: fill the hostname textbox with an invalid value using ' +
      'fill({ submit: true }) or press({ key: "Enter", target: hostname input ref }). Do not only click Save — ' +
      'Expected is about keyboard Enter validation.'
    );
  }

  if (skippedTemplateCreate) {
    const cpuMemStr =
      /\b(cpu\s*\|\s*memory|cpumemorymodal|cpu\s*(?:and|&)\s*memory|edit(?:able)?\s+cpu)\b/i.test(
        summary,
      );
    if (cpuMemStr) {
      return (
        'Incomplete wizard CPU|Memory STR: still on Template step with Next disabled. ' +
        'Click the catalog tile via [data-test=<template-name>] (e.g. rhel9-server-small — not data-test-id), ' +
        'then [data-test=wizard-next-button] → Customization → Details → Edit CPU | Memory ' +
        '(data-test="<vm-name>-cpu-memory") and open CPUMemoryModal. Do not Unable-to-test from catalog alone.'
      );
    }
    return (
      'Incomplete Create-from-template STR on /vm-wizard (release-4.23; mirror E2E wizard-navigation-components): ' +
      '(1) Location → Project = test ns, (2) #template + [data-test=generate-vm-name-button], ' +
      '(3) [data-test=wizard-next-button] → All/User + search + TILE [data-test=<name>] (not data-test-id), ' +
      '(4) wizard-next-button → Customization → continue ticket Expected (RunStrategy create, CPU|Memory edit, etc.). ' +
      'Never stall on catalog tile alone. Never /catalog-only or main /vm-templates.'
    );
  }

  if (
    fileChooserWedged ||
    skippedUploadToast ||
    (codeInference && /\b(toast|bootable volume|cd-?rom|upload)\b/i.test(summary))
  ) {
    return (
      'Incomplete upload STR: if File chooser is open, call upload_file() immediately (clears modal). ' +
      'Otherwise open Add volume / Add CD-ROM, then upload_file() (kind=iso for CD-ROM). Never Browse/fill path. ' +
      'Save + snapshot_toasts and judge Expected. ' +
      'Never PASS from PR/code.'
    );
  }

  return (
    'Incomplete STR rejected: continue the numbered Steps to Reproduce from the validation brief ' +
    'on the live page (open each STR-named control/modal/menu by visible labels; explore until those ' +
    'surfaces are on screen). Do not hunt data-test ids, do not read src/, and do not follow unrelated ' +
    'UI paths that the brief does not name. Do not submit_verdict until those STR steps are exercised; then PASS/FAIL on Expected.'
  );
}

/**
 * Operator documented that Expected was met on the live UI but still filed Unable-to-test
 * (console noise, mis-labeled Result, etc.). Critic should upgrade to PASS.
 */
export function uiExpectedMetUnableUpgrade(summary: string): boolean {
  const s = String(summary || '');
  if (!s.trim()) return false;
  if (!/Agent Unable to test|\bResult:\s*BLOCKED\b/i.test(s)) return false;
  // Still admits STR unfinished → keep Unable.
  if (
    /\b(could not (?:reach|open|complete|verify)|never (?:opened|reached|exercised)|STR not (?:completed|evidenced)|remains unproven|incomplete STR)\b/i.test(
      s,
    )
  ) {
    return false;
  }

  const expectedProven =
    /\bExpected\b[\s\S]{0,200}\b(confirmed|met|observed|satisfied|validated|proven)\b/i.test(s) ||
    /\b(confirmed|validated|verified|observed|proven)\b.{0,80}\b(on live UI|live UI|on screen|in the UI)\b/i.test(
      s,
    ) ||
    /\b(bug (?:is |was )?absent|without the bug|zero ReferenceError|no ReferenceError)\b/i.test(s);

  const concreteUi =
    /\b(shows?|masked|validation|Save (?:remains )?disabled|input\[type=password\]|min(?:imum)?[- ]?length|toggle|wizard|FormPassword|load(?:s|ed)? normally|page remains usable|ui remains stable|renders? fully)\b/i.test(
      s,
    );

  return expectedProven && concreteUi;
}

/** @deprecated use incompleteEvidenceRetryInstruction */
export function lazyBlockedRetryInstruction(summary: string): string | null {
  return incompleteEvidenceRetryInstruction(summary);
}
