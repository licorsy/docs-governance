'use strict';

// Two results a rule returns instead of a green summary over nothing.
//
// Before these existed, a rule with nothing to check printed the same line as
// a rule that checked everything — "All 0 declared count(s) matched the real
// count." — so neither a reader nor a CI log could tell "configured and clean"
// from "never configured" or "configured, but the scope resolved to zero
// files". Measured on 2026-11-28 across six consumers: 5 to 9 rules per
// repository were green over 0 items (docs-governance#63).
//
// - notConfigured(): the rule has no entries/targets/patterns/scope at all.
//   The CLI prints `[rule] skipped — not configured`. Never a failure: an
//   unconfigured rule is a legitimate choice, it just must not look like a pass.
// - emptyScope(what): the rule IS configured, but the files it should examine
//   resolved to none — a typo in scope_dirs, a renamed directory. The CLI
//   prints a warning naming the rule and `what`; `check --strict-scope` turns
//   it into a failure.

function notConfigured() {
  return { skipped: true, reason: 'not configured', findings: [] };
}

function emptyScope(what) {
  return { emptyScope: what, findings: [] };
}

function describeScope(cfg) {
  const parts = [];
  if ((cfg.scope_dirs || []).length) parts.push(`scope_dirs: ${cfg.scope_dirs.join(', ')}`);
  if ((cfg.root_files || []).length) parts.push(`root_files: ${cfg.root_files.join(', ')}`);
  return parts.length ? parts.join('; ') : 'no scope_dirs or root_files';
}

function hasScope(cfg) {
  return (cfg.scope_dirs || []).length > 0 || (cfg.root_files || []).length > 0;
}

module.exports = { notConfigured, emptyScope, describeScope, hasScope };
