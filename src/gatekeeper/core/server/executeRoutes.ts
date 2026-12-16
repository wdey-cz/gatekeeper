import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Router } from 'express';
import { z } from 'zod';
import type { GatekeeperConfig } from '../config';
import { environmentChoices } from '../../projects/context';
import type { PlaywrightPlanService } from '../execute/service';
import { planClarifications, planKnowledge } from '../execute/service';
import type { PlaywrightGenerateService } from '../execute/generate';
import type { PlaywrightRunService } from '../execute/run';
import { EXECUTION_ID, type ExecutionStoryService } from '../execute/executionStory';
import { buildFeatureFiles, FEATURE_FILE, packageFeatureFiles, verifiedAdoIds, type FeatureCaseFacts } from '../execute/gherkin';
import { expectedResultId } from '../execute/playwrightPlan';
import { RegistryStore } from '../publish/registry';
import type { ExecutionStoryRunService } from '../execute/executionStoryRun';
import type { ExecutionPlaywrightExecuteService } from '../execute/playwrightExecute';
import type { ExecutionPlaywrightHealService } from '../execute/playwrightHeal';
import type { ExecutionPlaywrightPlanService } from '../execute/playwrightPlan';
import { EVIDENCE_FILE, RUN_ID } from '../execute/schema';
import { ExecuteError, ExecuteStore } from '../execute/store';
import type { PlannerAttempt } from '../execute/schema';
import { sha256 } from '../publish/store';
import type { ReviewService } from '../review/service';

/**
 * Playwright Tests workflow routes (Execute). Stage E1: one read-only view. Stage E2: starting a planner attempt as a Workspace job.
 * Stage E3: edit (a new revision), approve and revoke. Any authenticated Workspace user may do these; the identity is the Workspace session's
 * `actor`, never a value from the request. The typed name is an acknowledgement only.
 * No route accepts a path, a prompt, a URL or a test data value, or runs a test; the existing session/CSRF/Host/Origin protections apply.
 * The planner job itself is built in app.ts (the same job queue, one Claude job at a time).
 */

export interface ExecuteRouteDeps {
  api: Router;
  config: GatekeeperConfig;
  /** Bound to this Workspace's project: verifies each run (complete, project, ADO project) before it is used. */
  review: ReviewService;
  planner: PlaywrightPlanService;
  /** Stage E4: generation of Playwright specifications from the approved plan (tool-less; nothing is executed or copied). */
  generator: PlaywrightGenerateService;
  startGenerate: (input: { storyId: number; runId: string }) => unknown;
  /** Stage E5: runs a stored generation with Playwright (a separate service; nothing is generated here). */
  runner: PlaywrightRunService;
  startRun: (input: { storyId: number; runId: string; generationId: string; typedName: string; acknowledgeWrites: boolean }) => unknown;
  /** Create Execution Story: one tool-less session consolidates the approved cases; the data is collected in Execute. */
  stories: ExecutionStoryService;
  startStory: (input: { storyId: number; runId: string }) => unknown;
  /** Execute: runs the saved execution story in one guided browser session; its progress is `execution.log`. */
  storyRun: ExecutionStoryRunService;
  startStoryRun: (input: { storyId: number; runId: string; executionId: string }) => unknown;
  /** V2 Save Plan: the Playwright planner for one saved execution story (plan.md and playwright-state.json beside its execution_plan.json). */
  execPlan: ExecutionPlaywrightPlanService;
  startExecPlan: (input: { storyId: number; runId: string; executionId: string; instructions?: string }) => unknown;
  /** V2 Execute: generate (reusing valid tests), run and report as one job; the report and the outcomes are read here. */
  execute: ExecutionPlaywrightExecuteService;
  startExecute: (input: { storyId: number; runId: string; executionId: string; typedName: string }) => unknown;
  heal: ExecutionPlaywrightHealService;
  startHeal: (input: { storyId: number; runId: string; executionId: string; typedName: string }) => unknown;
  /** Queues the planner job (app.ts); the environment has already been validated by `planner.preflight`. */
  startPlan: (input: { storyId: number; runId: string; environment: string }) => unknown;
  /** The authenticated Workspace identity (the session actor). */
  actor: string;
  storyParam: (raw: string) => number;
  runParam: (raw: string) => string;
}

