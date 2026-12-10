require('dotenv').config();
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { generateReport } = require('./generate-report.js');

const cucumberEntryPoint = path.resolve('node_modules/@cucumber/cucumber/bin/cucumber-js');
const result = spawnSync(process.execPath, [cucumberEntryPoint, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
});

try {
  generateReport();
} finally {
  process.exit(result.status ?? 1);
}