/**
 * Virtualization UI navigation + interaction map for ON_QA agents.
 *
 * Scope: THIS checkout only — release-4.18 / CNV 4.18.
 * Grounded in plugin-extensions.ts (catalog + templates),
 * playwright/src/page-objects/catalog-page.ts, and catalog E2E specs.
 *
 * Other release lines keep their own map on those branches —
 * do not add multi-era branching here.
 */

import { formatLocatorCodebaseCheckForPrompt } from './locator-codebase-check';

export const UI_NAV_TARGET = 'release-4.18' as const;

export type UiNavMap = {
  target: typeof UI_NAV_TARGET;
  /** Human label for prompts */
  eraLabel: string;
  /** Kept for call-site compat; ignored for route resolution on this branch. */
  releaseBranch: string | null;
  /** Create-VM entry — namespaced catalog (Create VirtualMachine). */
  createVmEntry: (ns: string) => string;
  templatesList: (ns: string) => string;
  templateDetails: (ns: string, name: string) => string;
  /** Virtualization template path segment. */
  templateDetailsSegment: 'templates';
  virtualMachinesList: (ns: string) => string;
  virtualMachineDetails: (ns: string, name: string) => string;
  virtualMachineYaml: (ns: string, name: string) => string;
  bootableVolumes: (ns: string) => string;
  storageMigrations: (ns: string) => string;
  checkups: (ns: string) => string;
  virtualizationSettings: string;
  createFromTemplateSteps: (ns: string, templateName: string, vmName: string) => string[];
  enablingControls: string[];
  antiTargets: string[];
};

/** @deprecated Always release-4.18 on this branch — kept for import compat. */
export type UiNavEra = typeof UI_NAV_TARGET;

const ENABLERS = [
  'Project/namespace: select the brief test namespace before create (catalog defaults can land on "default")',
  '[data-test="creation-method-template"] — Create from template (not instance-type)',
  '[data-test-id="template-catalog-vm-name-input"] / generate name before Create',
  'Template TILE [data-test=<template-name>] or catalog filter + tile select',
  '[data-test-id="quick-create-vm-btn"] / [data-test-id="create-virtual-machine"] for quick create',
  '[data-test-id="customize-vm-submit-button"] after customize',
  'Footer Next: [data-test="wizard-next-button"] when on wizard/customize steps',
];

function createFromTemplateSteps(ns: string, templateName: string, vmName: string): string[] {
  return [
    `goto /k8s/ns/${ns}/catalog (Create VirtualMachine — primary create path on release-4.18)`,
    `Ensure Project/namespace is ${ns} — never leave "default"`,
    'Select Create from template ([data-test="creation-method-template"]), not instance-type',
    `Filter/search for ${templateName}; click TILE [data-test="${templateName}"] until selected`,
    `Set VM name (generate or [data-test-id="template-catalog-vm-name-input"]) — prefer unique name near ${vmName}`,
    'Quick create: [data-test-id="quick-create-vm-btn"] / [data-test-id="create-virtual-machine"], OR Customize → review → submit',
    'Customize path may land on /catalog/template/review — fill review then create',
    `Open /k8s/ns/${ns}/kubevirt.io~v1~VirtualMachine/<created>/yaml and judge Expected`,
    `Anti-dead-end: /k8s/ns/${ns}/templates/${templateName} Actions (Edit/Clone/Delete) — no Create VirtualMachine`,
  ];
}

/**
 * Full nav/interaction map for release-4.18 / CNV 4.18 (this checkout).
 * `releaseBranch` is recorded for the brief only — routes do not vary.
 */
export function resolveUiNavMap(releaseBranch?: string | null): UiNavMap {
  return {
    target: UI_NAV_TARGET,
    eraLabel: 'release-4.18 / CNV 4.18 — /catalog + /templates',
    releaseBranch: releaseBranch || null,
    createVmEntry: (ns) => `/k8s/ns/${ns}/catalog`,
    templatesList: (ns) => `/k8s/ns/${ns}/templates`,
    templateDetails: (ns, name) => `/k8s/ns/${ns}/templates/${name}`,
    templateDetailsSegment: 'templates',
    virtualMachinesList: (ns) => `/k8s/ns/${ns}/kubevirt.io~v1~VirtualMachine`,
    virtualMachineDetails: (ns, name) => `/k8s/ns/${ns}/kubevirt.io~v1~VirtualMachine/${name}`,
    virtualMachineYaml: (ns, name) => `/k8s/ns/${ns}/kubevirt.io~v1~VirtualMachine/${name}/yaml`,
    bootableVolumes: (ns) => `/k8s/ns/${ns}/bootablevolumes`,
    storageMigrations: () => `/k8s/storagemigrations`,
    checkups: (ns) => `/k8s/ns/${ns}/checkups`,
    virtualizationSettings: '/k8s/all-namespaces/virtualization-overview',
    createFromTemplateSteps,
    enablingControls: ENABLERS,
    antiTargets: [
      'Location project left as "default" (must be the brief test namespace)',
      '/vm-wizard (main/5.x create path — not on release-4.18)',
      '/k8s/ns/<ns>/vm-templates/… (legacy path — use /templates)',
      'templates/<name> Actions-only (no Create VirtualMachine)',
      '#instance-type / creation-method-instance-type when STR is Create from template',
    ],
  };
}

