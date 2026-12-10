import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_MAX_SEGMENTS,
  DEFAULT_MAX_VALIDATION_MS,
  formatSignificantEvent,
  isBudgetTimeoutResult,
  mergeSegmentResults,
  resolveMaxSegments,
  resolveMaxValidationMs,
  type ValidationResult,
} from './enmaas-agent';

describe('resolveMaxValidationMs', () => {
  it('defaults to 15 minutes', () => {
    const prev = process.env.ON_QA_MAX_MS;
    delete process.env.ON_QA_MAX_MS;
    try {
      assert.equal(resolveMaxValidationMs(), DEFAULT_MAX_VALIDATION_MS);
      assert.equal(DEFAULT_MAX_VALIDATION_MS, 15 * 60 * 1000);
    } finally {
      if (prev != null) process.env.ON_QA_MAX_MS = prev;
      else delete process.env.ON_QA_MAX_MS;
    }
  });

  it('honors override and env', () => {
    assert.equal(resolveMaxValidationMs(12_000), 12_000);
    const prev = process.env.ON_QA_MAX_MS;
    process.env.ON_QA_MAX_MS = '90000';
    try {
      assert.equal(resolveMaxValidationMs(), 90_000);
    } finally {
      if (prev != null) process.env.ON_QA_MAX_MS = prev;
      else delete process.env.ON_QA_MAX_MS;
    }
  });
});

describe('resolveMaxSegments', () => {
  it('defaults to 3 and caps at 10', () => {
    const prev = process.env.ON_QA_MAX_SEGMENTS;
    delete process.env.ON_QA_MAX_SEGMENTS;
    try {
      assert.equal(resolveMaxSegments(), DEFAULT_MAX_SEGMENTS);
      assert.equal(resolveMaxSegments(99), 10);
    } finally {
      if (prev != null) process.env.ON_QA_MAX_SEGMENTS = prev;
      else delete process.env.ON_QA_MAX_SEGMENTS;
    }
  });
});

describe('mergeSegmentResults', () => {
  it('FAIL wins; PASS only if last is PASS; else BLOCKED', () => {
    const timeout: ValidationResult = {
      verdict: 'BLOCKED',
      summary: 'seg1 timed out',
      raw: 'timeout:900000',
    };
    const pass: ValidationResult = { verdict: 'PASS', summary: 'done', raw: '' };
    const fail: ValidationResult = { verdict: 'FAIL', summary: 'broken', raw: '' };

    assert.equal(isBudgetTimeoutResult(timeout), true);
    assert.equal(isBudgetTimeoutResult(fail), false);

    assert.equal(mergeSegmentResults([timeout, pass]).verdict, 'PASS');
    assert.equal(mergeSegmentResults([timeout, fail]).verdict, 'FAIL');
    assert.equal(mergeSegmentResults([pass, fail]).verdict, 'FAIL');
    assert.equal(mergeSegmentResults([timeout, timeout]).verdict, 'BLOCKED');
    assert.match(mergeSegmentResults([timeout, pass]).summary, /Segment 1/);
  });
});

describe('formatSignificantEvent', () => {
  it('logs mark_step, goto, oc, and verdict; skips snapshot/click', () => {
    assert.equal(
      formatSignificantEvent('mark_step', { title: 'STR 1: open VMs', detail: 'list loaded' }),
      'STR 1: open VMs — list loaded',
    );
    assert.equal(
      formatSignificantEvent('goto', { url: '/k8s/ns/pw-test-ns/kubevirt.io~v1~VirtualMachine' }),
      'navigated /k8s/ns/pw-test-ns/kubevirt.io~v1~VirtualMachine',
    );
    assert.equal(
      formatSignificantEvent('oc', { args: 'get vm -n pw-test-ns' }, 'NAME READY\nfoo True'),
      'oc get vm -n pw-test-ns',
    );
    assert.equal(
      formatSignificantEvent(
        'oc',
        { yaml: 'apiVersion: v1\nkind: VirtualMachine\nmetadata:\n  name: pw-onqa-x\n' },
        'virtualmachine.kubevirt.io/pw-onqa-x created',
      ),
      'oc apply VirtualMachine/pw-onqa-x',
    );
    assert.equal(
      formatSignificantEvent('submit_verdict', {
        verdict: 'PASS',
        summary: 'Setup done\\nOpened modal\\nExpected matched',
      }),
      'verdict PASS: Setup done',
    );
    assert.equal(formatSignificantEvent('snapshot', {}), null);
    assert.equal(formatSignificantEvent('click', { target: 'e12' }), null);
    assert.equal(
      formatSignificantEvent('click', { target: 'e12' }, 'Error: timeout'),
      'click failed: Error: timeout',
    );
  });
});
