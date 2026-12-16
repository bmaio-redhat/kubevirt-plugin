import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  parseReleaseBranch,
  releaseBranchFromVersionLabel,
  resolveCodebaseContext,
} from './codebase-context';

describe('parseReleaseBranch', () => {
  it('finds release-X.Y in branch-like strings', () => {
    assert.equal(parseReleaseBranch('release-4.20'), 'release-4.20');
    assert.equal(parseReleaseBranch('bmaio/CNV-103363-release-4.20'), 'release-4.20');
    assert.equal(parseReleaseBranch('cherry-pick-cnv-1-to-release-4.19'), 'release-4.19');
    assert.equal(parseReleaseBranch('main'), null);
  });
});

describe('releaseBranchFromVersionLabel', () => {
  it('maps OCP 4.x labels to release branches', () => {
    assert.equal(releaseBranchFromVersionLabel('4.20.3'), 'release-4.20');
    assert.equal(releaseBranchFromVersionLabel('OCP-4.19'), 'release-4.19');
    assert.equal(releaseBranchFromVersionLabel('v4.18.z'), 'release-4.18');
  });

  it('ignores CNV 5.x-style labels', () => {
    assert.equal(releaseBranchFromVersionLabel('5.0.z'), null);
    assert.equal(releaseBranchFromVersionLabel('CNV-v5.0.1'), null);
  });
});

describe('resolveCodebaseContext', () => {
  it('prefers ON_QA_RELEASE_BRANCH env', () => {
    const prev = process.env.ON_QA_RELEASE_BRANCH;
    process.env.ON_QA_RELEASE_BRANCH = 'release-4.18';
    try {
      const ctx = resolveCodebaseContext({
        clusterEnv: { ocpLabel: '4.20.0', cnvLabel: null, cnv: null },
      });
      assert.equal(ctx.releaseBranch, 'release-4.18');
      assert.match(ctx.source, /ON_QA/);
    } finally {
      if (prev != null) process.env.ON_QA_RELEASE_BRANCH = prev;
      else delete process.env.ON_QA_RELEASE_BRANCH;
    }
  });

  it('uses PR base when git HEAD is not a release branch', () => {
    const prev = process.env.ON_QA_RELEASE_BRANCH;
    const prevRef = process.env.ON_QA_CODE_REF;
    delete process.env.ON_QA_RELEASE_BRANCH;
    delete process.env.ON_QA_CODE_REF;
    try {
      const ctx = resolveCodebaseContext({
        prBaseBranches: ['release-4.17'],
        clusterEnv: { ocpLabel: '4.20.0', cnvLabel: null, cnv: null },
      });
      // If local HEAD is already release-*, that wins; otherwise PR base
      if (ctx.source.startsWith('git HEAD')) {
        assert.match(ctx.releaseBranch || '', /^release-\d+\.\d+$/);
      } else {
        assert.equal(ctx.releaseBranch, 'release-4.17');
        assert.match(ctx.source, /PR base/);
      }
    } finally {
      if (prev != null) process.env.ON_QA_RELEASE_BRANCH = prev;
      else delete process.env.ON_QA_RELEASE_BRANCH;
      if (prevRef != null) process.env.ON_QA_CODE_REF = prevRef;
      else delete process.env.ON_QA_CODE_REF;
    }
  });

  it('falls back to release-4.20 for this checkout when unresolved', () => {
    const prev = process.env.ON_QA_RELEASE_BRANCH;
    const prevRef = process.env.ON_QA_CODE_REF;
    delete process.env.ON_QA_RELEASE_BRANCH;
    delete process.env.ON_QA_CODE_REF;
    try {
      const ctx = resolveCodebaseContext({});
      // Local HEAD may already be release-*; otherwise checkout default.
      if (!ctx.source.startsWith('git HEAD') || !ctx.releaseBranch) {
        assert.equal(ctx.releaseBranch, 'release-4.20');
        assert.match(ctx.source, /checkout default/);
      } else {
        assert.match(ctx.releaseBranch, /^release-\d+\.\d+$/);
      }
    } finally {
      if (prev != null) process.env.ON_QA_RELEASE_BRANCH = prev;
      else delete process.env.ON_QA_RELEASE_BRANCH;
      if (prevRef != null) process.env.ON_QA_CODE_REF = prevRef;
      else delete process.env.ON_QA_CODE_REF;
    }
  });
});
