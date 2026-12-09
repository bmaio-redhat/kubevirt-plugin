import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_MAX_VALIDATION_MS,
  formatSignificantEvent,
  resolveMaxValidationMs,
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
