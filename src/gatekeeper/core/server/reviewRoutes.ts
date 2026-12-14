import type { Router } from 'express';
import { z } from 'zod';
import type { GatekeeperConfig } from '../config';
import { DATA_ID, GAP_ID } from '../review/schema';
import type { ReviewService } from '../review/service';
import { listReviewStories } from '../review/stories';
import { WorkspaceService } from '../publish/workspace';

/**
 * Review routes (Stage R1): what a person reviews in one completed run, and the few things they may record. Strict bodies, validated
 * parameters, the existing session/CSRF/Host/Origin protections (mounted under the same router). No route runs Claude, calls Azure
 * DevOps, reads a file by path, or touches a test case: approvals stay in the existing review workspace routes.
 */

export interface ReviewRouteDeps {
  api: Router;
  config: GatekeeperConfig;
  /** Bound to this Workspace's project: verifies each run (complete, project, ADO project) before it is used. */
  service: ReviewService;
  /** The same service without the ADO-project check, for the project-neutral story list. */
  listingService: ReviewService;
  storyParam: (raw: string) => number;
  runParam: (raw: string) => string;
  actor: string;
  badRequest: (message: string) => Error;
}

const Revision = z.number().int().min(0).max(1_000_000);
const Bodies = {
  answer: z.object({ expectedRevision: Revision, answer: z.string().min(1).max(1000) }).strict(),
  clear: z.object({ expectedRevision: Revision }).strict(),
  link: z.object({ expectedRevision: Revision, localCaseId: z.string().regex(/^TC-\d{3}$/), dependency: z.string().min(1).max(5000), gapId: z.string().max(20) }).strict(),
  unlink: z.object({ expectedRevision: Revision, localCaseId: z.string().regex(/^TC-\d{3}$/), dependency: z.string().min(1).max(5000) }).strict(),
  resolve: z.object({ expectedRevision: Revision, note: z.string().max(500).nullable().optional() }).strict(),
  reopen: z.object({ expectedRevision: Revision, reason: z.string().min(1).max(500) }).strict(),
  // The value is accepted as given (credentials included) and is never echoed back, logged or audited. Absent value: only the case selection changes.
  data: z.object({
    expectedRevision: Revision, value: z.string().max(500).nullable().optional(), applyToAll: z.boolean(), caseIds: z.array(z.string().regex(/^TC-\d{3}$/)).max(500).optional(),
  }).strict(),
};

export function registerReviewRoutes(d: ReviewRouteDeps): void {
  const { api, config, service, actor } = d;
  const target = (req: { params: Record<string, unknown> }) => ({ storyId: d.storyParam(String(req.params.storyId)), runId: d.runParam(String(req.params.runId)) });
  const gapParam = (raw: unknown): string => { if (typeof raw !== 'string' || !GAP_ID.test(raw)) throw d.badRequest('Invalid gap ID.'); return raw; };
  const dataParam = (raw: unknown): string => { if (typeof raw !== 'string' || !DATA_ID.test(raw)) throw d.badRequest('Invalid test data ID.'); return raw; };
  const base = '/stories/:storyId/runs/:runId/review';

  api.get('/review/stories', (_req, res) => { res.json({ stories: listReviewStories(config.artifactRoot, d.listingService, (s, r) => new WorkspaceService(config).read(s, r)) }); });
  api.get(base, async (req, res) => { const { storyId, runId } = target(req); res.json(await service.open(storyId, runId)); });
  api.get(`${base}/audit`, (req, res) => { const { storyId, runId } = target(req); res.json(service.audit(storyId, runId)); });
  // What a new generation run would receive from this run's Review answers: the count and the gaps (the answers themselves are in the view).
  api.get(`${base}/clarifications`, (req, res) => {
    const { storyId, runId } = target(req);
    const ctx = service.agentContext(storyId, runId);
    res.json({ storyId, runId, items: ctx.items.length, gapIds: ctx.items.map((i) => i.gapId), digest: ctx.digest });
  });

  api.post(`${base}/gaps/:gapId/answer`, async (req, res) => {
    const { storyId, runId } = target(req);
    const b = Bodies.answer.parse(req.body ?? {});
    res.json(await service.answerGap(storyId, runId, { actor, expectedRevision: b.expectedRevision, gapId: gapParam(req.params.gapId), answer: b.answer }));
  });
  // Clears the current answer (it stays in the answer history). Same scope, revision check and audit as answering.
  api.delete(`${base}/gaps/:gapId/answer`, async (req, res) => {
    const { storyId, runId } = target(req);
    const b = Bodies.clear.parse(req.body ?? {});
    res.json(await service.clearAnswer(storyId, runId, { actor, expectedRevision: b.expectedRevision, gapId: gapParam(req.params.gapId) }));
  });
  // A person links one case's assumption dependency to an assumption gap, or removes that link. Same scope, revision check and audit.
  api.post(`${base}/assumption-links`, async (req, res) => {
    const { storyId, runId } = target(req);
    const b = Bodies.link.parse(req.body ?? {});
    res.json(await service.linkAssumption(storyId, runId, { actor, expectedRevision: b.expectedRevision, localCaseId: b.localCaseId, dependency: b.dependency, gapId: gapParam(b.gapId) }));
  });
  api.delete(`${base}/assumption-links`, async (req, res) => {
    const { storyId, runId } = target(req);
    const b = Bodies.unlink.parse(req.body ?? {});
    res.json(await service.unlinkAssumption(storyId, runId, { actor, expectedRevision: b.expectedRevision, localCaseId: b.localCaseId, dependency: b.dependency }));
  });
  api.post(`${base}/gaps/:gapId/resolve`, async (req, res) => {
    const { storyId, runId } = target(req);
    const b = Bodies.resolve.parse(req.body ?? {});
    res.json(await service.resolveGap(storyId, runId, { actor, expectedRevision: b.expectedRevision, gapId: gapParam(req.params.gapId), note: b.note ?? null }));
  });
  api.post(`${base}/gaps/:gapId/reopen`, async (req, res) => {
    const { storyId, runId } = target(req);
    const b = Bodies.reopen.parse(req.body ?? {});
    res.json(await service.reopenGap(storyId, runId, { actor, expectedRevision: b.expectedRevision, gapId: gapParam(req.params.gapId), reason: b.reason }));
  });
  api.post(`${base}/test-data/:dataId`, async (req, res) => {
    const { storyId, runId } = target(req);
    const b = Bodies.data.parse(req.body ?? {});
    res.json(await service.supplyTestData(storyId, runId, { actor, expectedRevision: b.expectedRevision, dataId: dataParam(req.params.dataId), value: b.value ?? null, applyToAll: b.applyToAll, caseIds: b.caseIds ?? [] }));
  });
}
