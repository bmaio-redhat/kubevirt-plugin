import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assertOcAllowed,
  injectOnQaLabels,
  ON_QA_LABEL,
  ON_QA_RUN_LABEL,
  parseOcMutationOutput,
  tokenizeOcArgs,
} from './oc-runner';

describe('assertOcAllowed', () => {
  it('allows common setup verbs', () => {
    assert.doesNotThrow(() => assertOcAllowed('get csv -n openshift-cnv'));
    assert.doesNotThrow(() =>
      assertOcAllowed('patch cm kubevirt-ui-features -n openshift-cnv --type merge -p {"a":"b"}'),
    );
    assert.doesNotThrow(() => assertOcAllowed('apply -f /tmp/x.yaml'));
    assert.doesNotThrow(() => assertOcAllowed('create cm pw-onqa-tmp -n pw-test-ns'));
    assert.doesNotThrow(() => assertOcAllowed('delete cm pw-onqa-tmp -n pw-test-ns'));
    assert.doesNotThrow(() => assertOcAllowed('create namespace pw-test-ns'));
    assert.doesNotThrow(() => assertOcAllowed('create project pw-test-ns'));
    assert.doesNotThrow(() => assertOcAllowed('new-project pw-test-ns'));
  });

  it('blocks destructive / shell escape patterns', () => {
    assert.throws(() => assertOcAllowed('delete project openshift-cnv'), /blocked/);
    assert.throws(() => assertOcAllowed('delete namespace default'), /blocked/);
    assert.throws(() => assertOcAllowed('get pods; rm -rf /'), /metacharacters/);
    assert.throws(() => assertOcAllowed('adm drain node1'), /not allowed|blocked/);
    assert.throws(() => assertOcAllowed('exec -it pod -- bash'), /blocked/);
    assert.throws(() => assertOcAllowed('delete pod -A -l x=y'), /blocked/);
  });
});

describe('tokenizeOcArgs', () => {
  it('keeps quoted tokens', () => {
    assert.deepEqual(tokenizeOcArgs('patch cm x -p {"a":"b"}'), [
      'patch',
      'cm',
      'x',
      '-p',
      '{"a":"b"}',
    ]);
  });
});

describe('parseOcMutationOutput', () => {
  it('collects created/configured refs', () => {
    assert.deepEqual(
      parseOcMutationOutput('configmap/foo created\nvirtualmachine.kubevirt.io/bar configured\n'),
      ['configmap/foo', 'virtualmachine.kubevirt.io/bar'],
    );
  });
});

describe('injectOnQaLabels', () => {
  it('adds labels under metadata', () => {
    const out = injectOnQaLabels(
      'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: x\n',
      'CNV-1',
      'cnv-1-1',
    );
    assert.match(out, new RegExp(`${ON_QA_LABEL}: "CNV-1"`));
    assert.match(out, new RegExp(`${ON_QA_RUN_LABEL}: "cnv-1-1"`));
  });
});
