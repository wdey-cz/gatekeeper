import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parse } from 'dotenv';
import { AdoClient } from '../adoClient';
import { inspectPlanAndSuite, TestManagementError, TestManagementService } from '../testManagement';
import { FAKE_PAT, FakeAdo } from './fakeAdo';
import { bindPlan, ConfigError, legacyPlanSettings, legacyPlanWarning, loadAdoConnection, loadAdoProjects, loadAdoTarget, loadAdoTargets, loadTestManagementConfig } from '../testManagementConfig';

// Synthetic values only.
const PAT = 'x'.repeat(20);
const base: Record<string, string> = {
  ADO_ORG: 'ExampleOrg', ADO_PROJECTS: 'Alpha,Beta', ADO_PLAN_IDS: '{"Alpha":"501","Beta":"502"}', ADO_PLAN_NAMES: '{"Alpha":"Alpha Plan","Beta":"Beta Plan"}', ADO_PAT: PAT,
};
const fails = (source: Record<string, string>, pattern: RegExp): void => assert.throws(() => loadAdoTargets(source), (e: unknown) => e instanceof ConfigError && pattern.test(e.message));
const triple = (t: Array<{ project: string; planId: number; planName: string }>) => t.map((x) => [x.project, x.planId, x.planName]);

describe('ADO target configuration: one project, as before', () => {
  const one = { ADO_ORG: 'ExampleOrg', ADO_PROJECT: 'Alpha', ADO_PLAN_ID: '501', ADO_PLAN_NAME: 'Alpha Plan' };

  it('reads a single project with literal plan values', () => {
    assert.deepEqual(loadAdoTargets(one), [{ organization: 'ExampleOrg', project: 'Alpha', planId: 501, planName: 'Alpha Plan' }]);
    assert.deepEqual(loadAdoTarget(one), loadAdoTargets(one)[0]);
  });

  it('takes a plan name that contains a colon or a comma literally', () => {
    assert.equal(loadAdoTarget({ ...one, ADO_PLAN_NAME: 'Release: 2026, Q1' }).planName, 'Release: 2026, Q1');
  });

  it('keeps the previous validation and messages', () => {
    assert.throws(() => loadAdoTargets({ ...one, ADO_PLAN_ID: '' }), /ADO_PLAN_ID is not set/);
    assert.throws(() => loadAdoTargets({ ...one, ADO_PLAN_ID: 'abc' }), /ADO_PLAN_ID must be a positive integer\.$/);
    assert.throws(() => loadAdoTargets({ ...one, ADO_ORG: 'bad org' }), /ADO_ORG is not a valid organization name/);
    assert.equal(loadTestManagementConfig({ ...one, ADO_PAT: PAT, ADO_ALLOW_WRITES: 'true' }).allowWrites, true);
    assert.throws(() => loadAdoTargets({}), /ADO_ORG, ADO_PROJECT, ADO_PLAN_ID, ADO_PLAN_NAME are not set/);
  });

  it('refuses a comma in ADO_PROJECT and points to the dictionary form', () => {
    fails({ ...one, ADO_PROJECT: 'Alpha,Beta' }, /ADO_PROJECT names one project\. For several projects use ADO_PROJECTS/);
  });

  it('is a conflict, never a choice, when both forms are set', () => {
    fails({ ...one, ADO_PROJECTS: 'Alpha', ADO_PLAN_IDS: '{"Alpha":"501"}', ADO_PLAN_NAMES: '{"Alpha":"Alpha Plan"}' }, /Both the dictionary form \(ADO_PROJECTS, ADO_PLAN_IDS, ADO_PLAN_NAMES\) and the single-project form \(ADO_PROJECT, ADO_PLAN_ID, ADO_PLAN_NAME\) are set/);
    fails({ ...base, ADO_PLAN_ID: '501' }, /Both the dictionary form/);
  });
});

