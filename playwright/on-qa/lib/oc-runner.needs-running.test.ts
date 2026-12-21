import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { needsRunningVm } from './oc-runner';

describe('needsRunningVm', () => {
  it('requires Running for Network Interfaces / guest agent / Multus', () => {
    assert.equal(needsRunningVm('Open Network Interfaces and verify guest IPs'), true);
    assert.equal(needsRunningVm('Guest agent Connected then check interfaces tab'), true);
    assert.equal(needsRunningVm('Attach Multus NetworkAttachmentDefinition bridge-net'), true);
    assert.equal(needsRunningVm('goto configuration/network and inspect NICs'), true);
  });

  it('does not force Running for Halted-friendly STR alone', () => {
    assert.equal(needsRunningVm('Open Actions → Delete owned resources dialog'), false);
    assert.equal(needsRunningVm('Empty sysprep Attach existing ConfigMap dropdown'), false);
    assert.equal(needsRunningVm('CD-ROM upload toast on bootable volume'), false);
  });
});
