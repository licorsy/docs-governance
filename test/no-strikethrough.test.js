'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { run, findStrikethrough } = require('../lib/rules/no-strikethrough');

function inRepo(files, cfg, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docgov-nostrike-'));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  const cwd = process.cwd();
  process.chdir(dir);
  try { return fn(run(cfg)); } finally { process.chdir(cwd); }
}

test('finds struck text, ignores a lone tilde pair of spaces and inline code', () => {
  assert.deepStrictEqual(findStrikethrough('a ~~velho~~ b'), ['~~velho~~']);
  assert.deepStrictEqual(findStrikethrough('use `~~x~~` no texto'), []);
  assert.deepStrictEqual(findStrikethrough('~~ ~~'), []);
  assert.strictEqual(findStrikethrough('~~a~~ e ~~b~~').length, 2);
});

test('unconfigured scope is skipped, not green', () => {
  inRepo({}, {}, (r) => assert.strictEqual(r.skipped, true));
});

test('flags a living document, spares fences and the body changelog', () => {
  const doc = [
    '# d', '', 'Changelog:', '', '- v1.1: ~~antigo~~ trocado', '',
    'texto ~~riscado~~ aqui', '', '```', '~~exemplo~~', '```', '',
  ].join('\n');
  inRepo({ 'docs/a.md': doc }, { scope_dirs: ['docs'] }, (r) => {
    assert.strictEqual(r.findings.length, 1);
    assert.match(r.findings[0].messages[0], /line 7/);
    assert.strictEqual(r.findings[0].messages.length, 1);
  });
});

test('clean document passes', () => {
  inRepo({ 'docs/a.md': '# d\n\nsem risco\n' }, { scope_dirs: ['docs'] }, (r) => {
    assert.strictEqual(r.findings.length, 0);
  });
});

test('configured scope with no file is an empty-scope setup defect', () => {
  inRepo({}, { scope_dirs: ['docs'] }, (r) => assert.ok(r.emptyScope));
});
