#!/usr/bin/env node
'use strict';

const { execFileSync } = require('child_process');
const readline = require('readline');
const core = require('../src/core.js');
const VERSION = require('../package.json').version;

// ----- tiny color helpers (no dep) -----
let useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = (s) => c('1', s);
const dim = (s) => c('2', s);
const red = (s) => c('31', s);
const green = (s) => c('32', s);
const yellow = (s) => c('33', s);

const HELP = `${bold('branchtidy')} — delete merged & stale git branches, safely.

${bold('Usage')}
  branchtidy [options]            ${dim('# dry-run preview (default — deletes nothing)')}
  branchtidy --delete             ${dim('# actually delete, after a confirm')}

${bold('Options')}
      --delete             perform deletion (otherwise: preview only)
      --yes                skip the interactive confirm (use with --delete)
      --stale <dur>        staleness threshold, default 90d (e.g. 30d, 2w, 12h)
      --merged-only        only delete merged branches; never delete on age alone
      --remote [name]      operate on remote branches (default remote: origin)
      --protect <a,b>      extra branch names to never delete (comma-separated)
      --force              allow deleting UNMERGED branches (git branch -D)
      --json               machine-readable output (no prompts/colors)
      --no-color           disable ANSI colors
  -h, --help               show this help
  -v, --version            print version

${bold('Safety')}
  • Dry-run is the default. Nothing is deleted without ${bold('--delete')}.
  • ${bold('main')}, ${bold('master')}, ${bold('develop')}, current HEAD and --protect names are never touched.
  • Unmerged branches need ${bold('--force')}; merged ones use a safe ${dim('git branch -d')}.
  • Remote deletion is double-gated: needs ${bold('--remote --delete')} and its own confirm.

${bold('Examples')}
  branchtidy                       ${dim('# what WOULD be cleaned up?')}
  branchtidy --stale 30d           ${dim('# stricter staleness window')}
  branchtidy --merged-only --delete
  branchtidy --remote origin --delete --force
`;

const PROTECTED_DEFAULTS = ['main', 'master', 'develop'];

function die(msg, code) {
  process.stderr.write(`branchtidy: ${msg}\n`);
  process.exit(code === undefined ? 2 : code);
}

function flagValue(argv, i) {
  if (i + 1 >= argv.length) die(`${argv[i]} needs a value`);
  return argv[i + 1];
}

