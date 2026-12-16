// Milestone 4B.4: execution result publication to Azure DevOps test points. Synthetic data only: a
// synthetic execution with hand-built attempts, registry mappings to fake points, the real AdoClient and
// TestManagementService over the in-memory ADO fake. No Claude, no browser, no live ADO.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { inspectArtifacts } from '../../compatibility/inspect';
import { RESULT_PUBLICATION_FILE, ResultPublicationError, ResultPublicationService, type PublicationRecord } from '../execution/resultPublication';
import { readAudit } from '../publish/store';
import { WorkspaceError } from '../publish/workspace';
import { json } from '../../../utils/ado/__tests__/fakeAdo';
import { attempt, caseResult, registryEntry, rpSetup, type RpEnv } from './fixtures/resultPublication';
import { ACTOR } from './fixtures/publishFakes';

const code = (c: string) => (e: unknown) => e instanceof ResultPublicationError && e.code === c;
const hasFile = (e: RpEnv) => existsSync(path.join(e.dir, RESULT_PUBLICATION_FILE));

/** X001 Blocked-only and X002 Passed/Failed/others, both completed. */
async function standard(): Promise<RpEnv> {
  const e = await rpSetup();
  e.writeAttempts([
    attempt('X001', 'completed', [caseResult('TC-001', 'Blocked')]),
    attempt('X002', 'completed', [caseResult('TC-001', 'Passed'), caseResult('TC-002', 'Failed'), caseResult('TC-003', 'NotAutomatable'), caseResult('TC-004', 'Blocked'), caseResult('TC-005', 'NotExecuted')]),
  ]);
  return e;
}

async function publish(e: RpEnv, attemptId: string, o: { overrideNewer?: boolean; svc?: ResultPublicationService } = {}): Promise<PublicationRecord> {
  const s = o.svc ?? e.svc();
  const p = await s.preview(e.key, attemptId);
  return s.apply(e.key, { attemptId, actor: ACTOR, previewSha256: p.previewSha256, overrideNewer: o.overrideNewer });
}

describe('result publication: outcome filtering', () => {
  it('maps Passed to passed and Failed to failed, and skips every other outcome without touching its point', async () => {
    const e = await standard();
    const { preview } = await e.svc().preview(e.key, 'X002');
    const by = Object.fromEntries(preview.items.map((i) => [i.localCaseId, i]));
    assert.equal(by['TC-001'].proposedOutcome, 'passed');
    assert.equal(by['TC-001'].status, 'would-update');
    assert.equal(by['TC-001'].currentOutcome, 'unspecified');
    assert.equal(by['TC-002'].proposedOutcome, 'failed');
    assert.equal(by['TC-002'].status, 'would-update');
    for (const id of ['TC-003', 'TC-004', 'TC-005']) {
      assert.equal(by[id].status, 'skipped');
      assert.equal(by[id].proposedOutcome, null);
      assert.equal(by[id].currentOutcome, null, 'a skipped point is not even read');
    }
    assert.deepEqual({ eligible: preview.counts.eligible, wouldUpdate: preview.counts.wouldUpdate, skipped: preview.counts.skipped }, { eligible: 2, wouldUpdate: 2, skipped: 3 });
    const before = e.fake.outcome(8201);
    const r = await publish(e, 'X002');
    assert.equal(r.status, 'complete');
    assert.equal(e.fake.outcome(8001), 'passed');
    assert.equal(e.fake.outcome(8101), 'failed');
    assert.equal(e.fake.outcome(8201), before, 'the NotAutomatable case point (8201) is untouched');
    assert.deepEqual(e.fake.patches().map((p) => (p.body as Array<{ id: number }>)[0].id), [8001, 8101]);
  });

  it('never publishes Blocked as Failed: a Blocked-only attempt has nothing to publish and writes nothing', async () => {
    const e = await standard();
    const s = e.svc();
    const st = s.status(e.key, 'X001');
    assert.equal(st.publishable, false);
    assert.match(st.reason!, /no Passed or Failed/);
    assert.equal(st.preview.items[0].status, 'skipped');
    const p = await s.preview(e.key, 'X001');
    assert.equal(p.preview.counts.eligible, 0);
    await assert.rejects(s.apply(e.key, { attemptId: 'X001', actor: ACTOR, previewSha256: p.previewSha256 }), code('nothing-to-publish'));
    assert.equal(e.fake.patches().length, 0);
    assert.equal(hasFile(e), false, 'no record is created when nothing is published');
    assert.equal(e.fake.outcome(8001), 'unspecified');
  });
});

