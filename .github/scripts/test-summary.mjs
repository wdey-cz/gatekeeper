#!/usr/bin/env node
// Builds the Markdown test summary of a pull request run from the JUnit files of the test steps and the outcomes of all steps.
// Usage: node .github/scripts/test-summary.mjs <results folder> <markdown output file>
// Step outcomes come from environment variables OUTCOME_<CHECK ID> (success, failure, cancelled or skipped), set by the workflow.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MARKER = '<!-- gatekeeper-pr-tests -->';

/** The checks of the workflow, in the order they run. `junit`: the results file of a test step. */
const CHECKS = [
  { id: 'TYPECHECK', label: 'Typecheck (backend, UI, UI v2)' },
  { id: 'CORE', label: 'Core unit tests', junit: 'core.xml' },
  { id: 'GATEKEEPER', label: 'Gatekeeper CLI tests', junit: 'gatekeeper.xml' },
  { id: 'ADO', label: 'ADO utility tests', junit: 'ado.xml' },
  { id: 'UI_BUILD', label: 'UI build' },
  { id: 'UI2_BUILD', label: 'UI v2 build' },
  { id: 'UI_E2E', label: 'UI end-to-end tests', junit: 'ui-e2e.xml' },
  { id: 'UI2_E2E', label: 'UI v2 end-to-end tests', junit: 'ui2-e2e.xml' },
];
const MAX_FAILURES_LISTED = 30;

const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');
const oneLine = (s, max) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
const cell = (s) => s.replace(/\|/g, '\\|');

/** The tags of an XML document in order (comments, CDATA and declarations skipped). A ">" inside a quoted attribute value is part of it. */
function* tags(xml) {
  for (let i = xml.indexOf('<'); i !== -1; i = xml.indexOf('<', i)) {
    const skip = [['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>'], ['<!', '>']].find(([open]) => xml.startsWith(open, i));
    if (skip) { const end = xml.indexOf(skip[1], i + skip[0].length); i = end === -1 ? xml.length : end + skip[1].length; continue; }
    let j = i + 1;
    for (let quote = null; j < xml.length; j += 1) {
      const c = xml[j];
      if (quote) { if (c === quote) quote = null; } else if (c === '"' || c === "'") quote = c; else if (c === '>') break;
    }
    const raw = xml.slice(i + 1, j);
    const name = /^\/?[\w:.-]+/.exec(raw)?.[0] ?? '';
    const attrs = {};
    for (const m of raw.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[m[1]] = decode(m[2] ?? m[3] ?? '');
    yield { name, attrs, selfClosing: raw.trimEnd().endsWith('/') };
    i = j + 1;
  }
}

/** Counts the test cases of a JUnit file (Node's test runner and Playwright both write this format). */
function parseJunit(xml) {
  const result = { tests: 0, passed: 0, failed: 0, skipped: 0, seconds: 0, failures: [] };
  let current = null;
  const finish = (t) => {
    result.tests += 1;
    result.seconds += Number(t.attrs.time) || 0;
    if (t.failed) {
      result.failed += 1;
      const where = t.attrs.file ?? (t.attrs.classname !== 'test' ? t.attrs.classname : '') ?? '';
      result.failures.push({ name: t.attrs.name || '(unnamed test)', file: where ? path.basename(where) : '', message: oneLine(t.message || t.attrs.failure || '', 300) });
    } else if (t.skipped) result.skipped += 1;
    else result.passed += 1;
  };
  for (const tag of tags(xml)) {
    if (tag.name === 'testcase') { const t = { attrs: tag.attrs, failed: false, skipped: false, message: '' }; if (tag.selfClosing) finish(t); else current = t; }
    else if (tag.name === '/testcase' && current) { finish(current); current = null; }
    else if (current && (tag.name === 'failure' || tag.name === 'error')) { current.failed = true; current.message ||= tag.attrs.message ?? ''; }
    else if (current && tag.name === 'skipped') current.skipped = true;
  }
  return result;
}

const ICON = { success: '✅', failure: '❌', cancelled: '⚪', skipped: '⚪' };
const WORD = { success: 'passed', failure: 'failed', cancelled: 'cancelled', skipped: 'skipped' };

function buildSummary(resultsDir, env) {
  const rows = [];
  const failureBlocks = [];
  let failedChecks = 0;
  let totals = { tests: 0, passed: 0, failed: 0, skipped: 0 };
  for (const c of CHECKS) {
    const outcome = env[`OUTCOME_${c.id}`] || 'skipped';
    if (outcome === 'failure') failedChecks += 1;
    const file = c.junit ? path.join(resultsDir, c.junit) : null;
    const r = file && existsSync(file) ? parseJunit(readFileSync(file, 'utf8')) : null;
    if (r) totals = { tests: totals.tests + r.tests, passed: totals.passed + r.passed, failed: totals.failed + r.failed, skipped: totals.skipped + r.skipped };
    const counts = r ? `| ${r.tests} | ${r.passed} | ${r.failed} | ${r.skipped} | ${r.seconds.toFixed(1)} s |`
      : c.junit && outcome === 'failure' ? '| – | – | – | – | no results (the step failed before reporting; see the log) |' : '| | | | | |';
    rows.push(`| ${ICON[outcome] ?? '⚪'} ${cell(c.label)} | ${WORD[outcome] ?? outcome} ${counts}`);
    if (r && r.failures.length) {
      const listed = r.failures.slice(0, MAX_FAILURES_LISTED).map((f) => `- **${cell(f.name)}**${f.file ? ` (\`${f.file}\`)` : ''}${f.message ? `<br>${f.message.replace(/[<>]/g, (x) => (x === '<' ? '&lt;' : '&gt;'))}` : ''}`);
      if (r.failures.length > MAX_FAILURES_LISTED) listed.push(`- … and ${r.failures.length - MAX_FAILURES_LISTED} more (see the uploaded test results)`);
      failureBlocks.push(`<details open><summary><strong>${c.label}: ${r.failed} failed</strong></summary>\n\n${listed.join('\n')}\n\n</details>`);
    }
  }
  const sha = (env.HEAD_SHA || '').slice(0, 7);
  const runUrl = env.RUN_URL || '';
  const headline = failedChecks === 0
    ? `✅ All checks passed: ${totals.passed} of ${totals.tests} tests passed${totals.skipped ? `, ${totals.skipped} skipped` : ''}.`
    : `❌ ${failedChecks} of ${CHECKS.length} checks failed: ${totals.failed} failed, ${totals.passed} passed${totals.skipped ? `, ${totals.skipped} skipped` : ''} of ${totals.tests} tests.`;
  return [
    MARKER,
    '## Gatekeeper tests',
    '',
    headline,
    '',
    '| Check | Result | Tests | Passed | Failed | Skipped | Time |',
    '|---|---|---:|---:|---:|---:|---:|',
    ...rows,
    '',
    ...(failureBlocks.length ? ['### Failed tests', '', ...failureBlocks, ''] : []),
    `<sub>Commit ${sha ? `\`${sha}\`` : '(unknown)'}${runUrl ? ` · [workflow run and logs](${runUrl})` : ''} · updated on every push to this pull request.</sub>`,
    '',
  ].join('\n');
}

const [resultsDir, out] = process.argv.slice(2);
if (!resultsDir || !out) { console.error('Usage: node .github/scripts/test-summary.mjs <results folder> <markdown output file>'); process.exit(2); }
const markdown = buildSummary(resultsDir, process.env);
writeFileSync(out, markdown);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
console.log(markdown);
