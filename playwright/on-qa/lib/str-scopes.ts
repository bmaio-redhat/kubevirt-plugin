/**
 * Scoped STR families for ON_QA — mirrors E2E patterns so the agent does not
 * invent a shorter path or apply Windows/ISO "simplify" to the wrong tickets.
 *
 * Covers the CNV-96684 / 96478 / 96404 / 96397 / 96396 / 96329 / 96225 shapes.
 */

import { resolveUiNavMap } from './ui-nav-map';

export type StrScopeId =
  | 'bootable-upload-toast'
  | 'cdrom-upload-toast'
  | 'cdrom-upload-dv-name'
  | 'hostname-enter-validation'
  | 'sysprep-empty-attach'
  | 'vm-search-exclusion-empty'
  | 'template-create-runstrategy'
  | 'wizard-cpu-memory-edit'
  | 'vm-clone-ui';

export type StrScope = {
  id: StrScopeId;
  /** Longer segment budget for multi-step UI. */
  longRun: boolean;
  /** Needs upload_file (do not simplify away). */
  needsUpload: boolean;
  /** Prefer Halted seed_vm pre-seed. */
  needsVm: boolean;
  /** Prefer seedVmTemplate pre-seed (Create from template). */
  needsTemplate?: boolean;
  formatGuide: (options: {
    testNamespace: string;
    sampleName: string;
    releaseBranch?: string | null;
  }) => string;
};

function t(text: string): string {
  return String(text || '');
}

/** CNV-96684 — bootable volume Add→Upload toast shows volume name + project. */
export function isBootableVolumeUploadToastCase(text: string): boolean {
  const s = t(text);
  // Ticket text often compares to CD-ROM toast first — still bootable if Expected/subject is BV.
  return (
    /\b(bootable\s+volumes?|add\s+volume|add bootable volume)\b/i.test(s) &&
    /\b(toast|upload(?:ing)?|view bootable volume|volume name|destination project|project\/namespace)\b/i.test(
      s,
    )
  );
}

/** CNV-96478 / 96397 — CD-ROM ISO upload toast lifecycle / isolation. */
export function isCdromUploadToastCase(text: string): boolean {
  const s = t(text);
  // Do not steal CNV-96684 (bootable toast that only mentions CD-ROM as contrast).
  if (isBootableVolumeUploadToastCase(s)) return false;
  const cdrom =
    /\b(cd-?rom|cdrom)\b/i.test(s) || /\bupload(?:ing)?\s+(?:a\s+)?(?:new\s+)?\.?iso\b/i.test(s);
  const uploadToast =
    /\b(upload(?:ing)?\s+iso|upload\s+(?:a\s+)?(?:new\s+)?\.?iso|iso\s+file|toast|cancel(?:s|led)?\s+upload|view\s+(?:the\s+)?(?:vm\s+)?storage)\b/i.test(
      s,
    );
  const isolation =
    /\b(creat(?:e|ing)\s+(?:a\s+)?new\s+vm|delet(?:e|ing)\s+(?:the\s+)?vm).{0,80}\b(upload|toast|cancel)\b/i.test(
      s,
    ) || /\b(upload|toast).{0,80}\b(creat(?:e|ing)\s+(?:a\s+)?new\s+vm|delet(?:e|ing))\b/i.test(s);
  return cdrom && (uploadToast || isolation);
}

/** CNV-96396 — uploaded CD-ROM shows DV name in storage table, not "other". */
export function isCdromUploadDvNameCase(text: string): boolean {
  const s = t(text);
  return (
    /\b(cd-?rom|cdrom)\b/i.test(s) &&
    /\b(upload(?:ing)?\s+iso|upload\s+new\s+iso)\b/i.test(s) &&
    /\b(appears?\s+as\s+["']?other|source\s+name.{0,40}other|shows?\s+["']?other["']?|dv\s+name|storage\s+table)\b/i.test(
      s,
    )
  );
}

/** CNV-96404 — Edit hostname modal: Enter must surface invalid hostname error. */
export function isHostnameEnterValidationCase(text: string): boolean {
  const s = t(text);
  return (
    /\bhostname\b/i.test(s) &&
    /\b(enter|keyboard|invalid\s+hostname|propagat)\b/i.test(s) &&
    /\b(modal|edit hostname|customization)\b/i.test(s)
  );
}

