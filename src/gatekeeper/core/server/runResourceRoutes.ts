import type { Request, Router } from 'express';
import { z } from 'zod';
import type { AdoTarget } from '../../../utils/ado/testManagementConfig';
import { parseSuiteReference, type SuiteProvider } from '../resources/adoSuite';
import { parseWikiReference, type WikiProvider } from '../resources/externalDocument';
import { LIBRARY_LIMITS } from '../resources/library/schema';
import { LibraryError } from '../resources/library/store';
import { RUN_ONLY_NUMERIC_IDS_ALLOWED, RunOnlyResourceStore, type RunOnlyInput } from '../resources/runonly/store';
import { decode } from './libraryRoutes';

/**
 * Run-only resource routes (GateKeeper V2). Run-only resources belong to a story and are saved durably (see
 * `RunOnlyResourceStore`); every later run of the story can use the accepted ones, and each run freezes its own copy.
 * Previews of documents and suites reuse the library's read-only preview routes; these routes only attach the reviewed
 * result to the story, review it, revise it, retire it or delete it. Anyone authenticated may do so, under the existing
 * session, CSRF, Host and Origin checks.
 */

export interface RunResourceRouteDeps {
  api: Router;
  store: RunOnlyResourceStore;
  actor: string;
  parseStory: (raw: string) => number;
  suiteProvider: (planId: number) => Promise<SuiteProvider>;
  /** Read-only Azure DevOps Wiki access of this project (the configured organization and project only). */
  wikiProvider: () => WikiProvider;
  /** Read lazily: with several projects only a project-bound configuration has a target. */
  target: () => AdoTarget;
  allowTicketValues: boolean;
}

const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const B64_MAX = Math.ceil(LIBRARY_LIMITS.maxDocumentBytes / 3) * 4;
const Create = z.discriminatedUnion('type', [
  z.object({ type: z.literal('link'), key: z.string().max(80), url: z.string().max(LIBRARY_LIMITS.maxUrlChars + 50) }).strict(),
  z.object({ type: z.literal('instruction'), title: z.string().max(400), body: z.string().max(LIBRARY_LIMITS.maxInstructionChars * 2) }).strict(),
  z.object({ type: z.literal('document'), name: z.string().min(1).max(400), dataBase64: z.string().min(1).max(B64_MAX).regex(/^[A-Za-z0-9+/]*={0,2}$/), expectedPreviewSha256: Hash }).strict(),
  z.object({
    type: z.literal('ado-suite'), planId: z.number().int().positive().max(2_000_000_000), suite: z.union([z.number(), z.string().max(300)]),
    caseIds: z.array(z.number().int()).max(50), expectedRetrievalSha256: Hash, title: z.string().max(400).optional(), url: z.string().max(LIBRARY_LIMITS.maxUrlChars + 50).optional(),
  }).strict(),
  // An Azure DevOps Wiki page link of the configured project: parsed as an identifier, never fetched as given.
  z.object({ type: z.literal('wiki'), url: z.string().min(1).max(2000), expectedPreviewSha256: Hash, title: z.string().max(400).optional() }).strict(),
]);
const WikiPreview = z.object({ url: z.string().min(1).max(2000) }).strict();
const Review = z.object({ expectedRevision: z.number().int().positive().optional() }).strict();
const Empty = z.object({}).strict();
const ID = /^TMP-\d{4}$/;
const parse = <T extends z.ZodTypeAny>(schema: T, req: Request): z.infer<T> => schema.parse(req.body ?? {});

/** The link as shown to people: origin and path only (query values other than pagePath and fragments are dropped). */
function canonicalWikiUrl(raw: string): string {
  const u = new URL(raw.trim());
  const pagePath = u.searchParams.get('pagePath');
  return `${u.origin}${u.pathname}${pagePath ? `?pagePath=${encodeURIComponent(pagePath)}` : ''}`;
}

