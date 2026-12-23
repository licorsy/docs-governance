#!/usr/bin/env node

'use strict';

// docgov — mechanical documentation-consistency checker.
//
// Resolves paths via `__dirname` (for itself) and `process.cwd()` (for the
// audited repository). NEVER references ${CLAUDE_PLUGIN_ROOT}: that variable
// only exists on the Claude Code plugin side and doesn't exist in CI. That
// separation is what lets the SAME file serve all three consumers —
// pre-commit, GitHub Actions, and an interactive session.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { load } = require('../lib/config');
const { walkScoped, walkTree } = require('../lib/walk');
const { parseFrontmatter } = require('../lib/frontmatter');
const { changedFiles, stagedMarkdown } = require('../lib/git');
const { buildReferenceGraph, expandWithReferrers } = require('../lib/references');

const VERSION = require('../.claude-plugin/plugin.json').version;

const RULES = [
  require('../lib/rules/frontmatter'),
  require('../lib/rules/internal-links'),
  require('../lib/rules/changelog-retention'),
  require('../lib/rules/version-bump'),
  // Phase 2 (personal-os/local-notes/030): content rules, shadow mode until
  // precision is proven. Each one is inert until the repository declares what
  // to check — `entries: []` for declared_counts/sum_decomposition/facts,
  // empty `scope_dirs`/`root_files` for version_citations (it has no
  // `entries` field) — and reports `skipped — not configured` until then:
  // not a pass, and not disabled either (lib/scope.js).
  require('../lib/rules/declared-counts'),
  require('../lib/rules/sum-decomposition'),
  require('../lib/rules/facts'),
  require('../lib/rules/version-citations'),
  // Phase 3: covers: in frontmatter vs. the source's real version:.
  require('../lib/rules/sync-destinations'),
  // Phase 4: promotion of layer-4 (LLM-audit) findings that turned out to be
  // mechanically detectable — see README's "The ratchet". Each one is inert
  // until configured (empty `fragments`/`patterns`/`sequences`) and reports
  // `skipped — not configured`, same convention as every rule above it.
  require('../lib/rules/fragment-sync'),
  require('../lib/rules/dead-citations'),
  require('../lib/rules/numbered-reference-consistency'),
  // Opt-in and shadow (docs-governance#87): no ~~struck-through~~ text in living docs.
  require('../lib/rules/no-strikethrough'),
];

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split('=');
      if (inline !== undefined) args.flags[k] = inline;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) { args.flags[k] = argv[i + 1]; i += 1; }
      else args.flags[k] = true;
    } else {
      args._.push(a);
    }
  }
  return args;
}

// Why `--changed` fell back to an unfiltered run, in words the user can act
// on. The reasons come from lib/git.js's stagedMarkdown().
function stagedFailureMessage(reason) {
  const tail = 'running unfiltered (shadow rules stay skipped under --changed)';
  if (reason === 'wsl-windows-node') {
    return [
      `docgov: --changed could not read the staged set: this node is a Windows build (process.platform=win32) running on a WSL path (${process.cwd()}).`,
      '  Its `git` is Git for Windows, which cannot use a UNC working directory, so it never sees this repository.',
      '  Fix: put a WSL-native node first on PATH (e.g. nvm) — `node -p process.platform` must print "linux".',
      `  ${tail}`,
    ].join('\n');
  }
  if (reason === 'not-a-repo') {
    return `docgov: --changed needs a git repository, and ${process.cwd()} is not inside one; ${tail}`;
  }
  return `docgov: --changed could not read the staged set (${reason}); ${tail}`;
}

// Reads the JSON array a `docgov changed-scope` run produced (see
// cmdChangedScope) — the file list `check --scope-files` filters findings
// down to. Same "filter findings after they're computed" shape as
// `--changed`'s `stagedMarkdown()` (lib/git.js), just sourced from a file instead of git's
// index — see the README/AGENTS.md note on why this isn't a before-the-read
// skip.
function scopeFromFile(filePath) {
  try {
    const list = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return new Set(list.map((f) => f.split('/').join(path.sep)));
  } catch (err) {
    return null;
  }
}