const RunBody = z.object({ generationId: z.string().regex(/^G\d{3}$/), typedName: z.string().max(200), acknowledgeWrites: z.literal(true) }).strict();
const GenerateBody = z.object({}).strict();
const StoryBody = z.object({}).strict();
// Save Plan: the only field is the person's own explicit instructions, kept exactly as typed (no length limit and no content check by owner decision).
const SavePlanBody = z.object({ instructions: z.string().optional() }).strict();
const EditedPlanBody = z.object({ markdown: z.string().min(1).max(400_000), expectedRevision: z.number().int().min(0) }).strict();
const ExecuteBody = z.object({ typedName: z.string().max(200) }).strict();
const StoryDataBody = z.object({ values: z.array(z.object({ name: z.string().min(1).max(80), value: z.string().max(600) }).strict()).min(1).max(60) }).strict();
const PlanBody = z.object({ environment: z.string().max(40) }).strict();
const EditBody = z.object({ expectedRevision: z.number().int().min(1), markdown: z.string().max(200_000) }).strict();
const ApproveBody = z.object({ expectedRevision: z.number().int().min(1), planRevision: z.number().int().min(1), typedName: z.string().max(200) }).strict();
const RevokeBody = z.object({ expectedRevision: z.number().int().min(1), typedName: z.string().max(200) }).strict();

