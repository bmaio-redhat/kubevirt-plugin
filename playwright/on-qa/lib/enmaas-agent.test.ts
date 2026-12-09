import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_MAX_VALIDATION_MS, resolveMaxValidationMs } from './enmaas-agent';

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