function cmdCheck(args) {
  const cwd = process.cwd();
  let loaded;
  try {
    loaded = load(cwd, args.flags.config);
  } catch (err) {
    console.error(`docgov: ${err.message}`);
    return 2;
  }

  const { config, warnings } = loaded;
  for (const w of warnings) console.error(`docgov: warning: ${w}`);

  const only = args.flags.rule ? String(args.flags.rule).split(',') : null;
  const stagedResult = args.flags.changed ? stagedMarkdown() : null;
  const staged = stagedResult ? stagedResult.files : null;
  if (stagedResult && staged === null) console.error(stagedFailureMessage(stagedResult.reason));

  const explicitScope = args.flags['scope-files'] ? scopeFromFile(args.flags['scope-files']) : null;
  if (args.flags['scope-files'] && explicitScope === null) {
    console.error(`docgov: --scope-files could not read/parse "${args.flags['scope-files']}"; running unfiltered`);
  }

  // At most one is normally given; --changed (pre-commit's staged set) wins
  // if both are, since it's the narrower, git-index-verified one.
  const scope = staged || explicitScope;
  const scopeLabel = staged ? 'staged files' : 'scope';
  const strictScope = !!args.flags['strict-scope'];

  let failed = 0;

  for (const rule of RULES) {
    const ruleCfg = (config.rules || {})[rule.id] || {};
    if (ruleCfg.enabled === false) continue;
    if (only && !only.includes(rule.id)) continue;

    // A rule in shadow mode never runs under pre-commit (`--changed`) and
    // never fails the process (`check`/CI) — it only prints, prefixed, what
    // it would have found. This is Phase 2 of the plan
    // (`personal-os/local-notes/030`): promotion to blocking is a human
    // decision, made after measuring precision on a real corpus, never
    // automatic because of this code.
    const shadow = !!ruleCfg.shadow;
    if (shadow && args.flags.changed) continue;
    const tag = shadow ? '[shadow] ' : '';

    const ctx = { cwd, baseSha: args.flags['base-sha'] };
    let result;
    try {
      result = rule.run(ruleCfg, ctx);
    } catch (err) {
      console.error(`\n${tag}[${rule.id}] rule crashed: ${err.message}`);
      if (!shadow) failed += 1;
      continue;
    }

    if (result.skipped) {
      console.log(`${tag}[${rule.id}] skipped — ${result.reason}`);
      continue;
    }

    // Configured, but the files it should examine resolved to none
    // (lib/scope.js). A warning, not a green summary: "All 0 … matched" read
    // exactly like a pass (docs-governance#63). --strict-scope fails on it,
    // shadow or not, because it is a setup defect rather than a finding.
    if (result.emptyScope) {
      console.error(`docgov: warning: ${tag}[${rule.id}] configured, but its scope resolved to 0 files (${result.emptyScope})`);
      if (strictScope) failed += 1;
      if (result.findings.length === 0) continue;
    }

    // internal-links reports finding.file as an absolute path (its
    // walk_root falls back to process.cwd(), unlike every other rule's
    // config-relative scope_dirs) — pre-existing, and it silently broke
    // --changed for that rule too, not just this new --scope-files. Fixed
    // here, at the one place that compares findings against a scope set,
    // rather than in every rule.
    let findings = result.findings;
    if (scope) {
      findings = findings.filter((f) => scope.has(path.isAbsolute(f.file) ? path.relative(cwd, f.file) : f.file));
    }

    if (findings.length === 0) {
      // Under --changed/--scope-files the summary count is for the whole
      // repository, not what was filtered; saying "all good" with a number
      // that doesn't match the reported scope would be misleading. Hence the
      // explicit label.
      console.log(tag + (scope ? `[${rule.id}] no findings in ${scopeLabel}` : result.okSummary));
      continue;
    }

    if (!shadow) failed += 1;
    for (const finding of findings) {
      if (result.inlineMessages) {
        for (const m of finding.messages) console.error(tag + m);
      } else {
        console.error('\n' + tag + finding.file);
        for (const m of finding.messages) console.error('  - ' + m);
      }
    }
    console.error('\n' + tag + result.failSummary(findings.length));
    if (ruleCfg.why) console.error(`  why this rule exists: ${ruleCfg.why}`);
  }

  return failed > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------
// changed-scope — prints, as a JSON array, the incremental review scope:
// files that changed relative to a boundary (--base-sha or --since, see
// lib/git.js) plus whoever in the corpus directly references one of them
// (lib/references.js, one hop). Feeds both `check --scope-files` and the
// `docgov-audit` command's incremental Layer 4 — the corpus it searches for
// referrers is the same whole-tree walk `internal-links` already uses
// (walk_root/exclude_dir_names), not any one rule's scope_dirs, since a
// reference can come from outside a content rule's configured scope.

function cmdChangedScope(args) {
  const cwd = process.cwd();
  let loaded;
  try {
    loaded = load(cwd, args.flags.config);
  } catch (err) {
    console.error(`docgov: ${err.message}`);
    return 2;
  }

  const changed = changedFiles({ baseSha: args.flags['base-sha'], since: args.flags.since });
  if (changed === null) {
    console.error('docgov: changed-scope needs --base-sha or --since');
    return 2;
  }

  const { config } = loaded;
  const linkCfg = (config.rules || {})['internal-links'] || {};
  const corpus = walkTree(linkCfg.walk_root || cwd, linkCfg.exclude_dir_names || []);

  const touched = changed.filter((f) => f.status !== 'D').map((f) => f.file);
  const graph = buildReferenceGraph(corpus);
  const scope = expandWithReferrers(touched, graph);

  console.log(JSON.stringify(scope));
  return 0;
}

// ---------------------------------------------------------------------------
// sync-status — human-readable report for the `sync_destinations` rule. It
// exists as its own command (instead of just running via `check --rule
// sync_destinations`) because whoever invokes this (step 8 of `personal-os`'s
// Weekly Review) wants the state of EVERY target, including the ones that are
// OK — `check` only prints what failed.

function cmdSyncStatus() {
  const cwd = process.cwd();
  let loaded;
  try {
    loaded = load(cwd);
  } catch (err) {
    console.error(`docgov: ${err.message}`);
    return 2;
  }

  const { config } = loaded;
  const cfg = (config.rules || {}).sync_destinations || {};
  if (!(cfg.targets || []).length) {
    console.log('sync-status: no targets configured (rules.sync_destinations.targets is empty)');
    return 0;
  }

  const rule = require('../lib/rules/sync-destinations');
  const result = rule.run(cfg);

  let anyStale = false;
  for (const r of result.all) {
    console.log(r.ok ? `OK    ${r.message}` : `STALE ${r.message}`);
    if (!r.ok) anyStale = true;
  }

  return anyStale ? 1 : 0;
}

// ---------------------------------------------------------------------------
// init — discovers the shape of the repository instead of asking. Zero
// tokens: it's just `fs` and `git log`.

function discover(cwd) {
  const skip = new Set(['.git', 'node_modules', '.vscode', '.github', 'local-notes', 'dist', 'build']);
  const dirs = fs.readdirSync(cwd, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !skip.has(e.name))
    .map((e) => e.name);

  const density = [];
  for (const d of dirs) {
    const files = walkScoped(d);
    if (files.length === 0) continue;
    const withFm = files.filter((f) => parseFrontmatter(fs.readFileSync(f, 'utf8'))).length;
    density.push({ dir: d, files: files.length, withFm });
  }
  // A directory enters scope when most of its .md files already carry
  // frontmatter — i.e. when the convention already holds there in practice.
  const scopeDirs = density.filter((d) => d.withFm > d.files / 2).map((d) => d.dir);

  const rootFiles = ['README.md', 'AGENTS.md', 'CLAUDE.md'].filter((f) => fs.existsSync(path.join(cwd, f)));

  // Changelog marker actually in use, measured rather than assumed.
  const markers = ['Changelog:', 'Changelog of this document:'];
  const counts = markers.map((m) => {
    let n = 0;
    for (const d of scopeDirs) {
      for (const f of walkScoped(d)) {
        if (fs.readFileSync(f, 'utf8').split(/\r?\n/).some((l) => l.trim() === m)) n += 1;
      }
    }
    return { marker: m, n };
  }).sort((a, b) => b.n - a.n);

  // Candidates for frozen history: directories whose content hasn't been
  // touched in many commits. A suggestion, not a decision — init comments it
  // out, it doesn't enable it.
  let stale = [];
  try {
    const recent = execFileSync('git', ['log', '-n', '80', '--name-only', '--pretty=format:'], { encoding: 'utf8' })
      .split('\n').filter(Boolean);
    stale = scopeDirs.flatMap((d) => {
      const subs = fs.existsSync(d)
        ? fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => `${d}/${e.name}`)
        : [];
      return subs.filter((s) => !recent.some((f) => f.startsWith(s + '/')));
    });
  } catch { /* no git: no history suggestion */ }

  return { scopeDirs, rootFiles, marker: counts[0] && counts[0].n > 0 ? counts[0].marker : 'Changelog:', stale };
}

