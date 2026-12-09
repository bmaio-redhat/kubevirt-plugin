import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildCnvLabel } from './cluster-version';

describe('buildCnvLabel', () => {
  it('uses brew-style CSV name when present', () => {
    assert.equal(
      buildCnvLabel({
        metadata: { name: 'kubevirt-hyperconverged-operator.v5.0.1.rhel9-28' },
        spec: { version: '5.0.1' },
      }),
      'CNV-v5.0.1.rhel9-28',
    );
  });

  it('maps :vX.Y.Z-N image tags to .rhel9-N', () => {
    assert.equal(
      buildCnvLabel({
        metadata: { name: 'kubevirt-hyperconverged-operator.v4.15.0' },
        spec: {
          version: '4.15.0',
          relatedImages: [
            {
              image:
                'registry.redhat.io/container-native-virtualization/kubevirt-common-instancetypes-rhel9:v4.15.0-18',
            },
          ],
        },
      }),
      'CNV-v4.15.0.rhel9-18',
    );
  });

  it('falls back to digest when brew id is absent', () => {
    const label = buildCnvLabel({
      metadata: {
        name: 'kubevirt-hyperconverged-operator.v5.0.1',
        annotations: {
          containerImage:
            'registry.redhat.io/container-native-virtualization/hyperconverged-cluster-operator-rhel9@sha256:391bcc32723a7c4225ab18cebc8cd51d111fd3d1927e59d9c72b4c9336c43fcb',
        },
      },
      spec: { version: '5.0.1' },
    });
    assert.match(label || '', /^CNV-v5\.0\.1@391bcc32723a/);
  });
});
