import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fixVersionToClusterId } from './on-qa-gate';

describe('fixVersionToClusterId', () => {
  it('extracts major.minor', () => {
    assert.equal(fixVersionToClusterId('CNV v5.1.0'), '5.1');
    assert.equal(fixVersionToClusterId('5.1.0'), '5.1');
    assert.equal(fixVersionToClusterId('v4.22.z'), '4.22');
  });
});