describe('result publication: attempt identity', () => {
  it('refuses a missing or malformed attempt ID', async () => {
    const e = await standard();
    assert.throws(() => e.svc().status(e.key, 'X009'), code('not-found'));
    assert.throws(() => e.svc().status(e.key, 'x1'), code('invalid-input'));
    await assert.rejects(e.svc().preview(e.key, 'X009'), code('not-found'));
  });

  for (const status of ['running', 'cancelled', 'failed', 'blocked'] as const) {
    it(`refuses a ${status} attempt: only a completed attempt can be published`, async () => {
      const e = await rpSetup();
      e.writeAttempts([attempt('X001', status, [caseResult('TC-001', 'Passed')], status === 'running' ? null : '2026-01-01T12:00:00.000Z')]);
      const s = e.svc();
      assert.equal(s.status(e.key, 'X001').publishable, false);
      await assert.rejects(s.preview(e.key, 'X001'), code('invalid-state'));
      await assert.rejects(s.apply(e.key, { attemptId: 'X001', actor: ACTOR, previewSha256: 'a'.repeat(64) }), code('invalid-state'));
      assert.equal(e.fake.requests.length, 0, 'no Azure DevOps request at all');
    });
  }

  it('refuses an attempt whose counts contradict its case outcomes', async () => {
    const e = await rpSetup();
    const a = attempt('X001', 'completed', [caseResult('TC-001', 'Blocked')]);
    a.counts = { ...a.counts, Blocked: 0, Passed: 1 };
    e.writeAttempts([a]);
    assert.throws(() => e.svc().status(e.key, 'X001'), code('invalid-state'));
  });

  it('refuses damaged execution results instead of guessing', async () => {
    const e = await standard();
    writeFileSync(path.join(e.dir, 'execution-results.json'), '{"schemaVersion":"1.0","attempts":"nope"}');
    assert.throws(() => e.svc().status(e.key, 'X002'), code('invalid-state'));
  });

  it('refuses a publication record of another execution', async () => {
    const e = await standard();
    writeFileSync(path.join(e.dir, RESULT_PUBLICATION_FILE), JSON.stringify({ schemaVersion: '1.0', project: 'sm1', executionId: 'E20990101T000000Z-ffffff', storyId: e.key.storyId, generationRunId: e.key.runId, records: [] }));
    assert.throws(() => e.svc().status(e.key, 'X002'), code('invalid-state'));
  });
});