describe('ADO target configuration: dictionaries', () => {
  it('pairs every project with its plan by name, in any order and case', () => {
    assert.deepEqual(triple(loadAdoTargets(base)), [['Alpha', 501, 'Alpha Plan'], ['Beta', 502, 'Beta Plan']]);
    const shuffled = { ...base, ADO_PROJECTS: ' Alpha , Beta ', ADO_PLAN_IDS: '{"beta": 502, "ALPHA": "501"}', ADO_PLAN_NAMES: '{"Beta":"Beta Plan","alpha":"Alpha Plan"}' };
    assert.deepEqual(triple(loadAdoTargets(shuffled)), [['Alpha', 501, 'Alpha Plan'], ['Beta', 502, 'Beta Plan']]);
    for (const t of loadAdoTargets(base)) assert.equal(t.organization, 'ExampleOrg');
  });

  it('accepts one project in the dictionary form', () => {
    const one = { ADO_ORG: 'ExampleOrg', ADO_PROJECTS: 'Alpha', ADO_PLAN_IDS: '{"Alpha":501}', ADO_PLAN_NAMES: '{"Alpha":"Alpha Plan"}' };
    assert.deepEqual(triple(loadAdoTargets(one)), [['Alpha', 501, 'Alpha Plan']]);
    assert.equal(loadAdoTarget(one).project, 'Alpha');
  });

  it('allows commas, colons and quotes in a plan name', () => {
    const names = JSON.stringify({ Alpha: 'Release: 2026, "Q1"', Beta: 'B' });
    assert.equal(loadAdoTargets({ ...base, ADO_PLAN_NAMES: names })[0].planName, 'Release: 2026, "Q1"');
  });

  it('refuses invalid JSON and values of the wrong shape, without echoing them', () => {
    const secret = 'do-not-echo-this';
    for (const bad of ['{"Alpha":"501",', `not json ${secret}`, '', '   ']) {
      if (bad.trim() === '') { fails({ ...base, ADO_PLAN_IDS: bad }, /ADO_PLAN_IDS is not set/); continue; }
      assert.throws(() => loadAdoTargets({ ...base, ADO_PLAN_IDS: bad }), (e: unknown) => e instanceof ConfigError && /ADO_PLAN_IDS is not valid JSON/.test(e.message) && !e.message.includes(secret));
    }
    fails({ ...base, ADO_PLAN_NAMES: 'oops' }, /ADO_PLAN_NAMES is not valid JSON/);
    fails({ ...base, ADO_PLAN_IDS: '["Alpha","Beta"]' }, /ADO_PLAN_IDS must be a JSON object/);
    fails({ ...base, ADO_PLAN_IDS: '"Alpha"' }, /ADO_PLAN_IDS must be a JSON object/);
    fails({ ...base, ADO_PLAN_NAMES: 'null' }, /ADO_PLAN_NAMES must be a JSON object/);
    fails({ ...base, ADO_PLAN_IDS: '{"Alpha":501.5,"Beta":502}' }, /ADO_PLAN_IDS must give project "Alpha" a positive integer/);
    fails({ ...base, ADO_PLAN_IDS: '{"Alpha":true,"Beta":502}' }, /ADO_PLAN_IDS must give project "Alpha" a positive integer/);
    fails({ ...base, ADO_PLAN_IDS: '{"Alpha":"abc","Beta":502}' }, /ADO_PLAN_IDS must be a positive integer for project "Alpha"/);
    fails({ ...base, ADO_PLAN_IDS: '{"Alpha":"0","Beta":502}' }, /ADO_PLAN_IDS must be a positive integer for project "Alpha"/);
    fails({ ...base, ADO_PLAN_NAMES: '{"Alpha":7,"Beta":"B"}' }, /ADO_PLAN_NAMES must give project "Alpha" its plan name as a string/);
    fails({ ...base, ADO_PLAN_NAMES: '{"Alpha":" ","Beta":"B"}' }, /ADO_PLAN_NAMES must be the exact, non-empty name .* for project "Alpha"/);
    fails({ ...base, ADO_PLAN_IDS: '{"Alpha":{"x":1},"Beta":502}' }, /ADO_PLAN_IDS must give project "Alpha" a positive integer/);
  });

  it('refuses a project without an entry, and an entry for an unlisted project', () => {
    fails({ ...base, ADO_PLAN_IDS: '{"Alpha":"501"}' }, /ADO_PLAN_IDS has no entry for project "Beta"/);
    fails({ ...base, ADO_PLAN_NAMES: '{"Beta":"Beta Plan"}' }, /ADO_PLAN_NAMES has no entry for project "Alpha"/);
    fails({ ...base, ADO_PLAN_IDS: '{}' }, /ADO_PLAN_IDS has no entry for project "Alpha", "Beta"/);
    fails({ ...base, ADO_PLAN_IDS: '{"Alpha":"501","Beta":"502","Gamma":"503"}' }, /ADO_PLAN_IDS names project "Gamma", which is not enabled in ADO_PROJECTS/);
    fails({ ...base, ADO_PLAN_NAMES: '{"Alpha":"A","Beta":"B","Gamma":"C"}' }, /ADO_PLAN_NAMES names project "Gamma", which is not enabled in ADO_PROJECTS/);
  });

  it('refuses duplicate projects in every spelling, including a repeated JSON key', () => {
    fails({ ...base, ADO_PROJECTS: 'Alpha,alpha' }, /ADO_PROJECTS lists the same project more than once/);
    fails({ ...base, ADO_PROJECTS: 'Alpha,Beta,Alpha' }, /ADO_PROJECTS lists the same project more than once/);
    fails({ ...base, ADO_PLAN_IDS: '{"Alpha":"501","Beta":"502","Alpha":"503"}' }, /ADO_PLAN_IDS lists project "Alpha" more than once/);
    fails({ ...base, ADO_PLAN_IDS: '{"Alpha":"501","beta":"502","BETA":"503"}' }, /ADO_PLAN_IDS lists project "BETA" more than once/);
    fails({ ...base, ADO_PLAN_NAMES: '{"Alpha":"A","Alpha":"B","Beta":"C"}' }, /ADO_PLAN_NAMES lists project "Alpha" more than once/);
  });

  it('does not mistake a value that looks like a key for a duplicate', () => {
    const names = JSON.stringify({ Alpha: 'Beta":"x', Beta: '{"Alpha":"y"}' });
    assert.deepEqual(triple(loadAdoTargets({ ...base, ADO_PLAN_NAMES: names })), [['Alpha', 501, 'Beta":"x'], ['Beta', 502, '{"Alpha":"y"}']]);
  });

  it('refuses empty project names and missing variables', () => {
    fails({ ...base, ADO_PROJECTS: 'Alpha,' }, /ADO_PROJECTS contains an empty project name/);
    fails({ ...base, ADO_PROJECTS: ',' }, /empty project name/);
    fails({ ...base, ADO_PLAN_IDS: '' }, /ADO_PLAN_IDS is not set/);
    fails({ ...base, ADO_PLAN_NAMES: '', ADO_PLAN_IDS: '' }, /ADO_PLAN_IDS, ADO_PLAN_NAMES are not set/);
    fails({ ADO_PROJECTS: 'Alpha', ADO_PLAN_IDS: '{"Alpha":1}', ADO_PLAN_NAMES: '{"Alpha":"A"}' }, /ADO_ORG is not set/);
    fails({ ...base, ADO_ORG: 'bad org' }, /ADO_ORG is not a valid organization name/);
  });

  it('does not let one project select another one\'s plan by position', () => {
    const plans = loadAdoTargets({ ...base, ADO_PLAN_IDS: '{"Beta":"502","Alpha":"501"}', ADO_PLAN_NAMES: '{"Beta":"Beta Plan","Alpha":"Alpha Plan"}' });
    assert.equal(plans.find((t) => t.project === 'Alpha')!.planId, 501);
    assert.equal(plans.find((t) => t.project === 'Beta')!.planName, 'Beta Plan');
  });
});

