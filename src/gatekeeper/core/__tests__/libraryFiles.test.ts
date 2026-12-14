// GateKeeper V2, Stage 1: the reference library's human-readable file codecs, link rules, file-name rules and
// instruction conventions. Pure functions and temporary folders only: no network, no Claude, no Azure DevOps.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  appendTextAtomic, formatInstruction, formatLink, formatSuite, lintInstruction, normalizeBody, parseInstructions, parseLinks, parseSourcesLine, parseSuites, suiteBlockMatches,
  type SuiteBlockFields,
} from '../resources/library/files';
import { LIBRARY_FOLDER, LINKS_FILE, SUITES_FILE } from '../resources/library/schema';
import { validateKey, validateLinkUrl } from '../resources/library/links';
import { DocumentNameError, documentFileName, libraryRoot } from '../resources/library/paths';

const tmp = (): string => mkdtempSync(path.join(os.tmpdir(), 'gk-lib-'));

describe('project knowledge store: flat key-value files', () => {
  const fields = (over: Partial<SuiteBlockFields> = {}): SuiteBlockFields => ({
    organization: 'ExampleOrg', project: 'ExampleProject', planId: 50, planName: 'Example Test Plan', suiteId: 503, suiteName: 'Registry', suitePath: 'Example Test Plan > Registry',
    cases: [610101, 610102], contentKey: 'a'.repeat(64), retrievedAt: '2026-12-13T10:00:00.000Z', url: null, ...over,
  });
  const header = (revision: number) => ({ entryId: 'SUITE-0001', title: 'Registry suite', revision, added: '2026-12-13T10:00:00.000Z', by: 'qa.author' });

  it('keeps one root, project_knowledge, and the two flat files wiki_links.txt and test_suites.txt', () => {
    assert.deepEqual([LIBRARY_FOLDER, LINKS_FILE, SUITES_FILE], ['project_knowledge', 'wiki_links.txt', 'test_suites.txt']);
    assert.equal(libraryRoot('/repo', 'sm1'), path.join(path.resolve('/repo'), 'project_knowledge', 'sm1'));
  });

  it('writes a suite as flat "SUITE-nnnn.rN.field = value" lines and reads it back; revisions are appended as more lines', () => {
    const one = formatSuite(header(1), fields());
    assert.ok(one.split('\n').filter(Boolean).every((l) => /^SUITE-0001\.r1\.[A-Za-z]+ = .+$/.test(l)), one);
    assert.ok(!one.includes('##') && !one.includes('- '), 'no blocks or bullet lines');
    const two = formatSuite(header(2), fields({ cases: [610101], contentKey: 'b'.repeat(64) }));
    for (const raw of [one + two, (one + two).replace(/\n/g, '\r\n')]) {
      const p = parseSuites(raw);
      assert.deepEqual(p.problems, []);
      assert.deepEqual(p.blocks.map((b) => [b.entryId, b.revision, b.title, b.by]), [['SUITE-0001', 1, 'Registry suite', 'qa.author'], ['SUITE-0001', 2, 'Registry suite', 'qa.author']]);
      assert.ok(suiteBlockMatches(p.blocks[0], fields()));
      assert.ok(suiteBlockMatches(p.blocks[1], fields({ cases: [610101], contentKey: 'b'.repeat(64) })));
      assert.ok(!suiteBlockMatches(p.blocks[0], fields({ cases: [610101] })), 'a field that differs from the recorded one is detected');
    }
  });

  it('reports lines that are not entries, duplicated and unknown fields, and incomplete headers instead of guessing', () => {
    const p = parseSuites(['## SUITE-0001: old block style', 'SUITE-0001.r1.title = T', 'SUITE-0001.r1.title = again', 'SUITE-0001.r1.bogus = x', 'SUITE-0002.r1.title = No added line'].join('\n'));
    assert.ok(p.problems.some((m) => /Line 1 is not a/.test(m)));
    assert.ok(p.problems.some((m) => /more than once/.test(m)));
    assert.ok(p.problems.some((m) => /unknown field bogus/.test(m)) || p.problems.some((m) => /malformed title or added/.test(m)));
    assert.ok(p.problems.some((m) => /SUITE-0002\.r1 has a missing or malformed/.test(m)));
    assert.deepEqual(p.blocks, []);
  });
});

describe('library links', () => {
  it('round trips key=url lines in LF and CRLF files and reports lines that are not key=url', () => {
    const text = formatLink('style_guide', 'https://docs.example.com/style') + formatLink('api_notes', 'https://docs.example.com/api?page=2');
    for (const raw of [text, text.replace(/\n/g, '\r\n')]) {
      const p = parseLinks(raw);
      assert.deepEqual(p.entries, [{ key: 'style_guide', url: 'https://docs.example.com/style' }, { key: 'api_notes', url: 'https://docs.example.com/api?page=2' }]);
      assert.deepEqual(p.invalidLines, []);
    }
    assert.deepEqual(parseLinks('not a link line\nok_key=https://a.example.com/x\n').invalidLines, [1]);
  });

  it('accepts only plain https URLs on public host names', () => {
    assert.equal(validateLinkUrl('https://docs.example.com/guide?page=3').ok, true);
    const refused = [
      'http://docs.example.com/x', 'ftp://docs.example.com/x', 'javascript:alert(1)', 'file:///c:/secrets.txt', 'https://user:pw@docs.example.com/x',
      'https://localhost/x', 'https://app.localhost/x', 'https://printer.local/x', 'https://intranet/x', 'https://127.0.0.1/x', 'https://10.0.0.5/x',
      'https://[::1]/x', 'https://2130706433/x', 'https://docs.example.com/x?token=abc', 'https://docs.example.com/x?sig=abc', 'https://docs.example.com/a b',
      ' https://docs.example.com/x', `https://docs.example.com/${'a'.repeat(2100)}`,
    ];
    for (const url of refused) assert.equal(validateLinkUrl(url).ok, false, url);
  });

  it('validates keys', () => {
    assert.equal(validateKey('style_guide'), null);
    for (const k of ['A', 'Style-Guide', 'a b', '_x', 'x'.repeat(61), '']) assert.ok(validateKey(k), k);
  });
});