/** @deprecated Alias — always release-4.18 on this branch. */
export function resolveUiNavEra(releaseBranch?: string | null): UiNavEra {
  void releaseBranch;
  return UI_NAV_TARGET;
}

/** Prompt block injected into operator / planner briefs. */
export function formatUiNavMapForPrompt(
  releaseBranch?: string | null,
  options?: { testNamespace?: string; sampleName?: string },
): string {
  const map = resolveUiNavMap(releaseBranch);
  const ns = options?.testNamespace || 'pw-test-ns';
  const sample = options?.sampleName || 'pw-onqa-example';
  const vmName = `${sample}-vm`;
  const steps = map.createFromTemplateSteps(ns, sample, vmName);

  return [
    '## UI navigation map (release-4.18 / CNV 4.18 — this checkout src + Playwright E2E)',
    `- Target: ${map.eraLabel}`,
    `- Code ref label: ${map.releaseBranch || 'release-4.18'}`,
    `- Create VM entry: ${map.createVmEntry(ns)}`,
    `- Template list / details: ${map.templatesList(ns)} · ${map.templateDetails(ns, '<name>')}`,
    `- VM list / details: ${map.virtualMachinesList(ns)} · …/VirtualMachine/<name>`,
    `- Bootable volumes: ${map.bootableVolumes(ns)}`,
    `- Storage migrations: ${map.storageMigrations(ns)}`,
    `- Checkups: ${map.checkups(ns)}`,
    `- Overview/settings surface: ${map.virtualizationSettings}`,
    '- Ground every click in Playwright E2E + src on THIS branch (prefer selectors from playwright/src/page-objects/catalog-page.ts and playwright/tests/catalog/).',
    '- Always reconcile map locators with the Locator codebase self-check below (or verify_locator tool) before trusting them.',
    '',
    '### Create-from-template interaction script',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    '### E2E / src references (copy their selectors, do not invent)',
    '- playwright/src/page-objects/catalog-page.ts → creation-method-template, template tiles, quick-create, customize submit',
    '- playwright/tests/catalog/catalog.spec.ts + catalog-customize.spec.ts → create-from-template flows',
    '- playwright/src/page-objects/templates-page.ts → /templates/<name> details',
    '',
    '### Enabling controls (when Next/Create disabled — click these, do not observe-loop)',
    ...map.enablingControls.map((c) => `- ${c}`),
    '',
    '### Anti-targets',
    ...map.antiTargets.map((a) => `- ${a}`),
    '',
    formatLocatorCodebaseCheckForPrompt(),
    '',
    'Rule: drive the live DOM for this release-4.18 console. Prefer verified data-test / data-test-id from the self-check; fall back to visible labels from this map.',
  ].join('\n');
}

/** Assert-based self-check for release-4.18 routes. */
export function assertUiNavMapEras(): void {
  const m = resolveUiNavMap('release-4.18');
  if (m.target !== UI_NAV_TARGET) throw new Error(`ui-nav-map: target=${m.target}`);
  if (m.createVmEntry('ns') !== '/k8s/ns/ns/catalog') {
    throw new Error(`ui-nav-map: create=${m.createVmEntry('ns')}`);
  }
  if (m.templateDetailsSegment !== 'templates') {
    throw new Error(`ui-nav-map: segment=${m.templateDetailsSegment}`);
  }
  if (m.templateDetails('ns', 't') !== '/k8s/ns/ns/templates/t') {
    throw new Error(`ui-nav-map: details=${m.templateDetails('ns', 't')}`);
  }
  if (m.storageMigrations('ns') !== '/k8s/storagemigrations') {
    throw new Error(`ui-nav-map: migrations=${m.storageMigrations('ns')}`);
  }
}

assertUiNavMapEras();
