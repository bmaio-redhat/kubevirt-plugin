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
const BLOCKED =
  /\b(delete\s+(project|namespace|ns|node|nodes|clusterrole|clusterrolebinding)s?\b|delete\b[^\n]*\s(-A|--all-namespaces)\b|drain\b|cordon\b|uncordon\b|logout\b|config\s+set\b|adm\s+(?!policy\s+add-)|exec\b|debug\b|rsh\b|cp\b|port-forward\b|proxy\b|delete\b[^\n]*\s--all\b)/i;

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
}): { output: string; tracked: TrackedResource[] } {
  const timeout = options.timeoutMs ?? 60_000;
  const tracked: TrackedResource[] = [];
  const nsFromArgs = extractNamespace(options.args);

  if (options.yaml?.trim()) {
    let yaml = options.yaml;
    if (options.track) {
      yaml = injectOnQaLabels(yaml, options.track.ticketKey, options.track.runId);
    }
    const tmp = path.join(os.tmpdir(), `on-qa-oc-${Date.now()}.yaml`);
    fs.writeFileSync(tmp, yaml, 'utf-8');
    try {
      const argv = ['apply', '-f', tmp];
      if (nsFromArgs) argv.push('-n', nsFromArgs);
      assertOcAllowed(argv.join(' '));
      const output = execOc(argv, timeout);
      if (!output.startsWith('Error:')) {
        for (const reference of parseOcMutationOutput(output)) {
          if (!SKIP_TRACK_KINDS.test(reference)) {
            tracked.push({ reference, namespace: nsFromArgs });
          }
        }
      }
      return { output, tracked };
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
  const verb = argv[0]?.toLowerCase();

  // Soft-delete: never fail the agent on already-gone resources
  if (verb === 'delete' && !argv.some((t) => t === '--ignore-not-found')) {
    argv.push('--ignore-not-found');
  }

  const output = execOc(argv, timeout);
  if (
    options.track &&
    !output.startsWith('Error:') &&
    (verb === 'apply' || verb === 'create' || verb === 'replace')
  ) {
    for (const reference of parseOcMutationOutput(output)) {
      if (!SKIP_TRACK_KINDS.test(reference)) {
        tracked.push({ reference, namespace: nsFromArgs });
      }
    }
  }
  return { output, tracked };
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

  constructor(readonly ticketKey: string) {
    this.runId = `${ticketKey.toLowerCase()}-${Date.now()}`;
  }

  run(options: { args?: string; yaml?: string; timeoutMs?: number }): string {
    const { output, tracked } = runOc({
      ...options,
      track: { ticketKey: this.ticketKey, runId: this.runId },
    });
    if (tracked.length) {
      this.resources.push(...tracked);
      labelTracked(tracked, this.ticketKey, this.runId);
    }
    return output;
  }

  /** Delete resources created/applied during this run (tracked + label sweep). */
  cleanup(onEvent?: (msg: string) => void): void {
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

    // Per-kind label sweep (avoids hard-fail on missing CRDs like NAD)
    for (const kind of CLEANUP_KINDS) {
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
  }
}