describe('result publication: test point and configuration mapping', () => {
  const only = async (mutate: (e: RpEnv) => void, outcome: 'Passed' | 'Failed' = 'Passed', ado: Parameters<typeof caseResult>[2] = null) => {
    const e = await rpSetup();
    e.writeAttempts([attempt('X001', 'completed', [caseResult('TC-001', outcome, ado)])]);
    mutate(e);
    return e;
  };
  const blockedReason = async (e: RpEnv, live = true): Promise<string> => {
    const items = live ? (await e.svc().preview(e.key, 'X001')).preview.items : e.svc().status(e.key, 'X001').preview.items;
    assert.equal(items[0].status, 'blocked', items[0].reason ?? '');
    return items[0].reason!;
  };

  it('blocks a result with no ADO mapping, or with several cases or points (nothing is guessed)', async () => {
    assert.match(await blockedReason(await only(() => {}, 'Passed', { testCaseIds: [], testPointIds: [] }), false), /no Azure DevOps test case/);
    assert.match(await blockedReason(await only(() => {}, 'Passed', { testCaseIds: [1004, 1005] }), false), /2 test cases/);
    assert.match(await blockedReason(await only(() => {}, 'Passed', { testPointIds: [8001, 8002] }), false), /2 test points/);
  });

  it('blocks a case without exactly one verified publication registry entry', async () => {
    assert.match(await blockedReason(await only((e) => e.writeRegistry([])), false), /no entry/);
    assert.match(await blockedReason(await only((e) => e.writeRegistry([registryEntry('TC-001'), registryEntry('TC-001', { publicationKey: 'b'.repeat(64) })])), false), /several entries/);
    assert.match(await blockedReason(await only((e) => e.writeRegistry([registryEntry('TC-001', { verification: 'unverified' })])), false), /not published and verified/);
    assert.match(await blockedReason(await only((e) => e.writeRegistry([registryEntry('TC-001', { status: 'in-progress' })])), false), /not published and verified/);
  });

  it('blocks a result whose case, point, plan or suite differ from the verified publication', async () => {
    assert.match(await blockedReason(await only((e) => e.writeRegistry([registryEntry('TC-001', { adoTestCaseId: 1005 })])), false), /records 1005/);
    assert.match(await blockedReason(await only((e) => e.writeRegistry([registryEntry('TC-001', { testPointIds: [8002] })])), false), /not recorded/);
    assert.match(await blockedReason(await only((e) => e.writeRegistry([registryEntry('TC-001', { planId: 777 })])), false), /test plan 777/);
    assert.match(await blockedReason(await only((e) => e.writeRegistry([registryEntry('TC-001', { suiteId: null })])), false), /no suite/);
    assert.match(await blockedReason(await only((e) => e.writeRegistry([registryEntry('TC-001', { suiteId: 999 })]))), /Suite 999 is not in the configured test plan/);
  });

  it('blocks when the live point does not belong to the case', async () => {
    // TC-002 (case 1005) claims point 8001, which belongs to case 1004.
    const e = await rpSetup();
    e.writeAttempts([attempt('X001', 'completed', [caseResult('TC-002', 'Passed', { testPointIds: [8001] })])]);
    e.writeRegistry([registryEntry('TC-002', { testPointIds: [8001] })]);
    assert.match(await blockedReason(e), /does not belong to test case 1005/);
  });

  it('blocks when the live configuration is missing or differs from the recorded one', async () => {
    // Point 8002 (case 1004) has configuration 14; the publication recorded 13.
    const e1 = await only((e) => e.writeRegistry([registryEntry('TC-001', { testPointIds: [8001, 8002] })]), 'Passed', { testPointIds: [8002] });
    assert.match(await blockedReason(e1), /configuration 14, but the publication recorded 13/);
    const e2 = await only(() => {});
    e2.fake.on('GET', /TestPoint$/, (req, f) => {
      const p = f.points.find((x) => x.id === 8001)!;
      const m = f.pointModel(p) as Record<string, unknown>;
      delete m.configuration;
      return json(200, { value: [m] });
    });
    assert.match(await blockedReason(e2), /reports no configuration/);
    assert.equal(e2.fake.patches().length, 0);
  });

  it('refuses when the test management configuration differs from the framework target', async () => {
    const e = await only(() => {});
    await assert.rejects(e.svc({ tmConfig: { project: 'OtherProject' } }).preview(e.key, 'X001'), code('blocked'));
    await assert.rejects(e.svc({ tmConfig: { organization: 'OtherOrg' } }).preview(e.key, 'X001'), code('blocked'));
    await assert.rejects(e.svc({ ado: false }).preview(e.key, 'X001'), code('blocked'));
    assert.equal(e.fake.requests.length, 0);
  });
});

