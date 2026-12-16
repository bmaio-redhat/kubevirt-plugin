import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { GithubPrDetails } from './github-client';
import type { JiraBug } from './jira-client';
import { detectRequiresNonPriv } from './nonpriv-detect';

const baseTicket = (over: Partial<JiraBug> = {}): JiraBug => ({
  key: 'CNV-1',
  summary: 'Something',
  status: 'ON_QA',
  priority: 'Normal',
  fixVersions: ['CNV v5.0.z'],
  description: '',
  ...over,
});

describe('detectRequiresNonPriv', () => {
  it('detects non-priv from jira summary', () => {
    const r = detectRequiresNonPriv(
      baseTicket({ summary: 'Action disabled for non-privileged user' }),
      [],
    );
    assert.equal(r.required, true);
    assert.equal(r.kind, 'nonpriv');
    assert.ok(r.reasons.some((x) => /non-priv/i.test(x)));
  });

  it('detects read-only user and prefers readonly kind', () => {
    const r = detectRequiresNonPriv(
      baseTicket({
        summary: 'Hide migrate for read-only user',
        description: 'Log in as read-only user and verify actions are disabled',
      }),
      [],
    );
    assert.equal(r.required, true);
    assert.equal(r.kind, 'readonly');
  });

  it('detects from PR files / body', () => {
    const pr = {
      number: 1,
      title: 'fix',
      body: 'Validates @nonpriv lane',
      mergedAt: null,
      url: 'https://example',
      files: ['playwright/tests/foo/nonpriv-bar.spec.ts'],
    } as GithubPrDetails;
    const r = detectRequiresNonPriv(baseTicket(), [pr]);
    assert.equal(r.required, true);
    assert.equal(r.kind, 'nonpriv');
  });

  it('is false for admin-only wording without non-priv hints', () => {
    const r = detectRequiresNonPriv(
      baseTicket({ summary: 'Admin sees Family availability section', description: 'kube:admin' }),
      [],
    );
    assert.equal(r.required, false);
    assert.equal(r.kind, null);
  });
});

describe('buildAuthMode read-only', () => {
  it('uses Playwright test user + test-users IDP (view-only lane)', async () => {
    const prev = process.env.READONLY_USERNAME;
    delete process.env.READONLY_USERNAME;
    delete process.env.ON_QA_READONLY_USER;
    try {
      const { buildAuthMode } = await import('./nonpriv-auth');
      const auth = buildAuthMode(true, ['jira: read-only user'], 'readonly');
      assert.equal(auth.nonPriv, true);
      assert.equal(auth.readOnly, true);
      assert.equal(auth.username, process.env.TEST_USERNAME || 'test');
      assert.equal(auth.idp, process.env.TEST_IDP || 'test-users');
    } finally {
      if (prev != null) process.env.READONLY_USERNAME = prev;
    }
  });
});
