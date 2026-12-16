import type { Request, Router } from 'express';
import { z } from 'zod';
import { parseSuiteReference, type SuiteProvider } from '../resources/adoSuite';
import { LibraryError, type ReferenceLibraryService } from '../resources/library/store';
import { previewLibraryDocument } from '../resources/library/documents';
import { ENTRY_ID, LIBRARY_LIMITS } from '../resources/library/schema';

/**
 * Reference library routes (GateKeeper V2, Stage 1): the permanent, project-level library under `project_knowledge/<project>/`.
 *
 * Routes validate input and call the service; every rule lives in `ReferenceLibraryService`. There is no run-only
 * path here, no URL fetch, and the client never names a path, organization, project or URL to retrieve. The only
 * outbound reads are the same explicit, read-only Azure DevOps suite lookups that the per-story resources use.
 */

export interface LibraryRouteDeps {
  api: Router;
  library: ReferenceLibraryService;
  actor: string;
  /** A read-only suite provider bound to the plan the person named (read live). */
  suiteProvider: (planId: number) => Promise<SuiteProvider>;
  allowTicketValues: boolean;
  now?: () => Date;
}

const Rev = z.number().int().nonnegative();
const EntryRev = z.number().int().positive();
const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const Stages = z.array(z.string().max(40)).max(8).optional();
const B64_MAX = Math.ceil(LIBRARY_LIMITS.maxDocumentBytes / 3) * 4;
const Upload = { name: z.string().min(1).max(400), dataBase64: z.string().min(1).max(B64_MAX).regex(/^[A-Za-z0-9+/]*={0,2}$/) };
const PlanId = z.number().int().positive().max(2_000_000_000);
const Suite = z.union([z.number(), z.string().max(300)]);
const CaseIds = z.array(z.number().int()).max(50);

const Bodies = {
  link: z.object({ expectedRevision: Rev, key: z.string().max(80), url: z.string().max(LIBRARY_LIMITS.maxUrlChars + 50), stages: Stages }).strict(),
  instruction: z.object({ expectedRevision: Rev, title: z.string().max(400), body: z.string().max(LIBRARY_LIMITS.maxInstructionChars * 2), stages: Stages }).strict(),
  docPreview: z.object(Upload).strict(),
  doc: z.object({ expectedRevision: Rev, ...Upload, expectedPreviewSha256: Hash, stages: Stages }).strict(),
  suiteDiscover: z.object({ planId: PlanId, suite: Suite }).strict(),
  suiteRetrieve: z.object({ planId: PlanId, suite: Suite, caseIds: CaseIds }).strict(),
  suite: z.object({
    expectedRevision: Rev, planId: PlanId, suite: Suite, caseIds: CaseIds, expectedRetrievalSha256: Hash,
    title: z.string().max(400).optional(), url: z.string().max(LIBRARY_LIMITS.maxUrlChars + 50).optional(), stages: Stages,
  }).strict(),
  reviseInstruction: z.object({ expectedRevision: Rev, expectedEntryRevision: EntryRev, title: z.string().max(400), body: z.string().max(LIBRARY_LIMITS.maxInstructionChars * 2), stages: Stages }).strict(),
  refreshSuite: z.object({
    expectedRevision: Rev, expectedEntryRevision: EntryRev, caseIds: CaseIds, expectedRetrievalSha256: Hash,
    title: z.string().max(400).optional(), url: z.string().max(LIBRARY_LIMITS.maxUrlChars + 50).nullable().optional(), stages: Stages,
  }).strict(),
  accept: z.object({ expectedRevision: Rev, expectedEntryRevision: EntryRev, expectedEntryHash: Hash, note: z.string().max(2000).optional() }).strict(),
  reject: z.object({ expectedRevision: Rev, expectedEntryRevision: EntryRev, reason: z.string().max(2000) }).strict(),
  retire: z.object({ expectedRevision: Rev, reason: z.string().max(2000) }).strict(),
};

const parse = <T extends z.ZodTypeAny>(schema: T, req: Request): z.infer<T> => schema.parse(req.body ?? {});

const entryParam = (raw: string): string => {
  if (!ENTRY_ID.test(raw)) throw new LibraryError('invalid-input', 'Invalid library entry ID.');
  return raw;
};

export const decode = (b64: string): Buffer => {
  if (b64.length % 4 !== 0) throw new LibraryError('invalid-input', 'The uploaded file is not valid base64.');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > LIBRARY_LIMITS.maxDocumentBytes) throw new LibraryError('limit', `The file has ${buf.length} bytes; at most ${LIBRARY_LIMITS.maxDocumentBytes} bytes are allowed in the library.`);
  return buf;
};

