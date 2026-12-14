import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';

export interface AdoConfig {
  organization: string;
  project: string;
  pat: string;
}

export interface AdoTestStep {
  action: string;
  expected: string;
}

export interface AdoTestCase {
  id: number;
  title: string;
  steps: AdoTestStep[];
}

export interface AdoTestSuite {
  id: number;
  name: string;
}

const API_VERSION = '7.1';
/** Response header that carries the continuation token on Test Plan list endpoints (REST 7.1 docs). */
export const CONTINUATION_HEADER = 'x-ms-continuationtoken';
/** Work Items - Get Work Items Batch accepts at most 200 IDs per request (REST 7.1 docs). */
export const WORK_ITEMS_BATCH_MAX = 200;

function stripHtml(value: string): string {
  return value.replace(/<[^>]*>/g, '').trim();
}

// ---------------------------------------------------------------------------------------------------------
// Errors and redaction
// ---------------------------------------------------------------------------------------------------------

export type AdoErrorKind =
  | 'auth' // 401 / 403
  | 'not-found' // 404
  | 'bad-request' // 400 / 422
  | 'conflict' // 409
  | 'rate-limited' // 429
  | 'server' // 5xx
  | 'network' // fetch rejected
  | 'timeout' // request exceeded the client timeout
  | 'invalid-response' // body is not JSON or does not match the expected model
  | 'pagination'; // continuation loop or page limit exceeded

export class AdoApiError extends Error {
  /** Server-requested delay for 429 responses (Retry-After), when provided. */
  retryAfterMs?: number;

  constructor(
    readonly kind: AdoErrorKind,
    message: string,
    readonly details: {
      method: string;
      /** Path relative to the project API root, without host, query or credentials. */
      path: string;
      status: number | null;
      serverMessage: string | null;
      typeKey: string | null;
      activityId: string | null;
      attempts: number;
      /**
       * True when a write may or may not have been applied (network failure, timeout, 5xx or an
       * unreadable 2xx body). Callers must reconcile by reading, never by blindly retrying.
       */
      ambiguous: boolean;
    },
  ) {
    super(message);
    this.name = 'AdoApiError';
  }

  toJSON(): Record<string, unknown> {
    return { kind: this.kind, message: this.message, ...this.details };
  }
}

/**
 * Builds a redactor for the given secrets plus generic credential patterns: Authorization values,
 * Basic/Bearer tokens, URL user-info and Azure DevOps PAT-shaped strings.
 */
export function createRedactor(secrets: ReadonlyArray<string | null | undefined>): (text: string) => string {
  const literal = secrets
    .filter((s): s is string => typeof s === 'string' && s.length >= 4)
    .flatMap((s) => [s, Buffer.from(`:${s}`).toString('base64'), encodeURIComponent(s)])
    .sort((a, b) => b.length - a.length);
  return (text: string): string => {
    let out = text;
    for (const s of literal) out = out.split(s).join('<redacted>');
    return out
      // Header-style values only; structured JSON values ({ or [) are left intact so --json output stays valid.
      .replace(/(authorization["']?\s*[:=]\s*["']?)(?![{\[\s])[^"'\r\n,}]+/gi, '$1<redacted>')
      .replace(/\b(basic|bearer)\s+[A-Za-z0-9+/=._~-]{8,}/gi, '$1 <redacted>')
      .replace(/(https?:\/\/)[^\s/@'"]+@/gi, '$1<redacted>@')
      .replace(/\b[a-z2-7]{52}\b/g, '<redacted>')
      .replace(/\b[A-Za-z0-9]{84}\b/g, '<redacted>');
  };
}

// ---------------------------------------------------------------------------------------------------------
// Response models (validated at runtime; unknown keys are dropped)
// ---------------------------------------------------------------------------------------------------------

const Ref = z.object({ id: z.number().int(), name: z.string().optional() });
/** Identity references keep the display name only (no e-mail, descriptor or image URL). */
const Identity = z.object({ displayName: z.string().optional() });

export const PlanModel = z.object({
  id: z.number().int(),
  name: z.string(),
  state: z.string().optional(),
  rootSuite: Ref.optional(),
});
export type PlanModel = z.infer<typeof PlanModel>;

export const SuiteModel = z.object({
  id: z.number().int(),
  name: z.string(),
  suiteType: z.string().optional(),
  parentSuite: Ref.nullable().optional(),
  plan: Ref.optional(),
  hasChildren: z.boolean().optional(),
  inheritDefaultConfigurations: z.boolean().optional(),
  defaultConfigurations: z.array(Ref).nullable().optional(),
  lastError: z.string().nullable().optional(),
});
export type SuiteModel = z.infer<typeof SuiteModel>;

/** R.8B-B3: the wiki and wiki page fields Gatekeeper reads (documented Wiki REST models; extra fields ignored). */
export const WikiModel = z.object({
  id: z.string(),
  name: z.string(),
  projectId: z.string().optional(),
  type: z.string().optional(),
});
export type WikiModel = z.infer<typeof WikiModel>;
export const WikiPageModel = z.object({
  id: z.number().int().optional(),
  path: z.string(),
  content: z.string().optional(),
  gitItemPath: z.string().optional(),
  isParentPage: z.boolean().optional(),
});
export type WikiPageModel = z.infer<typeof WikiPageModel>;

class ResponseTooLarge extends Error {}
/** Reads a response body incrementally and stops (cancelling the stream) once it exceeds `max` bytes. */
async function readBounded(response: Response, max: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => undefined); throw new ResponseTooLarge(); }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks));
}