function renderConfig(d) {
  const list = (a) => `[${a.map((x) => `'${x}'`).join(', ')}]`;
  return `'use strict';

// Generated by \`docgov init\`. Adjust and commit.
//
// This config declares DATA, never logic. If you need a check that doesn't
// exist, it belongs in the engine (licorsy/docs-governance), not here —
// otherwise the engine ends up forked-by-config and duplication sneaks back
// in through the side door.

// Every rule accepts a \`why\` field, printed when it fails. Fill it with the
// REAL defect that motivated the rule. A rule with no real defect shouldn't
// exist.

module.exports = {
  engine: '^1',

  rules: {
    frontmatter: {
      scope_dirs: ${list(d.scopeDirs)},
      root_files: [],
      exclude_prefixes: [],${d.stale.length ? `\n      // detected candidates for frozen history: ${d.stale.join(', ')}` : ''}
      // ids from these count toward resolving \`related:\`, but the files
      // themselves aren't checked — README/AGENTS/CLAUDE.md rarely carry the
      // full frontmatter schema, so \`init\` proposes them here, not in
      // \`root_files\`. Move an entry up to \`root_files\` once you've actually
      // added frontmatter to it and want it validated.
      id_only_sources: ${list(d.rootFiles)},
      required: ['title', 'doc_type', 'description', 'status', 'version', 'created', 'updated', 'language'],
      status_enum: ['draft', 'active', 'deprecated', 'archived'],
      doc_type_enum: null, // null = don't enforce the enum
      date_fields: ['created', 'updated'],
    },

    'internal-links': {
      // prunes by directory NAME, at any depth
      exclude_dir_names: ['.git', 'node_modules', '.vscode', 'local-notes'],
      // links that should never be checked (e.g. gitignored target)
      skip_link_patterns: [],
    },

    'changelog-retention': {
      scope_dirs: ${list(d.scopeDirs)},
      root_files: ${list(d.rootFiles)},
      exclude_prefixes: [],
      exclude_files: [],
      marker: '${d.marker}',
      max_entries: 3,
      why: null,
    },

    'version-bump': {
      enabled: true,
    },

    // ---- Phase 2: content rules, shadow mode until precision is proven ----
    // Each one is inert until you declare what to check — \`entries\` for the
    // first three, \`scope_dirs\`/\`root_files\` for version_citations (it has
    // no \`entries\` field) — and prints \`skipped — not configured\` until
    // then (missing data, not an error). Shadow mode itself is a default this engine applies
    // (see \`lib/config.js\`), not a field written here; set \`shadow: false\`
    // below to promote one to blocking. Examples:
    //
    // declared_counts: { entries: [
    //   { file: 'docs/index.md', pattern: /(\\d+) prompts total/, dir: 'docs/prompts' },
    // ] },
    // sum_decomposition: { entries: [
    //   { file: 'docs/index.md', pattern: /(\\d+) \\+ (\\d+) \\+ (\\d+) = (\\d+)/ },
    // ] },
    // facts: { scope_dirs: ${list(d.scopeDirs)}, entries: [
    //   { id: 'slug', value: '5', required_in: [{ file: 'README.md', pattern: /5 routines/ }], forbidden: [/4 routines/] },
    // ] },
    // version_citations: { scope_dirs: ${list(d.scopeDirs)}, root_files: ${list(d.rootFiles)} },

    // ---- Phase 3: covers: in the destination's frontmatter vs. the source's version: ----
    // sync_destinations: {
    //   targets: ['docs/prompts/006-project.md'],
    //   scope_dirs: ${list(d.scopeDirs)}, root_files: ${list(d.rootFiles)},
    // },

    // ---- Phase 4: fragment/citation/numbered-reference rules promoted from
    // repeated layer-4 (LLM-audit) findings — see README's "The ratchet" ----
    // fragment_sync: { fragments: [
    //   { id: 'branch-flow', source: 'AGENTS.md', destinations: ['README.md'] },
    // ] },
    // dead_citations: { scope_dirs: ${list(d.scopeDirs)}, patterns: [
    //   { id: 'md-files', kind: 'filename' },
    //   { id: 'prompts', kind: 'prefix-id', prefix: 'prompt', dir: 'docs/prompts', digits: 3 },
    // ] },
    // numbered_reference_consistency: { scope_dirs: ${list(d.scopeDirs)}, sequences: [
    //   { id: 'layer', word: 'layer', valid: [1, 2, 3, 4, 5] },
    // ] },
  },
};
`;
}

const PRE_COMMIT = `#!/bin/sh
# installed by \`docgov init --hook\`
# A false positive here is worse than a false negative: it teaches people to
# use --no-verify. If this hook flags something wrong, FIX THE RULE or REMOVE
# THE RULE.
#
# Under WSL2, \`node\` on PATH can be a Windows node.exe (a symlink into
# /mnt/c). Its \`git\` is Git for Windows, which cannot see this repository, so
# --changed would fall back to an unfiltered run (docs-governance#55). When
# that happens, or node is missing, prefer the newest WSL-native nvm node.
NODE=node
if [ "$(uname -s)" = Linux ]; then
  case "$(node -p process.platform 2>/dev/null)" in
    win32*|'')
      NVM_NODE="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n1)"
      [ -n "$NVM_NODE" ] && NODE="$NVM_NODE"
      ;;
  esac