describe('only the projects listed in ADO_PROJECTS are enabled', () => {
  const org = { ADO_ORG: 'ExampleOrg' };

  it('configures one project alone, with no mapping for any other project', () => {
    const sandbox = { ...org, ADO_PROJECTS: 'Sandbox', ADO_PLAN_IDS: '{"Sandbox":"203113"}', ADO_PLAN_NAMES: '{"Sandbox":"Example_Plan"}', ADO_PAT: PAT };
    assert.deepEqual(loadAdoTargets(sandbox), [{ organization: 'ExampleOrg', project: 'Sandbox', planId: 203113, planName: 'Example_Plan' }]);
    // One enabled project is used directly, exactly like the single-project form: no selection is needed.
    assert.equal(loadAdoTarget(sandbox).project, 'Sandbox');
    const tm = loadTestManagementConfig(sandbox);
    assert.deepEqual([tm.project, tm.planId, tm.expectedPlanName, tm.pat], ['Sandbox', 203113, 'Example_Plan', PAT]);
  });

  it('never asks for a project that is not listed', () => {
    const sandbox = { ...org, ADO_PROJECTS: 'Sandbox', ADO_PLAN_IDS: '{"Sandbox":"1"}', ADO_PLAN_NAMES: '{"Sandbox":"S"}' };
    assert.doesNotThrow(() => loadAdoTargets(sandbox));
    assert.throws(() => loadTestManagementConfig(sandbox, 'Portfolio'), /not one of the configured projects/);
  });

  it('configures two projects, each with its own mappings', () => {
    const both = { ...org, ADO_PROJECTS: 'Sandbox,Portfolio', ADO_PLAN_IDS: '{"Sandbox":"1","Portfolio":"2"}', ADO_PLAN_NAMES: '{"Sandbox":"S","Portfolio":"P"}' };
    assert.deepEqual(triple(loadAdoTargets(both)), [['Sandbox', 1, 'S'], ['Portfolio', 2, 'P']]);
    assert.equal(loadTestManagementConfig(both, 'portfolio').planId, 2);
  });

  it('refuses a missing mapping for an enabled project, naming the variable and the project', () => {
    const both = { ...org, ADO_PROJECTS: 'Sandbox,Portfolio', ADO_PLAN_IDS: '{"Sandbox":"1"}', ADO_PLAN_NAMES: '{"Sandbox":"S","Portfolio":"P"}' };
    fails(both, /ADO_PLAN_IDS has no entry for project "Portfolio"/);
    fails({ ...both, ADO_PLAN_IDS: '{"Sandbox":"1","Portfolio":"2"}', ADO_PLAN_NAMES: '{"Sandbox":"S"}' }, /ADO_PLAN_NAMES has no entry for project "Portfolio"/);
  });

  it('refuses a mapping for a project that is not enabled, in either dictionary', () => {
    const sandbox = { ...org, ADO_PROJECTS: 'Sandbox', ADO_PLAN_IDS: '{"Sandbox":"1","Portfolio":"2"}', ADO_PLAN_NAMES: '{"Sandbox":"S"}' };
    fails(sandbox, /ADO_PLAN_IDS names project "Portfolio", which is not enabled in ADO_PROJECTS\. List it in ADO_PROJECTS to enable it, or remove the entry/);
    fails({ ...sandbox, ADO_PLAN_IDS: '{"Sandbox":"1"}', ADO_PLAN_NAMES: '{"Sandbox":"S","portfolio":"P"}' }, /ADO_PLAN_NAMES names project "portfolio", which is not enabled in ADO_PROJECTS/);
  });
});