export const SuiteTestCaseModel = z.object({
  workItem: z.object({ id: z.number().int(), name: z.string().optional() }),
  pointAssignments: z.array(z.object({
    id: z.number().int(),
    configurationId: z.number().int(),
    configurationName: z.string().optional(),
    tester: Identity.optional(),
  })).nullable().optional(),
  testPlan: Ref.optional(),
  testSuite: Ref.optional(),
});
export type SuiteTestCaseModel = z.infer<typeof SuiteTestCaseModel>;

export const TestPointModel = z.object({
  id: z.number().int(),
  configuration: Ref.optional(),
  testCaseReference: z.object({ id: z.number().int(), name: z.string().optional(), state: z.string().optional() }).optional(),
  results: z.object({
    outcome: z.string().optional(),
    state: z.string().optional(),
    lastResultState: z.string().optional(),
    lastTestRunId: z.number().int().optional(),
    lastResultId: z.number().int().optional(),
  }).optional(),
  isActive: z.boolean().optional(),
  lastUpdatedDate: z.string().optional(),
  tester: Identity.optional(),
  testSuite: Ref.optional(),
  testPlan: Ref.optional(),
});
export type TestPointModel = z.infer<typeof TestPointModel>;

export const ConfigurationModel = z.object({
  id: z.number().int(),
  name: z.string(),
  state: z.string().optional(),
  isDefault: z.boolean().optional(),
});
export type ConfigurationModel = z.infer<typeof ConfigurationModel>;

export const WorkItemRelationModel = z.object({
  rel: z.string(),
  url: z.string(),
  attributes: z.record(z.string(), z.unknown()).optional(),
});
export type WorkItemRelationModel = z.infer<typeof WorkItemRelationModel>;

export const WorkItemModel = z.object({
  id: z.number().int(),
  rev: z.number().int().optional(),
  fields: z.record(z.string(), z.unknown()).default({}),
  relations: z.array(WorkItemRelationModel).nullable().optional(),
});
export type WorkItemModel = z.infer<typeof WorkItemModel>;

/** One field of a work item type, as the project defines it (read only). */
export const WorkItemTypeFieldModel = z.object({
  referenceName: z.string(),
  name: z.string().optional(),
  alwaysRequired: z.boolean().optional(),
  defaultValue: z.unknown().optional(),
  allowedValues: z.array(z.unknown()).nullable().optional(),
}).passthrough();
export type WorkItemTypeFieldModel = z.infer<typeof WorkItemTypeFieldModel>;

/** List endpoints are documented as bare arrays, but samples show { value, count }; accept both. */
function listOf<T extends z.ZodTypeAny>(item: T) {
  return z.union([z.array(item), z.object({ value: z.array(item) }).transform((v) => v.value)]);
}

export interface CreateSuiteParams {
  name: string;
  parentSuiteId: number;
  /** Omit (or empty) to inherit the parent's default configurations. */
  defaultConfigurationIds?: number[];
}

export interface SuiteTestCaseAdd {
  workItemId: number;
  /** Omit to let the service apply the suite's default configurations. */
  configurationIds?: number[];
}

export interface TestPointUpdate {
  pointId: number;
  outcome: 'passed' | 'failed' | 'blocked';
}

// ---------------------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------------------

