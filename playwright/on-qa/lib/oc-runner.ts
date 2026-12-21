import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** First-token verbs the agent may run via oc. */
const ALLOWED_VERBS = new Set([
  'get',
  'describe',
  'apply',
  'create',
  'patch',
  'label',
  'annotate',
  'wait',
  'expose',
  'set',
  'replace',
  'rollout',
  'logs',
  'explain',
  'api-resources',
  'api-versions',
  'whoami',
  'status',
  'scale',
  'new-project', // create OpenShift project/namespace for fixtures
  'delete', // narrowed by blocked patterns below
]);

// Allow create namespace/project; still block deleting them and other destructive ops.
// Allow adm policy add-/remove- so non-priv STR can shape RBAC via kubeadmin oc.
const BLOCKED =
  /\b(delete\s+(project|namespace|ns|node|nodes|clusterrole|clusterrolebinding)s?\b|delete\b[^\n]*\s(-A|--all-namespaces)\b|drain\b|cordon\b|uncordon\b|logout\b|config\s+set\b|adm\s+(?!policy\s+(?:add-|remove-))|exec\b|debug\b|rsh\b|cp\b|port-forward\b|proxy\b|delete\b[^\n]*\s--all\b)/i;

const SHELL_META = /[;&|`$()<>]|\$\(|`/;

export const ON_QA_LABEL = 'ai-on-qa';
export const ON_QA_RUN_LABEL = 'ai-on-qa-run';

/** Resource kinds swept one-by-one by label (skip kinds the cluster may not have). */
const CLEANUP_KINDS = [
  'configmap',
  'secret',
  'persistentvolumeclaim',
  'datavolume',
  'virtualmachine',
  'virtualmachineinstance',
  'virtualmachineinstancemigration',
  'virtualmachineinstancetype',
  'virtualmachinepreference',
  'virtualmachinetemplate',
  'template', // template.openshift.io/v1 (Create-from-template STR)
  'migrationpolicy',
  'job',
  'pod',
  'service',
  'route',
  'deployment',
  'rolebinding',
];

const SKIP_TRACK_KINDS = /^(namespace|project|ns)\//;

export type TrackedResource = {
  reference: string;
  namespace?: string;
};

export function assertOcAllowed(args: string): void {
  const trimmed = args.trim().replace(/^oc\s+/i, '');
  if (!trimmed) throw new Error('oc args are empty');
  if (SHELL_META.test(trimmed)) {
    throw new Error('oc args must not contain shell metacharacters');
  }
  if (/\s--kubeconfig\b/i.test(trimmed)) {
    throw new Error('oc --kubeconfig override is not allowed');
  }
  if (BLOCKED.test(trimmed)) {
    throw new Error(`oc command blocked for safety: ${trimmed}`);
  }
  const verb = trimmed.split(/\s+/)[0]?.toLowerCase();
  if (!verb || !ALLOWED_VERBS.has(verb)) {
    throw new Error(
      `oc verb "${verb || ''}" is not allowed (allowed: ${[...ALLOWED_VERBS].join(', ')})`,
    );
  }
}

/** Split on whitespace while keeping simple double-quoted tokens. */
export function tokenizeOcArgs(args: string): string[] {
  const trimmed = args.trim().replace(/^oc\s+/i, '');
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed))) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

export function extractNamespace(args: string | undefined): string | undefined {
  if (!args) return undefined;
  const m = args.match(/(?:^|\s)(?:-n|--namespace)(?:=|\s+)(\S+)/);
  return m?.[1];
}

/** Parse `oc apply/create` lines like `configmap/foo created`. */
export function parseOcMutationOutput(output: string): string[] {
  const refs: string[] = [];
  for (const line of output.split('\n')) {
    const m = line.trim().match(/^([\w.]+\/[\w.-]+)\s+(created|configured|unchanged)/i);
    if (m) refs.push(m[1]);
  }
  return refs;
}

/**
 * Inject ai-on-qa labels under metadata for each YAML document (best-effort, no full parser).
 */