describe('ADO dictionaries as written in .env (dotenv)', () => {
  const read = (text: string) => parse(Buffer.from(text));

  it('reads the unquoted and the single-quoted form', () => {
    const unquoted = read(['ADO_ORG=ExampleOrg', 'ADO_PROJECTS=Alpha,Beta', 'ADO_PLAN_IDS={"Alpha":"501","Beta":"502"}', 'ADO_PLAN_NAMES={"Alpha":"Alpha Plan","Beta":"Beta Plan"}'].join('\n'));
    assert.deepEqual(triple(loadAdoTargets(unquoted)), [['Alpha', 501, 'Alpha Plan'], ['Beta', 502, 'Beta Plan']]);
    const quoted = read(['ADO_ORG=ExampleOrg', 'ADO_PROJECTS=Alpha,Beta', `ADO_PLAN_IDS='{"Alpha":"501","Beta":"502"}'`, `ADO_PLAN_NAMES='{"Alpha":"Alpha Plan","Beta":"Beta Plan"}'`].join('\r\n'));
    assert.deepEqual(triple(loadAdoTargets(quoted)), [['Alpha', 501, 'Alpha Plan'], ['Beta', 502, 'Beta Plan']]);
  });

  it('keeps a " #" inside a single-quoted value, and fails safely when it is not quoted', () => {
    const quoted = read(['ADO_ORG=ExampleOrg', 'ADO_PROJECTS=Alpha', `ADO_PLAN_IDS='{"Alpha":"1"}'`, `ADO_PLAN_NAMES='{"Alpha":"Plan #7 final"}'`].join('\n'));
    assert.equal(loadAdoTargets(quoted)[0].planName, 'Plan #7 final');
    const unquoted = read(['ADO_ORG=ExampleOrg', 'ADO_PROJECTS=Alpha', 'ADO_PLAN_IDS={"Alpha":"1"}', 'ADO_PLAN_NAMES={"Alpha":"Plan #7 final"}'].join('\n'));
    assert.throws(() => loadAdoTargets(unquoted), (e: unknown) => e instanceof ConfigError && /ADO_PLAN_NAMES is not valid JSON/.test(e.message));
  });
});

