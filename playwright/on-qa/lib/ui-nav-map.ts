/**
 * Virtualization UI navigation + interaction map for ON_QA agents.
 *
 * Scope: THIS checkout only — release-4.23 / CNV 4.23.
 * Grounded in src/views/.../extensions.ts (creation-wizard /vm-wizard),
 * template details under /templates (not main's vm-templates), Playwright
 * ConsoleRoutes.vmWizard + virtualizationMigrationsInNamespace, and
 * create-from-template / Location project E2E patterns.
 *
 * Other release lines keep their own map on those branches —
 * do not add multi-era branching here.
 */

import { formatLocatorCodebaseCheckForPrompt } from './locator-codebase-check';

export const UI_NAV_TARGET = 'release-4.23' as const;

export type UiNavMap = {
  target: typeof UI_NAV_TARGET;
  /** Human label for prompts */
  eraLabel: string;
  /** Kept for call-site compat; ignored for route resolution on this branch. */
  releaseBranch: string | null;
  /** Create-VM entry — bare `/vm-wizard` (Create VirtualMachine action). */
  createVmEntry: (ns: string) => string;
  templatesList: (ns: string) => string;
  templateDetails: (ns: string, name: string) => string;
  /** Virtualization template path segment on 4.23 (not main's vm-templates). */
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

/** @deprecated Always release-4.23 on this branch — kept for import compat. */
export type UiNavEra = typeof UI_NAV_TARGET;

const ENABLERS = [
  'Location → Project: [data-test=namespace-dropdown-menu-toggle] → brief test namespace (bare /vm-wizard defaults to "default")',
  '[data-test="generate-vm-name-button"] — Next stays disabled while #vm-name empty/invalid',
  '#vm-name — fallback if generate control missing',
  '#template (CreationMethodTile id=template — Create from Template), not #instance-type',
  'All templates [data-test=catalog-template-filter-all-items] before User',
  'User templates [data-test=catalog-template-filter-user] for custom OC clones',
  'Catalog TILE [data-test=<template-name>] (TemplatesCatalogTile — NOT data-test-id)',
  'Footer Next: [data-test="wizard-next-button"] (E2E clickNext — Escape tooltips first; do not hunt random Next text)',
  '#start-after-create-checkbox / "Start this VirtualMachine after creation"',
  'Create: [data-test="create-virtual-machine"] / footer primary "Create VirtualMachine" (E2E clickCreateVm)',
];

function createFromTemplateSteps(ns: string, templateName: string, vmName: string): string[] {
  return [
    'goto /vm-wizard (bare path — matches Create VirtualMachine; namespaced /catalog is not the primary create entry on 4.23)',
    `Location → Project: select ${ns} via [data-test=namespace-dropdown-menu-toggle] (Edit location if only summary shown) — never leave "default"`,
    'Deployment details: #template (Template / fromTemplate), not #instance-type',
    'BEFORE Next: [data-test=generate-vm-name-button] (Generate unique VM name)',
    'Click [data-test="wizard-next-button"] → Template catalog (E2E selectCreationMethod→generateVmName→clickNext)',
    `All templates (+ search ${templateName}); User templates if needed — Default hides custom clones`,
    `Click TILE [data-test="${templateName}"] until selected and footer Next enables (E2E selectTemplateByTestId / data-test)`,
    'Click tile [data-test=<template-name>] (e.g. rhel9-server-small — NOT data-test-id)',
    'Click [data-test="wizard-next-button"] → Customization → again → Review (never stop on catalog tile alone)',
    `Check #start-after-create-checkbox; click [data-test="create-virtual-machine"] / footer primary Create VirtualMachine (name may be generated, not only ${vmName})`,
    `Open /k8s/ns/${ns}/kubevirt.io~v1~VirtualMachine/<created>/yaml and judge Expected`,
    `Anti-dead-end: /k8s/ns/${ns}/templates/${templateName} Actions (Edit/Clone/Delete) — no Create VirtualMachine`,
  ];
}

/**
 * Full nav/interaction map for release-4.23 / CNV 4.23 (this checkout).
 * `releaseBranch` is recorded for the brief only — routes do not vary.
 */
export function resolveUiNavMap(releaseBranch?: string | null): UiNavMap {
  return {
    target: UI_NAV_TARGET,
    eraLabel: 'release-4.23 / CNV 4.23 — /vm-wizard + /templates',
    releaseBranch: releaseBranch || null,
    createVmEntry: () => '/vm-wizard',
    templatesList: (ns) => `/k8s/ns/${ns}/templates`,
    templateDetails: (ns, name) => `/k8s/ns/${ns}/templates/${name}`,
    templateDetailsSegment: 'templates',
    virtualMachinesList: (ns) => `/k8s/ns/${ns}/kubevirt.io~v1~VirtualMachine`,
    virtualMachineDetails: (ns, name) => `/k8s/ns/${ns}/kubevirt.io~v1~VirtualMachine/${name}`,
    virtualMachineYaml: (ns, name) => `/k8s/ns/${ns}/kubevirt.io~v1~VirtualMachine/${name}/yaml`,
    bootableVolumes: (ns) => `/k8s/ns/${ns}/bootablevolumes`,
    // E2E ConsoleRoutes.virtualizationMigrationsInNamespace (plugin also has /storagemigrations).
    storageMigrations: (ns) => `/k8s/ns/${ns}/virtualization-migrations`,
    checkups: (ns) => `/k8s/ns/${ns}/checkups`,
    virtualizationSettings: '/k8s/all-namespaces/virtualization-settings',
    createFromTemplateSteps,
    enablingControls: ENABLERS,
    antiTargets: [
      'Location project left as "default" (must be the brief test namespace)',
      '/k8s/ns/<ns>/vm-templates/… (main-only plugin path — use /templates on 4.23)',
      '/k8s/ns/<ns>/catalog as sole create path (prefer /vm-wizard on 4.23)',
      'templates/<name> Actions-only (no Create VirtualMachine)',
      '#instance-type when STR is Create from template',
    ],
  };
}

/** @deprecated Alias — always release-4.23 on this branch. */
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
    '## UI navigation map (release-4.23 / CNV 4.23 — this checkout src + Playwright E2E)',
    `- Target: ${map.eraLabel}`,
    `- Code ref label: ${map.releaseBranch || 'release-4.23'}`,
    `- Create VM entry: ${map.createVmEntry(ns)}`,
    `- Template list / details: ${map.templatesList(ns)} · ${map.templateDetails(ns, '<name>')}`,
    `- VM list / details: ${map.virtualMachinesList(ns)} · …/VirtualMachine/<name>`,
    `- Bootable volumes: ${map.bootableVolumes(ns)}`,
    `- Storage migrations: ${map.storageMigrations(ns)} (also /storagemigrations on some builds)`,
    `- Checkups: ${map.checkups(ns)}`,
    `- Settings: ${map.virtualizationSettings}`,
    '- Ground every click in Playwright E2E + src on THIS branch (prefer data-test from components under playwright/src/components/vm-wizard/ and tests under playwright/tests/vm-wizard/).',
    '- Always reconcile map locators with the Locator codebase self-check below (or verify_locator tool) before trusting them.',
    '',
    '### Create-from-template interaction script',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    '### E2E / src references (copy their selectors, do not invent)',
    '- playwright/src/components/vm-wizard/wizard-navigation-components.ts → clickNext / wizard-next-button',
    '- playwright/src/components/vm-wizard/wizard-deploy-review-components.ts → clickCreateVm / #start-after-create-checkbox; src Review footer data-test=create-virtual-machine',
    '- playwright/tests/vm-wizard/create-vm-wizard-from-template-customization-editing.spec.ts → fromTemplate → generateVmName → selectTemplateByTestId → clickNext×2',
    '- playwright/tests/vm-wizard/create-vm-wizard-draft-reset.spec.ts → short create-from-template Next chain',
    '',
    '### Enabling controls (when Next/Create disabled — click these, do not observe-loop)',
    ...map.enablingControls.map((c) => `- ${c}`),
    '',
    '### Anti-targets',
    ...map.antiTargets.map((a) => `- ${a}`),
    '',
    formatLocatorCodebaseCheckForPrompt(),
    '',
    'Rule: drive the live DOM for this 4.23 console. Prefer verified data-test from the self-check; fall back to visible labels from this map.',
  ].join('\n');
}

/** Assert-based self-check for release-4.23 routes. */
export function assertUiNavMapEras(): void {
  const m = resolveUiNavMap('release-4.23');
  if (m.target !== UI_NAV_TARGET) throw new Error(`ui-nav-map: target=${m.target}`);
  if (m.createVmEntry('ns') !== '/vm-wizard') {
    throw new Error(`ui-nav-map: create=${m.createVmEntry('ns')}`);
  }
  if (m.templateDetailsSegment !== 'templates') {
    throw new Error(`ui-nav-map: segment=${m.templateDetailsSegment}`);
  }
  if (m.templateDetails('ns', 't') !== '/k8s/ns/ns/templates/t') {
    throw new Error(`ui-nav-map: details=${m.templateDetails('ns', 't')}`);
  }
  if (m.storageMigrations('ns') !== '/k8s/ns/ns/virtualization-migrations') {
    throw new Error(`ui-nav-map: migrations=${m.storageMigrations('ns')}`);
  }
}

assertUiNavMapEras();