export function registerRunResourceRoutes(d: RunResourceRouteDeps): void {
  const { api, store, actor } = d;
  // Run-only documents may be large: they are kept whole and chunked when a run freezes them.
  // Numeric test identifiers are allowed in story Wiki pages (RUN_ONLY_NUMERIC_IDS_ALLOWED); credential and personal-data checks still apply.
  const wikiOpts = { storyId: 0, allowTicketValues: RUN_ONLY_NUMERIC_IDS_ALLOWED, allowLarge: true };
  const base = '/stories/:storyId/run-only-resources';
  const storyOf = (req: Request): number => d.parseStory(req.params.storyId as string);
  const idOf = (req: Request): string => {
    const id = req.params.id as string;
    if (!ID.test(id)) throw new LibraryError('invalid-input', 'Invalid run-only resource ID.');
    return id;
  };
  const toInput = async (b: z.infer<typeof Create>): Promise<RunOnlyInput> => {
    if (b.type === 'link' || b.type === 'instruction') return b;
    if (b.type === 'document') return { type: 'document', name: b.name, bytes: decode(b.dataBase64), expectedPreviewSha256: b.expectedPreviewSha256 };
    if (b.type === 'wiki') {
      // Retrieved again now; only content equal to the preview the person reviewed is stored (409 document-changed otherwise).
      const content = await d.wikiProvider().retrieveForSave(parseWikiReference({ url: b.url }, d.target()), b.expectedPreviewSha256, wikiOpts);
      return { type: 'wiki', content, title: b.title, url: canonicalWikiUrl(b.url) };
    }
    const content = await (await d.suiteProvider(b.planId)).retrieveForSave(parseSuiteReference(b.suite), b.caseIds, b.expectedRetrievalSha256, { storyId: 0, allowTicketValues: d.allowTicketValues });
    return { type: 'ado-suite', content, title: b.title, url: b.url ?? null };
  };

  api.get(base, (req, res) => { res.json(store.view(storyOf(req), actor)); });

  // Read-only preview of one Wiki page. Nothing is stored; the response carries the hash that saving must match.
  api.post(`${base}/wiki/preview`, async (req, res) => {
    storyOf(req);
    const b = parse(WikiPreview, req);
    const { content: _content, ...preview } = await d.wikiProvider().retrieve(parseWikiReference({ url: b.url }, d.target()), wikiOpts);
    res.json(preview);
  });

  api.post(base, async (req, res) => {
    const storyId = storyOf(req);
    const input = await toInput(parse(Create, req));
    // V2 (owner decision 2026-12-12): no separate review step; the resource is usable once added (recorded in the audit).
    const r = await store.add(storyId, actor, input, { available: true });
    res.status(201).json({ id: r.id, warnings: r.warnings, ...store.view(storyId, actor) });
  });

  // A change is always a new revision that needs a new review.
  api.post(`${base}/:id/revise`, async (req, res) => {
    const storyId = storyOf(req);
    const id = idOf(req);
    const input = await toInput(parse(Create, req));
    const r = await store.revise(storyId, actor, id, input, { available: true });
    res.json({ id: r.id, revision: r.revision, warnings: r.warnings, ...store.view(storyId, actor) });
  });

  // Review: any authenticated user, including the submitter. Reviewer and time are recorded.
  api.post(`${base}/:id/:action`, async (req, res) => {
    const storyId = storyOf(req);
    const id = idOf(req);
    const action = req.params.action;
    if (action === 'accept' || action === 'reject') {
      const b = parse(Review, req);
      if (action === 'accept') await store.accept(storyId, actor, id, b.expectedRevision);
      else await store.reject(storyId, actor, id, b.expectedRevision);
    } else if (action === 'retire') {
      parse(Empty, req);
      await store.retire(storyId, actor, id);
    } else throw new LibraryError('not-found', 'Unknown run-only resource action.');
    res.json(store.view(storyId, actor));
  });

  // Explicit deletion removes the stored content and original files. Run snapshots that already froze it are untouched.
  api.delete(`${base}/:id`, async (req, res) => {
    const storyId = storyOf(req);
    await store.delete(storyId, actor, idOf(req));
    res.json(store.view(storyId, actor));
  });
}