describe('ADO test management configuration with several projects', () => {
  it('needs an explicit project and never defaults to the first', () => {
    assert.throws(() => loadAdoTarget(base), /must be selected explicitly/);
    assert.throws(() => loadTestManagementConfig(base), /must be selected explicitly/);
    const beta = loadTestManagementConfig(base, 'beta');
    assert.deepEqual([beta.project, beta.planId, beta.expectedPlanName], ['Beta', 502, 'Beta Plan']);
    assert.throws(() => loadTestManagementConfig(base, 'Gamma'), /not one of the configured projects/);
  });

  it('shares the PAT and the write switch, and never prints them in errors', () => {
    const alpha = loadTestManagementConfig({ ...base, ADO_ALLOW_WRITES: 'false' }, 'Alpha');
    assert.equal(alpha.pat, PAT);
    assert.equal(alpha.allowWrites, false);
    for (const bad of [() => loadTestManagementConfig(base, 'Gamma'), () => loadAdoTargets({ ...base, ADO_PLAN_IDS: 'nope' })]) {
      try { bad(); } catch (e) { assert.ok(!(e as Error).message.includes(PAT)); }
    }
  });

  it('a project named explicitly also works when only one is configured', () => {
    const one = { ADO_ORG: 'ExampleOrg', ADO_PROJECT: 'Alpha', ADO_PLAN_ID: '501', ADO_PLAN_NAME: 'Alpha Plan' };
    assert.equal(loadTestManagementConfig(one, 'alpha').project, 'Alpha');
  });
});