describe('result publication: destination from the run selection', () => {
  const selected = (e: RpEnv, over: Partial<{ organization: string; project: string; planId: number; planName: string }> = {}) =>
    () => ({ organization: 'ExampleOrg', project: 'ExampleProject', planId: 500, planName: 'Example Test Plan', ...over });

  it('records the destination named by the selection and checks it live before reading any point', async () => {
    const e = await standard();
    const verified: string[] = [];
    const s = e.svc({ extra: { destination: selected(e), verify: async (k) => { verified.push(k.runId); } } });
    const p = await s.preview(e.key, 'X002');
    assert.deepEqual(p.preview.destination, { organization: 'ExampleOrg', project: 'ExampleProject', planId: 500, planName: 'Example Test Plan' });
    assert.deepEqual(verified, [e.key.runId]);
  });

  it('refuses when the live check finds drift, before any outcome is read or written', async () => {
    const e = await standard();
    const s = e.svc({ extra: { destination: selected(e), verify: async () => { throw new ResultPublicationError('blocked', 'The selected plan changed in Azure DevOps.'); } } });
    await assert.rejects(s.preview(e.key, 'X002'), code('blocked'));
    assert.equal(e.fake.requests.length, 0);
    await assert.rejects(s.apply(e.key, { attemptId: 'X002', previewSha256: 'a'.repeat(64), actor: ACTOR }), (error: unknown) => error instanceof ResultPublicationError);
    assert.equal(e.fake.patches().length, 0);
  });

  it('blocks when the run has no selected destination, and when the selection does not match the bound plan', async () => {
    const e = await standard();
    const none = e.svc({ extra: { destination: () => { throw new ResultPublicationError('blocked', 'No Azure DevOps test plan and suite are selected for this run.'); } } });
    await assert.rejects(none.preview(e.key, 'X002'), code('blocked'));
    const other = e.svc({ extra: { destination: selected(e, { planId: 501 }) } });
    await assert.rejects(other.preview(e.key, 'X002'), code('blocked'));
    const named = e.svc({ extra: { destination: selected(e, { planName: 'Another Plan' }) } });
    await assert.rejects(named.preview(e.key, 'X002'), code('blocked'));
    assert.equal(e.fake.requests.length, 0);
  });
});

describe('result publication: preview and authorization', () => {
  it('the preview and the local status are read-only: no write and no record', async () => {
    const e = await standard();
    const s = e.svc();
    s.status(e.key, 'X002');
    const a = await s.preview(e.key, 'X002');
    const b = await s.preview(e.key, 'X002');
    assert.equal(a.previewSha256, b.previewSha256, 'the preview hash is deterministic');
    assert.equal(e.fake.requests.filter((r) => r.method !== 'GET').length, 0);
    assert.equal(hasFile(e), false);
  });

  it('refuses to apply with writes disabled, an unauthorized reviewer, or a malformed hash, and writes nothing', async () => {
    const e = await standard();
    const p = await e.svc().preview(e.key, 'X002');
    await assert.rejects(e.svc({ allowWrites: false }).apply(e.key, { attemptId: 'X002', actor: ACTOR, previewSha256: p.previewSha256 }), code('writes-disabled'));
    await assert.rejects(e.svc().apply(e.key, { attemptId: 'X002', actor: 'someone.else', previewSha256: p.previewSha256 }), (x) => x instanceof WorkspaceError && x.code === 'unauthorized');
    await assert.rejects(e.svc().apply(e.key, { attemptId: 'X002', actor: ACTOR, previewSha256: 'not-a-hash' }), code('invalid-input'));
    assert.equal(e.fake.patches().length, 0);
    assert.equal(hasFile(e), false);
  });

  it('refuses to apply without any configured reviewer (strict)', async () => {
    const e = await rpSetup({ SM1_AUTHORIZED_REVIEWERS: '' });
    e.writeAttempts([attempt('X001', 'completed', [caseResult('TC-001', 'Passed')])]);
    await assert.rejects(e.svc().apply(e.key, { attemptId: 'X001', actor: ACTOR, previewSha256: 'a'.repeat(64) }), (x) => x instanceof WorkspaceError && x.code === 'unauthorized');
    assert.equal(e.fake.requests.length, 0);
  });

  it('refuses a stale preview: the live outcome changed after confirmation', async () => {
    const e = await standard();
    const s = e.svc();
    const p = await s.preview(e.key, 'X002');
    e.fake.points.find((x) => x.id === 8001)!.outcome = 'blocked';
    await assert.rejects(s.apply(e.key, { attemptId: 'X002', actor: ACTOR, previewSha256: p.previewSha256 }), code('stale'));
    assert.equal(e.fake.patches().length, 0);
    assert.equal(hasFile(e), false);
  });

  it('refuses a stale preview: the mapping changed after confirmation', async () => {
    const e = await standard();
    const s = e.svc();
    const p = await s.preview(e.key, 'X002');
    e.writeRegistry([registryEntry('TC-001'), registryEntry('TC-002', { verification: 'unverified' }), registryEntry('TC-003')]);
    await assert.rejects(s.apply(e.key, { attemptId: 'X002', actor: ACTOR, previewSha256: p.previewSha256 }), code('stale'));
    assert.equal(e.fake.patches().length, 0);
  });
});