fi
exec "$NODE" "$DOCGOV_BIN" check --changed
`;

function renderPreCommit(bin) {
  return PRE_COMMIT.replace('$DOCGOV_BIN', bin.split(path.sep).join('/'));
}

function installHook(cwd) {
  const hookDir = path.join(cwd, '.git', 'hooks');
  if (!fs.existsSync(hookDir)) {
    console.error('docgov: no .git/hooks — skipping hook install');
    return false;
  }
  const hookPath = path.join(hookDir, 'pre-commit');
  const bin = path.join(__dirname, 'docgov.js');
  fs.writeFileSync(hookPath, renderPreCommit(bin), 'utf8');
  try { fs.chmodSync(hookPath, 0o755); } catch { /* Windows: no execute bit */ }
  console.log(`installed .git/hooks/pre-commit -> ${bin}`);
  return true;
}

function cmdInit(args) {
  const cwd = process.cwd();
  const target = path.join(cwd, '.docgov.config.js');

  if (fs.existsSync(target) && !args.flags.force) {
    // Config already exists: `--hook` alone is still a legitimate request —
    // installing the hook in an already-configured repository is the common
    // case, and requiring --force for that would mean overwriting a
    // hand-written config just to get a hook.
    if (args.flags.hook) {
      console.log('.docgov.config.js already exists — keeping it');
      installHook(cwd);
      return 0;
    }
    console.error('docgov: .docgov.config.js already exists (use --force to overwrite, or --hook to only install the hook)');
    return 2;
  }

  const d = discover(cwd);
  if (d.scopeDirs.length === 0) {
    console.error('docgov: no directory found where most .md files carry frontmatter.');
    console.error('  docgov governs a frontmatter convention; there is nothing to govern here yet.');
    return 2;
  }

  fs.writeFileSync(target, renderConfig(d), 'utf8');
  console.log(`wrote .docgov.config.js`);
  console.log(`  scope: ${d.scopeDirs.join(', ')}`);
  console.log(`  root-level files: ${d.rootFiles.join(', ') || '(none)'} (frontmatter: id-only; changelog-retention: validated)`);
  console.log(`  changelog marker: "${d.marker}"`);
  if (d.stale.length) console.log(`  possible frozen history (commented, not enabled): ${d.stale.join(', ')}`);

  if (args.flags.hook) installHook(cwd);

  return 0;
}

const USAGE = `docgov ${VERSION} — mechanical documentation-consistency checks

  docgov check         [--config <path>] [--changed] [--scope-files <path>]
                        [--base-sha <sha>] [--rule <id,...>] [--strict-scope]
  docgov changed-scope  [--base-sha <sha> | --since <expr>] [--config <path>]
  docgov init           [--hook] [--force]
  docgov sync-status

  check         run every enabled rule; exit 1 on findings, 2 on setup error.
                Rules in shadow mode (\`shadow: true\`, on by default for the
                Phase 2 content rules — see lib/config.js) never fail the
                process and never run under --changed; findings print
                prefixed "[shadow]". A rule with nothing configured prints
                "skipped — not configured"; one configured over a scope that
                resolves to 0 files prints a warning
  --strict-scope
                fail (exit 1) when a configured rule's scope resolves to 0
                files, shadow rules included
  --changed     report only findings in staged files (for pre-commit)
  --scope-files report only findings in the files listed in this JSON array
                (typically \`docgov changed-scope\`'s own output) — the
                incremental review scope, for day-to-day use outside
                pre-commit
  --base-sha    base commit for the version-bump rule and for
                \`changed-scope\` (or BASE_SHA env var)
  changed-scope prints, as a JSON array, the files changed since --base-sha's
                merge-base (or inside the --since window) plus whoever in the
                corpus directly references one of them (one hop) — feeds
                \`check --scope-files\` and the \`docgov-audit\` command's
                incremental mode
  --since       time-window boundary for changed-scope, e.g. "1 day ago" —
                alternative to --base-sha, for ad-hoc windows outside a
                branch's merge-base
  init          generate .docgov.config.js by discovering this repository's shape
  --hook        also install .git/hooks/pre-commit
  sync-status   per-target report of rules.sync_destinations (OK and STALE both
                printed, not just failures); exit 1 if any target is stale
`;

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];

  if (args.flags.version) { console.log(VERSION); return 0; }
  if (!cmd || args.flags.help) { console.log(USAGE); return cmd ? 0 : 2; }

  if (cmd === 'check') return cmdCheck(args);
  if (cmd === 'changed-scope') return cmdChangedScope(args);
  if (cmd === 'init') return cmdInit(args);
  if (cmd === 'sync-status') return cmdSyncStatus();

  console.error(`docgov: unknown command "${cmd}"\n\n${USAGE}`);
  return 2;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { main, parseArgs, discover, renderPreCommit, VERSION };