describe('independent plan validation per configured project', () => {
  // One plan ID (500) exists in two fake organizations whose plan names differ, so each project's own name decides.
  const env = { ADO_ORG: 'ExampleOrg', ADO_PROJECTS: 'Sandbox,Portfolio', ADO_PLAN_IDS: '{"Sandbox":"500","Portfolio":500}', ADO_PLAN_NAMES: '{"Sandbox":"Sandbox Plan","Portfolio":"Portfolio Plan"}', ADO_PAT: PAT };
  const serviceFor = (project: string, planNameInAdo: string, e: Record<string, string> = env) => {
    const fake = new FakeAdo();
    fake.plan.name = planNameInAdo;
    const config = loadTestManagementConfig(e, project);
    const client = new AdoClient({ organization: config.organization, project: config.project, pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {}, timeoutMs: 2000 });
    return new TestManagementService(client, config);
  };
  const refused = async (p: Promise<unknown>, code: string): Promise<void> => {
    await assert.rejects(p, (e: unknown) => e instanceof TestManagementError && e.code === code);
  };

  it('accepts each project only against its own plan name', async () => {
    assert.equal((await serviceFor('Sandbox', 'Sandbox Plan').getHierarchy()).plan.id, 500);
    assert.equal((await serviceFor('Portfolio', 'Portfolio Plan').getHierarchy()).plan.id, 500);
  });

  it('refuses a plan that carries the other project\'s name, in both directions', async () => {
    await refused(serviceFor('Sandbox', 'Portfolio Plan').getHierarchy(), 'plan-mismatch');
    await refused(serviceFor('Portfolio', 'Sandbox Plan').getHierarchy(), 'plan-mismatch');
  });

  it('refuses a project whose configured plan ID does not exist, without affecting the other', async () => {
    const e = { ...env, ADO_PLAN_IDS: '{"Sandbox":"500","Portfolio":"777"}' };
    await refused(serviceFor('Portfolio', 'Portfolio Plan', e).getHierarchy(), 'not-found');
    assert.equal((await serviceFor('Sandbox', 'Sandbox Plan', e).getHierarchy()).plan.id, 500);
  });
});

// ---------------------------------------------------------------- projects without a plan (Workspace, gatekeeper commands)