describe('result publication: apply and verification', () => {
  it('publishes and verifies each point, records the run references, and audits the publication', async () => {
    const e = await standard();
    const resultsBefore = readFileSync(path.join(e.dir, 'execution-results.json'), 'utf8');
    const r = await publish(e, 'X002');
    assert.equal(r.publicationId, 'RP-0001');
    assert.equal(r.status, 'complete');
    assert.equal(r.attemptId, 'X002');
    assert.equal(r.overrideNewer, false);
    assert.deepEqual(r.destination, { organization: 'ExampleOrg', project: 'ExampleProject', planId: 500, planName: 'Example Test Plan' });
    const by = Object.fromEntries(r.items.map((i) => [i.localCaseId, i]));
    assert.equal(by['TC-001'].status, 'published-verified');
    assert.equal(by['TC-001'].previousOutcome, 'unspecified');
    assert.equal(by['TC-001'].observedOutcome, 'passed');
    assert.equal(by['TC-001'].configurationId, 13);
    assert.ok(by['TC-001'].testRunId! >= 70000 && by['TC-001'].testResultId! > 100000);
    assert.match(by['TC-001'].operationKey!, /^[0-9a-f]{64}$/);
    assert.equal(by['TC-002'].status, 'published-verified');
    assert.equal(by['TC-002'].observedOutcome, 'failed');
    for (const id of ['TC-003', 'TC-004', 'TC-005']) assert.equal(by[id].status, 'skipped');
    assert.equal(readFileSync(path.join(e.dir, 'execution-results.json'), 'utf8'), resultsBefore, 'the execution results are never modified');
    const audit = readAudit(path.join(e.dir, 'audit.jsonl'));
    assert.equal(audit.chainValid, true);
    const actions = audit.entries.map((x) => x.action);
    assert.ok(actions.includes('result-publication-started') && actions.includes('result-publication-finished'));
    const manifest = JSON.parse(readFileSync(path.join(e.dir, 'manifest.json'), 'utf8'));
    assert.ok(JSON.stringify(manifest).includes(RESULT_PUBLICATION_FILE));
    // Each write targets exactly one point, with the execution-evidence authorization.
    for (const p of e.fake.patches()) assert.equal((p.body as unknown[]).length, 1);
  });

  it('does not write a point that already shows the proposed outcome', async () => {
    const e = await rpSetup();
    e.writeAttempts([attempt('X001', 'completed', [caseResult('TC-003', 'Failed')])]); // 8201 is already failed
    const p = await e.svc().preview(e.key, 'X001');
    assert.equal(p.preview.items[0].status, 'already-matching');
    const r = await e.svc().apply(e.key, { attemptId: 'X001', actor: ACTOR, previewSha256: p.previewSha256 });
    assert.equal(r.status, 'complete');
    assert.equal(r.items[0].status, 'already-matching');
    assert.equal(e.fake.patches().length, 0);
  });

  it('records a provider failure, stops the remaining writes and never retries', async () => {
    const e = await standard();
    e.fake.on('PATCH', /TestPoint$/, () => json(400, { message: 'synthetic rejection' }));
    const r = await publish(e, 'X002');
    const by = Object.fromEntries(r.items.map((i) => [i.localCaseId, i]));
    assert.equal(by['TC-001'].status, 'failed');
    assert.match(by['TC-001'].error!, /synthetic rejection|400/);
    assert.equal(by['TC-002'].status, 'not-attempted');
    assert.equal(r.status, 'failed');
    assert.equal(e.fake.patches().length, 1, 'exactly one write attempt, not retried');
    assert.equal(e.fake.outcome(8101), 'unspecified');
  });

  it('records a partial publication when a later write fails', async () => {
    const e = await standard();
    e.fake.on('PATCH', /TestPoint$/, () => 'pass').on('PATCH', /TestPoint$/, () => json(400, { message: 'synthetic rejection' }));
    const r = await publish(e, 'X002');
    assert.equal(r.status, 'partial');
    assert.deepEqual(r.items.filter((i) => i.proposedOutcome).map((i) => i.status), ['published-verified', 'failed']);
  });

  it('records an unverified write when the read-back disagrees, and does not repeat it', async () => {
    const e = await standard();
    // The PATCH reports success but the point keeps its old outcome.
    e.fake.on('PATCH', /TestPoint$/, (req, f) => json(200, { value: (req.body as Array<{ id: number }>).map((u) => f.pointModel(f.points.find((x) => x.id === u.id)!)) }));
    const r = await publish(e, 'X002');
    assert.equal(r.items[0].status, 'unverified');
    assert.equal(r.items[1].status, 'not-attempted');
    assert.equal(r.status, 'failed');
    assert.equal(e.fake.patches().length, 1);
    // The next preview offers it again (not as published), with a note about the earlier unverified write.
    const again = await e.svc().preview(e.key, 'X002');
    assert.equal(again.preview.items[0].status, 'would-update');
    assert.match(again.preview.items[0].reason!, /RP-0001.*unverified/);
  });

  it('reports an interrupted publication in the next preview and never resumes it by itself', async () => {
    const e = await rpSetup();
    e.writeAttempts([attempt('X001', 'completed', [caseResult('TC-001', 'Passed')])]);
    await publish(e, 'X001');
    // Simulate a crash after the record was persisted and before the write was confirmed.
    const file = path.join(e.dir, RESULT_PUBLICATION_FILE);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    Object.assign(doc.records[0], { status: 'in-progress', endedAt: null });
    Object.assign(doc.records[0].items[0], { status: 'pending', observedOutcome: null, testRunId: null, testResultId: null });
    writeFileSync(file, JSON.stringify(doc));
    e.fake.points.find((x) => x.id === 8001)!.outcome = 'unspecified';
    const n = e.fake.patches().length;
    const p = await e.svc().preview(e.key, 'X001');
    assert.equal(p.preview.items[0].status, 'would-update');
    assert.match(p.preview.items[0].reason!, /RP-0001.*interrupted/);
    assert.equal(e.fake.patches().length, n, 'nothing is written without a new confirmation');
    const report = inspectArtifacts({ repoRoot: e.root, artifactRoot: e.config.artifactRoot, authorizedReviewers: [ACTOR], product: { name: 'Gatekeeper', version: 'test' }, storyId: e.key.storyId });
    assert.ok(report.findings.some((f) => f.artifactType === 'result-publication' && f.status === 'INFO' && f.check === 'publication state'));
  });

  it('reconciles an ambiguous write by reading, without a second write', async () => {
    const e = await standard();
    // The change lands, but the response is a server error (ambiguous for a write).
    e.fake.on('PATCH', /TestPoint$/, (req, f) => { f.updatePoints(req.body as Array<{ id: number; results: { outcome: string } }>); return json(503, { message: 'synthetic outage' }); });
    const r = await publish(e, 'X002');
    assert.equal(r.items[0].status, 'published-verified');
    assert.equal(e.fake.patches().filter((p) => (p.body as Array<{ id: number }>)[0].id === 8001).length, 1, 'the ambiguous write is not retried');
  });
});

