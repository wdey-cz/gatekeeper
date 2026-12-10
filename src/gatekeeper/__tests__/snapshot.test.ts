import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ArtifactSnapshotError, snapshotArtifacts } from '../compatibility/snapshot';

describe('artifact snapshots', () => {
  it('is deterministic, includes the root, and hashes metadata without exposing file contents', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gk-snapshot-'));
    try {
      mkdirSync(path.join(root, 'nested'));
      mkdirSync(path.join(root, 'empty'));
      writeFileSync(path.join(root, 'nested', 'data.txt'), 'synthetic-only-content');

      const first = snapshotArtifacts(root, 'sm1');
      const second = snapshotArtifacts(root, 'sm1');
      assert.deepEqual(first, second);
      assert.equal(first.format, 'gatekeeper-artifact-snapshot');
      assert.equal(first.formatVersion, 1);
      assert.equal(first.projectId, 'sm1');
      assert.equal(first.artifactRootIncluded, true);
      assert.deepEqual(first.counts, { directories: 3, files: 1, links: 0, other: 0 });
      assert.equal(first.entryCount, 4);
      assert.deepEqual(first.entries.map((entry) => entry.path), ['.', 'empty', 'nested', 'nested/data.txt']);
      assert.equal(first.entries[0].kind, 'directory');
      assert.equal(first.entries[3].sizeBytes, Buffer.byteLength('synthetic-only-content'));
      assert.equal(first.entries[3].sha256, createHash('sha256').update('synthetic-only-content').digest('hex'));
      assert.ok(!JSON.stringify(first).includes('synthetic-only-content'));

      const { aggregateSha256, ...payload } = first;
      assert.equal(aggregateSha256, createHash('sha256').update(JSON.stringify(payload)).digest('hex'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('records an outside-targeting symlink without traversing it and rejects a linked root', (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gk-snapshot-root-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'gk-snapshot-outside-'));
    const linkedRoot = `${root}-link`;
    try {
      writeFileSync(path.join(outside, 'outside-only.txt'), 'must-not-be-read');
      try {
        symlinkSync(outside, path.join(root, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
        symlinkSync(outside, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        t.skip('the current account cannot create directory symlinks or junctions');
        return;
      }

      const snapshot = snapshotArtifacts(root, 'sm1');
      const link = snapshot.entries.find((entry) => entry.path === 'external');
      assert.deepEqual(link && { kind: link.kind, sizeBytes: link.sizeBytes, sha256: link.sha256 }, {
        kind: 'link', sizeBytes: null, sha256: null,
      });
      assert.equal(snapshot.entries.some((entry) => entry.path.includes('outside-only.txt')), false);
      assert.equal(snapshot.counts.links, 1);
      assert.throws(() => snapshotArtifacts(linkedRoot, 'sm1'), ArtifactSnapshotError);
    } finally {
      rmSync(linkedRoot, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('fails explicitly when the artifact root is missing', () => {
    const root = path.join(os.tmpdir(), `gk-snapshot-missing-${process.pid}-${Date.now()}`);
    assert.throws(() => snapshotArtifacts(root, 'sm1'), /Artifact root does not exist/);
  });
});