describe('ADO projects without a test plan', () => {
  const org = { ADO_ORG: 'ExampleOrg' };

  it('reads one project, or a list of enabled projects, and needs no plan setting', () => {
    assert.deepEqual(loadAdoProjects({ ...org, ADO_PROJECT: 'Alpha' }), [{ organization: 'ExampleOrg', project: 'Alpha' }]);
    assert.deepEqual(loadAdoProjects({ ...org, ADO_PROJECTS: 'Alpha, Beta' }), [{ organization: 'ExampleOrg', project: 'Alpha' }, { organization: 'ExampleOrg', project: 'Beta' }]);
    assert.deepEqual(loadAdoProjects({ ...org, ADO_PROJECTS: 'Alpha' }), [{ organization: 'ExampleOrg', project: 'Alpha' }], 'one enabled project alone');
  });

  it('ignores every plan setting without reading it, and reports only their names', () => {
    const stale = { ...org, ADO_PROJECTS: 'Alpha', ADO_PLAN_IDS: 'not json at all', ADO_PLAN_NAMES: '[1', ADO_PLAN_ID: 'abc', ADO_PLAN_NAME: '' };
    assert.deepEqual(loadAdoProjects(stale), [{ organization: 'ExampleOrg', project: 'Alpha' }], 'invalid or stale plan values never fail the configuration');
    assert.deepEqual(legacyPlanSettings({ ...stale, ADO_PLAN_NAME: 'Secret Name' }), ['ADO_PLAN_ID', 'ADO_PLAN_NAME', 'ADO_PLAN_IDS', 'ADO_PLAN_NAMES']);
    assert.deepEqual(legacyPlanSettings({ ...org, ADO_PROJECT: 'Alpha' }), []);
    const w = legacyPlanWarning(['ADO_PLAN_ID', 'ADO_PLAN_NAME'])!;
    assert.match(w, /ADO_PLAN_ID, ADO_PLAN_NAME are set but ignored/);
    assert.match(w, /chosen when publishing/);
    assert.equal(legacyPlanWarning([]), null);
    assert.ok(!w.includes('Secret Name'));
  });

  it('refuses a missing organization or project, both project forms, an empty or repeated project and a comma in ADO_PROJECT', () => {
    const refuse = (source: Record<string, string>, pattern: RegExp): void => assert.throws(() => loadAdoProjects(source), (e: unknown) => e instanceof ConfigError && pattern.test(e.message));
    refuse({}, /ADO_ORG, ADO_PROJECT are not set/);
    refuse({ ...org }, /ADO_PROJECT is not set/);
    refuse({ ADO_PROJECTS: 'Alpha' }, /ADO_ORG is not set/);
    refuse({ ...org, ADO_PROJECT: 'Alpha', ADO_PROJECTS: 'Alpha' }, /Both ADO_PROJECTS and ADO_PROJECT are set/);
    refuse({ ...org, ADO_PROJECTS: 'Alpha,,Beta' }, /empty project name/);
    refuse({ ...org, ADO_PROJECTS: 'Alpha,alpha' }, /more than once/);
    refuse({ ...org, ADO_PROJECT: 'Alpha,Beta' }, /names one project\. To enable several projects, list them in ADO_PROJECTS/);
    refuse({ ADO_ORG: 'bad org', ADO_PROJECT: 'Alpha' }, /valid organization/);
    refuse({ ...org, ADO_PROJECT: 'a/b' }, /valid project/);
  });

  it('builds a connection with the PAT and the write switch, and never a plan', () => {
    const c = loadAdoConnection({ ...org, ADO_PROJECT: 'Alpha', ADO_PAT: PAT, ADO_ALLOW_WRITES: 'true', ADO_PLAN_ID: '5', ADO_PLAN_NAME: 'Legacy' });
    assert.deepEqual(c, { organization: 'ExampleOrg', project: 'Alpha', pat: PAT, allowWrites: true });
    assert.ok(!('planId' in c) && !('expectedPlanName' in c));
    assert.equal(loadAdoConnection({ ...org, ADO_PROJECT: 'Alpha' }).pat, null);
    assert.throws(() => loadAdoConnection({ ...org, ADO_PROJECT: 'Alpha', ADO_ALLOW_WRITES: 'maybe' }), /ADO_ALLOW_WRITES must be true or false/);
  });

  it('needs an explicit project when several are enabled, and refuses one that is not enabled', () => {
    const several = { ...org, ADO_PROJECTS: 'Alpha,Beta', ADO_PAT: PAT };
    assert.throws(() => loadAdoConnection(several), /the project must be selected explicitly/);
    assert.equal(loadAdoConnection(several, 'beta').project, 'Beta');
    assert.throws(() => loadAdoConnection(several, 'Gamma'), /not one of the configured projects/);
    assert.equal(loadAdoConnection({ ...org, ADO_PROJECTS: 'Alpha' }).project, 'Alpha', 'a single enabled project needs no selection');
  });

  it('binds a verified plan to a connection without changing the connection', () => {
    const connection = loadAdoConnection({ ...org, ADO_PROJECT: 'Alpha', ADO_PAT: PAT });
    const bound = bindPlan(connection, { planId: 500, planName: 'Plan As Reported' });
    assert.deepEqual(bound, { organization: 'ExampleOrg', project: 'Alpha', pat: PAT, allowWrites: false, planId: 500, expectedPlanName: 'Plan As Reported' });
    assert.ok(!('planId' in connection), 'the connection itself is unchanged');
    for (const bad of [0, -1, 1.5, Number.NaN]) assert.throws(() => bindPlan(connection, { planId: bad, planName: 'X' }), ConfigError, String(bad));
    assert.throws(() => bindPlan(connection, { planId: 5, planName: '' }), ConfigError);
    assert.throws(() => bindPlan(connection, { planId: 5, planName: 'a\nb' }), ConfigError);
  });

  it('keeps the legacy loaders for the ado:* utilities exactly as they were', () => {
    const legacy = { ADO_ORG: 'ExampleOrg', ADO_PROJECT: 'Alpha', ADO_PLAN_ID: '501', ADO_PLAN_NAME: 'Alpha Plan', ADO_PAT: PAT };
    assert.deepEqual(loadTestManagementConfig(legacy), { organization: 'ExampleOrg', project: 'Alpha', planId: 501, expectedPlanName: 'Alpha Plan', pat: PAT, allowWrites: false });
    assert.throws(() => loadAdoTargets({ ADO_ORG: 'ExampleOrg', ADO_PROJECT: 'Alpha' }), /ADO_PLAN_ID, ADO_PLAN_NAME are not set/);
  });
});