function parseArgs(argv) {
  const opts = {
    delete: false,
    yes: false,
    staleSpec: '90d',
    mergedOnly: false,
    remote: false,
    remoteName: 'origin',
    protect: [],
    force: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--delete': opts.delete = true; break;
      case '--yes': case '-y': opts.yes = true; break;
      case '--stale': opts.staleSpec = flagValue(argv, i); i++; break;
      case '--merged-only': opts.mergedOnly = true; break;
      case '--remote': {
        opts.remote = true;
        // optional value: only consume the next token if it isn't another flag
        const next = argv[i + 1];
        if (next !== undefined && next[0] !== '-') { opts.remoteName = next; i++; }
        break;
      }
      case '--protect':
        opts.protect = flagValue(argv, i).split(',').map((s) => s.trim()).filter(Boolean);
        i++; break;
      case '--force': opts.force = true; break;
      case '--json': opts.json = true; break;
      case '--no-color': useColor = false; break;
      case '--color': useColor = true; break;
      default:
        die(`unknown option "${a}" (try --help)`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// git IO adapter — the only impure layer. Everything routes through `git()`.
// ---------------------------------------------------------------------------

function git(args, { allowFail } = {}) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    if (allowFail) return null;
    const stderr = (e.stderr || '').toString().trim();
    throw new Error(stderr || e.message);
  }
}

function ensureGitRepo() {
  const out = git(['rev-parse', '--is-inside-work-tree'], { allowFail: true });
  if (!out || out.trim() !== 'true') {
    die('not inside a git repository', 2);
  }
}

function currentBranch() {
  const out = git(['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true });
  return out ? out.trim() : null; // "HEAD" when detached
}

// Resolve the default branch: prefer origin/HEAD, else fall back main→master.
function defaultBranch() {
  const sym = git(['symbolic-ref', 'refs/remotes/origin/HEAD'], { allowFail: true });
  if (sym) {
    const ref = sym.trim(); // refs/remotes/origin/main
    const m = /refs\/remotes\/[^/]+\/(.+)$/.exec(ref);
    if (m) return m[1];
  }
  for (const cand of ['main', 'master']) {
    const v = git(['rev-parse', '--verify', '--quiet', `refs/heads/${cand}`], { allowFail: true });
    if (v) return cand;
  }
  return 'main';
}

// List local branches as {name, lastCommitMs}.
function listLocalBranches() {
  const out = git(['for-each-ref', '--format=%(refname:short) %(committerdate:unix)', 'refs/heads']) || '';
  return parseRefList(out);
}

// List remote branches under refs/remotes/<remote>, excluding the HEAD pointer.
function listRemoteBranches(remote) {
  const out = git(['for-each-ref', '--format=%(refname:short) %(committerdate:unix)', `refs/remotes/${remote}`]) || '';
  const prefix = `${remote}/`;
  return parseRefList(out)
    .filter((b) => b.name !== `${remote}/HEAD` && !b.name.endsWith('/HEAD'))
    .map((b) => ({ ...b, short: b.name.startsWith(prefix) ? b.name.slice(prefix.length) : b.name }));
}

function parseRefList(out) {
  const rows = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const sp = line.lastIndexOf(' ');
    if (sp < 0) continue;
    const name = line.slice(0, sp);
    const unix = parseInt(line.slice(sp + 1), 10);
    if (!name || !isFinite(unix)) continue;
    rows.push({ name, lastCommitMs: unix * 1000 });
  }
  return rows;
}

// Set of branch names merged into <base>.
function mergedSet(base) {
  const out = git(['branch', '--merged', base], { allowFail: true });
  if (!out) return new Set();
  const set = new Set();
  for (const line of out.split('\n')) {
    const name = line.replace(/^[*+]?\s*/, '').trim();
    if (name) set.add(name);
  }
  return set;
}

// Remote-merged set: which <remote>/<branch> are merged into <remote>/<base>.
function mergedSetRemote(remote, base) {
  const out = git(['branch', '-r', '--merged', `${remote}/${base}`], { allowFail: true });
  if (!out) return new Set();
  const set = new Set();
  for (const line of out.split('\n')) {
    const name = line.trim();
    if (name && !name.includes('->')) set.add(name);
  }
  return set;
}

// ---------------------------------------------------------------------------
// preview + delete
// ---------------------------------------------------------------------------

function fmtAge(lastCommitMs, nowMs) {
  const d = core.ageDays(lastCommitMs, nowMs);
  if (d === 0) return 'today';
  if (d === 1) return '1d ago';
  return `${d}d ago`;
}

function pad(s, w) {
  s = String(s);
  return s.length >= w ? s : s + ' '.repeat(w - s.length);
}

function printPreview(rows, nowMs) {
  // rows: {name, lastCommitMs, merged, action, reason}
  const nameW = Math.max(6, ...rows.map((r) => r.name.length));
  process.stdout.write(
    '  ' + pad('BRANCH', nameW) + '  ' + pad('LAST COMMIT', 12) + '  ' + pad('MERGED', 7) + '  ACTION\n'
  );
  for (const r of rows) {
    const merged = r.merged ? 'yes' : 'no';
    let action;
    if (r.action === 'delete') action = red(`delete (${r.reason})`);
    else action = dim(`keep (${r.reason})`);
    process.stdout.write(
      '  ' + pad(r.name, nameW) + '  ' + pad(fmtAge(r.lastCommitMs, nowMs), 12) + '  ' + pad(merged, 7) + '  ' + action + '\n'
    );
  }
}

function confirm(question) {
  // Synchronous-ish confirm via readline on stdin. Returns a Promise<boolean>.
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

async function run() {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) { process.stdout.write(HELP); return 0; }
  if (argv.includes('-v') || argv.includes('--version')) { process.stdout.write(VERSION + '\n'); return 0; }

  const opts = parseArgs(argv);
  if (opts.json) useColor = false;

  let staleMs;
  try { staleMs = core.parseDuration(opts.staleSpec); } catch (e) { die(e.message); }

  ensureGitRepo();

  const nowMs = Date.now();
  const cur = currentBranch();
  const base = defaultBranch();
  const protectedNames = PROTECTED_DEFAULTS.concat(opts.protect, base ? [base] : []);

  let branches;
  if (opts.remote) {
    const remote = opts.remoteName;
    const merged = mergedSetRemote(remote, base);
    branches = listRemoteBranches(remote).map((b) => ({
      name: b.name,            // e.g. origin/feature/x
      short: b.short,          // e.g. feature/x  (used for the push --delete)
      lastCommitMs: b.lastCommitMs,
      merged: merged.has(b.name),
      isProtected: protectedNames.includes(b.short) || b.short === `${remote}/HEAD`,
      isCurrent: false,        // remote refs are never the local HEAD
    }));
  } else {
    const merged = mergedSet(base);
    branches = listLocalBranches().map((b) => ({
      name: b.name,
      lastCommitMs: b.lastCommitMs,
      merged: merged.has(b.name),
      isProtected: protectedNames.includes(b.name),
      isCurrent: b.name === cur,
    }));
  }

  const policy = { staleMs, mergedOnly: opts.mergedOnly, protected: protectedNames };
  const { toDelete, toKeep } = core.selectBranches(branches, policy, nowMs);

  // Build a lookup so we can render rich preview rows and reach the short name.
  const byName = new Map(branches.map((b) => [b.name, b]));
  const deleteRows = toDelete.map((d) => ({ ...byName.get(d.name), action: 'delete', reason: d.reason }));
  const keepRows = toKeep.map((k) => ({ ...byName.get(k.name), action: 'keep', reason: k.reason }));

  if (opts.json) {
    const out = {
      mode: opts.remote ? 'remote' : 'local',
      remote: opts.remote ? opts.remoteName : null,
      defaultBranch: base,
      current: cur,
      stale: opts.staleSpec,
      mergedOnly: opts.mergedOnly,
      dryRun: !opts.delete,
      toDelete: toDelete.map((d) => ({ name: d.name, reason: d.reason })),
      toKeep: toKeep.map((k) => ({ name: k.name, reason: k.reason })),
    };
    process.stdout.write(JSON.stringify(out) + '\n');
    // In JSON mode we never delete (no prompt surface). Treat as preview only.
    return 0;
  }

  const scope = opts.remote ? `remote ${bold(opts.remoteName)}` : 'local';
  process.stdout.write(
    `${bold('branchtidy')}  ${scope} branches  ·  default ${green(base)}  ·  stale > ${yellow(opts.staleSpec)}\n\n`
  );

  // Show everything (delete rows first) so the user sees what's protected too.
  printPreview(deleteRows.concat(keepRows), nowMs);
  process.stdout.write('\n');

  if (toDelete.length === 0) {
    process.stdout.write(green('Nothing to clean up — all branches kept.\n'));
    return 0;
  }

  // Split deletable into merged (safe -d) vs unmerged (needs --force / -D).
  const unmerged = deleteRows.filter((r) => !r.merged);
  const blockedUnmerged = !opts.force ? unmerged : [];
  const actuallyDeletable = opts.force ? deleteRows : deleteRows.filter((r) => r.merged);

  if (!opts.delete) {
    process.stdout.write(
      dim(`Dry run. ${toDelete.length} branch(es) WOULD be deleted. Re-run with `) + bold('--delete') + dim(' to apply.\n')
    );
    if (blockedUnmerged.length) {
      process.stdout.write(
        yellow(`  (${blockedUnmerged.length} are unmerged — they need `) + bold('--force') + yellow(' to delete.)\n')
      );
    }
    return 0;
  }

  // --- real deletion path ---
  if (actuallyDeletable.length === 0) {
    process.stdout.write(
      yellow('All deletable branches are unmerged; pass ') + bold('--force') + yellow(' to delete them.\n')
    );
    return 0;
  }

  if (!opts.yes) {
    const where = opts.remote ? `from remote '${opts.remoteName}'` : 'locally';
    const names = actuallyDeletable.map((r) => r.name).join(', ');
    const verb = opts.remote ? red('PERMANENTLY delete') : 'delete';
    const ok = await confirm(
      `About to ${verb} ${bold(String(actuallyDeletable.length))} branch(es) ${where}:\n  ${names}\nProceed? [y/N] `
    );
    if (!ok) {
      process.stdout.write('Aborted. Nothing deleted.\n');
      return 0;
    }
  }

  let failures = 0;
  for (const r of actuallyDeletable) {
    try {
      if (opts.remote) {
        git(['push', opts.remoteName, '--delete', r.short]);
      } else if (r.merged) {
        git(['branch', '-d', r.name]);
      } else {
        git(['branch', '-D', r.name]); // unmerged + --force
      }
      process.stdout.write(green(`  deleted ${r.name}\n`));
    } catch (e) {
      failures++;
      process.stderr.write(red(`  failed  ${r.name}: ${e.message}\n`));
    }
  }

  if (blockedUnmerged.length) {
    process.stdout.write(
      yellow(`  skipped ${blockedUnmerged.length} unmerged branch(es) (no --force)\n`)
    );
  }

  return failures ? 1 : 0;
}

run().then((code) => process.exit(code)).catch((e) => die(e.message, 2));
