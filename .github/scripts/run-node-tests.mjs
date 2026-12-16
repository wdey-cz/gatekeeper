#!/usr/bin/env node
// Runs one of package.json's `node --test` scripts with an additional JUnit reporter, so the pull request summary can count the
// tests. The npm script stays the single source of truth for which test files run; only reporter flags are added.
// Usage: node .github/scripts/run-node-tests.mjs <npm script name> <junit output file>
import { mkdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const [script, out] = process.argv.slice(2);
if (!script || !out) {
  console.error('Usage: node .github/scripts/run-node-tests.mjs <npm script name> <junit output file>');
  process.exit(2);
}
const command = JSON.parse(readFileSync('package.json', 'utf8')).scripts?.[script];
if (typeof command !== 'string' || !command.startsWith('node ') || !command.includes(' --test ')) {
  console.error(`package.json script "${script}" is not a "node ... --test <files>" command.`);
  process.exit(2);
}
mkdirSync(path.dirname(out), { recursive: true });
// Node reads reporter flags only before the test file patterns, so they go directly after --test.
const reporters = `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="${out}"`;
const result = spawnSync(command.replace(' --test ', ` --test ${reporters} `), { stdio: 'inherit', shell: true });
process.exit(result.status ?? 1);
