// Milestone 5: gatekeeper report (console). Synthetic artifact roots and a fake PDF renderer; the same
// ReportService as the Workspace. No Claude, no Azure DevOps, no browser.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fakeRenderer, reportSetup } from '../core/__tests__/fixtures/report';
import { RUN_A, RUN_B, STORY, writeRun } from '../core/__tests__/fixtures/publishFakes';
import { parseReportArgs, REPORT_EXIT, runReportCli } from '../report';

const NOW = () => new Date('2026-12-09T20:30:00.000Z');

function io() {
  const o = { out: '', err: '' };
  return { o, io: { out: (t: string) => { o.out += t; }, err: (t: string) => { o.err += t; } } };
}

describe('gatekeeper report: arguments', () => {
  it('requires one story and refuses attempts without plans, plans without runs and malformed IDs', () => {
    assert.throws(() => parseReportArgs([]), /exactly one story/);
    assert.throws(() => parseReportArgs(['1', '2']), /exactly one story/);
    assert.throws(() => parseReportArgs(['1', '--attempt', 'X001']), /--attempt needs --execution/);
    assert.throws(() => parseReportArgs(['1', '--execution', 'E20260101T000000Z-aaaaaa']), /--execution needs --run/);
    assert.throws(() => parseReportArgs(['1', '--run', '../x']), /Invalid run ID/);
    assert.throws(() => parseReportArgs(['1', '--run', RUN_A, '--execution', '../E']), /Invalid execution ID/);
    assert.throws(() => parseReportArgs(['1', '--out', 'C:/x.pdf']), /Unknown option --out/);
    assert.throws(() => parseReportArgs(['1', '--run', RUN_A, '--run', RUN_B]), /more than once/);
    assert.deepEqual(parseReportArgs(['1', '--run', RUN_A, '--execution', 'E20260101T000000Z-aaaaaa', '--attempt', 'X002', '--json']), { story: '1', runId: RUN_A, executionId: 'E20260101T000000Z-aaaaaa', attemptId: 'X002', json: true });
  });
});

describe('gatekeeper report: generation', () => {
  it('generates the selected attempt report and prints only relative paths', async () => {
    const e = await reportSetup();
    const { o, io: cio } = io();
    const code = await runReportCli([String(STORY), '--run', RUN_A, '--execution', e.key.executionId, '--attempt', 'X002'], { repoRoot: e.root, io: cio, config: e.config, render: fakeRenderer(), now: NOW });
    assert.equal(code, REPORT_EXIT.ok, o.err);
    assert.match(o.out, /PDF {6}pipeline_artifacts\/sm1\/1001\/20260101T000000Z-aaaaaa\/reports\/Gatekeeper-1001-aaaaaa-X002-20261209-203000\.pdf/);
    assert.match(o.out, /SHA-256 {2}[0-9a-f]{64}/);
    assert.ok(!o.out.includes(e.root));
    assert.ok(existsSync(path.join(e.config.artifactRoot, String(STORY), RUN_A, 'reports', 'Gatekeeper-1001-aaaaaa-X002-20261209-203000.json')));
  });

  it('uses the only run when there is one, never chooses among several, and reports missing selections', async () => {
    const e = await reportSetup();
    let r = io();
    assert.equal(await runReportCli([String(STORY), '--json'], { repoRoot: e.root, io: r.io, config: e.config, render: fakeRenderer(), now: NOW }), REPORT_EXIT.ok, r.o.err);
    const j = JSON.parse(r.o.out);
    assert.equal(j.generationRunId, RUN_A);
    assert.equal(j.executionId, null, 'an execution is included only when named');
    assert.equal(j.file, `pipeline_artifacts/sm1/${STORY}/${RUN_A}/reports/Gatekeeper-1001-aaaaaa-20261209-203000.pdf`);
    assert.equal(JSON.parse(readFileSync(path.join(e.root, ...j.record.split('/')), 'utf8')).sha256, j.sha256);

    writeRun(e.config, RUN_B);
    r = io();
    assert.equal(await runReportCli([String(STORY)], { repoRoot: e.root, io: r.io, config: e.config, render: fakeRenderer(), now: NOW }), REPORT_EXIT.usage);
    assert.match(r.o.err, /2 runs; choose one with --run/);
    r = io();
    assert.equal(await runReportCli([String(STORY), '--run', RUN_A, '--execution', e.key.executionId, '--attempt', 'X009'], { repoRoot: e.root, io: r.io, config: e.config, render: fakeRenderer(), now: NOW }), REPORT_EXIT.invalid);
    assert.match(r.o.err, /no attempt X009.*Nothing was written/);
    r = io();
    assert.equal(await runReportCli(['999999', '--run', RUN_A], { repoRoot: e.root, io: r.io, config: e.config, render: fakeRenderer(), now: NOW }), REPORT_EXIT.invalid);
  });
});