export function registerExecuteRoutes(d: ExecuteRouteDeps): void {
  const store = new ExecuteStore(d.config);
  const base = '/stories/:storyId/runs/:runId/execute';
  const target = (req: { params: Record<string, unknown> }) => ({ storyId: d.storyParam(String(req.params.storyId)), runId: d.runParam(String(req.params.runId)) });

  // Create Execution Story. The story is built from every approved case the backend reads itself; no route accepts cases, a prompt, a path or an
  // environment. Test data values are validated and kept in the execution story only (never in Review) and are never returned for a credential.
  const storyId = (req: { params: Record<string, unknown> }): string => {
    const id = String(req.params.executionId);
    if (!EXECUTION_ID.test(id)) throw new ExecuteError('invalid-input', 'Invalid execution story ID.');
    return id;
  };
  d.api.get(`${base}/execution-stories`, (req, res) => {
    const t = target(req);
    res.json({ storyId: t.storyId, runId: t.runId, ...d.stories.overview(t.storyId, t.runId) });
  });
  d.api.post(`${base}/execution-stories`, (req, res) => {
    const t = target(req);
    StoryBody.parse(req.body ?? {});
    d.stories.preflight(t.storyId, t.runId);
    res.status(202).json(d.startStory(t));
  });
  d.api.get(`${base}/execution-stories/:executionId`, (req, res) => {
    const t = target(req);
    res.json(d.stories.read(t.storyId, t.runId, storyId(req)));
  });
  // Gherkin feature files of a saved story: rendered from execution_plan.json on every request (nothing is stored, nothing is written), so a
  // downloaded copy can never change the story. Read-only; no route accepts a path, a name that is not a known feature, or any content.
  const featurePackage = (req: { params: Record<string, unknown> }) => {
    const t = target(req);
    const executionId = storyId(req);
    const view = d.stories.read(t.storyId, t.runId, executionId);
    if (!view.features || view.features.length === 0) throw new ExecuteError('not-found', 'This execution story has no feature files.');
    const approved = d.stories.approvedCases(t.storyId, t.runId);
    const cases: FeatureCaseFacts[] = approved.map((c) => ({
      localCaseId: c.localCaseId, title: c.case.title,
      expectedResultIds: c.case.steps.flatMap((st, i) => (st.expectedResult.trim() ? [expectedResultId(c.localCaseId, i + 1)] : [])),
    }));
    let adoIds = new Map<string, number>();
    try { adoIds = verifiedAdoIds(new RegistryStore(d.config.artifactRoot, undefined, d.config.project).read(t.storyId).entries, t.runId, cases.map((c) => c.localCaseId)); } catch { /* shown as not published */ }
    const files = buildFeatureFiles(view.features, { storyId: t.storyId, runId: t.runId, executionId, cases, adoIds, data: view.test_data_required });
    return { t, executionId, files };
  };
  const sendFile = (res: import('express').Response, type: string, name: string, body: string | Buffer): void => {
    res.set({ 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="${name}"` }).send(body);
  };
  d.api.get(`${base}/execution-stories/:executionId/features.zip`, (req, res) => {
    const p = featurePackage(req);
    sendFile(res, 'application/zip', `gatekeeper-${p.t.storyId}-${p.executionId}-features.zip`, packageFeatureFiles(p.files));
  });
  d.api.get(`${base}/execution-stories/:executionId/features/test-data/:file`, (req, res) => {
    const name = /^(.+)\.json$/.exec(String(req.params.file))?.[1] ?? '';
    if (!FEATURE_FILE.safeParse(name).success) throw new ExecuteError('invalid-input', 'Invalid feature test-data file name.');
    const f = featurePackage(req).files.find((x) => x.path === `features/test-data/${name}.json`);
    if (!f) throw new ExecuteError('not-found', 'No such feature test-data file.');
    sendFile(res, 'application/json; charset=utf-8', `${name}.json`, f.content);
  });
  d.api.get(`${base}/execution-stories/:executionId/features/:file`, (req, res) => {
    const name = /^(.+)\.feature$/.exec(String(req.params.file))?.[1] ?? '';
    if (!FEATURE_FILE.safeParse(name).success) throw new ExecuteError('invalid-input', 'Invalid feature file name.');
    const f = featurePackage(req).files.find((x) => x.path === `features/${name}.feature`);
    if (!f) throw new ExecuteError('not-found', 'No such feature file.');
    sendFile(res, 'text/plain; charset=utf-8', `${name}.feature`, f.content);
  });
  d.api.post(`${base}/execution-stories/:executionId/execute`, (req, res) => {
    const t = target(req);
    StoryBody.parse(req.body ?? {});
    const executionId = storyId(req);
    d.storyRun.preflight(t.storyId, t.runId, executionId);
    res.status(202).json(d.startStoryRun({ ...t, executionId }));
  });
  d.api.get(`${base}/execution-stories/:executionId/log`, (req, res) => {
    const t = target(req);
    const from = z.coerce.number().int().min(0).max(1_000_000).catch(0).parse(req.query.from);
    d.review.executeInputs(t.storyId, t.runId); // verifies the run first
    res.json(d.storyRun.readLog(t.storyId, t.runId, storyId(req), from));
  });
  // The two reports of a finished story run: by validated IDs only, as attachments (never rendered inline on the Workspace origin).
  for (const kind of ['html', 'pdf'] as const) {
    d.api.get(`${base}/execution-stories/:executionId/execution-report.${kind}`, (req, res) => {
      const t = target(req);
      d.review.executeInputs(t.storyId, t.runId); // verifies the run first
      const r = d.storyRun.reportFile(t.storyId, t.runId, storyId(req), kind);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
      res.setHeader('Content-Disposition', `attachment; filename="${r.name}"`);
      res.type(r.type).send(readFileSync(r.file));
    });
  }
  // V2 Save Plan. The state (and the verified plan text) of one saved execution story; everything is read by the backend.
  d.api.get(`${base}/execution-stories/:executionId/playwright`, (req, res) => {
    const t = target(req);
    d.review.executeInputs(t.storyId, t.runId); // verifies the run first
    res.setHeader('Cache-Control', 'no-store');
    res.json(d.execPlan.view({ ...t, executionId: storyId(req) }));
  });
  // Starts Save Plan: no body field is accepted (the story, the cases and the data are read by the backend). An orphaned earlier operation is
  // recovered first; a running one is never touched. There is no second confirmation here: the one typed name belongs to Execute.
  d.api.post(`${base}/execution-stories/:executionId/playwright/plan`, async (req, res) => {
    const t = target(req);
    const body = SavePlanBody.parse(req.body ?? {});
    const ids = { ...t, executionId: storyId(req) };
    await d.execPlan.prepare(ids);
    res.status(202).json(d.startExecPlan({ ...ids, ...(body.instructions !== undefined ? { instructions: body.instructions } : {}) }));
  });
  // Saves a plan.md that a person edited (plan.md is the authority). Validated against the approved cases and written through the store; it starts
  // no job. Refused while a Save Plan or Execute job runs. The generated tests of the earlier text are cleared and made again by the next Execute.
  d.api.put(`${base}/execution-stories/:executionId/playwright/plan`, async (req, res) => {
    const t = target(req);
    const body = EditedPlanBody.parse(req.body ?? {});
    const r = await d.execPlan.saveEditedPlan({ ...t, executionId: storyId(req), markdown: body.markdown, expectedRevision: body.expectedRevision });
    res.json({ revision: r.revision });
  });
  // V2 Execute: one typed name starts generation (valid tests are reused), the run and the report as one job. Everything else is read by the
  // backend; no environment, URL, path, outcome or ID is accepted. Any signed-in Workspace user may do this, as for Save Plan.
  d.api.post(`${base}/execution-stories/:executionId/playwright/execute`, (req, res) => {
    const t = target(req);
    const b = ExecuteBody.parse(req.body ?? {});
    const ids = { ...t, executionId: storyId(req) };
    d.review.executeInputs(t.storyId, t.runId); // verifies the run first
    d.execute.preflight(ids, b.typedName);
    res.status(202).json(d.startExecute({ ...ids, typedName: b.typedName }));
  });
  // Heal and run again. GET says whether Heal is offered (the Healer agent is on, tests failed in the last run, nothing is running). POST starts one
  // job: the Healer agent repairs the failed spec files, the backend validates them, then the ordinary Execute runs. Same typed name as Execute; nothing
  // else is accepted (no file, test, locator or path).
  d.api.get(`${base}/execution-stories/:executionId/playwright/heal`, (req, res) => {
    const t = target(req);
    d.review.executeInputs(t.storyId, t.runId);
    res.setHeader('Cache-Control', 'no-store');
    res.json(d.heal.status({ ...t, executionId: storyId(req) }));
  });
  d.api.post(`${base}/execution-stories/:executionId/playwright/heal`, (req, res) => {
    const t = target(req);
    const b = ExecuteBody.parse(req.body ?? {});
    const ids = { ...t, executionId: storyId(req) };
    d.review.executeInputs(t.storyId, t.runId); // verifies the run first
    d.execute.preflight(ids, b.typedName);
    d.heal.preflight(ids);
    res.status(202).json(d.startHeal({ ...ids, typedName: b.typedName }));
  });
  // The case outcomes of the stored results (derived by the backend) and the state of the report.
  d.api.get(`${base}/execution-stories/:executionId/playwright/results`, (req, res) => {
    const t = target(req);
    d.review.executeInputs(t.storyId, t.runId);
    res.setHeader('Cache-Control', 'no-store');
    res.json(d.execute.outcomes({ ...t, executionId: storyId(req) }));
  });
  // Makes the report again from the stored results. It starts no test and needs no confirmation: it writes only the two derived report files.
  d.api.post(`${base}/execution-stories/:executionId/playwright/report`, async (req, res) => {
    const t = target(req);
    StoryBody.parse(req.body ?? {});
    d.review.executeInputs(t.storyId, t.runId);
    res.json(await d.execute.generateReport({ ...t, executionId: storyId(req) }));
  });
  // The two report files, only while they match the current verified results: by validated IDs, as attachments (never rendered inline).
  for (const kind of ['html', 'pdf'] as const) {
    d.api.get(`${base}/execution-stories/:executionId/playwright-report.${kind}`, (req, res) => {
      const t = target(req);
      d.review.executeInputs(t.storyId, t.runId);
      const r = d.execute.reportFile({ ...t, executionId: storyId(req) }, kind);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      res.setHeader('Content-Disposition', `attachment; filename="${r.name}"`);
      res.type(r.type).send(r.bytes);
    });
  }
  d.api.put(`${base}/execution-stories/:executionId/data`, (req, res) => {
    const t = target(req);
    const b = StoryDataBody.parse(req.body ?? {});
    res.json(d.stories.supplyData({ ...t, executionId: storyId(req), values: b.values }));
  });

  d.api.get(base, (req, res) => {
    const { storyId, runId } = target(req);
    // The review service verifies the run first, so a run that is not usable never reaches the execute folder.
    const inputs = d.review.executeInputs(storyId, runId);
    const state = store.readState(storyId, runId);
    const problems: string[] = [];
    const attempts: PlannerAttempt[] = [];
    for (const id of store.attemptIds(storyId, runId)) {
      try { const a = store.readAttempt(storyId, runId, id); if (a) attempts.push(a); } catch (error) { if (error instanceof ExecuteError) problems.push(error.message); else throw error; }
    }
    const revisions = store.revisionNumbers(storyId, runId);
    const latest = revisions.at(-1) ?? null;
    const text = latest === null ? null : store.readRevision(storyId, runId, latest);
    // An approved plan must have its plan.md, unchanged. A difference is reported, never repaired.
    const planMd = store.readPlanMd(storyId, runId);
    if (state?.status === 'approved') {
      if (planMd === null) problems.push('The plan is recorded as approved but plan.md is missing; it is not repaired.');
      else if (sha256(planMd) !== state.approved?.planSha256) problems.push('plan.md does not match the approved revision; it is not repaired.');
    } else if (planMd !== null) problems.push('plan.md exists although the plan is not approved; it is not removed or repaired.');
    // Stage E4: every generation, verified. A generation that fails verification is listed with its problem and never used or repaired.
    const generations = store.generationIds(storyId, runId).reverse().map((id) => {
      const { manifest: m, problem } = store.readGeneration(storyId, runId, id);
      return m
        ? { generationId: id, valid: true as const, problem: null, createdAt: m.createdAt, environment: m.environment, plan: m.plan, files: m.files.map((f) => ({ path: f.path, bytes: f.bytes })), tests: m.tests, mapping: m.mapping, notes: m.notes }
        : { generationId: id, valid: false as const, problem, createdAt: null, environment: null, plan: null, files: [], tests: [], mapping: null, notes: [] };
    });
    // Stage E5: every execution run with its verified results. A damaged record is reported and never used or repaired.
    const runs = store.runIds(storyId, runId).reverse().flatMap((xid) => {
      try {
        const record = store.readRunRecord(storyId, runId, xid);
        if (!record) return [];
        const { results, problem } = store.readResults(storyId, runId, xid);
        return [{ executionRunId: xid, record, results, problem }];
      } catch (error) { if (error instanceof ExecuteError) { problems.push(error.message); return []; } throw error; }
    });
    res.json({
      storyId, runId, state, generations, runs, cases: inputs.cases, testData: inputs.testData,
      // Whether the Review answers that apply to the plan's cases still match the ones it was made with (no answer text).
      clarifications: state && state.cases.length ? (({ context: _context, ...status }) => status)(planClarifications(d.review, state)) : null,
      knowledge: state && state.cases.length ? planKnowledge(d.config.project, state) : null,
      environments: environmentChoices(d.config.project).filter((e) => e.selectable).map((e) => ({ key: e.key, label: e.label })),
      attempts: attempts.reverse(), revisions,
      plan: latest !== null && text !== null ? { revision: latest, markdown: text, sha256: sha256(text) } : null,
      problems,
    });
  });

  // Starts one planner attempt as a job. Everything that can be refused is refused first; a second plan job for the story is refused by the queue.
  d.api.post(`${base}/plan`, (req, res) => {
    const { storyId, runId } = target(req);
    const b = PlanBody.parse(req.body ?? {});
    const { environment } = d.planner.preflight(storyId, runId, b.environment);
    res.status(202).json(d.startPlan({ storyId, runId, environment }));
  });

  // Stage E3. Each call states the state revision it is based on; a change since then is a 409.
  d.api.put(`${base}/plan`, async (req, res) => {
    const { storyId, runId } = target(req);
    const b = EditBody.parse(req.body ?? {});
    res.json(await d.planner.saveEdit({ storyId, runId, expectedRevision: b.expectedRevision, markdown: b.markdown, actor: d.actor }));
  });
  d.api.post(`${base}/approve`, async (req, res) => {
    const { storyId, runId } = target(req);
    const b = ApproveBody.parse(req.body ?? {});
    res.json(await d.planner.approve({ storyId, runId, expectedRevision: b.expectedRevision, planRevision: b.planRevision, typedName: b.typedName, actor: d.actor }));
  });
  d.api.post(`${base}/revoke`, async (req, res) => {
    const { storyId, runId } = target(req);
    const b = RevokeBody.parse(req.body ?? {});
    await d.planner.revoke({ storyId, runId, expectedRevision: b.expectedRevision, typedName: b.typedName, actor: d.actor });
    res.json({ ok: true });
  });

  // Stage E4: starts generation from the approved plan as a Workspace job. Everything that can be refused is refused first.
  d.api.post(`${base}/generate`, (req, res) => {
    const { storyId, runId } = target(req);
    GenerateBody.parse(req.body ?? {});
    d.generator.preflight(storyId, runId);
    res.status(202).json(d.startGenerate({ storyId, runId }));
  });

  // Stage E5: starts a Playwright run of one stored generation as a Workspace job. Everything that can be refused is refused first. The
  // typed name is an acknowledgement; the identity recorded is the session actor.
  d.api.post(`${base}/run`, (req, res) => {
    const { storyId, runId } = target(req);
    const b = RunBody.parse(req.body ?? {});
    if (!b.typedName.trim()) throw new ExecuteError('invalid-input', 'Type your name to confirm the run.');
    d.runner.preflight(storyId, runId, b.generationId);
    res.status(202).json(d.startRun({ storyId, runId, ...b }));
  });

  // Evidence screenshots of one execution run: only files the verified results.json lists, by validated name, never a path.
  d.api.get(`${base}/runs/:xid/evidence/:file`, (req, res) => {
    const { storyId, runId } = target(req);
    const xid = String(req.params.xid);
    const file = String(req.params.file);
    if (!RUN_ID.test(xid) || !EVIDENCE_FILE.test(file)) throw new ExecuteError('invalid-input', 'Invalid evidence request.');
    const { results } = store.readResults(storyId, runId, xid);
    const listed = results?.tests.flatMap((t) => t.evidence).find((e) => e.file === file);
    if (!listed) throw new ExecuteError('not-found', 'No such evidence file.');
    const bytes = readFileSync(store.evidencePath(storyId, runId, xid, file));
    if (createHash('sha256').update(bytes).digest('hex') !== listed.sha256) throw new ExecuteError('invalid-state', 'The evidence file does not match its recorded hash.');
    res.set({ 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Disposition': 'inline' }).send(bytes);
  });
}
