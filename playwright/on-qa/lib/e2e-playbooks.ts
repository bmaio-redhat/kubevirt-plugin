import * as fs from 'node:fs';
import * as path from 'node:path';

import type { GithubPrDetails } from './github-client';

export interface E2ePlaybook {
  id: string;
  title: string;
  /** Console URL template supporting `<ns>` and `<name>` placeholders. */
  entryPath: string;
  /** Extra routes in this area (tabs/sub-pages). */
  routes: string[];
  /** E2E component/page-object files under `playwright/src/` to mine selectors from. */
  e2eSourceFiles: string[];
  /** Concise scripted Playwright-style interaction pattern. */
  steps: string[];
}

/** CNV-97104-shaped: Delete VM dialog owned-resources checkboxes (DV vs unowned PVC). */
export function isVmDeleteOwnedResourcesCase(text: string): boolean {
  const t = String(text || '');
  const deleteVm =
    /\b(delete\s+virtualmachine|actions?\s*[→>-]+\s*delete|delete\s+vm\b|permanently delete)\b/i.test(
      t,
    );
  const ownedDialog =
    /\b(select the resources you want to permanently delete|\(dv\)|\(pvc\)|ownerReference|pre-created\s+pvc|attach(ed)?\s+(a\s+)?(pre-created\s+)?pvc)\b/i.test(
      t,
    );
  return deleteVm && ownedDialog;
}

/**
 * Mandatory UI script for VM Delete dialog owned-resources STR.
 * PASS/FAIL only after the dialog is open and checkboxes are visible.
 */
export function formatVmDeleteOwnedResourcesGuide(options: {
  testNamespace: string;
  sampleName: string;
}): string {
  const ns = options.testNamespace || 'pw-test-ns';
  const vm = options.sampleName || 'pw-onqa-del';
  return [
    '## Mandatory UI reproduction — VM Delete owned-resources dialog (do not PASS from details page alone)',
    `Fixture: Halted seed_vm({ name: "${vm}", namespace: "${ns}", pvcDisk: true, attachStandalonePvc: true }) — Running is NOT required (avoid ErrorUnschedulable). Pre-seed may already provide both.`,
    '',
    '1) Open the Delete dialog (required before any verdict):',
    `   - goto VM details for \`${vm}\` in ${ns} (preferred over list)`,
    '   - Click Actions `[data-test="actions-dropdown"]` → Delete by visible text (details page has NO row kebab — ignore contract kebab-button)',
    '   - Wait until Delete VirtualMachine? dialog is open; snapshot `[data-test="dialog-modal"]` or `[role=dialog]`',
    '   - You MUST see: "Select the resources you want to permanently delete"',
    '2) Inspect owned vs unowned resources in the checkbox list:',
    '   - Owned DataVolume/rootdisk from the VM should appear (and be selectable if the UI offers it)',
    '   - Standalone/pre-created PVC (no ownerReference) should either be absent, greyed out/disabled, or — if selectable — actually delete when checked (per Expected)',
    '3) Judge Expected only with that dialog open:',
    '   - PASS if unowned PVC is not offered (or greyed out) OR selecting it truly deletes it',
    '   - FAIL if unowned PVC is offered as deletable but survives after confirm',
    '',
    'Leave the Delete dialog OPEN when you submit_verdict — the Evidence Critic checks live DOM for "Select the resources you want to permanently delete". Closing the dialog or staying on details with actions closed = incomplete STR.',
  ].join('\n');
}

export {
  formatBootableVolumeUploadToastGuide,
  resolveStrScope,
} from './str-scopes';

/**
 * Heavy STR (Windows evaluation ISO / virtctl DV / msiexec guest-agent) — ON_QA must simplify
 * to a seed_vm + Expected UI check (e.g. CNV-97922 Network Interfaces).
 * Not for scoped CDI upload toast / empty-sysprep UI / search exclusion tickets.
 */
