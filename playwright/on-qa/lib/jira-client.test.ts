import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildCommentAdf,
  extractDescriptionText,
  extractStepsToReproduce,
  normalizeCommentParagraphs,
  normalizeFixVersionName,
  pickVerifiedTransitionId,
} from './jira-client';

describe('extractDescriptionText', () => {
  it('preserves paragraph and list breaks from ADF', () => {
    const adf = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Steps to Reproduce:' }],
        },
        {
          type: 'orderedList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'Open VirtualMachines' }],
                },
              ],
            },
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'Select multiple VMs and Delete' }],
                },
              ],
            },
          ],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Expected results: warning dialog' }],
        },
      ],
    };
    const text = extractDescriptionText(adf);
    assert.match(text, /Steps to Reproduce:/);
    assert.match(text, /Open VirtualMachines/);
    assert.match(text, /Select multiple VMs and Delete/);
    assert.ok(text.indexOf('Open VirtualMachines') < text.indexOf('Select multiple'));
    assert.match(text, /Expected results:/);
  });
});

describe('extractStepsToReproduce', () => {
  it('splits STR section into checklist items', () => {
    const desc = [
      'Description of problem: something.',
      'Steps to Reproduce:',
      '- Open Virtualization → VirtualMachines.',
      '- Select multiple VMs and choose Delete.',
      '- Review the confirmation dialog.',
      'Expected results: Bulk delete shows a warning with VM count.',
    ].join('\n');
    const steps = extractStepsToReproduce(desc);
    assert.equal(steps.length, 3);
    assert.match(steps[1], /Select multiple VMs/i);
  });
});

describe('normalizeCommentParagraphs', () => {
  it('honors newlines and literal \\n', () => {
    assert.deepEqual(normalizeCommentParagraphs('A\\nB\n\nC'), ['A', 'B', 'C']);
  });

  it('splits long run-on prose into sentences', () => {
    const wall =
      'Created template foo in pw-test-ns. Navigated to VirtualMachines create wizard. Verified RunStrategy UI present.';
    const parts = normalizeCommentParagraphs(wall);
    assert.equal(parts.length, 3);
    assert.match(parts[0], /^Created template/);
    assert.match(parts[2], /^Verified RunStrategy/);
  });
});

describe('buildCommentAdf', () => {
  it('creates a paragraph per line without blank spacers', () => {
    const doc = buildCommentAdf('Verdict: PASS\nCluster: OCP-5.0.3\n\nSaw family column');
    assert.equal(doc.content.length, 3);
    assert.equal(doc.content[0].content[0].text, 'Verdict: PASS');
    assert.equal(doc.content[1].content[0].text, 'Cluster: OCP-5.0.3');
    assert.equal(doc.content[2].content[0].text, 'Saw family column');
  });
});


describe("normalizeFixVersionName", () => {
  it("prefixes bare versions", () => {
    assert.equal(normalizeFixVersionName("5.1.0"), "CNV v5.1.0");
    assert.equal(normalizeFixVersionName("v5.1.0"), "CNV v5.1.0");
  });

  it("keeps CNV-prefixed names", () => {
    assert.equal(normalizeFixVersionName("CNV v5.1.0"), "CNV v5.1.0");
  });
});

describe("pickVerifiedTransitionId", () => {
  it("finds Verified transition case-insensitively", () => {
    assert.equal(
      pickVerifiedTransitionId([
        { id: "11", name: "Close" },
        { id: "21", name: "Verified" },
      ]),
      "21",
    );
    assert.equal(pickVerifiedTransitionId([{ id: "1", name: "verified" }]), "1");
  });

  it("returns null when missing", () => {
    assert.equal(pickVerifiedTransitionId([{ id: "1", name: "Done" }]), null);
  });
});
