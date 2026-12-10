#!/usr/bin/env node
'use strict';
// Gatekeeper launcher (Milestone R.1). Runs the TypeScript sources through the repository-local tsx
// (tsx/cjs/api register), in this process, so standard input/output, Ctrl+C handling and exit codes are
// those of the command itself. It never echoes arguments or environment values, never changes the
// working directory and installs nothing. Usage: gatekeeper.cmd <command> (see gatekeeper --help).
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');

let register;
try {
  ({ register } = require(require.resolve('tsx/cjs/api', { paths: [repoRoot] })));
} catch {
  process.stderr.write(`gatekeeper: the TypeScript runtime (tsx) is not installed in ${repoRoot}. Run "npm install" in that folder.\n`);
  process.exit(1);
}

// tsx reads TSX_TSCONFIG_PATH once, at registration. Point it at the repository's tsconfig.json so code
// compiles exactly as with the npm scripts (which run from the repository root), then restore the variable
// so child processes do not inherit it.
const previous = process.env.TSX_TSCONFIG_PATH;
process.env.TSX_TSCONFIG_PATH = path.join(repoRoot, 'tsconfig.json');
try { register(); } finally {
  if (previous === undefined) delete process.env.TSX_TSCONFIG_PATH; else process.env.TSX_TSCONFIG_PATH = previous;
}

const { main } = require(path.join(repoRoot, 'src', 'gatekeeper', 'main.ts'));
main(process.argv.slice(2), repoRoot).then(
  (code) => { process.exitCode = code; },
  (error) => {
    process.stderr.write(`gatekeeper: unexpected error: ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