export function formatSimplifiedHeavySetupGuide(options: {
  testNamespace: string;
  sampleName: string;
}): string {
  const ns = options.testNamespace || 'pw-test-ns';
  const vm = options.sampleName || 'pw-onqa-simple';
  return [
    '## Simplified setup (Windows evaluation ISO / virtctl DV / msiexec only — be creative)',
    'Only for heavy Windows guest installs. Do NOT use for CD-ROM/bootable upload toasts, empty sysprep UI, hostname modal, or VM search.',
    `1) Prefer an existing Running VM with Guest agent Connected if one is visible; else seed_vm({ name: "${vm}", namespace: "${ns}", running: true })`,
    '2) Skip Multus/Windows ISO/VirtIO install unless a one-line oc NAD apply clearly helps the Expected UI check',
    '3) Go straight to the Expected UI surface named by the bug (e.g. VM details → Network interfaces)',
    '4) Judge Expected/Actual there — PASS/FAIL on what the console shows for this simplified fixture',
    '5) In submit_verdict include: "Adjusted for cluster: simplified fixture — skipped Windows ISO / virtctl DV"',
    'Never Unable-to-test only because there is no local Windows ISO — creativity with seed_vm / existing VMs is required.',
  ].join('\n');
}

/** CNV-91198-shaped: create storage migration → cancel/delete parent → no orphans. */
export function isStorageMigrationCancelOrphanCase(text: string): boolean {
  const t = String(text || '');
  const storageMig =
    /\b(storage\s*migrations?|storagemigrations?|migrate\s+storage|migrateVMs|MultiNamespaceVirtualMachineStorageMigration)\b/i.test(
      t,
    );
  const cancelOrphan =
    /\b(delete|cancel).{0,60}(plan|migration)|orphaned?\b|ownerReferences?|Storage Migrations list\b/i.test(
      t,
    );
  return storageMig && cancelOrphan;
}

/**
 * Mandatory UI script that mirrors clear Steps to Reproduce for storage-migration
 * cancel/GC tickets (e.g. CNV-91198). Injected into the operator brief.
 */
export function formatStorageMigrationCancelGuide(options: {
  testNamespace: string;
  sampleName: string;
}): string {
  const ns = options.testNamespace || 'pw-test-ns';
  const vm = options.sampleName || 'pw-onqa-stor-mig';
  return [
    '## Mandatory UI reproduction — follow Steps to Reproduce in order (do not invent a shorter oc-only check)',
    'Fixture first: `seed_vm({ name, namespace, pvcDisk: true, running: true })` in this namespace. emptyDisk is NOT migratable. Need a destination StorageClass different from the PVC source class (pick any other SC in the wizard).',
    '',
    `1) Initiate a storage migration for VM \`${vm}\` (or the pre-seeded pvcDisk VM):`,
    `   - goto \`/k8s/ns/${ns}/kubevirt.io~v1~VirtualMachine\`, find the VM row`,
    '   - kebab `[data-test-id="kebab-button"]` → Migration menu `[data-test="migration-menu"]` → Migrate storage `[data-test="vm-action-migrate-storage"]`',
    '   - In `#virtual-machine-migration-modal`: Next → Select StorageClass (≠ source) → Next → Next until migration starts / plan is created',
    '   - If wizard shows "No migratable disks": reseed with `pvcDisk: true` and retry — never Unable-to-test for emptyDisk',
    '2) Wait for the migration plan to appear in the Storage Migrations list:',
    `   - goto \`/k8s/ns/${ns}/storagemigrations\` (or all-namespaces if needed)`,
    '   - Wait until the new plan row is visible — do NOT continue on an empty list',
    '3) Delete (cancel) the parent migration plan:',
    '   - Cancel/Delete the parent plan from the Storage Migrations list row actions (or Cancel in the wizard if still mid-flight)',
    '   - Confirm the delete/cancel',
    '4) Observe the Storage Migrations list (refresh if needed):',
    '   - PASS only if no orphaned child plans remain for that migration after cancel/delete',
    '   - FAIL if orphaned plans reappear / survive after parent delete',
    '',
    'Judge Expected on the Storage Migrations list after step 3. Do not substitute `oc get` of trigger/plan CRDs for the UI observation. Do not mark Unable-to-test after skipping plan creation.',
  ].join('\n');
}

