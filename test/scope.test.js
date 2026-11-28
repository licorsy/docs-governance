'use strict';

// docs-governance#63: a rule with nothing to check must not print the same
// green summary as a rule that checked everything. Three cases per rule
// family: not configured -> skipped; configured over an empty scope ->
// emptyScope (a CLI warning, a failure under --strict-scope); normal -> the
// usual okSummary with a non-zero count.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DOCGOV = path.join(__dirname, '..', 'bin', 'docgov.js');

const rules = {
  declared_counts: require('../lib/rules/declared-counts'),
  sum_decomposition: require('../lib/rules/sum-decomposition'),
  facts: require('../lib/rules/facts'),
  version_citations: require('../lib/rules/version-citations'),
  dead_citations: require('../lib/rules/dead-citations'),
  numbered_reference_consistency: require('../lib/rules/numbered-reference-consistency'),
  sync_destinations: require('../lib/rules/sync-destinations'),
  fragment_sync: require('../lib/rules/fragment-sync'),
  changelog_retention: require('../lib/rules/changelog-retention'),
  frontmatter: require('../lib/rules/frontmatter'),
};

function tmpRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'docgov-scope-'));
}

function withCwd(dir, fn) {
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(cwd);
  }
}

test('every rule with an empty config returns skipped — not configured', () => {
  const dir = tmpRepo();
  withCwd(dir, () => {
    for (const [id, rule] of Object.entries(rules)) {
      const result = rule.run({}, { cwd: dir });
      assert.strictEqual(result.skipped, true, `${id} should skip`);
      assert.strictEqual(result.reason, 'not configured', id);
    }
  });
});

test('a scope that resolves to 0 files returns emptyScope naming the scope', () => {
  const dir = tmpRepo();
  withCwd(dir, () => {
    const scope = { scope_dirs: ['docs/missing'] };
    for (const id of ['version_citations', 'changelog_retention', 'frontmatter']) {
      const result = rules[id].run({ ...scope, required: [] });
      assert.match(result.emptyScope, /scope_dirs: docs\/missing/, id);
      assert.deepStrictEqual(result.findings, [], id);
    }
    const dead = rules.dead_citations.run({ ...scope, patterns: [{ kind: 'filename', id: 'md', regex: /`([\w-]+\.md)`/g, dir: 'docs' }] });
    assert.match(dead.emptyScope, /docs\/missing/);
    const numbered = rules.numbered_reference_consistency.run({ ...scope, sequences: [{ id: 'layer', word: 'layer', values: [1, 2] }] });
    assert.match(numbered.emptyScope, /docs\/missing/);
  });
});

test('facts flags an empty scope only when a forbidden check needs it', () => {
  const dir = tmpRepo();
  withCwd(dir, () => {
    fs.writeFileSync('A.md', 'the value is 42\n');
    const required = { id: 'v', value: '42', required_in: [{ file: 'A.md', pattern: /42/ }] };
    assert.strictEqual(rules.facts.run({ entries: [required] }).emptyScope, undefined);
    const withForbidden = { ...required, forbidden: [/41/] };
    const result = rules.facts.run({ scope_dirs: ['nope'], entries: [withForbidden] });
    assert.match(result.emptyScope, /forbidden/);
  });
});

test('a normal run keeps a non-zero okSummary', () => {
  const dir = tmpRepo();
  withCwd(dir, () => {
    fs.mkdirSync('docs');
    fs.writeFileSync(path.join('docs', 'a.md'), '# a\n\nChangelog:\n- v1\n');
    const result = rules.changelog_retention.run({ scope_dirs: ['docs'] });
    assert.ok(!result.skipped && !result.emptyScope);
    assert.match(result.okSummary, /^All 1 document/);
  });
});

test('changelog-retention over files with no changelog says so instead of "All 0"', () => {
  const dir = tmpRepo();
  withCwd(dir, () => {
    fs.writeFileSync('README.md', '# r\n');
    const result = rules.changelog_retention.run({ root_files: ['README.md'] });
    assert.match(result.okSummary, /^None of the 1 scoped file/);
  });
});

function runCli(dir, extra) {
  return spawnSync(process.execPath, [DOCGOV, 'check', ...extra], { cwd: dir, encoding: 'utf8' });
}

test('CLI: empty scope warns and passes; --strict-scope fails; no line reads "All 0"', () => {
  const dir = tmpRepo();
  fs.writeFileSync(path.join(dir, 'README.md'), '# r\n');
  fs.writeFileSync(
    path.join(dir, '.docgov.config.js'),
    "module.exports = { engine: '^1', rules: { frontmatter: { scope_dirs: ['docs/missing'], required: [] } } };\n",
  );

  const loose = runCli(dir, []);
  assert.strictEqual(loose.status, 0, loose.stderr);
  assert.match(loose.stderr, /warning: \[frontmatter\] configured, but its scope resolved to 0 files \(scope_dirs: docs\/missing\)/);
  assert.match(loose.stdout, /\[sync_destinations\] skipped — not configured/);
  assert.doesNotMatch(loose.stdout + loose.stderr, /All 0\b/);

  const strict = runCli(dir, ['--strict-scope']);
  assert.strictEqual(strict.status, 1, strict.stderr);
});

test('CLI: an unset default scope that matches nothing skips, even under --strict-scope', () => {
  const dir = tmpRepo();
  fs.writeFileSync(path.join(dir, '.docgov.config.js'), "module.exports = { engine: '^1' };\n");
  const strict = runCli(dir, ['--strict-scope']);
  assert.strictEqual(strict.status, 0, strict.stdout + strict.stderr);
  assert.match(strict.stdout, /\[frontmatter\] skipped — not configured \(default scope_dirs: docs matched no file\)/);
  assert.doesNotMatch(strict.stderr, /resolved to 0 files/);
});