describe('read-only plan and suite inspection', () => {
  const connection = { organization: 'ExampleOrg', project: 'ExampleProject' };
  const setup = () => {
    const fake = new FakeAdo();
    const client = new AdoClient({ ...connection, pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {}, timeoutMs: 2000 });
    return { fake, client };
  };
  const refused = async (p: Promise<unknown>, code: string): Promise<void> => {
    await assert.rejects(p, (e: unknown) => e instanceof TestManagementError && e.code === code);
  };

  it('reports the plan exactly as Azure DevOps names it, with no expected name to compare', async () => {
    const { fake, client } = setup();
    fake.plan.name = 'Whatever Azure DevOps Says';
    const r = await inspectPlanAndSuite(client, connection, 500);
    assert.deepEqual(r.plan, { id: 500, name: 'Whatever Azure DevOps Says', state: 'Active', rootSuiteId: 501 });
    assert.equal(r.suite, null);
    assert.equal(r.organization, 'ExampleOrg');
    assert.equal(r.project, 'ExampleProject');
  });

  it('resolves a static suite of that plan with its path, and marks the root suite', async () => {
    const { client } = setup();
    const r = await inspectPlanAndSuite(client, connection, 500, 503);
    assert.deepEqual(r.suite, { id: 503, name: 'Research Mode', path: 'Example Test Plan > Orion > Research Mode', suiteType: 'staticTestSuite', parentId: 502, isRoot: false });
    assert.equal((await inspectPlanAndSuite(client, connection, 500, 501)).suite!.isRoot, true);
  });

  it('refuses dynamic and requirement suites, a suite that is not in the plan, and a plan that does not exist', async () => {
    const { client } = setup();
    await refused(inspectPlanAndSuite(client, connection, 500, 504), 'unsupported-suite-type');
    await refused(inspectPlanAndSuite(client, connection, 500, 505), 'unsupported-suite-type');
    await refused(inspectPlanAndSuite(client, connection, 500, 999), 'not-found');
    await assert.rejects(inspectPlanAndSuite(client, connection, 777), (e: unknown) => e instanceof TestManagementError && e.code === 'not-found' && /ExampleOrg\/ExampleProject/.test(e.message));
  });

  it('refuses a suite that belongs to another plan, and a suite listed with a foreign plan', async () => {
    const { fake, client } = setup();
    fake.suites.push({ id: 700, name: 'Foreign', suiteType: 'staticTestSuite', plan: { id: 999, name: 'Other Plan' }, inheritDefaultConfigurations: true, defaultConfigurations: [], parentSuite: { id: 501 } });
    await refused(inspectPlanAndSuite(client, connection, 500, 700), 'not-found');
  });

  it('validates the IDs before any request', async () => {
    const { fake, client } = setup();
    for (const bad of [0, -3, 1.5, Number.NaN]) await refused(inspectPlanAndSuite(client, connection, bad), 'invalid-input');
    await refused(inspectPlanAndSuite(client, connection, 500, 0), 'invalid-input');
    assert.equal(fake.requests.length, 0);
  });

  it('only reads: every request is a GET, and no other operation exists on the result', async () => {
    const { fake, client } = setup();
    await inspectPlanAndSuite(client, connection, 500, 503);
    assert.ok(fake.requests.length > 0);
    assert.ok(fake.requests.every((q) => q.method === 'GET'), 'no write of any kind');
  });
});