const PLAYBOOKS: Array<{ match: RegExp; playbook: E2ePlaybook }> = [
  {
    // Prefer over generic vm-list when PR/ticket is storage-migration cancel/orphan GC
    match:
      /migrateVMs\.ts|VirtualMachineMigration\/backends\/multiNs|ownerReferences?|MultiNamespaceVirtualMachineStorageMigration|storagemigrations.*(?:cancel|delete|orphan)|storage migration trigger/i,
    playbook: {
      id: 'storage-migration-cancel-gc',
      title: 'Storage Migration Cancel / Parent-Plan GC',
      entryPath: '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine',
      routes: [
        '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine',
        '/k8s/ns/<ns>/storagemigrations',
        '/k8s/all-namespaces/storagemigrations',
      ],
      e2eSourceFiles: [
        'playwright/src/components/vm/vm-actions-storage-migration-component.ts',
        'playwright/src/components/vm/vm-list-actions-component.ts',
      ],
      steps: [
        'seed_vm({ pvcDisk: true, running: true }) in <ns> — blank DataVolume/PVC required',
        'VM list → kebab → Migration → Migrate storage → complete wizard with a destination StorageClass ≠ source until plan is created',
        'goto /k8s/ns/<ns>/storagemigrations and wait until the plan row is visible',
        'Cancel/Delete the parent plan from the list (or wizard Cancel mid-flight)',
        'Re-check Storage Migrations list: PASS if no orphans remain; FAIL if orphans reappear',
      ],
    },
  },
  {
    match: /ClusterProjectDropdown|ShowSystemNamespaces|project[-_]?dropdown|masthead/i,
    playbook: {
      id: 'masthead-project-dropdown',
      title: 'Top Masthead Project Dropdown',
      entryPath: '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine',
      routes: ['/k8s/all-namespaces/kubevirt.io~v1~VirtualMachine'],
      e2eSourceFiles: ['playwright/src/components/shared/navigation-component.ts'],
      steps: [
        'Locate the top masthead Project dropdown (button starting with "Project:" near top of page, NOT a wizard/modal Destination project dropdown)',
        'Click it to open .pf-v6-c-menu, then snapshot target ".pf-v6-c-menu" or inspect_dom ".pf-v6-c-menu"',
      ],
    },
  },
  {
    match:
      /src\/views\/virtualmachines\/wizard|vm-wizard|InstanceTypeVm|CustomizeInstanceType/i,
    playbook: {
      id: 'vm-wizard',
      title: 'Create VM Wizard (main / 5.1)',
      entryPath: '/vm-wizard',
      routes: ['/vm-wizard'],
      e2eSourceFiles: [
        'playwright/src/components/vm-wizard/vm-creation-wizard-component.ts',
        'playwright/src/components/vm-wizard/wizard-navigation-components.ts',
        'playwright/src/components/vm-wizard/wizard-deploy-review-components.ts',
        'playwright/tests/vm-wizard/create-vm-wizard-from-template.spec.ts',
        'playwright/tests/vm-wizard/create-vm-wizard-from-template-customization-editing.spec.ts',
        'playwright/tests/vm-wizard/create-vm-wizard-draft-reset.spec.ts',
      ],
      steps: [
        'goto /vm-wizard; Location → Project = test ns; #template; generate-vm-name; [data-test=wizard-next-button]',
        'All/User → TILE [data-test-id]; wizard-next-button → Customization → wizard-next-button → Review',
        '#start-after-create-checkbox → [data-test=wizard-create-button] Create VirtualMachine',
      ],
    },
  },
  {
    match:
      /src\/views\/virtualmachines\/details|VirtualMachineNavPageTitle|VirtualMachinePage|vm-detail/i,
    playbook: {
      id: 'vm-details',
      title: 'VirtualMachine Details & Tabs',
      entryPath: '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine',
      routes: [
        '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine/<name>',
        '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine/<name>/configuration',
        '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine/<name>/configuration/storage',
        '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine/<name>/configuration/network',
        '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine/<name>/metrics',
        '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine/<name>/snapshots',
        '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine/<name>/diagnostics',
      ],
      e2eSourceFiles: [
        'playwright/src/components/vm/vm-detail-component.ts',
        'playwright/src/components/vm/virtual-machine-detail-navigation-component.ts',
        'playwright/src/components/vm/virtual-machine-detail-actions-component.ts',
      ],
      steps: [
        'Seed 1 minimal pw-onqa-* VirtualMachine in <ns> via oc if none exists',
        'goto /k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine/<name> directly (or switch tab via /configuration, /metrics, etc.)',
      ],
    },
  },
  {
    match:
      /src\/views\/virtualmachines\/|VirtualMachinesList|vm-list|vmCloneDeleteActions|storagemigrations/i,
    playbook: {
      id: 'vm-list-actions',
      title: 'VirtualMachines List, TreeView & Row Actions',
      entryPath: '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine',
      routes: [
        '/k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine',
        '/k8s/all-namespaces/kubevirt.io~v1~VirtualMachine',
        '/k8s/ns/<ns>/storagemigrations',
        '/k8s/all-namespaces/storagemigrations',
      ],
      e2eSourceFiles: [
        'playwright/src/components/vm/vm-list-component.ts',
        'playwright/src/components/vm/vm-list-actions-component.ts',
        'playwright/src/components/vm/vm-actions-storage-migration-component.ts',
      ],
      steps: [
        'Seed 1 pw-onqa-* VM in <ns> via seed_vm (use pvcDisk:true + Running when STR is storage migration — emptyDisk is not migratable)',
        'goto /k8s/ns/<ns>/kubevirt.io~v1~VirtualMachine, filter by fixture name, click row kebab [data-test-id="kebab-button"], then click action menuitem',
        'For storage migration delete/GC Expected: wait until a migration plan exists and migration progresses/finishes (or cancel mid-flight when STR says cancel) before judging the Storage Migrations list',
      ],
    },
  },
  {
    match: /src\/views\/templates\/|VirtualMachineTemplate|TemplateParametersPage|templates/i,
    playbook: {
      id: 'templates',
      title: 'Templates & VirtualMachineTemplates',
      entryPath: '/k8s/ns/<ns>/vm-templates',
      routes: [
        '/k8s/ns/<ns>/vm-templates',
        '/k8s/all-namespaces/vm-templates',
        '/k8s/ns/<ns>/vm-templates/<name>',
        '/k8s/ns/<ns>/vm-templates/<name>/parameters',
        '/k8s/ns/<ns>/vm-templates/<name>/disks',
        '/k8s/ns/<ns>/vm-templates/<name>/network-interfaces',
      ],
      e2eSourceFiles: [
        'playwright/src/components/create-vm/template-components.ts',
        'playwright/src/page-objects/create-vm/template-detail-page.ts',
        'playwright/src/page-objects/create-vm/templates-page.ts',
      ],
      steps: [
        'Seed 1 OpenShift Template (template.openshift.io/v1, label template.kubevirt.io/type=vm) in <ns> via oc — include domain.cpu if STR needs vCPU inputs; do not require template.kubevirt.io CRD',
        'goto /k8s/ns/<ns>/vm-templates/<name> (plugin path — Core /templates lacks CPU|Memory Edit)',
        'Open Edit by clicking the CPU|Memory value (e.g. "2 CPU | 2 GiB Memory"), not the "CPU | Memory" label (that is help popover only)',
        'In Edit CPU | Memory modal: use spinbutton/Plus/Minus; if Add CPU/Add memory is shown, click it first then exercise inputs; judge Expected against live helper text',
      ],
    },
  },
  {
    match: /src\/views\/bootablevolumes\/|bootablevolumes|DataVolume/i,
    playbook: {
      id: 'bootablevolumes',
      title: 'Bootable Volumes',
      entryPath: '/k8s/ns/<ns>/bootablevolumes',
      routes: [
        '/k8s/ns/<ns>/bootablevolumes',
        '/k8s/all-namespaces/bootablevolumes',
        '/k8s/ns/<ns>/bootablevolumes/~new',
      ],
      e2eSourceFiles: [
        'playwright/src/components/create-vm/bootable-volumes-create-components.ts',
        'playwright/src/components/create-vm/bootable-volumes-actions-instance-components.ts',
      ],
      steps: [
        'goto /k8s/ns/<ns>/bootablevolumes (or /~new for creation flow)',
        'Use row kebab or Add volume modal to verify happy path',
      ],
    },
  },
  {
    match: /src\/views\/instancetypes\/|instancetype/i,
    playbook: {
      id: 'instancetypes',
      title: 'InstanceTypes',
      entryPath: '/k8s/all-namespaces/virtualmachineclusterinstancetypes',
      routes: [
        '/k8s/all-namespaces/virtualmachineclusterinstancetypes',
        '/k8s/ns/<ns>/virtualmachineinstancetypes',
      ],
      e2eSourceFiles: [
        'playwright/src/components/create-vm/instance-type-customize-wizard-component.ts',
        'playwright/src/page-objects/create-vm/instance-types-page.ts',
      ],
      steps: [
        'goto /k8s/all-namespaces/virtualmachineclusterinstancetypes (or /k8s/ns/<ns>/virtualmachineinstancetypes)',
      ],
    },
  },
  {
    match: /src\/views\/checkups\/|checkups/i,
    playbook: {
      id: 'checkups',
      title: 'Virtualization Checkups',
      entryPath: '/k8s/ns/<ns>/checkups',
      routes: [
        '/k8s/ns/<ns>/checkups',
        '/k8s/all-namespaces/checkups',
        '/k8s/ns/<ns>/checkups/storage/form',
        '/k8s/ns/<ns>/checkups/self-validation/form',
      ],
      e2eSourceFiles: ['playwright/src/page-objects/cluster/checkups-page.ts'],
      steps: ['goto /k8s/ns/<ns>/checkups and verify tabs/forms directly'],
    },
  },
  {
    match: /src\/views\/settings\/|src\/views\/clusteroverview\/|virtualization-settings|overview/i,
    playbook: {
      id: 'settings-overview',
      title: 'Virtualization Overview & Settings',
      entryPath: '/k8s/all-namespaces/virtualization-settings/cluster',
      routes: [
        '/k8s/all-namespaces/virtualization-settings/cluster',
        '/k8s/all-namespaces/virtualization-settings/user',
        '/k8s/all-namespaces/virtualization-settings/features',
        '/k8s/all-namespaces/virtualization-settings/recommended',
        '/k8s/all-namespaces/virtualization-overview',
      ],
      e2eSourceFiles: [
        'playwright/src/components/overview/overview-settings-component.ts',
        'playwright/src/components/overview/overview-dashboard-component.ts',
        'playwright/src/components/settings/recommended-capabilities-component.ts',
      ],
      steps: [
        'goto /k8s/all-namespaces/virtualization-settings/cluster (or /user, /features, /recommended, or virtualization-overview)',
      ],
    },
  },
  {
    match: /src\/views\/vmnetworks\/|src\/views\/migrations\/|migrationpolicies/i,
    playbook: {
      id: 'networking-migrations',
      title: 'VM Networks & Migration Policies',
      entryPath: '/k8s/all-namespaces/migrations.kubevirt.io~v1alpha1~MigrationPolicy',
      routes: [
        '/k8s/ns/<ns>/vmnetworks',
        '/k8s/all-namespaces/migrations.kubevirt.io~v1alpha1~MigrationPolicy',
      ],
      e2eSourceFiles: ['playwright/src/page-objects/cluster/migration-policies-page.ts'],
      steps: ['goto the exact resource list route and verify table/actions'],
    },
  },
];

