'use strict';

// A living document does not carry `~~struck-through~~` text: the old decision
// goes to an ADR, a changelog, or just git history (licorsy/docs-governance#87).
//
// Why it exists: struck text stays in the prose, so the file grows, the reader
// (human or agent) has to separate what holds from what was revoked, and the
// revoked part is still read as a claim. Measured on personal-os `state/tasks.md`:
// one task line carried a dozen struck-through fragments, most of them
// already-done steps.
//
// Opt-in and shadow: it reports `skipped — not configured` until the repository
// declares `scope_dirs`/`root_files`, because migrating existing prose is a
// separate, per-repository job. Exempt by default: fenced code, inline code
// spans, and the body changelog (a record of the moment, not a current claim).
// Exception named in the issue: revoked legal text, kept via `exempt`.

const fs = require('fs');
const { scopedFiles } = require('../walk');
const { notConfigured, emptyScope, describeScope, hasScope } = require('../scope');
const { isHistoricalPath, exemptLineSet } = require('../exempt');

const STRIKE = /~~(?=\S)[^~\n]*?\S~~/g;

function stripInlineCode(line) {
  return line.replace(/`+[^`]*`+/g, (m) => ' '.repeat(m.length));
}

function findStrikethrough(line) {
  return [...stripInlineCode(line).matchAll(STRIKE)].map((m) => m[0]);
}

function run(cfg) {
  if (!hasScope(cfg)) return notConfigured();
  const exemptCfg = { inside_changelog_block: true, fenced_code: true, ...(cfg.exempt || {}) };
  const files = scopedFiles(cfg).filter((f) => !isHistoricalPath(f, exemptCfg.historical_paths));
  if (files.length === 0) return emptyScope(describeScope(cfg));

  const findings = [];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const exempt = exemptLineSet(content, exemptCfg);
    const messages = [];
    content.split(/\r?\n/).forEach((line, i) => {
      if (exempt.has(i)) return;
      const hits = findStrikethrough(line);
      if (hits.length) messages.push(`line ${i + 1}: ${hits.length} struck-through fragment(s), e.g. ${hits[0].slice(0, 50)}`);
    });
    if (messages.length) findings.push({ file, messages });
  }

  return {
    findings,
    failSummary: (n) => `${n} document(s) carry struck-through text.`,
    okSummary: `None of the ${files.length} scoped document(s) carries struck-through text.`,
  };
}

module.exports = { id: 'no_strikethrough', run, findStrikethrough };