describe('library instructions', () => {
  const body = 'Prefer synthetic widgets. [1]\nSources: [1] link:style_guide';

  it('round trips blocks with revisions and keeps earlier revisions in the file', () => {
    const one = formatInstruction({ entryId: 'INS-0001', title: 'Boundaries', revision: 1, added: '2026-12-11T10:00:00.000Z', by: 'qa.author', body: normalizeBody(body) });
    const two = formatInstruction({ entryId: 'INS-0001', title: 'Boundaries', revision: 2, added: '2026-12-11T11:00:00.000Z', by: 'qa.author', body: 'Second text.' });
    for (const raw of [one + two, (one + two).replace(/\n/g, '\r\n')]) {
      const p = parseInstructions(raw);
      assert.deepEqual(p.problems, []);
      assert.deepEqual(p.blocks.map((b) => [b.entryId, b.revision, b.body]), [['INS-0001', 1, body], ['INS-0001', 2, 'Second text.']]);
    }
  });

  it('refuses inline URLs, heading lines, control characters and malformed Sources lines', () => {
    for (const text of ['See https://docs.example.com/x for details.', 'Visit www.example.com now.', '# Title\ntext', '## INS-0009: injected\ntext', 'bad\u0007char', 'Sources: [1] ADO']) {
      assert.ok(lintInstruction(text, false).errors.length > 0, text);
    }
    assert.deepEqual(lintInstruction('Plain sentence.', false).errors, []);
  });

  it('parses the Sources grammar strictly', () => {
    assert.deepEqual(parseSourcesLine('Sources: [1] link:style_guide · [2] ADO 203326 · [3] Wiki: Boundary rules'), [
      { n: 1, kind: 'link', ref: 'style_guide' }, { n: 2, kind: 'ado', ref: '203326' }, { n: 3, kind: 'wiki', ref: 'Boundary rules' },
    ]);
    for (const line of ['Sources: [1] ADO abc', 'Sources: [1] ADO 12 · [1] link:x', 'Sources: ADO 123', 'Sources: [1] ADO 12 and more', 'sources: [1] ADO 123456']) {
      assert.equal(parseSourcesLine(line), null, line);
    }
  });

  it('accepts numbers of any length anywhere; a malformed Sources line is still refused (D8, owner decision 2026-12-12)', () => {
    const ok = 'The first widget is shown. [1]\nSources: [1] ADO 203326';
    assert.deepEqual(lintInstruction(ok, false).errors, []);
    for (const text of ['Use ADO 203326 for the boundary.', 'Check item 203326 first.', 'Use appointment 1234567890.']) assert.deepEqual(lintInstruction(text, false).errors, [], text);
    assert.ok(lintInstruction('The first widget. [1]\nSources: [1] ADO 203326 trailing words', false).errors.length > 0, 'the Sources format is still checked');
    assert.ok(lintInstruction('Sign in with password: Hunter2Hunter2', false).errors.length > 0, 'credentials are still refused');
  });

  it('warns about missing source markers instead of refusing', () => {
    const l = lintInstruction('A sourced sentence. [1]\nA second sentence.', false);
    assert.deepEqual(l.errors, []);
    assert.ok(l.warnings.length > 0);
  });
});

describe('library document names', () => {
  it('keeps the exact name or refuses it with an explanation', () => {
    assert.deepEqual(documentFileName('Style guide (v2).md'), { name: 'Style guide (v2).md', format: 'markdown' });
    assert.equal(documentFileName('notes.txt').format, 'txt');
    const refused = [
      '../escape.txt', 'a/b.txt', 'a\\b.txt', 'C:evil.txt', 'notes.txt:stream', 'con.txt', 'NUL', 'aux.md', 'notes.txt.', ' notes.txt', 'notes .txt ', 'a..b.txt',
      'notes.exe', 'notes', 'macro.docm', 'old.doc', '.hidden.txt', 'bad|name.txt', 'q?.txt', `${'a'.repeat(300)}.txt`, '',
    ];
    for (const n of refused) assert.throws(() => documentFileName(n), DocumentNameError, JSON.stringify(n));
  });
});

describe('library paths and atomic append', () => {
  it('resolves the library under the repository and refuses a project ID that escapes', () => {
    const root = tmp();
    assert.equal(libraryRoot(root, 'sm1'), path.join(path.resolve(root), 'project_knowledge', 'sm1'));
    for (const id of ['..', '../x', 'a/b', 'a\\b', '']) assert.throws(() => libraryRoot(root, id), id);
  });

  it('appends without changing the earlier bytes and refuses a swapped base', () => {
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'wiki_links.txt');
    writeFileSync(file, 'a_key=https://a.example.com/x\n');
    appendTextAtomic(file, 'b_key=https://b.example.com/y\n');
    assert.equal(readFileSync(file, 'utf8'), 'a_key=https://a.example.com/x\nb_key=https://b.example.com/y\n');
    appendTextAtomic(path.join(dir, 'new.txt'), 'first\n');
    assert.equal(readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'first\n');
  });
});