function extractE2eSelectors(relPaths: string[], limit = 12): string[] {
  const selectors = new Set<string>();
  const repoRoot = process.cwd();
  for (const rel of relPaths) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    let text = '';
    try {
      text = fs.readFileSync(abs, 'utf-8').slice(0, 24_000);
    } catch {
      continue;
    }
    const testIdRe = /(?:getByTestId|testId)\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = testIdRe.exec(text)) && selectors.size < limit) {
      selectors.add(`[data-test="${m[1]}"]`);
    }
    const attrRe = /\[data-test(?:-id)?=["']([^"']+)["']\]/g;
    while ((m = attrRe.exec(text)) && selectors.size < limit) {
      selectors.add(m[0]);
    }
    if (selectors.size >= limit) break;
  }
  return [...selectors];
}

export function resolveE2ePlaybook(options: {
  prs: GithubPrDetails[];
  title?: string;
  testNamespace: string;
}): {
  playbook: E2ePlaybook | null;
  entryUrlPath: string | null;
  selectors: string[];
  formattedBlock: string;
} {
  const haystack = [
    options.title || '',
    ...options.prs.flatMap((p) => [p.title, ...(p.files || [])]),
  ].join('\n');

  const matched = PLAYBOOKS.find((p) => p.match.test(haystack))?.playbook || null;
  if (!matched) {
    return { playbook: null, entryUrlPath: null, selectors: [], formattedBlock: '' };
  }

  const ns = options.testNamespace || 'pw-test-ns';
  const entryUrlPath = matched.entryPath.replace(/<ns>/g, ns);
  const routes = matched.routes.map((r) => r.replace(/<ns>/g, ns));
  const selectors = extractE2eSelectors(matched.e2eSourceFiles);

  const lines = [
    `## Scripted E2E Playbook (${matched.title})`,
    `- Pre-verified entry route: ${entryUrlPath}`,
    `- Related console routes: ${routes.join(' | ')}`,
    ...(selectors.length
      ? [
          `- Real E2E selectors (from ${matched.e2eSourceFiles
            .map((f) => path.basename(f))
            .join(', ')}): ${selectors.join(', ')}`,
        ]
      : []),
    '- Scripted flow:',
    ...matched.steps.map((s, i) => `  ${i + 1}. ${s.replace(/<ns>/g, ns)}`),
  ];

  return {
    playbook: matched,
    entryUrlPath,
    selectors,
    formattedBlock: lines.join('\n'),
  };
}