/**
 * CNV-97984 — Customization Details: CPU | Memory must open editable CPUMemoryModal
 * (Create from Template path; not instance-type VMs where the field is hidden).
 */
export function isWizardCpuMemoryEditCase(text: string): boolean {
  const s = t(text);
  if (isHostnameEnterValidationCase(s)) return false;
  const cpuMem =
    /\b(cpu\s*\|\s*memory|cpu\s*(?:and|&|\/)\s*memory|cpumemorymodal|cpu.?memory\s+(?:modal|field|edit|setting))\b/i.test(
      s,
    ) || /\b(edit(?:able)?\s+cpu|cpu\s+and\s+memory\s+setting)\b/i.test(s);
  const surface =
    /\b(customization|vm-wizard|create\s+from\s+template|wizard|details\s+tab)\b/i.test(s);
  return cpuMem && surface;
}

/**
 * CNV-96329 — empty sysprep ConfigMap still listed in Attach existing after Edit.
 * This is UI-only — NOT Windows evaluation ISO / msiexec heavy setup.
 */
export function isSysprepEmptyAttachCase(text: string): boolean {
  const s = t(text);
  return (
    /\bsysprep\b/i.test(s) &&
    /\b(empty|attach existing|blank\s+dropdown|detach|configmap|autounattend|unattend)\b/i.test(s)
  );
}

/** CNV-96225 — VM list empty state must echo `-status:Stopped` not `status:!Stopped`. */
export function isVmSearchExclusionEmptyCase(text: string): boolean {
  const s = t(text);
  return (
    /\b(search\s+language|exclusion\s+filter|empty\s+state|no results found)\b/i.test(s) &&
    /\b(-status:|status:!?|!Stopped|exclusion\s+prefix|virtualmachines?\s+(?:page|tab|list))\b/i.test(
      s,
    )
  );
}

/**
 * CNV-103094 / CNV-102891 — Clone existing template → set Always → Create from template
 * with "Start after creation"; bug flips runStrategy to RerunOnFailure.
 * OC does STR step 1 (+ poll ready); UI only steps 2–4.
 */
export function isTemplateCreateRunStrategyCase(text: string): boolean {
  const s = t(text);
  const cloneTemplate =
    /\bclone\b.{0,40}\b(existing\s+)?(vm\s+)?template\b/i.test(s) ||
    /\b(existing\s+)?(vm\s+)?template\b.{0,40}\bclone\b/i.test(s);
  const fromTemplate =
    cloneTemplate ||
    /\b(create\s+from\s+template|from\s+template|useCreateVMFromTemplate|vm-templates?|template\s+step|TemplateStep)\b/i.test(
      s,
    ) ||
    (/\btemplate\b/i.test(s) && /\b(wizard|catalog|create\s+vm|virtualmachine)\b/i.test(s));
  const runStrategy =
    /\brun\s*strateg/i.test(s) ||
    /\bpropagat\w*\b.{0,40}\b(run\s*strateg|Always|RerunOnFailure)\b/i.test(s) ||
    /\b(Always|RerunOnFailure)\b.{0,80}\b(template|create|start\s+this\s+virtualmachine)\b/i.test(
      s,
    ) ||
    /\bstart\s+this\s+virtualmachine\s+after\s+creation\b/i.test(s);
  return fromTemplate && runStrategy;
}

/** Clone VirtualMachine UI — source VM via OC; UI only opens Clone and judges Expected. */
export function isVmCloneUiCase(text: string): boolean {
  const s = t(text);
  if (isTemplateCreateRunStrategyCase(s)) return false;
  return /\b(clone\s+(?:a\s+)?(?:virtual\s*)?machine|clone\s+vm\b|actions?\s*[→>-]+\s*clone|clone\s+dialog)\b/i.test(
    s,
  );
}