export function registerLibraryRoutes(d: LibraryRouteDeps): void {
  const { api, library, actor } = d;
  const suiteOpts = { storyId: 0, allowTicketValues: d.allowTicketValues };

  api.get('/library', (_req, res) => { res.json(library.view()); });
  api.get('/library/audit', (_req, res) => { res.json(library.audit()); });

  api.post('/library/links', async (req, res) => {
    const b = parse(Bodies.link, req);
    const r = await library.addLink({ actor, ...b });
    res.status(201).json({ entryId: r.entryId, ...library.view() });
  });

  api.post('/library/instructions', async (req, res) => {
    const b = parse(Bodies.instruction, req);
    const r = await library.addInstruction({ actor, ...b });
    res.status(201).json({ entryId: r.entryId, warnings: r.warnings, ...library.view() });
  });

  // Documents: a preview stores nothing; the save verifies the same bytes against the previewed reading.
  api.post('/library/documents/preview', async (req, res) => {
    const b = parse(Bodies.docPreview, req);
    const { content: _content, ...preview } = await previewLibraryDocument(b.name, decode(b.dataBase64), { allowTicketValues: d.allowTicketValues, now: d.now });
    res.json(preview);
  });
  api.post('/library/documents', async (req, res) => {
    const b = parse(Bodies.doc, req);
    const r = await library.addDocument({ actor, expectedRevision: b.expectedRevision, name: b.name, bytes: decode(b.dataBase64), expectedPreviewSha256: b.expectedPreviewSha256, stages: b.stages });
    res.status(201).json({ entryId: r.entryId, ...library.view() });
  });

  // Existing ADO suites: read-only lookups against the plan the person names; the reference is a numeric suite ID.
  api.post('/library/suites/discover', async (req, res) => {
    const b = parse(Bodies.suiteDiscover, req);
    const suiteId = parseSuiteReference(b.suite); // a pasted URL is refused before anything is requested
    res.json(await (await d.suiteProvider(b.planId)).discover(suiteId, suiteOpts));
  });
  api.post('/library/suites/retrieve', async (req, res) => {
    const b = parse(Bodies.suiteRetrieve, req);
    const suiteId = parseSuiteReference(b.suite);
    const { content: _content, ...preview } = await (await d.suiteProvider(b.planId)).retrieve(suiteId, b.caseIds, suiteOpts);
    res.json(preview);
  });
  api.post('/library/suites', async (req, res) => {
    const b = parse(Bodies.suite, req);
    const content = await (await d.suiteProvider(b.planId)).retrieveForSave(parseSuiteReference(b.suite), b.caseIds, b.expectedRetrievalSha256, suiteOpts);
    const r = await library.addSuite({ actor, expectedRevision: b.expectedRevision, content, title: b.title, url: b.url ?? null, stages: b.stages });
    res.status(201).json({ entryId: r.entryId, ...library.view() });
  });

  // A new revision of an instruction, or a refresh of a suite from the plan it was retrieved from.
  api.put('/library/:entryId', async (req, res) => {
    const entryId = entryParam(req.params.entryId);
    const raw = (req.body ?? {}) as Record<string, unknown>;
    if ('caseIds' in raw) {
      const b = Bodies.refreshSuite.parse(raw);
      const source = library.suiteSource(entryId); // the client cannot change the plan or the suite
      const content = await (await d.suiteProvider(source.planId)).retrieveForSave(source.suiteId, b.caseIds, b.expectedRetrievalSha256, suiteOpts);
      await library.refreshSuite({ actor, expectedRevision: b.expectedRevision, entryId, expectedEntryRevision: b.expectedEntryRevision, content, title: b.title, url: b.url, stages: b.stages });
      res.json(library.view());
      return;
    }
    const b = Bodies.reviseInstruction.parse(raw);
    const r = await library.reviseInstruction({ actor, entryId, ...b });
    res.json({ warnings: r.warnings, ...library.view() });
  });

  // Review: strict, authorized reviewers only (enforced by the service).
  api.post('/library/:entryId/:action', async (req, res) => {
    const entryId = entryParam(req.params.entryId);
    const action = req.params.action;
    if (action === 'accept') await library.accept({ actor, entryId, ...parse(Bodies.accept, req) });
    else if (action === 'reject') await library.reject({ actor, entryId, ...parse(Bodies.reject, req) });
    else if (action === 'retire') await library.retire({ actor, entryId, ...parse(Bodies.retire, req) });
    else throw new LibraryError('not-found', 'Unknown library action.');
    res.json(library.view());
  });
}