export function injectOnQaLabels(yaml: string, ticketKey: string, runId: string): string {
  const labelBlock = [
    '  labels:',
    `    ${ON_QA_LABEL}: ${JSON.stringify(ticketKey)}`,
    `    ${ON_QA_RUN_LABEL}: ${JSON.stringify(runId)}`,
  ].join('\n');

  return yaml
    .split(/^---\s*$/m)
    .map((doc) => {
      const d = doc.trimEnd();
      if (!d.trim()) return doc;
      if (new RegExp(`^\\s*${ON_QA_LABEL}\\s*:`, 'm').test(d)) return doc;

      if (/^\s*labels:\s*$/m.test(d) || /^\s*labels:\s*\{/m.test(d)) {
        return d.replace(
          /^(\s*)labels:\s*$/m,
          `$1labels:\n$1  ${ON_QA_LABEL}: ${JSON.stringify(
            ticketKey,
          )}\n$1  ${ON_QA_RUN_LABEL}: ${JSON.stringify(runId)}`,
        );
      }
      if (/^\s*metadata:\s*$/m.test(d)) {
        return d.replace(/^(\s*)metadata:\s*$/m, `$1metadata:\n${labelBlock}`);
      }
      // Fallback: prepend a comment so apply still works; labeling happens post-apply
      return doc;
    })
    .join('\n---\n');
}

function execOc(argv: string[], timeoutMs: number): string {
  try {
    return execFileSync('oc', argv, {
      encoding: 'utf-8',
      timeout: timeoutMs,
      env: process.env,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const error = err as { stderr?: string; stdout?: string; message: string };
    return `Error: ${error.stderr || error.stdout || error.message}`;
  }
}

const MUTATING_VERBS = new Set([
  'apply',
  'create',
  'replace',
  'patch',
  'label',
  'annotate',
  'expose',
  'set',
  'scale',
]);

function normalizeSweepKind(reference: string): string | null {
  const head = reference.split('/')[0]?.split('.')[0]?.toLowerCase();
  if (!head) return null;
  if (CLEANUP_KINDS.includes(head)) return head;
  // Common short aliases
  const aliasMap: Record<string, string> = {
    cm: 'configmap',
    pvc: 'persistentvolumeclaim',
    dv: 'datavolume',
    vm: 'virtualmachine',
    vmi: 'virtualmachineinstance',
    vmim: 'virtualmachineinstancemigration',
    vmt: 'virtualmachinetemplate',
    svc: 'service',
    deploy: 'deployment',
  };
  return aliasMap[head] || null;
}

/** True when `oc get <ref>` succeeds (resource exists). */
export function ocResourceExists(reference: string, namespace?: string): boolean {
  const argv = ['get', reference, '-o', 'name'];
  if (namespace) argv.push('-n', namespace);
  const out = execOc(argv, 20_000);
  return Boolean(out) && !out.startsWith('Error:') && !/NotFound/i.test(out);
}

/**
 * Run authenticated `oc` (same KUBECONFIG / login as Playwright E2E).
 * Optional yaml → `oc apply -f <tempfile>`.
 */
export function runOc(options: {
  args?: string;
  yaml?: string;
  timeoutMs?: number;
  /** When set, YAML gets ai-on-qa labels and mutations are returned for cleanup tracking. */
  track?: { ticketKey: string; runId: string };
}): { output: string; tracked: TrackedResource[]; mutated: boolean } {
  const timeout = options.timeoutMs ?? 60_000;
  const tracked: TrackedResource[] = [];
  const yamlNsMatch = options.yaml?.match(/^\s*namespace:\s*["']?([a-z0-9-]+)["']?/m);
  const nsFromArgs = extractNamespace(options.args) || yamlNsMatch?.[1];

  if (options.yaml?.trim()) {
    const tmp = path.join(
      os.tmpdir(),
      `on-qa-oc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.yaml`,
    );
    fs.writeFileSync(tmp, options.yaml, 'utf-8');
    try {
      const argv = ['apply', '-f', tmp];
      if (nsFromArgs) argv.push('-n', nsFromArgs);
      assertOcAllowed(argv.join(' '));
      const output = execOc(argv, timeout);
      const ok = !output.startsWith('Error:');
      if (ok) {
        for (const reference of parseOcMutationOutput(output)) {
          if (!SKIP_TRACK_KINDS.test(reference)) {
            tracked.push({ reference, namespace: nsFromArgs });
          }
        }
      }
      return { output, tracked, mutated: ok };
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }

  const args = options.args || '';
  assertOcAllowed(args);
  const argv = tokenizeOcArgs(args);
  const verb = argv[0]?.toLowerCase() || '';

  // Soft-delete: never fail the agent on already-gone resources
  if (verb === 'delete' && !argv.some((t) => t === '--ignore-not-found')) {
    argv.push('--ignore-not-found');
  }

  const output = execOc(argv, timeout);
  const ok = !output.startsWith('Error:');
  if (options.track && ok && (verb === 'apply' || verb === 'create' || verb === 'replace')) {
    for (const reference of parseOcMutationOutput(output)) {
      if (!SKIP_TRACK_KINDS.test(reference)) {
        tracked.push({ reference, namespace: nsFromArgs });
      }
    }
  }
  return { output, tracked, mutated: ok && MUTATING_VERBS.has(verb) };
}

function labelTracked(resources: TrackedResource[], ticketKey: string, runId: string): void {
  for (const r of resources) {
    const argv = [
      'label',
      r.reference,
      `${ON_QA_LABEL}=${ticketKey}`,
      `${ON_QA_RUN_LABEL}=${runId}`,
      '--overwrite',
    ];
    if (r.namespace) argv.push('-n', r.namespace);
    try {
      assertOcAllowed(argv.join(' '));
      execOc(argv, 30_000);
    } catch {
      /* best effort */
    }
  }
}

/** Tracks create/apply resources for a single validation run and deletes them afterward. */
export class OcCleanupTracker {
  readonly runId: string;
  private readonly resources: TrackedResource[] = [];
  private readonly touchedKinds = new Set<string>();
  private dirty = false;
  private untrackedMutation = false;

  constructor(readonly ticketKey: string) {
    this.runId = `${ticketKey.toLowerCase()}-${Date.now()}`;
  }

  hasDirtyState(): boolean {
    return this.dirty;
  }

  /** Human-readable list of fixtures already seeded in this run for segment handoffs. */
  describeResources(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const r of this.resources) {
      const label = r.namespace ? `${r.reference} (ns: ${r.namespace})` : r.reference;
      if (seen.has(label)) continue;
      seen.add(label);
      out.push(label);
    }
    return out;
  }

  run(options: { args?: string; yaml?: string; timeoutMs?: number }): string {
    const { output, tracked, mutated } = runOc({
      ...options,
      track: { ticketKey: this.ticketKey, runId: this.runId },
    });
    if (tracked.length) {
      this.dirty = true;
      this.resources.push(...tracked);
      for (const r of tracked) {
        const k = normalizeSweepKind(r.reference);
        if (k) {
          this.touchedKinds.add(k);
          if (k === 'virtualmachine') {
            this.touchedKinds.add('virtualmachineinstance');
            this.touchedKinds.add('datavolume');
            this.touchedKinds.add('persistentvolumeclaim');
          }
        } else {
          this.untrackedMutation = true;
        }
      }
      labelTracked(tracked, this.ticketKey, this.runId);
    } else if (mutated) {
      this.dirty = true;
      this.untrackedMutation = true;
    }
    return output;
  }

  /** Delete resources created/applied during this run. Returns false if nothing needed cleanup. */
  cleanup(onEvent?: (msg: string) => void): boolean {
    if (!this.dirty) return false;
    const log = onEvent || (() => undefined);

    // Reverse order of creation — only delete what still exists
    for (const r of [...this.resources].reverse()) {
      if (SKIP_TRACK_KINDS.test(r.reference)) continue;
      if (!ocResourceExists(r.reference, r.namespace)) {
        log(`oc cleanup skip (missing): ${r.reference}`);
        continue;
      }
      const argv = ['delete', r.reference, '--ignore-not-found', '--wait=false'];
      if (r.namespace) argv.push('-n', r.namespace);
      try {
        assertOcAllowed(argv.join(' '));
        const out = execOc(argv, 60_000);
        log(`oc cleanup ${r.reference}${r.namespace ? ` -n ${r.namespace}` : ''}: ${out || 'ok'}`);
      } catch (err) {
        log(`oc cleanup failed for ${r.reference}: ${(err as Error).message}`);
      }
    }

    // Sweep only kinds touched in this run (fallback to full list only on unparsed YAML mutation)
    const kindsToSweep = this.untrackedMutation ? CLEANUP_KINDS : [...this.touchedKinds];
    for (const kind of kindsToSweep) {
      const sweep = [
        'delete',
        kind,
        '-A',
        '-l',
        `${ON_QA_RUN_LABEL}=${this.runId}`,
        '--ignore-not-found',
        '--wait=false',
      ];
      const out = execOc(sweep, 60_000);
      if (out && !out.startsWith('Error:') && !/No resources found/i.test(out)) {
        log(`oc label-sweep ${kind}: ${out}`);
      }
    }

    this.resources.length = 0;
    this.touchedKinds.clear();
    this.untrackedMutation = false;
    this.dirty = false;
    return true;
  }
}

/** StorageClass names available for migration wizard destination selection. */
export function listStorageClassNames(): string[] {
  const out = execOc(['get', 'sc', '-o', 'jsonpath={.items[*].metadata.name}'], 15_000);
  if (!out || out.startsWith('Error:')) return [];
  return out
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Storage migration / migrate-storage STR needs a PVC/DataVolume disk — emptyDisk is not migratable. */
export function needsPvcBackedVm(text: string): boolean {
  return /\b(storage\s*migrations?|storagemigrations?|migrate\s+storage|migratable\s+disks?|MultiNamespaceVirtualMachineStorageMigration\w*|VirtualMachineStorageMigrationPlan|migplan)\b/i.test(
    text,
  );
}

/**
 * STR that needs a Running VM (guest agent / Network Interfaces / consoles / live migrate).
 * Halted is fine for Delete-dialog / empty-sysprep / CD-ROM attach UI — those are excluded by callers.
 */
export function needsRunningVm(text: string): boolean {
  const t = String(text || '');
  if (
    /\b(running:\s*true|running\s+vm|vnc(?:\s+console)?|serial\s+console|live\s+migrat|guest\s+agent|qemu-ga)\b/i.test(
      t,
    )
  ) {
    return true;
  }
  // Networking Expected (guest IPs, NICs, Multus/NAD) is unavailable while Halted.
  return /\b(network\s*interfaces?|secondary\s+nics?|multus|sriov|networkattachmentdefinition|\bnads?\b|bridge[\s-]?(br\d+|network)|configuration\/network|guest\s+ip|interfaces?\s+tab)\b/i.test(
    t,
  );
}

/** Live or storage migration flows — wait for plan progress/finish when Expected depends on it. */
export function needsMigrationAwareWait(text: string): boolean {
  return (
    needsPvcBackedVm(text) ||
    /\b(live\s*migrations?|virtualmachineinstancemigration|migrate\s+(the\s+)?vm)\b/i.test(text) ||
    /\bmigration\b.{0,40}\b(plan|wizard|cancel|delete|finish|complete|progress|in progress)\b/i.test(
      text,
    )
  );
}

/**
 * Deterministically create a minimal schema-valid VirtualMachine (`runStrategy: Halted` by default),
 * verify it exists via `oc get`, and return its exact console route.
 * Set `pvcDisk: true` for a blank DataVolume root disk. Pass `running: true` separately when
 * the guest must start (storage migration) — pvcDisk alone stays Halted (Delete-dialog STR).
 */
export function seedMinimalVm(options: {
  name: string;
  namespace: string;
  running?: boolean;
  /** Blank DataVolume/PVC root disk (storage migration / owned-DV delete dialog). Does not imply running. */
  pvcDisk?: boolean;
  tracker?: OcCleanupTracker;
}): { ok: boolean; output: string; consolePath: string } {
  const { name, namespace, tracker } = options;
  const pvcDisk = Boolean(options.pvcDisk);
  const running = Boolean(options.running);
  const consolePath = `/k8s/ns/${namespace}/kubevirt.io~v1~VirtualMachine/${name}`;
  const dvName = `${name}-rootdisk`;

  const nsCheck = execOc(['get', 'namespace', namespace, '-o', 'name'], 10_000);
  if (!nsCheck || nsCheck.startsWith('Error:')) {
    execOc(['new-project', namespace, `--display-name=${namespace}`], 20_000);
  }

  const volume = pvcDisk
    ? { name: 'rootdisk', dataVolume: { name: dvName } }
    : { name: 'rootdisk', emptyDisk: { capacity: '1Gi' } };

  const manifestObj: Record<string, unknown> = {
    apiVersion: 'kubevirt.io/v1',
    kind: 'VirtualMachine',
    metadata: {
      name,
      namespace,
      labels: { app: name },
    },
    spec: {
      runStrategy: running ? 'Always' : 'Halted',
      ...(pvcDisk
        ? {
            dataVolumeTemplates: [
              {
                metadata: { name: dvName },
                spec: {
                  source: { blank: {} },
                  storage: {
                    accessModes: ['ReadWriteOnce'],
                    resources: { requests: { storage: '1Gi' } },
                  },
                },
              },
            ],
          }
        : {}),
      template: {
        metadata: {
          labels: { 'kubevirt.io/domain': name },
        },
        spec: {
          domain: {
            cpu: { cores: 1, sockets: 1, threads: 1 },
            memory: { guest: '1Gi' },
            devices: {
              disks: [{ name: 'rootdisk', disk: { bus: 'virtio' }, bootOrder: 1 }],
              interfaces: [{ name: 'default', masquerade: {} }],
            },
          },
          networks: [{ name: 'default', pod: {} }],
          terminationGracePeriodSeconds: 0,
          volumes: [volume],
        },
      },
    },
  };

  const manifest = JSON.stringify(manifestObj);

  const applyOut = tracker
    ? tracker.run({ args: `-n ${namespace}`, yaml: manifest })
    : runOc({ args: `-n ${namespace}`, yaml: manifest }).output;

  if (applyOut.startsWith('Error:')) {
    return { ok: false, output: applyOut, consolePath };
  }

  const verifyOut = execOc(['get', 'vm', name, '-n', namespace, '-o', 'name'], 15_000);
  if (!verifyOut || verifyOut.startsWith('Error:')) {
    return {
      ok: false,
      output: `Error: VM ${name} not found after apply: ${verifyOut}`,
      consolePath,
    };
  }

  if (pvcDisk) {
    const dvWait = execOc(
      ['wait', `datavolume/${dvName}`, '-n', namespace, '--for=condition=Ready', '--timeout=180s'],
      185_000,
    );
    const dvOk = Boolean(dvWait) && !dvWait.startsWith('Error:');
    if (!dvOk) {
      // PVC Bound is enough for migratable disks even if DV Ready lags
      const pvcWait = execOc(
        [
          'wait',
          `pvc/${dvName}`,
          '-n',
          namespace,
          '--for=jsonpath={.status.phase}=Bound',
          '--timeout=60s',
        ],
        65_000,
      );
      if (!pvcWait || pvcWait.startsWith('Error:')) {
        return {
          ok: false,
          output: `Error: DataVolume/PVC ${dvName} not Bound/Ready for storage migration: ${dvWait} | ${pvcWait}`,
          consolePath,
        };
      }
    }
  }

  if (running) {
    const waitTimeout = pvcDisk ? '180s' : '90s';
    const waitMs = pvcDisk ? 185_000 : 95_000;
    const waitOut = execOc(
      ['wait', `vm/${name}`, '-n', namespace, `--for=condition=Ready`, `--timeout=${waitTimeout}`],
      waitMs,
    );
    const ready = Boolean(waitOut) && !waitOut.startsWith('Error:');
    // Storage migration needs Bound PVC + Running/Starting VMI; blank-disk guests often never hit Ready.
    if (!ready && pvcDisk) {
      const statusOut = execOc(
        ['get', 'vm', name, '-n', namespace, '-o', 'jsonpath={.status.printableStatus}'],
        10_000,
      );
      const status = (statusOut || '').trim();
      const runningEnough = /^(Running|Starting)$/i.test(status);
      return {
        ok: runningEnough,
        output: runningEnough
          ? `${applyOut} (pvcDisk Bound; printableStatus=${status}; Ready wait: ${waitOut})`
          : `Error: VM ${name} not Running after PVC seed (status=${
              status || 'unknown'
            }): ${waitOut}`,
        consolePath,
      };
    }
    return {
      ok: ready,
      output: ready
        ? `${applyOut}${pvcDisk ? ' (pvcDisk Bound)' : ''} (Ready: ${waitOut})`
        : `Error: VM ${name} did not become Ready within ${waitTimeout}: ${waitOut}`,
      consolePath,
    };
  }

  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let printableStatus = '';
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const out = execOc(
      ['get', 'vm', name, '-n', namespace, '-o', 'jsonpath={.status.printableStatus}'],
      10_000,
    );
    if (out && !out.startsWith('Error:')) {
      printableStatus = out.trim();
      break;
    }
    Atomics.wait(sleeper, 0, 0, 1_000);
  }

  return {
    ok: true,
    output: `${applyOut} (status: ${printableStatus || 'Halted'})`,
    consolePath,
  };
}

/** Create a Bound blank PVC (no ownerReference) for VM delete-dialog owned-resources STR. */
export function seedBlankPvc(options: {
  name: string;
  namespace: string;
  size?: string;
  tracker?: OcCleanupTracker;
}): { ok: boolean; output: string } {
  const { name, namespace, size = '1Gi', tracker } = options;
  const manifest = JSON.stringify({
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: { name, namespace, labels: { app: name } },
    spec: {
      accessModes: ['ReadWriteOnce'],
      resources: { requests: { storage: size } },
    },
  });
  const applyOut = tracker
    ? tracker.run({ args: `-n ${namespace}`, yaml: manifest })
    : runOc({ args: `-n ${namespace}`, yaml: manifest }).output;
  if (applyOut.startsWith('Error:')) return { ok: false, output: applyOut };

  const waitOut = execOc(
    [
      'wait',
      `pvc/${name}`,
      '-n',
      namespace,
      '--for=jsonpath={.status.phase}=Bound',
      '--timeout=120s',
    ],
    125_000,
  );
  const ok = Boolean(waitOut) && !waitOut.startsWith('Error:');
  return {
    ok,
    output: ok ? `${applyOut} (Bound)` : `Error: PVC ${name} not Bound: ${waitOut}`,
  };
}

/** Attach an existing PVC to a VM as a data disk (no ownerReference on the PVC). */
export function attachPvcDiskToVm(options: {
  vmName: string;
  namespace: string;
  pvcName: string;
  diskName?: string;
  tracker?: OcCleanupTracker;
}): { ok: boolean; output: string } {
  const { vmName, namespace, pvcName, tracker } = options;
  const diskName = options.diskName || `${pvcName}-disk`;
  const patch = JSON.stringify([
    {
      op: 'add',
      path: '/spec/template/spec/domain/devices/disks/-',
      value: { name: diskName, disk: { bus: 'virtio' } },
    },
    {
      op: 'add',
      path: '/spec/template/spec/volumes/-',
      value: {
        name: diskName,
        persistentVolumeClaim: { claimName: pvcName },
      },
    },
  ]);
  const argv = ['patch', `vm/${vmName}`, '-n', namespace, '--type=json', `-p=${patch}`];
  const out = tracker
    ? tracker.run({ args: argv.join(' ') })
    : runOc({ args: argv.join(' ') }).output;
  if (out.startsWith('Error:')) return { ok: false, output: out };
  return { ok: true, output: `${out} (attached ${pvcName} as ${diskName})` };
}

type NestedVmInTemplate = {
  kind?: string;
  spec?: {
    running?: unknown;
    runStrategy?: string;
    [k: string]: unknown;
  };
};

function scrubTemplateMetadata(
  meta: Record<string, unknown> | undefined,
  name: string,
  namespace: string,
  displayName: string,
): Record<string, unknown> {
  const labels: Record<string, string> = {
    ...((meta?.labels as Record<string, string>) || {}),
    'template.kubevirt.io/type': 'vm',
    'template.kubevirt.io/provider': 'on-qa',
  };
  // Drop Red Hat "default variant" / base markers so the clone appears under
  // User templates and is not treated as a common/default catalog tile.
  delete labels['template.kubevirt.io/default-os-variant'];
  delete labels['template.kubevirt.io/version'];
  const annotations = {
    ...((meta?.annotations as Record<string, string>) || {}),
    'openshift.io/display-name': displayName,
    'template.kubevirt.io/provider': 'on-qa',
    description: `ON_QA clone of existing template with runStrategy=Always (${displayName})`,
  };
  delete (annotations as Record<string, string>)['template.openshift.io/bindable'];
  return { name, namespace, labels, annotations };
}

/** Prefer a small Fedora/CentOS/RHEL common template from the openshift namespace. */
function pickExistingVmTemplateSource(): { name: string; namespace: string } | null {
  const namespaces = ['openshift', 'openshift-cnv', 'openshift-virtualization-os-images'];
  const prefer =
    /(?:fedora|centos-stream9|centos-stream10|rhel9|rhel-9).*(?:tiny|small)|(?:tiny|small).*(?:fedora|centos|rhel)/i;
  const fallbackOs = /fedora|centos-stream9|centos-stream10|rhel9|rhel-9/i;

  for (const ns of namespaces) {
    const listed = execOc(
      [
        'get',
        'templates',
        '-n',
        ns,
        '-l',
        'template.kubevirt.io/type=base',
        '-o',
        'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}',
      ],
      45_000,
    );
    if (!listed || listed.startsWith('Error:')) continue;
    const names = listed
      .split('\n')
      .map((n) => n.trim())
      .filter(Boolean);
    const preferred = names.find((n) => prefer.test(n)) || names.find((n) => fallbackOs.test(n));
    if (preferred) return { name: preferred, namespace: ns };
    if (names[0]) return { name: names[0], namespace: ns };
  }
  return null;
}

function setNestedVmRunStrategy(objects: NestedVmInTemplate[], runStrategy: string): number {
  let patched = 0;
  for (const obj of objects) {
    if (obj?.kind !== 'VirtualMachine' || !obj.spec) continue;
    delete obj.spec.running;
    obj.spec.runStrategy = runStrategy;
    patched += 1;
  }
  return patched;
}

function pollTemplateRunStrategy(
  name: string,
  namespace: string,
  expectStrategy: string,
  timeoutMs = 90_000,
): { ok: boolean; detail: string } {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const raw = execOc(['get', 'template', name, '-n', namespace, '-o', 'json'], 20_000);
    if (raw && !raw.startsWith('Error:')) {
      try {
        const tmpl = JSON.parse(raw) as { objects?: NestedVmInTemplate[] };
        const vm = (tmpl.objects || []).find((o) => o.kind === 'VirtualMachine');
        const got = vm?.spec?.runStrategy || '';
        last = got || '(missing)';
        if (got === expectStrategy) {
          return { ok: true, detail: `template ready; nested runStrategy=${got}` };
        }
      } catch (err) {
        last = (err as Error).message || String(err);
      }
    } else {
      last = raw || 'not found';
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
  }
  return {
    ok: false,
    detail: `timed out waiting for runStrategy=${expectStrategy} (last=${last})`,
  };
}

/**
 * STR setup for Create-from-template / RunStrategy bugs (CNV-103094):
 * 1) OC-clone an existing cluster VM template into the test namespace
 * 2) Set nested VM runStrategy=Always (drop deprecated spec.running)
 * 3) Poll until the template is gettable with that strategy
 * UI then only: create-from-template → Start after creation → judge runStrategy on the VM.
 */
export function seedVmTemplate(options: {
  name: string;
  namespace: string;
  /** Nested VM runStrategy after clone (default Always). */
  runStrategy?: 'Always' | 'Halted' | 'Manual' | 'RerunOnFailure';
  displayName?: string;
  tracker?: OcCleanupTracker;
  /** Template details console path (main: /templates/…). */
  consolePath?: string;
}): { ok: boolean; output: string; consolePath: string } {
  const { name, namespace, tracker } = options;
  const runStrategy = options.runStrategy || 'Always';
  const displayName = options.displayName || `ON_QA ${name}`;
  const consolePath = options.consolePath || `/k8s/ns/${namespace}/templates/${name}`;

  const nsCheck = execOc(['get', 'namespace', namespace, '-o', 'name'], 10_000);
  if (!nsCheck || nsCheck.startsWith('Error:')) {
    execOc(['new-project', namespace, `--display-name=${namespace}`], 20_000);
  }

  const source = pickExistingVmTemplateSource();
  if (!source) {
    return {
      ok: false,
      output:
        'Error: no existing base VM Template found in openshift/openshift-cnv — cannot clone for STR step 1',
      consolePath,
    };
  }

  const raw = execOc(
    ['get', 'template', source.name, '-n', source.namespace, '-o', 'json'],
    60_000,
  );
  if (!raw || raw.startsWith('Error:')) {
    return {
      ok: false,
      output: `Error: failed to get source template ${source.namespace}/${source.name}: ${raw}`,
      consolePath,
    };
  }

  let tmpl: Record<string, unknown>;
  try {
    tmpl = JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    return {
      ok: false,
      output: `Error: invalid template JSON from ${source.namespace}/${source.name}: ${
        (err as Error).message
      }`,
      consolePath,
    };
  }

  tmpl.apiVersion = 'template.openshift.io/v1';
  tmpl.kind = 'Template';
  tmpl.metadata = scrubTemplateMetadata(
    tmpl.metadata as Record<string, unknown>,
    name,
    namespace,
    displayName,
  );
  const objects = (Array.isArray(tmpl.objects) ? tmpl.objects : []) as NestedVmInTemplate[];
  const patched = setNestedVmRunStrategy(objects, runStrategy);
  if (patched === 0) {
    return {
      ok: false,
      output: `Error: source template ${source.namespace}/${source.name} has no VirtualMachine objects to patch`,
      consolePath,
    };
  }
  tmpl.objects = objects;

  const applyOut = tracker
    ? tracker.run({ args: `-n ${namespace}`, yaml: JSON.stringify(tmpl) })
    : runOc({ args: `-n ${namespace}`, yaml: JSON.stringify(tmpl) }).output;

  if (applyOut.startsWith('Error:')) {
    return { ok: false, output: applyOut, consolePath };
  }

  const ready = pollTemplateRunStrategy(name, namespace, runStrategy, 90_000);
  if (!ready.ok) {
    return {
      ok: false,
      output: `Error: cloned template not ready — ${ready.detail}`,
      consolePath,
    };
  }

  return {
    ok: true,
    output:
      `cloned ${source.namespace}/${source.name} → ${namespace}/${name}; ` +
      `set runStrategy=${runStrategy}; ${ready.detail}`,
    consolePath,
  };
}