export interface AdoClientOptions {
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Extra attempts for read requests only (writes are never retried). */
  maxReadRetries?: number;
  retryBaseDelayMs?: number;
  /** Hard cap on continuation pages; exceeding it is an error, never a silent partial result. */
  maxPages?: number;
  sleep?: (ms: number) => Promise<void>;
}

type Method = 'GET' | 'POST' | 'PATCH';
type Query = Record<string, string | number | boolean | undefined>;

interface RequestOptions<T> {
  method: Method;
  path: string;
  query?: Query;
  body?: unknown;
  schema: z.ZodType<T>;
  /** Defaults to true for GET. Set for read-only POSTs (work item batch). */
  retrySafe?: boolean;
  continuationToken?: string;
  /** R.8B-B3: refuse a response body larger than this many bytes (read incrementally; never buffered beyond it). */
  maxResponseBytes?: number;
}

const RETRIABLE = new Set<AdoErrorKind>(['network', 'timeout', 'rate-limited', 'server']);
const MAX_RETRY_AFTER_MS = 30_000;

function kindForStatus(status: number): AdoErrorKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not-found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate-limited';
  if (status >= 500) return 'server';
  return 'bad-request';
}

/** Runs `fn` over `items` with at most `limit` concurrent calls, preserving result order. */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Azure DevOps REST client (Test Plans + Work Items). The PAT stays inside this object: it is sent only
 * in the Authorization header, never placed in URLs, and redacted from every error message.
 */
export class AdoClient {
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxReadRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxPages: number;
  private readonly sleep: (ms: number) => Promise<void>;
  readonly redact: (text: string) => string;