describe('result publication: duplicates, conflicts and persistence', () => {
  it('never repeats a verified operation of the same attempt', async () => {
    const e = await standard();
    await publish(e, 'X002');
    const n = e.fake.patches().length;
    const p = await e.svc().preview(e.key, 'X002');
    assert.deepEqual(p.preview.items.filter((i) => i.proposedOutcome).map((i) => i.status), ['already-published', 'already-published']);
    await assert.rejects(e.svc().apply(e.key, { attemptId: 'X002', actor: ACTOR, previewSha256: p.previewSha256 }), code('nothing-to-publish'));
    assert.equal(e.fake.patches().length, n);
  });

  it('an older attempt never silently overwrites a newer published one', async () => {
    const e = await rpSetup();
    e.writeAttempts([
      attempt('X001', 'completed', [caseResult('TC-001', 'Failed')], '2026-01-01T12:00:00.000Z'),
      attempt('X002', 'completed', [caseResult('TC-001', 'Passed')], '2026-01-02T12:00:00.000Z'),
    ]);
    await publish(e, 'X002');
    assert.equal(e.fake.outcome(8001), 'passed');
    const p = await e.svc().preview(e.key, 'X001');
    assert.equal(p.preview.items[0].status, 'conflict');
    assert.equal(p.preview.items[0].prior!.attemptId, 'X002');
    await assert.rejects(e.svc().apply(e.key, { attemptId: 'X001', actor: ACTOR, previewSha256: p.previewSha256 }), code('nothing-to-publish'));
    assert.equal(e.fake.outcome(8001), 'passed');
    // Only an explicit override publishes the older result.
    const r = await e.svc().apply(e.key, { attemptId: 'X001', actor: ACTOR, previewSha256: p.previewSha256, overrideNewer: true });
    assert.equal(r.overrideNewer, true);
    assert.equal(r.items[0].status, 'published-verified');
    assert.equal(e.fake.outcome(8001), 'failed');
  });

  it('a newer attempt may publish over an older one', async () => {
    const e = await rpSetup();
    e.writeAttempts([
      attempt('X001', 'completed', [caseResult('TC-001', 'Failed')], '2026-01-01T12:00:00.000Z'),
      attempt('X002', 'completed', [caseResult('TC-001', 'Passed')], '2026-01-02T12:00:00.000Z'),
    ]);
    await publish(e, 'X001');
    const r = await publish(e, 'X002');
    assert.equal(r.items[0].status, 'published-verified');
    assert.equal(r.publicationId, 'RP-0002');
  });

  it('persists the records: a new service instance sees them, and the status lists them', async () => {
    const e = await standard();
    await publish(e, 'X002');
    const st = e.svc().status(e.key, 'X002');
    assert.equal(st.records.length, 1);
    assert.equal(st.records[0].publicationId, 'RP-0001');
    assert.deepEqual(st.preview.items.filter((i) => i.proposedOutcome).map((i) => i.status), ['already-published', 'already-published']);
    assert.equal(e.svc().status(e.key, 'X001').records.length, 0, 'records are listed per attempt');
  });

  it('the artifact inspector recognizes valid records and flags a tampered source hash', async () => {
    const e = await standard();
    await publish(e, 'X002');
    const run = () => inspectArtifacts({ repoRoot: e.root, artifactRoot: e.config.artifactRoot, authorizedReviewers: [ACTOR], product: { name: 'Gatekeeper', version: 'test' }, storyId: e.key.storyId });
    const ok = run().findings.filter((f) => f.artifactType === 'result-publication');
    assert.ok(ok.some((f) => f.status === 'PASS' && f.check === 'result publication records'), JSON.stringify(ok));
    assert.ok(!ok.some((f) => f.status === 'FAIL'), JSON.stringify(ok));
    const file = path.join(e.dir, RESULT_PUBLICATION_FILE);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.records[0].sourceResultSha256 = 'f'.repeat(64);
    writeFileSync(file, JSON.stringify(doc));
    assert.ok(run().findings.some((f) => f.artifactType === 'result-publication' && f.status === 'FAIL'));
  });
});