export function formatBootableVolumeUploadToastGuide(options: {
  testNamespace: string;
  sampleName?: string;
}): string {
  const ns = options.testNamespace || 'pw-test-ns';
  return [
    '## Scoped STR — Bootable volume upload toast (E2E: bootable-volumes-upload.spec.ts)',
    `1) goto /k8s/ns/${ns}/bootablevolumes → Create → With form`,
    '2) upload_file() (clears open File chooser, else drops onto `#tab-modal` FileUpload / input[type=file]; never Browse/fill(path))',
    '3) Volume name + project; preference alpine; InstanceType U-series nano; Save',
    '4) snapshot_toasts — judge volume name + project / View bootable volume (not file name alone)',
  ].join('\n');
}

export function formatCdromUploadToastGuide(options: {
  testNamespace: string;
  sampleName: string;
}): string {
  const ns = options.testNamespace || 'pw-test-ns';
  const vm = options.sampleName || 'pw-onqa-cdrom';
  return [
    '## Scoped STR — CD-ROM ISO upload toast (E2E: vm-cdrom-upload.spec.ts)',
    `Fixture: Halted seed_vm({ name: "${vm}", namespace: "${ns}" }) — Running not required.`,
    `1) goto VM ${vm} → Configuration → Storage (or Disks)`,
    '2) Add → Add CD-ROM → select radio "Upload new ISO" (#cdrom-source-upload)',
    '3) upload_file({ kind: "iso" }) — drops onto [data-test=disk-source-upload] (E2E setInputFiles). NEVER Browse/fill(path)',
    '4) Save/Add so the modal closes; call snapshot_toasts ([data-test=upload-progress-*])',
    '5) Judge THIS ticket Expected only:',
    '   - Toast link after VM delete (96478): leave toast open, delete VM, click View storage — must not 404/stuck',
    '   - Create new VM must not cancel other upload (96397): start upload, open Create VM wizard/cancel or create, toast must still be uploading/success',
    '   - Generic toast lifecycle: uploading/success/error/aborted visible with abort when applicable',
    'Do not skip the file upload. Do not PASS from PR/code.',
  ].join('\n');
}

export function formatCdromUploadDvNameGuide(options: {
  testNamespace: string;
  sampleName: string;
}): string {
  const ns = options.testNamespace || 'pw-test-ns';
  const vm = options.sampleName || 'pw-onqa-cdrom';
  return [
    '## Scoped STR — CD-ROM upload shows DV name not "other" (CNV-96396)',
    `Fixture: Halted seed_vm({ name: "${vm}", namespace: "${ns}" })`,
    `1) goto VM → Configuration → Storage → Add → Add CD-ROM → select Upload new ISO`,
    '2) upload_file({ kind: "iso" }); set disk name; Save',
    '3) In the storage/disks table, inspect the Source / name column for the new CD-ROM row',
    '4) PASS if DV/disk name is shown; FAIL if source shows only "other" / generic placeholder',
    'Compare mentally with mounting an already-uploaded ISO (that path already shows DV name).',
  ].join('\n');
}

export function formatHostnameEnterValidationGuide(options: {
  testNamespace: string;
  sampleName?: string;
}): string {
  void options;
  return [
    '## Scoped STR — Hostname modal Enter validation (E2E: submitHostnameModalWithEnter / CNV-96404)',
    '1) Create VirtualMachine → reach Customization step (template or instance type wizard)',
    '2) Open Edit hostname modal',
    '3) fill({ target: hostname textbox ref, text: "--", submit: true }) — E2E presses Enter ON the input',
    '   Or: fill invalid value, then press({ key: "Enter", target: same hostname input ref })',
    '4) Do NOT only click Save — the bug is specifically keyboard Enter',
    '5) PASS if validation error is visible and modal stays open; FAIL if nothing happens / modal closes without error',
    '6) Optional: Cancel must not flake (error or clean close)',
  ].join('\n');
}

