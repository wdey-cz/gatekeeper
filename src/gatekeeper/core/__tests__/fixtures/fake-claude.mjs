// Fake Claude CLI for runtime tests. Emits stream-json according to its scenario (--fake-scenario=<name>, the first
// argument; since R.3 the child environment is an allowlist, so the scenario no longer travels in an environment variable).
const scenario = process.argv.find((a) => a.startsWith('--fake-scenario='))?.slice('--fake-scenario='.length) ?? 'success';
const configDir = process.env.CLAUDE_CONFIG_DIR;
const P = 'mcp__claude_ai_Azure_DevOps_Standard__';
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

const readTools = ['ToolSearch', 'StructuredOutput', `${P}wit_work_item`, `${P}testplan`, `${P}search_workitem`];
const init = (extra = {}) => ({
  type: 'system', subtype: 'init', session_id: 's1', model: 'claude-test', permissionMode: 'dontAsk', claude_code_version: '0.0.0-test',
  tools: readTools, mcp_servers: [{ name: 'claude.ai Azure DevOps Standard', status: 'connected' }], ...extra,
});
const toolUse = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id, text) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });
const result = (extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, total_cost_usd: 0.01, permission_denials: [], structured_output: { ok: true }, result: '{}', ...extra });

let stdin = '';
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', async () => {
  switch (scenario) {
    case 'success':
      emit(init());
      emit(toolUse('t1', `${P}wit_work_item`, { action: 'get', id: 1001, expand: 'All' }));
      emit(toolResult('t1', JSON.stringify({ id: 1001, rev: 1, fields: { 'System.Title': 'T' } })));
      emit(result({ structured_output: { promptChars: stdin.length } }));
      break;
    case 'persisted': {
      // Mimics CLI 2.1.335: result saved to <config>/projects/<p>/<session>/tool-results, deleted at exit.
      const { mkdirSync, writeFileSync, rmSync } = await import('node:fs');
      const { join } = await import('node:path');
      const dir = join(configDir, 'projects', 'p', 'session', 'tool-results');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'mcp-big.txt');
      writeFileSync(file, JSON.stringify([{ type: 'text', text: JSON.stringify({ items: [{ id: 50, name: 'Example Test Plan', rootSuite: { id: 51 } }] }) }]));
      emit(init());
      emit(toolUse('t1', `${P}testplan`, { action: 'list_plans' }));
      emit(toolResult('t1', `<persisted-output>\nOutput too large (114.5KB). Full output saved to: ${file}\n\nPreview (first 2KB):\n{"items":[...`));
      await new Promise((r) => setTimeout(r, 300));
      rmSync(join(configDir, 'projects', 'p', 'session'), { recursive: true, force: true });
      emit(result());
      break;
    }
    case 'malformed':
      emit(init());
      process.stdout.write('this is not json\n');
      emit(result());
      break;
    case 'write-tool-exposed':
      emit(init({ tools: [...readTools, `${P}wit_work_item_write`] }));
      setTimeout(() => emit(result()), 5000);
      return;
    case 'denied-tool':
      emit(init());
      emit(toolUse('t1', 'Bash', { command: 'echo hi' }));
      setTimeout(() => emit(result()), 5000);
      return;
    case 'toolless':
      emit(init({ tools: ['StructuredOutput'], mcp_servers: [] }));
      emit(toolUse('t1', 'StructuredOutput', { ok: true }));
      emit(result({ structured_output: { ok: true } }));
      break;
    case 'toolless-exposed':
      emit(init({ tools: ['StructuredOutput', 'Bash'], mcp_servers: [] }));
      setTimeout(() => emit(result()), 5000);
      return;
    case 'connector-down':
      emit(init({ mcp_servers: [{ name: 'claude.ai Azure DevOps Standard', status: 'needs-auth' }] }));
      setTimeout(() => emit(result()), 5000);
      return;
    case 'timeout':
      emit(init());
      setTimeout(() => emit(result()), 60_000);
      return;
    case 'budget':
      emit(init());
      emit(result({ subtype: 'error_max_budget_usd', is_error: true, structured_output: null }));
      break;
    case 'usage-limit':
      emit(init());
      emit(result({ subtype: 'error_during_execution', is_error: true, api_error_status: 429, structured_output: null, result: 'limit reached' }));
      break;
    case 'no-structured':
      emit(init());
      emit(result({ structured_output: null }));
      break;
    case 'exit-nonzero':
      process.stderr.write('boom');
      process.exit(2);
      break;
    case 'env':
      emit(init());
      emit(result({ structured_output: {
        apiKeyPresent: process.env.ANTHROPIC_API_KEY !== undefined,
        patPresent: Object.keys(process.env).some((k) => /PAT$|ACCESSTOKEN$/i.test(k)),
        nonBlocking: process.env.MCP_CONNECTION_NONBLOCKING,
        maxMcp: process.env.MAX_MCP_OUTPUT_TOKENS,
        maxOut: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
        argv: process.argv.slice(2).filter((a) => !a.startsWith('--fake-scenario=')),
        envNames: Object.keys(process.env).sort(),
      } }));
      break;
    default:
      process.exit(3);
  }
  process.exitCode = 0;
});
