// In-memory fake of the Azure DevOps Test Plan / Work Item REST routes used by AdoClient.
// Synthetic data only; shapes follow the REST 7.1 documentation (lists as { value, count },
// continuation via the x-ms-continuationtoken response header).

export const FAKE_PAT = 'fakepat0123456789abcdefghijklmnop';

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  url: string;
  body: unknown;
  authorization: string | null;
}

interface Suite {
  id: number;
  name: string;
  suiteType: string;
  parentSuite?: { id: number; name?: string };
  plan: { id: number; name: string };
  inheritDefaultConfigurations: boolean;
  defaultConfigurations: Array<{ id: number; name: string }>;
}

interface Point { id: number; suiteId: number; caseId: number; configId: number; outcome: string; lastTestRunId?: number; lastResultId?: number }

export type Hook = (req: RecordedRequest, fake: FakeAdo) => Response | Promise<Response> | 'pass' | Promise<'pass'>;

export const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export class FakeAdo {
  readonly requests: RecordedRequest[] = [];
  readonly hooks: Array<{ method: string; path: RegExp; hook: Hook; times: number }> = [];
  plan = { id: 500, name: 'Example Test Plan', state: 'Active', rootSuite: { id: 501, name: 'Example Test Plan' } };
  suitePageSize = 100;
  nextSuiteId = 600;
  nextPointId = 9000;
  /** Each PATCH outcome update creates a completed test run, as observed live (Milestone 3A); synthetic IDs. */
  nextRunId = 70000;
  readonly suites: Suite[] = [];
  readonly configs = [
    { id: 13, name: 'Windows', state: 'active', isDefault: true },
    { id: 14, name: 'Mac', state: 'active', isDefault: false },
    { id: 15, name: 'Retired', state: 'inactive', isDefault: false },
  ];
  readonly workItems = new Map<number, { type: string; title: string; project: string }>([
    [1004, { type: 'Test Case', title: 'Verify widget text', project: 'ExampleProject' }],
    [1005, { type: 'Test Case', title: 'Verify widget markup absent', project: 'ExampleProject' }],
    [1006, { type: 'Test Case', title: 'Verify other widgets', project: 'ExampleProject' }],
    [2001, { type: 'Bug', title: 'Widget renders black', project: 'ExampleProject' }],
    [3001, { type: 'Test Case', title: 'Foreign case', project: 'OtherProject' }],
  ]);
  readonly membership = new Map<number, number[]>([[503, [1004]]]);
  readonly points: Point[] = [
    { id: 8001, suiteId: 503, caseId: 1004, configId: 13, outcome: 'unspecified' },
    { id: 8002, suiteId: 503, caseId: 1004, configId: 14, outcome: 'passed' },
  ];

  constructor() {
    const plan = { id: 500, name: this.plan.name };
    const add = (id: number, name: string, suiteType: string, parent?: number, extra: Partial<Suite> = {}): void => {
      this.suites.push({ id, name, suiteType, plan, inheritDefaultConfigurations: true, defaultConfigurations: [], ...(parent ? { parentSuite: { id: parent } } : {}), ...extra });
    };
    add(501, this.plan.name, 'staticTestSuite', undefined, { inheritDefaultConfigurations: false, defaultConfigurations: [{ id: 13, name: 'Windows' }] });
    add(502, 'Orion', 'staticTestSuite', 501);
    add(503, 'Research Mode', 'staticTestSuite', 502);
    add(504, 'Research tab', 'dynamicTestSuite', 502);
    add(505, '4 : Requirement', 'requirementTestSuite', 502);
    add(506, 'Compass', 'staticTestSuite', 501);
  }

  /** The Test Case type's fields as the fake project defines them (only the title is required unless a test changes it). */
  testCaseTypeFields: Array<{ referenceName: string; name?: string; alwaysRequired?: boolean; defaultValue?: unknown; allowedValues?: unknown[] }> = [
    { referenceName: 'System.Title', name: 'Title', alwaysRequired: true },
    { referenceName: 'System.State', name: 'State', alwaysRequired: true, defaultValue: 'Design' },
  ];

  /** Overrides the next `times` matching requests. Return 'pass' to fall through to normal handling. */
  on(method: string, path: RegExp, hook: Hook, times = 1): this {
    this.hooks.push({ method, path, hook, times });
    return this;
  }

  writes(): RecordedRequest[] {
    return this.requests.filter((r) => r.method !== 'GET' && !r.path.endsWith('wit/workitemsbatch'));
  }

  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/[^/]+\/[^/]+\/_apis\//, '');
    const headers = new Headers(init.headers);
    const req: RecordedRequest = {
      method: init.method ?? 'GET',
      path,
      query: url.searchParams,
      url: url.toString(),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      authorization: headers.get('authorization'),
    };
    this.requests.push(req);
    const hook = this.hooks.find((h) => h.times > 0 && h.method === req.method && h.path.test(path));
    if (hook) {
      hook.times -= 1;
      const r = await hook.hook(req, this);
      if (r !== 'pass') return r;
    }
    return this.route(req);
  };

  route(req: RecordedRequest): Response {
    const { method, path, query } = req;
    let m: RegExpMatchArray | null;
    const planOk = (id: string): boolean => Number(id) === this.plan.id;

    if (method === 'GET' && (m = path.match(/^testplan\/plans\/(\d+)$/))) {
      return planOk(m[1]) ? json(200, this.plan) : json(404, { message: `Test plan ${m[1]} not found.`, typeKey: 'TestObjectNotFoundException' });
    }
    if (method === 'GET' && (m = path.match(/^testplan\/Plans\/(\d+)\/suites$/))) {
      if (!planOk(m[1])) return json(404, { message: 'plan not found' });
      const start = Number(query.get('continuationToken') ?? 0);
      const page = this.suites.slice(start, start + this.suitePageSize).map((s) => ({ ...s, defaultConfigurations: undefined }));
      const more = start + this.suitePageSize < this.suites.length;
      return json(200, { value: page, count: page.length }, more ? { 'x-ms-continuationtoken': String(start + this.suitePageSize) } : {});
    }
    if (method === 'GET' && (m = path.match(/^testplan\/Plans\/(\d+)\/suites\/(\d+)$/))) {
      const s = this.suites.find((x) => x.id === Number(m![2]));
      return s && planOk(m[1]) ? json(200, s) : json(404, { message: 'suite not found' });
    }
    if (method === 'POST' && (m = path.match(/^testplan\/Plans\/(\d+)\/suites$/))) {
      const body = req.body as { name: string; suiteType: string; parentSuite: { id: number }; inheritDefaultConfigurations: boolean; defaultConfigurations?: Array<{ id: number }> };
      return json(200, this.createSuite(body));
    }
    if (method === 'GET' && /^wit\/workitemtypes\/Test(?:%20| )Case\/fields$/i.test(path)) return json(200, { value: this.testCaseTypeFields, count: this.testCaseTypeFields.length });
    if (method === 'GET' && path === 'testplan/configurations') return json(200, { value: this.configs, count: this.configs.length });
    if (method === 'GET' && (m = path.match(/^testplan\/Plans\/(\d+)\/Suites\/(\d+)\/TestCase$/))) {
      return json(200, { value: this.caseList(Number(m[2])) });
    }
    if (method === 'POST' && (m = path.match(/^testplan\/Plans\/(\d+)\/Suites\/(\d+)\/TestCase$/))) {
      return json(200, { value: this.addCases(Number(m[2]), req.body as Array<{ workItem: { id: number }; pointAssignments?: Array<{ configurationId: number }> }>) });
    }
    if (method === 'GET' && (m = path.match(/^testplan\/Plans\/(\d+)\/Suites\/(\d+)\/TestPoint$/))) {
      const suiteId = Number(m[2]);
      const caseId = query.get('testCaseId');
      const ids = query.get('testPointIds')?.split(',').map(Number);
      const list = this.points.filter((p) => p.suiteId === suiteId && (!caseId || p.caseId === Number(caseId)) && (!ids || ids.includes(p.id)));
      return json(200, { value: list.map((p) => this.pointModel(p)) });
    }
    if (method === 'PATCH' && (m = path.match(/^testplan\/Plans\/(\d+)\/Suites\/(\d+)\/TestPoint$/))) {
      return json(200, { value: this.updatePoints(req.body as Array<{ id: number; results: { outcome: string } }>) });
    }
    if (method === 'POST' && path === 'wit/workitemsbatch') {
      const { ids } = req.body as { ids: number[] };
      const value = ids.filter((id) => this.workItems.has(id)).map((id) => {
        const w = this.workItems.get(id)!;
        return { id, rev: 1, fields: { 'System.Id': id, 'System.WorkItemType': w.type, 'System.Title': w.title, 'System.TeamProject': w.project, 'System.State': 'Design' } };
      });
      return json(200, { count: value.length, value });
    }
    if (method === 'GET' && (m = path.match(/^wit\/workitems\/(\d+)$/))) {
      const w = this.workItems.get(Number(m[1]));
      return w ? json(200, { id: Number(m[1]), rev: 1, fields: { 'System.Title': w.title, 'Microsoft.VSTS.TCM.Steps': '<steps><step id="2" type="ActionStep"><parameterizedString>Open</parameterizedString><parameterizedString>Shown</parameterizedString></step></steps>' } }) : json(404, { message: 'not found' });
    }
    return json(404, { message: `fake: no route for ${method} ${path}` });
  }

  createSuite(body: { name: string; suiteType: string; parentSuite: { id: number }; inheritDefaultConfigurations: boolean; defaultConfigurations?: Array<{ id: number }> }): Suite {
    const s: Suite = {
      id: this.nextSuiteId++,
      name: body.name,
      suiteType: body.suiteType,
      parentSuite: { id: body.parentSuite.id },
      plan: { id: this.plan.id, name: this.plan.name },
      inheritDefaultConfigurations: body.inheritDefaultConfigurations,
      defaultConfigurations: (body.defaultConfigurations ?? []).map((c) => ({ id: c.id, name: this.configs.find((x) => x.id === c.id)?.name ?? '?' })),
    };
    this.suites.push(s);
    return s;
  }

  caseList(suiteId: number): unknown[] {
    return (this.membership.get(suiteId) ?? []).map((id) => ({
      workItem: { id, name: this.workItems.get(id)?.title },
      pointAssignments: this.points.filter((p) => p.suiteId === suiteId && p.caseId === id).map((p) => ({ id: p.id, configurationId: p.configId, configurationName: this.configs.find((c) => c.id === p.configId)?.name, tester: { displayName: 'Tester', uniqueName: 'tester@example.com' } })),
      testPlan: { id: this.plan.id }, testSuite: { id: suiteId },
    }));
  }

  addCases(suiteId: number, body: Array<{ workItem: { id: number }; pointAssignments?: Array<{ configurationId: number }> }>): unknown[] {
    const members = this.membership.get(suiteId) ?? [];
    for (const item of body) {
      if (!members.includes(item.workItem.id)) members.push(item.workItem.id);
      for (const configId of (item.pointAssignments ?? [{ configurationId: 13 }]).map((p) => p.configurationId)) {
        this.points.push({ id: this.nextPointId++, suiteId, caseId: item.workItem.id, configId, outcome: 'unspecified' });
      }
    }
    this.membership.set(suiteId, members);
    return this.caseList(suiteId).filter((c) => body.some((b) => b.workItem.id === (c as { workItem: { id: number } }).workItem.id));
  }

  updatePoints(body: Array<{ id: number; results: { outcome: string } }>): unknown[] {
    return body.map((u) => {
      const p = this.points.find((x) => x.id === u.id)!;
      p.outcome = u.results.outcome;
      p.lastTestRunId = this.nextRunId++;
      p.lastResultId = 100000 + p.lastTestRunId;
      return this.pointModel(p);
    });
  }

  pointModel(p: Point): unknown {
    return {
      id: p.id,
      configuration: { id: p.configId, name: this.configs.find((c) => c.id === p.configId)?.name },
      testCaseReference: { id: p.caseId, name: this.workItems.get(p.caseId)?.title },
      results: { outcome: p.outcome, state: 'ready', ...(p.lastTestRunId !== undefined ? { lastTestRunId: p.lastTestRunId, lastResultId: p.lastResultId } : {}) },
      isActive: true,
      lastUpdatedDate: '2026-01-01T00:00:00Z',
      tester: { displayName: 'Tester', uniqueName: 'tester@example.com' },
      testSuite: { id: p.suiteId },
      testPlan: { id: this.plan.id },
    };
  }
}