export function formatWizardCpuMemoryEditGuide(options: {
  testNamespace: string;
  sampleName?: string;
  releaseBranch?: string | null;
}): string {
  const ns = options.testNamespace || 'pw-test-ns';
  const map = resolveUiNavMap(options.releaseBranch);
  return [
    '## Scoped STR — Wizard Customization CPU | Memory edit (CNV-97984)',
    `Release: ${options.releaseBranch || '(unresolved)'} · UI era: ${map.eraLabel}`,
    `1) goto ${map.createVmEntry(
      ns,
    )} → Location Project=${ns} → Create from Template → generate VM name → Next`,
    '2) Template catalog: All templates → search rhel9 → click tile [data-test=rhel9-server-small] (NOT data-test-id)',
    '3) When Next enables, click [data-test=wizard-next-button] → Customization → Details tab',
    '4) Find editable CPU | Memory (data-test="<vm-name>-cpu-memory") and click Edit / the value',
    '5) PASS if CPUMemoryModal opens with editable CPU and Memory fields; FAIL if missing/read-only/absent',
    'Do NOT stop on the Template step with Next disabled. Do NOT judge from the catalog tile "vCPU | Memory" readout.',
    'Instance-type path hides CPU|Memory — use Create from Template for this STR.',
  ].join('\n');
}

export function formatSysprepEmptyAttachGuide(options: {
  testNamespace: string;
  sampleName: string;
}): string {
  const ns = options.testNamespace || 'pw-test-ns';
  const vm = options.sampleName || 'pw-onqa-sysprep';
  return [
    '## Scoped STR — Empty sysprep Attach existing dropdown (CNV-96329)',
    'This is UI-only ConfigMap attach — NOT Windows ISO/msiexec. Do NOT apply simplified heavy-setup skip.',
    `Fixture: Halted seed_vm({ name: "${vm}", namespace: "${ns}" }) or open wizard Initial run → Sysprep`,
    '1) Create empty sysprep (no Autounattend/Unattend XML) and attach/save',
    '2) Open Edit sysprep again',
    '3) Inspect "Attach existing" dropdown / toggle',
    '4) PASS if the empty ConfigMap name appears (not blank toggle while Detach is visible)',
    '5) FAIL if dropdown is blank / selected name missing while ConfigMap is still attached',
  ].join('\n');
}

export function formatVmSearchExclusionEmptyGuide(options: {
  testNamespace: string;
  sampleName?: string;
}): string {
  const ns = options.testNamespace || 'pw-test-ns';
  return [
    '## Scoped STR — VM search exclusion empty-state text (E2E: vm-search-language.spec.ts / CNV-96225)',
    `1) goto /k8s/ns/${ns}/kubevirt.io~v1~VirtualMachine (VirtualMachines list)`,
    '2) Submit search language that matches zero rows, e.g. `-status:Stopped` (or ticket example)',
    '3) Read empty state "No results found for …"',
    '4) PASS if text contains the submitted token literally (`-status:Stopped`)',
    '5) FAIL if text rewrites exclusion as `status:!Stopped` / bang syntax instead of `-key:value`',
  ].join('\n');
}

export function formatTemplateCreateRunStrategyGuide(options: {
  testNamespace: string;
  sampleName: string;
  releaseBranch?: string | null;
}): string {
  const ns = options.testNamespace || 'pw-test-ns';
  const tmpl = options.sampleName || 'pw-onqa-tmpl';
  const vmName = `${tmpl}-vm`;
  const map = resolveUiNavMap(options.releaseBranch);
  const details = map.templateDetails(ns, tmpl);
  const steps = map.createFromTemplateSteps(ns, tmpl, vmName);
  return [
    '## Scoped STR — Clone template + Create from template / RunStrategy (CNV-103094)',
    'STR step 1 is DONE via OC (clone → runStrategy=Always). Do not clone/edit the template in the UI.',
    `Release under test: ${options.releaseBranch || '(unresolved)'} · UI era: ${map.eraLabel}`,
    `Create entry: ${map.createVmEntry(ns)} · Details (anti-dead-end Actions): ${details}`,
    'UI only — follow the era script (orchestrator bootstraps when possible):',
    ...steps.map((s, i) => `${i + 2}. ${s}`),
    'PASS if Always. FAIL if RerunOnFailure (or other default).',
    `Anti-targets: ${map.antiTargets.join('; ')}`,
  ].join('\n');
}

