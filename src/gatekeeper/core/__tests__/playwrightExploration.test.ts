// Stage 6.1: the Save Plan Planner explores through the execution gateway in story mode with destructive controls refused (`story.noDestructive`).
// Synthetic page and a fake browser only: no Claude, no Azure DevOps, no application.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EXECUTION_TOOL_NAMES, ExecutionGateway } from '../browser/gateway';
import type { McpCallResult } from '../browser/mcpClient';
import { TEST_ENVIRONMENTS } from './fixtures/environments';

const ORION = 'https://devtest.example.com/orion/queue';
const PAGE = [
  '### Page', `- Page URL: ${ORION}`, '- Page Title: App', '### Snapshot',
  '- main [ref=e0]:',
  '  - row "Registry entry SEED-1" [ref=e20]:',
  '    - cell "Visit 975179093" [ref=e21]',
  '    - button "Save" [ref=e22]',
  '    - button "Delete" [ref=e23]',
  '    - button "Remove entry" [ref=e24]',
  '  - row "Registry entry 5555" [ref=e30]:',
  '    - cell "Visit 123456789" [ref=e31]',
  '    - button "Save" [ref=e32]',
  '  - searchbox "Search" [ref=e41]',
  '  - button "Open details" [ref=e42]',
].join('\n');

const TOOLS = EXECUTION_TOOL_NAMES.map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: { target: { type: 'string' } } } }));

function browser() {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const ok = (t: string): McpCallResult => ({ isError: false, content: [{ type: 'text', text: t }], text: t });
  const call = (name: string, args: Record<string, unknown> = {}): McpCallResult => {
    if (name === 'browser_tabs') return ok(`### Result\n- 0: (current) [App](${ORION})`);
    if (name === 'browser_snapshot') {
      if (args.target !== undefined) { const line = PAGE.split('\n').find((l) => l.includes(`[ref=${String(args.target)}]`)); return line ? ok(`${line.trim()}\n### Page\n- Page URL: ${ORION}`) : { isError: true, content: [], text: 'Error: Ref not found' }; }
      return ok(PAGE);
    }
    calls.push({ name, args });
    return ok(`### Page\n- Page URL: ${ORION}\n- Page Title: App`);
  };
  return { calls, call };
}

function gateway(b: ReturnType<typeof browser>, noDestructive: boolean) {
  return new ExecutionGateway({ callTool: async (n, a = {}) => b.call(n, a), listTools: async () => TOOLS }, {
    environment: TEST_ENVIRONMENTS.devtest, policy: TEST_ENVIRONMENTS, localCaseId: 'exploration', actions: [], maxCalls: 100, snapshotMaxDepth: 6, literals: [], timeoutMs: 1000,
    supplied: [{ name: 'Visit', value: 'MRN: SEED-1 Visit ID: 975179093' }], story: { steps: [{ order: 1, dataRefs: ['Visit'] }], ...(noDestructive ? { noDestructive: true } : {}) },
  }, { saveEvidence: () => 'EV-NONE', onEvent: () => {}, authCheckpoint: async () => false, locateScreenshot: () => null });
}
const click = (gw: ExecutionGateway, ref: string) => gw.call('browser_click', { sm1ActionId: 'STEP-1', target: ref });

describe('Playwright exploration: the gateway in story mode with noDestructive', () => {
  it('lets the Planner save on the record the supplied data owns, and refuses every delete or discard even there', async () => {
    const b = browser();
    const gw = gateway(b, true);
    assert.equal((await click(gw, 'e22')).isError, false, 'Save on the owned record');
    for (const ref of ['e23', 'e24']) {
      const r = await click(gw, ref);
      assert.equal(r.isError, true, ref);
      assert.match(r.text, /exploration never uses it/);
    }
    assert.deepEqual(b.calls.map((c) => `${c.name}:${String(c.args.target)}`), ['browser_click:e22'], 'nothing destructive reached the browser');
  });

  it('still refuses a change on a record the supplied data does not own', async () => {
    const b = browser();
    const r = await click(gateway(b, true), 'e32');
    assert.equal(r.isError, true);
    assert.match(r.text, /ownership of the target record could not be established/);
    assert.deepEqual(b.calls, []);
  });

  it('allows searching, opening and typing (without submitting) anywhere', async () => {
    const b = browser();
    const gw = gateway(b, true);
    assert.equal((await click(gw, 'e42')).isError, false);
    assert.equal((await gw.call('browser_type', { sm1ActionId: 'STEP-1', target: 'e41', text: '<supplied:Visit>' })).isError, false);
    const typed = b.calls.find((c) => c.name === 'browser_type')!;
    assert.equal(typed.args.text, 'MRN: SEED-1 Visit ID: 975179093', 'the gateway substitutes the real value for the token');
  });

  it('the story execution behaviour is unchanged when the option is off: Delete on an owned record is still allowed', async () => {
    const b = browser();
    const gw = gateway(b, false);
    assert.equal((await click(gw, 'e23')).isError, false);
    assert.deepEqual(b.calls.map((c) => c.args.target), ['e23']);
  });
});
