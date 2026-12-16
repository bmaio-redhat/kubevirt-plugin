import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  browserSessionName,
  buildCliCommand,
  buildClickCommand,
  buildFillCommand,
  buildSnapshotCommand,
  normalizeCliTarget,
  trimForAgent,
} from './browser-session';

describe('browserSessionName', () => {
  it('prefixes ticket key', () => {
    assert.equal(browserSessionName('CNV-100173'), 'cnv-CNV-100173');
  });
});

describe('buildCliCommand', () => {
  it('binds -s= and strips playwright-cli prefix', () => {
    assert.equal(
      buildCliCommand('cnv-CNV-1', 'playwright-cli snapshot'),
      'playwright-cli -s=cnv-CNV-1 snapshot',
    );
  });

  it('rejects agent-supplied -s=', () => {
    assert.throws(() => buildCliCommand('cnv-CNV-1', '-s=other snapshot'), /must not set -s/);
  });

  it('rejects lifecycle commands', () => {
    assert.throws(
      () => buildCliCommand('cnv-CNV-1', 'open https://x'),
      /Lifecycle command blocked/,
    );
    assert.throws(() => buildCliCommand('cnv-CNV-1', 'close'), /Lifecycle command blocked/);
  });

  it('uses --filename for screenshot paths', () => {
    assert.equal(
      buildCliCommand('cnv-CNV-1', 'screenshot --filename /tmp/x.png'),
      'playwright-cli -s=cnv-CNV-1 screenshot --filename /tmp/x.png',
    );
  });
});

describe('normalizeCliTarget / click', () => {
  it('extracts snapshot refs so labels are not treated as mouse buttons', () => {
    assert.equal(normalizeCliTarget('e12'), 'e12');
    assert.equal(normalizeCliTarget('e12 Submit'), 'e12');
    assert.equal(normalizeCliTarget('button "Log in" [e45]'), 'e45');
    assert.equal(buildClickCommand('e12 Get started'), 'click e12');
    assert.equal(buildClickCommand('e12', 'right'), 'click e12 right');
    assert.equal(buildClickCommand('e12', 'Submit'), 'click e12');
  });

  it('quotes fill text', () => {
    assert.equal(buildFillCommand('e3', 'p@ss "word"'), 'fill e3 "p@ss \\"word\\""');
  });
});

describe('trimForAgent', () => {
  it('keeps head and tail so portal content survives', () => {
    const head = 'HEAD-' + 'a'.repeat(200);
    const mid = 'MID-' + 'b'.repeat(400);
    const tail = 'TAIL-' + 'menuitem "Delete" [e99]';
    const out = trimForAgent(head + mid + tail, 280);
    assert.ok(out.includes('HEAD-'));
    assert.ok(out.includes('e99') || out.includes('Delete'));
    assert.ok(out.includes('truncated mid'));
    assert.ok(!out.includes('MID-bbbb'));
  });

  it('passes short text through', () => {
    assert.equal(trimForAgent('small', 100), 'small');
  });
});

describe('buildSnapshotCommand', () => {
  it('supports optional target and depth', () => {
    assert.equal(buildSnapshotCommand(), 'snapshot');
    assert.equal(buildSnapshotCommand({ target: 'e12' }), 'snapshot e12');
    assert.equal(
      buildSnapshotCommand({ target: '[role="dialog"]' }),
      'snapshot "[role=\\"dialog\\"]"',
    );
    assert.equal(buildSnapshotCommand({ depth: 4 }), 'snapshot --depth 4');
  });
});