export function formatVmCloneUiGuide(options: {
  testNamespace: string;
  sampleName: string;
}): string {
  const ns = options.testNamespace || 'pw-test-ns';
  const vm = options.sampleName || 'pw-onqa-src';
  return [
    '## Scoped STR — Clone VirtualMachine (OC source + UI clone only)',
    `OC already seeded source VM \`${vm}\` in ${ns} (Halted). Do not recreate the source in the UI.`,
    `1) goto /k8s/ns/${ns}/kubevirt.io~v1~VirtualMachine/${vm}`,
    '2) Actions → Clone (or Clone VirtualMachine) — fill only what STR requires',
    '3) Confirm / Create clone',
    '4) Open the clone VM details/YAML and judge Expected (name, disks, runStrategy, etc.)',
    'Do not invent catalog/template wizards unless STR names them.',
  ].join('\n');
}

/** First matching scope wins (more specific detectors listed first). */
export function resolveStrScope(text: string): StrScope | null {
  const s = t(text);
  // Bootable toast before CD-ROM: CNV-96684 compares to CD-ROM toast in the Problem section.
  if (isBootableVolumeUploadToastCase(s)) {
    return {
      id: 'bootable-upload-toast',
      longRun: true,
      needsUpload: true,
      needsVm: false,
      formatGuide: (o) => formatBootableVolumeUploadToastGuide(o),
    };
  }
  // Toast isolation / lifecycle before DV-name (avoid "other vms" false match).
  if (isCdromUploadToastCase(s) && !isCdromUploadDvNameCase(s)) {
    return {
      id: 'cdrom-upload-toast',
      longRun: true,
      needsUpload: true,
      needsVm: true,
      formatGuide: formatCdromUploadToastGuide,
    };
  }
  if (isCdromUploadDvNameCase(s)) {
    return {
      id: 'cdrom-upload-dv-name',
      longRun: true,
      needsUpload: true,
      needsVm: true,
      formatGuide: formatCdromUploadDvNameGuide,
    };
  }
  if (isHostnameEnterValidationCase(s)) {
    return {
      id: 'hostname-enter-validation',
      longRun: true,
      needsUpload: false,
      needsVm: false,
      formatGuide: formatHostnameEnterValidationGuide,
    };
  }
  if (isWizardCpuMemoryEditCase(s)) {
    return {
      id: 'wizard-cpu-memory-edit',
      longRun: true,
      needsUpload: false,
      needsVm: false,
      formatGuide: formatWizardCpuMemoryEditGuide,
    };
  }
  if (isSysprepEmptyAttachCase(s)) {
    return {
      id: 'sysprep-empty-attach',
      longRun: true,
      needsUpload: false,
      needsVm: true,
      formatGuide: formatSysprepEmptyAttachGuide,
    };
  }
  if (isVmSearchExclusionEmptyCase(s)) {
    return {
      id: 'vm-search-exclusion-empty',
      longRun: false,
      needsUpload: false,
      needsVm: false,
      formatGuide: formatVmSearchExclusionEmptyGuide,
    };
  }
  if (isTemplateCreateRunStrategyCase(s)) {
    return {
      id: 'template-create-runstrategy',
      longRun: true,
      needsUpload: false,
      needsVm: false,
      needsTemplate: true,
      formatGuide: formatTemplateCreateRunStrategyGuide,
    };
  }
  if (isVmCloneUiCase(s)) {
    return {
      id: 'vm-clone-ui',
      longRun: true,
      needsUpload: false,
      needsVm: true,
      formatGuide: formatVmCloneUiGuide,
    };
  }
  return null;
}

/** True when STR must keep real file upload (do not compress to seed_vm). */
export function scopeKeepsFileUpload(text: string): boolean {
  const scope = resolveStrScope(text);
  return Boolean(scope?.needsUpload) || isBootableVolumeUploadToastCase(text);
}

/** True when "sysprep"/"iso" in the ticket is a UI bug, not Windows guest install. */
export function scopeBlocksHeavySimplify(text: string): boolean {
  return resolveStrScope(text) != null && !needsWindowsGuestHeavySetup(text);
}

function needsWindowsGuestHeavySetup(text: string): boolean {
  return /\b(virtctl\s+image-upload|evaluation\s+iso|msiexec|virtio-win-gt|qemu guest agent|upload\s+a?\s*windows)\b/i.test(
    t(text),
  );
}
