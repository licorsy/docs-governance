'use strict';

// docs-governance#89: one Markdown file the process cannot open used to crash
// the whole rule and block a commit that did not touch it.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { walkScoped, walkTree, scopedFiles } = require('../lib/walk');

const BIN = path.join(__dirname, '..', 'bin', 'docgov.js');

// chmod 000 does not stop root, and Windows has no such mode.
const skip = process.platform === 'win32' || (process.getuid && process.getuid() === 0)
  ? 'needs a non-root POSIX user' : false;

function withLockedFile(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'docgov-unreadable-')));
  const locked = path.join(dir, '.claude', 'loop.md');
  fs.mkdirSync(path.dirname(locked));
  fs.writeFileSync(path.join(dir, 'a.md'), '[b](b.md)\n');
  fs.writeFileSync(path.join(dir, 'b.md'), 'x\n');
  fs.writeFileSync(locked, 'x\n');
  fs.writeFileSync(path.join(dir, '.docgov.config.js'), "module.exports = { engine: '^1', rules: {} };\n");
  fs.chmodSync(locked, 0o000);
  const cwd = process.cwd();
  process.chdir(dir);
  try { return fn(dir); } finally {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('both walkers leave out a file they cannot open', { skip }, () => {
  withLockedFile((dir) => {
    const names = (files) => files.map((f) => path.basename(f)).sort();
    assert.deepStrictEqual(names(walkTree(dir, [])), ['a.md', 'b.md']);
    assert.deepStrictEqual(names(walkScoped(dir)), ['a.md', 'b.md']);
  });
});

test('check passes, and warns once on stderr naming the file', { skip }, () => {
  withLockedFile((dir) => {
    const r = spawnSync(process.execPath, [BIN, 'check'], { cwd: dir, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /rule crashed/);
    assert.strictEqual(r.stderr.match(/skipped unreadable file \.claude\/loop\.md \(EACCES\)/g).length, 1);
    assert.match(r.stdout, /All internal links in 2 Markdown file\(s\) resolved/);
  });
});

test('a broken link in a readable file still fails beside an unreadable one', { skip }, () => {
  withLockedFile((dir) => {
    fs.writeFileSync(path.join(dir, 'a.md'), '[gone](gone.md)\n');
    const r = spawnSync(process.execPath, [BIN, 'check'], { cwd: dir, encoding: 'utf8' });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /broken link "gone\.md"/);
  });
});

test('a file named in root_files is not filtered: it stays loud', { skip }, () => {
  withLockedFile(() => {
    assert.deepStrictEqual(scopedFiles({ root_files: ['.claude/loop.md'] }), [path.join('.claude', 'loop.md')]);
  });
});
