import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { FAKE_PAT } from '../../../utils/ado/__tests__/fakeAdo';
import { inspectArtifacts } from '../../compatibility/inspect';
import { harvestDossier } from '../ado/harvest';
import { loadConfig } from '../config';
import { buildFetchRecord, describeAppendixError, writeAppendixRecords } from '../output/appendixArtifacts';
import { generateForStory } from '../pipeline';
import type { ClaudeRunOutcome, ClaudeRunRequest } from '../runtime/claude';
import type { ResourceSnapshot } from '../resources/schema';
import { validDesign, validReview } from './fixtures/design';
import { syntheticToolCalls, validAnalysis } from './fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from './fixtures/target';

type Json = Record<string, any>;
const sha = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');
const cases = (d: Json): Json[] => d.testCases as Json[];

describe('Stage 2 appendix artifacts (fetch.json and plan.json)', () => {
  const config = () => ({ ...loadConfig(TEST_TARGET_ENV, process.cwd()), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'gk-appx-')) });
  const outcome = (structured: unknown, opts: { ok?: boolean; ado?: boolean } = {}): ClaudeRunOutcome => {
    const ok = opts.ok ?? true;
    return {
      ok,
      failure: ok ? null : { kind: 'agent-error', message: 'synthetic failure' },
      init: { model: 'claude-test', permissionMode: 'dontAsk', tools: opts.ado ? ['ToolSearch'] : ['StructuredOutput'], mcpServers: [], sessionId: 's', claudeCodeVersion: 't' },
      result: ok ? { subtype: 'success', isError: false, resultText: '', structuredOutput: structured, totalCostUsd: 0.25, numTurns: 3, durationMs: 1, permissionDenials: [], apiErrorStatus: null, terminalReason: null } : null,
      toolCalls: opts.ado ? syntheticToolCalls() : [],
      process: { exitCode: ok ? 0 : 1, signal: null, timedOut: false, durationMs: 1000 },
      stderrTail: '',
      args: [],
    };
  };
  const scripted = (...outcomes: ClaudeRunOutcome[]) => {
    const requests: ClaudeRunRequest[] = [];
    const run = async (req: ClaudeRunRequest): Promise<ClaudeRunOutcome> => {
      requests.push(req);
      const next = outcomes.shift();
      if (!next) throw new Error('unexpected extra Claude session');
      return next;
    };
    return { run, requests };
  };
  const analyzeOk = () => outcome(validAnalysis(), { ado: true });
  const go = (run: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>, cfg = config(), writeArtifacts?: boolean) =>
    generateForStory({ storyId: 1001, source: 'id', project: TEST_TARGET.project }, cfg, 'generate', { run, executable: 'unused', plan: TEST_PLAN, writeArtifacts });
  const readJson = (file: string): Json => JSON.parse(readFileSync(file, 'utf8'));
  const appendixDir = (cfg: { artifactRoot: string }, runDir: string): string => path.join(cfg.artifactRoot, 'appendix', '1001', path.basename(runDir));

  it('writes fetch.json and plan.json under appendix/<story>/<run>/ and nothing else there', async () => {
    const cfg = config();
    const r = await go(scripted(analyzeOk(), outcome(validDesign()), outcome(validReview())).run, cfg);
    assert.equal(r.status, 'complete', r.statusReasons.join('; '));
    assert.deepEqual(readdirSync(appendixDir(cfg, r.artifactDir!)).sort(), ['fetch.json', 'plan.json', 'traceability.json']);
    assert.deepEqual(readdirSync(path.join(cfg.artifactRoot, 'appendix')), ['1001']);
  });

  it('leaves the run folder and its manifest file list unchanged', async () => {
    const cfg = config();
    const r = await go(scripted(analyzeOk(), outcome(validDesign()), outcome(validReview())).run, cfg);
    assert.deepEqual(readdirSync(r.artifactDir!).sort(), ['analysis.json', 'analysis.md', 'coverage.json', 'discovery.json', 'manifest.json', 'review.json', 'test-cases.json', 'test-cases.md']);
    const manifest = readJson(path.join(r.artifactDir!, 'manifest.json'));
    assert.equal(manifest.files.length, 7);
    assert.ok(!JSON.stringify(manifest).includes('appendix'));
    assert.ok(!JSON.stringify(manifest).includes('plan.json'));
  });

  it('plan.json has one ordered entry per session and its output hashes match the files on disk', async () => {
    const cfg = config();
    const s = scripted(analyzeOk(), outcome(validDesign()), outcome(validReview()));
    const r = await go(s.run, cfg);
    const plan = readJson(path.join(appendixDir(cfg, r.artifactDir!), 'plan.json'));
    assert.equal(plan.kind, 'generation-call-plan');
    assert.equal(plan.runStatus, 'complete');
    assert.deepEqual(plan.sessions.map((x: Json) => x.purpose.stage), ['RequirementAnalysis', 'TestGeneration', 'TestReview']);
    assert.deepEqual(plan.sessions.map((x: Json) => x.sequence), [1, 2, 3]);
    assert.deepEqual(plan.sessions.map((x: Json) => x.callId), ['C001', 'C002', 'C003']);
    assert.deepEqual(plan.sessions.map((x: Json) => x.output.storedIn.file), ['analysis.json', 'test-cases.json', 'review.json']);
    const manifest = readJson(path.join(r.artifactDir!, 'manifest.json'));
    for (const session of plan.sessions as Json[]) {
      const real = sha(readFileSync(path.join(r.artifactDir!, session.output.storedIn.file)));
      assert.equal(session.output.storedIn.fileSha256, real);
      assert.equal(manifest.files.find((f: Json) => f.name === session.output.storedIn.file).sha256, real);
      assert.match(session.output.structuredOutputSha256, /^[0-9a-f]{64}$/);
    }
    assert.equal(plan.sessions[1].output.structuredOutputSha256, sha(JSON.stringify(validDesign())));
    assert.deepEqual(plan.sessions.map((x: Json) => x.configuration.toolProfile), ['ado-read', 'none', 'none']);
    assert.equal(plan.sessions[0].model.reported, 'claude-test');
    assert.equal(plan.totals.sessions, 3);
    assert.equal(plan.totals.costUsd, 0.75);
    assert.equal(plan.tokenUsage.availability, 'unavailable');
    assert.equal(plan.sessions[0].usage.tokenUsage.inputTokens, null);
  });

  it('records a repair chain: the superseded attempt has no stored output and the repair points back at it', async () => {
    const bad = validDesign();
    cases(bad)[0].sourceRefs = [{ workItemId: 4242, field: 'System.Description', section: null, commentId: null }];
    const cfg = config();
    const r = await go(scripted(analyzeOk(), outcome(bad), outcome(validDesign()), outcome(validReview())).run, cfg);
    const plan = readJson(path.join(appendixDir(cfg, r.artifactDir!), 'plan.json'));
    assert.deepEqual(plan.sessions.map((x: Json) => x.purpose.stage), ['RequirementAnalysis', 'TestGeneration', 'TestRepair', 'TestReview']);
    assert.equal(plan.sessions[1].output.storedIn, null);
    assert.ok(plan.sessions[1].output.note);
    assert.equal(plan.sessions[2].repair, true);
    assert.equal(plan.sessions[2].repairOfSequence, 2);
    assert.equal(plan.sessions[2].output.storedIn.file, 'test-cases.json');
    assert.equal(plan.sessions[1].attempt, 1);
    assert.equal(plan.sessions[2].attempt, 2);
  });

  it('records a failed session with its failure kind and a failed plan status', async () => {
    const cfg = config();
    const r = await go(scripted(analyzeOk(), outcome(null, { ok: false })).run, cfg);
    assert.equal(r.status, 'failed');
    const plan = readJson(path.join(appendixDir(cfg, r.artifactDir!), 'plan.json'));
    assert.equal(plan.runStatus, 'failed');
    assert.equal(plan.sessions.length, 2);
    assert.equal(plan.sessions[1].status, 'failed');
    assert.equal(plan.sessions[1].failure.kind, 'agent-error');
    assert.equal(plan.sessions[1].output.structuredOutputSha256, null);
    assert.equal(plan.sessions[1].usage.costUsd, null);
  });

  it('records a session that throws, then rethrows unchanged', async () => {
    const cfg = config();
    const run = async (req: ClaudeRunRequest): Promise<ClaudeRunOutcome> => {
      if (req.session?.stage === 'RequirementAnalysis') throw new Error('boom at C:\\secret\\place\\file.txt');
      throw new Error('unexpected');
    };
    await assert.rejects(go(run, cfg), /boom/);
    assert.deepEqual(readdirSync(cfg.artifactRoot), [], 'nothing is written when the pipeline itself throws before artifacts');
  });

  it('fetch.json indexes the retrieval and frozen resources without any ticket text', async () => {
    const cfg = config();
    const r = await go(scripted(analyzeOk(), outcome(validDesign()), outcome(validReview())).run, cfg);
    const raw = readFileSync(path.join(appendixDir(cfg, r.artifactDir!), 'fetch.json'), 'utf8');
    const fetch = JSON.parse(raw) as Json;
    assert.equal(fetch.kind, 'retrieval-record');
    assert.equal(fetch.rootId, 1001);
    assert.equal(fetch.rootRevision, 7);
    const root = fetch.items.find((i: Json) => i.id === 1001);
    assert.equal(root.type, 'User Story');
    assert.equal(root.hasAcceptanceCriteria, true);
    assert.ok(root.descriptionChars > 0);
    assert.ok(fetch.items.length >= 4);
    assert.ok(fetch.edges.length > 0);
    assert.equal(fetch.canonicalFiles.discovery.sha256, sha(readFileSync(path.join(r.artifactDir!, 'discovery.json'))));
    assert.equal(fetch.canonicalFiles.resourcesSnapshot, null);
    assert.equal(fetch.supplementaryResources, null);
    for (const text of ['Show widget as readable text', 'Background: show text', 'Scenario: Show widget as text', 'someone@example.com', 'dev.azure.com', 'vstfs:///']) {
      assert.ok(!raw.includes(text), `fetch.json must not contain ticket text: ${text}`);
    }
  });

  it('fetch.json lists frozen resources by id, revision and hash, never title or text', () => {
    const dossier = harvestDossier(syntheticToolCalls(), { rootId: 1001, limits: loadConfig(TEST_TARGET_ENV, process.cwd()).limits, target: TEST_TARGET, plan: TEST_PLAN, retrievedAt: '2026-01-01T00:00:00.000Z' });
    const snapshot = {
      digest: 'd'.repeat(64), collectionRevision: 3, stagesRun: ['analysis', 'generation', 'review'], excluded: [{}],
      resources: [{ resourceId: 'R-001', revision: 2, type: 'manual', title: 'SECRET TITLE', stages: ['generation'], contentSha256: 'c'.repeat(64), text: 'SECRET BODY', chars: 11 }],
    } as unknown as ResourceSnapshot;
    const record = buildFetchRecord({ project: 'p', storyId: 1001, runId: '20260101T000000Z-aaaaaa', recordedAt: 'now' }, dossier, snapshot, []);
    const text = JSON.stringify(record);
    assert.ok(!text.includes('SECRET'));
    assert.deepEqual((record.supplementaryResources as Json).entries, [{ resourceId: 'R-001', revision: 2, type: 'manual', stages: ['generation'], contentSha256: 'c'.repeat(64), chars: 11 }]);
    assert.equal((record.supplementaryResources as Json).excluded, 1);
  });

  it('stores prompt hashes only, with no prompt text, credentials or environment values', async () => {
    const saved = process.env.ADO_PAT;
    process.env.ADO_PAT = FAKE_PAT;
    try {
      const cfg = config();
      const s = scripted(analyzeOk(), outcome(validDesign()), outcome(validReview()));
      const r = await go(s.run, cfg);
      const dir = appendixDir(cfg, r.artifactDir!);
      const plan = readJson(path.join(dir, 'plan.json'));
      s.requests.forEach((req, i) => {
        assert.equal(plan.sessions[i].input.promptSha256, sha(req.prompt));
        assert.equal(plan.sessions[i].input.promptChars, req.prompt.length);
        assert.equal(plan.sessions[i].input.systemPromptSha256, sha(req.appendSystemPrompt));
      });
      assert.match(plan.sessions[1].input.references.sourcePackSha256, /^[0-9a-f]{64}$/);
      assert.equal(plan.sessions[0].input.references.sourcePackSha256, null);
      const manifest = readJson(path.join(r.artifactDir!, 'manifest.json'));
      assert.equal(plan.sessions[1].input.references.sourcePackSha256, manifest.stages.generate.sourcePack.sha256);
      for (const name of ['plan.json', 'fetch.json']) {
        const text = readFileSync(path.join(dir, name), 'utf8');
        assert.ok(!text.includes(FAKE_PAT), `${name} must not contain the PAT`);
        assert.ok(!text.includes(os.tmpdir()), `${name} must not contain local paths`);
        for (const req of s.requests) {
          assert.ok(!text.includes(req.prompt.slice(0, 80)), `${name} must not contain prompt text`);
          assert.ok(!text.includes(req.appendSystemPrompt.slice(0, 80)), `${name} must not contain system prompt text`);
        }
      }
    } finally {
      if (saved === undefined) delete process.env.ADO_PAT; else process.env.ADO_PAT = saved;
    }
  });

  it('writes no appendix when artifact writing is disabled', async () => {
    const cfg = config();
    const r = await go(scripted(analyzeOk(), outcome(validDesign()), outcome(validReview())).run, cfg, false);
    assert.equal(r.artifactDir, null);
    assert.deepEqual(readdirSync(cfg.artifactRoot), []);
  });

  it('an appendix failure is non-fatal: status, manifest and canonical files are unchanged and the report says so', async () => {
    const good = config();
    const baseline = await go(scripted(analyzeOk(), outcome(validDesign()), outcome(validReview())).run, good);
    const cfg = config();
    writeFileSync(path.join(cfg.artifactRoot, 'appendix'), 'a regular file blocks the appendix folder');
    const r = await go(scripted(analyzeOk(), outcome(validDesign()), outcome(validReview())).run, cfg);
    assert.equal(r.status, baseline.status);
    assert.deepEqual(r.statusReasons, baseline.statusReasons);
    assert.deepEqual(readdirSync(r.artifactDir!).sort(), readdirSync(baseline.artifactDir!).sort());
    const manifest = readJson(path.join(r.artifactDir!, 'manifest.json'));
    assert.equal(manifest.status, 'complete');
    assert.equal(manifest.files.length, 7);
    assert.match(r.report, /Appendix artifacts were not written: /);
    assert.ok(!r.report.slice(r.report.indexOf('## Appendix artifacts')).includes(os.tmpdir()), 'the note does not leak the local path');
    assert.ok(!baseline.report.includes('Appendix artifacts were not written'));
  });

  it('is written once and never overwritten or merged', async () => {
    const cfg = config();
    const r = await go(scripted(analyzeOk(), outcome(validDesign()), outcome(validReview())).run, cfg);
    const dir = appendixDir(cfg, r.artifactDir!);
    const before = { fetch: readFileSync(path.join(dir, 'fetch.json'), 'utf8'), plan: readFileSync(path.join(dir, 'plan.json'), 'utf8') };
    assert.throws(() => writeAppendixRecords(cfg.artifactRoot, 1001, path.basename(r.artifactDir!), { fetch: { changed: true }, plan: { changed: true } }), /EEXIST/);
    assert.equal(readFileSync(path.join(dir, 'fetch.json'), 'utf8'), before.fetch);
    assert.equal(readFileSync(path.join(dir, 'plan.json'), 'utf8'), before.plan);
    assert.deepEqual(readdirSync(dir).sort(), ['fetch.json', 'plan.json', 'traceability.json']);
  });

  it('doctor --artifacts tolerates the appendix folder and fails nothing because of it', async () => {
    const cfg = config();
    const r = await go(scripted(analyzeOk(), outcome(validDesign()), outcome(validReview())).run, cfg);
    assert.ok(readdirSync(path.join(cfg.artifactRoot, 'appendix')).length > 0);
    const before = readdirSync(cfg.artifactRoot, { recursive: true }).sort();
    const report = inspectArtifacts({
      repoRoot: process.cwd(), artifactRoot: cfg.artifactRoot, authorizedReviewers: ['someone'],
      product: { name: 'Gatekeeper', version: '0.1.0' }, project: cfg.project,
    });
    assert.ok(!report.findings.some((f) => f.status === 'FAIL'), JSON.stringify(report.findings.filter((f) => f.status === 'FAIL')));
    assert.ok(report.findings.some((f) => /appendix/i.test(JSON.stringify(f))), 'the appendix folder is acknowledged, not silently skipped');
    assert.deepEqual(readdirSync(cfg.artifactRoot, { recursive: true }).sort(), before, 'the inspector wrote nothing');
    assert.ok(r.artifactDir);
  });

  it('describeAppendixError names the error without paths and truncates', () => {
    const text = describeAppendixError(Object.assign(new Error(`cannot open C:\\Users\\x\\artifacts\\a.json and /home/u/a/b.json ${'z'.repeat(500)}`), { code: 'ENOENT' }));
    assert.match(text, /^ENOENT: cannot open <path> and <path> /);
    assert.ok(!text.includes('Users') && !text.includes('/home'));
    assert.ok(text.length < 260);
  });
});