  constructor(private readonly config: AdoConfig, options: AdoClientOptions = {}) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(config.organization)) throw new Error('Invalid Azure DevOps organization name.');
    if (!config.project || /[\u0000-\u001f/\\?#]/.test(config.project)) throw new Error('Invalid Azure DevOps project name.');
    if (!config.pat) throw new Error('An Azure DevOps PAT is required for REST operations.');
    this.baseUrl = `https://dev.azure.com/${config.organization}/${encodeURIComponent(config.project)}/_apis`;
    this.authHeader = `Basic ${Buffer.from(`:${config.pat}`).toString('base64')}`;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxReadRetries = options.maxReadRetries ?? 2;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
    this.maxPages = options.maxPages ?? 50;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.redact = createRedactor([config.pat]);
  }

  /** Never expose the PAT through inspection or serialization. */
  toJSON(): Record<string, unknown> {
    return { organization: this.config.organization, project: this.config.project };
  }

  private url(path: string, query: Query = {}, continuationToken?: string): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
    if (continuationToken) params.set('continuationToken', continuationToken);
    params.set('api-version', API_VERSION);
    return `${this.baseUrl}/${path}?${params.toString()}`;
  }

  private async once<T>(opts: RequestOptions<T>, attempt: number): Promise<{ data: T; headers: Headers }> {
    const write = opts.method !== 'GET' && !opts.retrySafe;
    const fail = (kind: AdoErrorKind, message: string, extra: Partial<AdoApiError['details']> = {}): AdoApiError => new AdoApiError(kind, this.redact(message), {
      method: opts.method,
      path: opts.path,
      status: null,
      serverMessage: null,
      typeKey: null,
      activityId: null,
      attempts: attempt,
      ambiguous: write && (kind === 'network' || kind === 'timeout' || kind === 'server' || kind === 'invalid-response'),
      ...extra,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(opts.path, opts.query, opts.continuationToken), {
        method: opts.method,
        headers: {
          Authorization: this.authHeader,
          Accept: 'application/json',
          ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (error) {
      clearTimeout(timer);
      if (controller.signal.aborted) throw fail('timeout', `${opts.method} ${opts.path} timed out after ${this.timeoutMs} ms.`);
      throw fail('network', `${opts.method} ${opts.path} failed: ${(error as Error)?.message ?? String(error)}`);
    }

    let text: string;
    try {
      if (opts.maxResponseBytes !== undefined) {
        const declared = Number(response.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > opts.maxResponseBytes) {
          clearTimeout(timer);
          await response.body?.cancel().catch(() => undefined);
          throw fail('invalid-response', `${opts.method} ${opts.path} response exceeds ${opts.maxResponseBytes} bytes; it was not read.`, { status: response.status });
        }
        text = await readBounded(response, opts.maxResponseBytes);
      } else {
        text = await response.text();
      }
    } catch (error) {
      if (error instanceof AdoApiError) { clearTimeout(timer); throw error; }
      if (error instanceof ResponseTooLarge) { clearTimeout(timer); throw fail('invalid-response', `${opts.method} ${opts.path} response exceeds ${opts.maxResponseBytes} bytes; reading stopped.`, { status: response.status }); }
      clearTimeout(timer);
      if (controller.signal.aborted) throw fail('timeout', `${opts.method} ${opts.path} timed out while reading the response.`);
      throw fail('network', `${opts.method} ${opts.path} response could not be read: ${(error as Error)?.message ?? String(error)}`);
    }
    clearTimeout(timer);

    const activityId = response.headers.get('activityid') ?? response.headers.get('x-vss-e2eid');
    if (!response.ok) {
      let serverMessage: string | null = null;
      let typeKey: string | null = null;
      try {
        const parsed = JSON.parse(text) as { message?: unknown; typeKey?: unknown };
        serverMessage = typeof parsed.message === 'string' ? parsed.message : null;
        typeKey = typeof parsed.typeKey === 'string' ? parsed.typeKey : null;
      } catch { /* non-JSON error body (e.g. HTML sign-in page) */ }
      const kind = kindForStatus(response.status);
      const hint = kind === 'auth' ? ' Check that ADO_PAT is valid, not expired, and has the Test Management (and Work Items read) scopes.' : '';
      const err = fail(kind, `${opts.method} ${opts.path} failed with HTTP ${response.status}${serverMessage ? `: ${serverMessage.slice(0, 300)}` : ''}.${hint}`, {
        status: response.status,
        serverMessage: serverMessage ? this.redact(serverMessage).slice(0, 500) : null,
        typeKey,
        activityId,
      });
      if (kind === 'rate-limited') err.retryAfterMs = Number(response.headers.get('retry-after')) * 1000 || undefined;
      throw err;
    }

    let json: unknown = null;
    if (text.trim() !== '') {
      try {
        json = JSON.parse(text);
      } catch {
        throw fail('invalid-response', `${opts.method} ${opts.path} returned a non-JSON body (HTTP ${response.status}).`, { status: response.status, activityId });
      }
    }
    const parsed = opts.schema.safeParse(json);
    if (!parsed.success) {
      const where = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
      throw fail('invalid-response', `${opts.method} ${opts.path} returned an unexpected response model (${where}).`, { status: response.status, activityId });
    }
    return { data: parsed.data, headers: response.headers };
  }

  /** One request with timeout, validation and redacted errors. Only read requests are retried. */
  private async request<T>(opts: RequestOptions<T>): Promise<{ data: T; headers: Headers }> {
    const retrySafe = opts.retrySafe ?? opts.method === 'GET';
    const attempts = retrySafe ? 1 + this.maxReadRetries : 1;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.once(opts, attempt);
      } catch (error) {
        if (!(error instanceof AdoApiError) || !retrySafe || attempt >= attempts || !RETRIABLE.has(error.kind)) throw error;
        await this.sleep(Math.min(error.retryAfterMs ?? this.retryBaseDelayMs * 2 ** (attempt - 1), MAX_RETRY_AFTER_MS));
      }
    }
  }

  /** Follows x-ms-continuationtoken until exhausted. Fails rather than returning a partial list. */
  private async listAll<T extends z.ZodTypeAny>(path: string, item: T, query: Query = {}): Promise<Array<z.infer<T>>> {
    const all: Array<z.infer<T>> = [];
    const seen = new Set<string>();
    let token: string | undefined;
    for (let page = 1; ; page += 1) {
      if (page > this.maxPages) {
        throw new AdoApiError('pagination', `GET ${path} exceeded ${this.maxPages} pages; refusing to return a partial list.`, { method: 'GET', path, status: null, serverMessage: null, typeKey: null, activityId: null, attempts: 1, ambiguous: false });
      }
      const { data, headers } = await this.request({ method: 'GET', path, query, schema: listOf(item), continuationToken: token });
      all.push(...(data as Array<z.infer<T>>));
      const next = headers.get(CONTINUATION_HEADER)?.trim();
      if (!next) return all;
      if (seen.has(next)) {
        throw new AdoApiError('pagination', `GET ${path} returned a repeated continuation token; refusing to loop.`, { method: 'GET', path, status: null, serverMessage: null, typeKey: null, activityId: null, attempts: 1, ambiguous: false });
      }
      seen.add(next);
      token = next;
    }
  }

  // ----- Test plans and suites -----

  async getPlan(planId: number): Promise<PlanModel> {
    return (await this.request({ method: 'GET', path: `testplan/plans/${planId}`, schema: PlanModel })).data;
  }

  async listPlanSuites(planId: number): Promise<SuiteModel[]> {
    return this.listAll(`testplan/Plans/${planId}/suites`, SuiteModel);
  }

  async getSuite(planId: number, suiteId: number): Promise<SuiteModel> {
    return (await this.request({ method: 'GET', path: `testplan/Plans/${planId}/suites/${suiteId}`, schema: SuiteModel })).data;
  }

  /** Non-idempotent write: never retried. On an ambiguous error the caller must reconcile by reading. */
  async createStaticSuite(planId: number, params: CreateSuiteParams): Promise<SuiteModel> {
    const explicit = params.defaultConfigurationIds && params.defaultConfigurationIds.length > 0;
    const body = {
      suiteType: 'staticTestSuite',
      name: params.name,
      parentSuite: { id: params.parentSuiteId },
      inheritDefaultConfigurations: !explicit,
      ...(explicit ? { defaultConfigurations: params.defaultConfigurationIds!.map((id) => ({ id })) } : {}),
    };
    return (await this.request({ method: 'POST', path: `testplan/Plans/${planId}/suites`, body, schema: SuiteModel })).data;
  }

  async listConfigurations(): Promise<ConfigurationModel[]> {
    return this.listAll('testplan/configurations', ConfigurationModel);
  }

  // ----- Suite test cases -----

  async listSuiteTestCases(planId: number, suiteId: number): Promise<SuiteTestCaseModel[]> {
    return this.listAll(`testplan/Plans/${planId}/Suites/${suiteId}/TestCase`, SuiteTestCaseModel);
  }

  /** Non-idempotent write: never retried. */
  async addTestCasesToSuite(planId: number, suiteId: number, cases: readonly SuiteTestCaseAdd[]): Promise<SuiteTestCaseModel[]> {
    const body = cases.map((c) => ({
      workItem: { id: c.workItemId },
      ...(c.configurationIds && c.configurationIds.length > 0 ? { pointAssignments: c.configurationIds.map((configurationId) => ({ configurationId })) } : {}),
    }));
    return (await this.request({ method: 'POST', path: `testplan/Plans/${planId}/Suites/${suiteId}/TestCase`, body, schema: listOf(SuiteTestCaseModel) })).data;
  }

  // ----- Test points -----

  async listTestPoints(planId: number, suiteId: number, filter: { testCaseId?: number; testPointIds?: number[] } = {}): Promise<TestPointModel[]> {
    return this.listAll(`testplan/Plans/${planId}/Suites/${suiteId}/TestPoint`, TestPointModel, {
      testCaseId: filter.testCaseId,
      testPointIds: filter.testPointIds?.join(','),
      includePointDetails: true,
    });
  }

  /** Non-idempotent write: never retried. Updates exactly the listed points. */
  async updateTestPointOutcomes(planId: number, suiteId: number, updates: readonly TestPointUpdate[]): Promise<TestPointModel[]> {
    const body = updates.map((u) => ({ id: u.pointId, results: { outcome: u.outcome } }));
    return (await this.request({ method: 'PATCH', path: `testplan/Plans/${planId}/Suites/${suiteId}/TestPoint`, body, schema: listOf(TestPointModel) })).data;
  }

  // ----- Work items -----

  /** Read-only POST (safe to retry). Missing IDs are omitted from the result rather than failing. */
  async getWorkItemsBatch(ids: readonly number[], fields: readonly string[]): Promise<WorkItemModel[]> {
    const chunks: number[][] = [];
    for (let i = 0; i < ids.length; i += WORK_ITEMS_BATCH_MAX) chunks.push(ids.slice(i, i + WORK_ITEMS_BATCH_MAX));
    const results = await mapWithConcurrency(chunks, 2, async (chunk) => (await this.request({
      method: 'POST',
      path: 'wit/workitemsbatch',
      body: { ids: chunk, fields, errorPolicy: 'omit' },
      schema: listOf(WorkItemModel.nullable()),
      retrySafe: true,
    })).data);
    return results.flat().filter((w): w is WorkItemModel => w !== null);
  }

  /** Single work item with its relations (fields and $expand cannot be combined in one request). */
  async getWorkItemWithRelations(id: number): Promise<WorkItemModel> {
    return (await this.request({ method: 'GET', path: `wit/workitems/${id}`, query: { $expand: 'relations' }, schema: WorkItemModel })).data;
  }

  /**
   * The fields a work item type defines in the project, with `alwaysRequired`, default and allowed values (read only).
   * The endpoint and its `allowedValues` expansion are taken from the documentation and have not been verified live.
   */
  async getWorkItemTypeFields(type: string): Promise<WorkItemTypeFieldModel[]> {
    return (await this.request({ method: 'GET', path: `wit/workitemtypes/${encodeURIComponent(type)}/fields`, query: { $expand: 'allowedValues' }, schema: listOf(WorkItemTypeFieldModel), retrySafe: true })).data;
  }

  /**
   * Runs a WIQL query and returns matching work item IDs. WIQL is a read (POST only because the query is
   * a body), so it is retry-safe. Callers must build the query from validated values only.
   */
  async queryWorkItemIds(wiql: string, top = 200): Promise<number[]> {
    const { data } = await this.request({
      method: 'POST',
      path: 'wit/wiql',
      query: { $top: top },
      body: { query: wiql },
      schema: z.object({ workItems: z.array(z.object({ id: z.number().int() })).default([]) }),
      retrySafe: true,
    });
    return data.workItems.map((w) => w.id);
  }

  // ----- Existing API used by importTestCases.ts (unchanged signatures) -----

  async getSuites(planId: number): Promise<AdoTestSuite[]> {
    return (await this.listPlanSuites(planId)).map((s) => ({ id: s.id, name: s.name }));
  }

  async getTestCaseIds(planId: number, suiteId: number): Promise<number[]> {
    return (await this.listSuiteTestCases(planId, suiteId)).map((entry) => entry.workItem.id);
  }

  // ----- Wiki (R.8B-B3; read-only) -----

  /** One wiki of the configured project, by name or ID. */
  async getWiki(wikiIdentifier: string): Promise<WikiModel> {
    return (await this.request({ method: 'GET', path: `wiki/wikis/${encodeURIComponent(wikiIdentifier)}`, schema: WikiModel, maxResponseBytes: 256 * 1024 })).data;
  }

  /**
   * One wiki page with its content, by page ID or path. Child pages are never requested (no recursion level).
   * Returns the ETag header as the page version when present.
   */
  async getWikiPage(wikiIdentifier: string, page: { id: number } | { path: string }, maxResponseBytes: number): Promise<{ page: WikiPageModel; eTag: string | null }> {
    const base = `wiki/wikis/${encodeURIComponent(wikiIdentifier)}/pages`;
    const { data, headers } = 'id' in page
      ? await this.request({ method: 'GET', path: `${base}/${page.id}`, query: { includeContent: 'true' }, schema: WikiPageModel, maxResponseBytes })
      : await this.request({ method: 'GET', path: base, query: { path: page.path, includeContent: 'true' }, schema: WikiPageModel, maxResponseBytes });
    return { page: data, eTag: headers.get('etag') };
  }

  async getTestCase(id: number): Promise<AdoTestCase> {
    const { data } = await this.request({ method: 'GET', path: `wit/workitems/${id}`, schema: WorkItemModel });
    const fields = data.fields as Record<string, unknown>;
    const title = typeof fields['System.Title'] === 'string' ? fields['System.Title'] : `Test Case ${id}`;
    const stepsXml = fields['Microsoft.VSTS.TCM.Steps'];
    return { id: data.id, title, steps: typeof stepsXml === 'string' && stepsXml ? parseStepsXml(stepsXml) : [] };
  }
}

/** ADO stores test steps as an XML blob in the Microsoft.VSTS.TCM.Steps field. */
export function parseStepsXml(xml: string): AdoTestStep[] {
  const parser = new XMLParser({ ignoreAttributes: false });
  const parsed = parser.parse(xml);

  const rawSteps = parsed?.steps?.step;
  if (!rawSteps) return [];

  const stepList = Array.isArray(rawSteps) ? rawSteps : [rawSteps];

  return stepList.map((step) => {
    const parts = step.parameterizedString;
    const partList = Array.isArray(parts) ? parts : [parts];
    const action = stripHtml(String(partList[0]?.['#text'] ?? partList[0] ?? ''));
    const expected = stripHtml(String(partList[1]?.['#text'] ?? partList[1] ?? ''));
    return { action, expected };
  });
}
