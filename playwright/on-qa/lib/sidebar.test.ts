import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { consoleSettingsKey } from './sidebar';

describe('consoleSettingsKey', () => {
  it('maps kubeadmin variants to kube-admin', () => {
    assert.equal(consoleSettingsKey('kubeadmin'), 'kube-admin');
    assert.equal(consoleSettingsKey('kube:admin'), 'kube-admin');
  });

  it('sanitizes other usernames', () => {
    assert.equal(consoleSettingsKey('pwtest@example.com'), 'pwtest-example.com');
  });
});
