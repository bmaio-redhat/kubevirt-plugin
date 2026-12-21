import type { CodebaseContext } from './codebase-context';
import type { VerifiedCloneContext } from './jira-client';
import {
  formatContractForPrompt,
  type ValidationContract,
} from './repo-scout';
import { formatUiNavMapForPrompt } from './ui-nav-map';

/**
 * Compact happy-path brief for the Evidence Critic: contract + this-checkout UI map
 * + reusable Verified-clone agent scripts (when present).
 * Critic uses this to reject analyses that wandered off the intended path — live
 * evidence is still required for PASS/FAIL.
 */
export function buildCriticHappyPathBrief(options: {
  contract: ValidationContract;
  codebase?: Pick<CodebaseContext, 'releaseBranch'> | null;
  testNamespace?: string;
  sampleName?: string;
  verifiedClones?: VerifiedCloneContext[];
  maxChars?: number;
}): string {
  const {
    contract,
    codebase,
    testNamespace = 'pw-test-ns',
    sampleName = 'pw-onqa-example',
    verifiedClones = [],
    maxChars = 10_000,
  } = options;

  const parts: string[] = [
    '## Happy path under test (codebase + contract — analysis must match this)',
    'Reject PASS/FAIL that never exercised this path (wrong module, anti-target, or invented shorter check).',
    'Live UI/oc evidence is still required — do not accept code-only inference.',
    '',
    formatContractForPrompt(contract),
    '',
    formatUiNavMapForPrompt(codebase?.releaseBranch || null, {
      testNamespace,
      sampleName,
    }),
  ];

  const scripts = verifiedClones.flatMap((c) =>
    (c.agentValidationScripts || []).map((script) => ({ key: c.key, script })),
  );
  if (scripts.length) {
    parts.push('');
    parts.push(
      '## Verified-clone agent validation scripts (reuse, adapted for THIS release)',
    );
    parts.push(
      'Prefer mirroring these successful ON_QA steps when the module matches; rewrite routes/selectors for this checkout’s UI map and fixture names.',
    );
    for (const { key, script } of scripts.slice(0, 3)) {
      parts.push('');
      parts.push(`### From ${key}`);
      parts.push(script.slice(0, 2_500) + (script.length > 2_500 ? '\n…(truncated)' : ''));
    }
  }

  const text = parts.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…(truncated)` : text;
}
