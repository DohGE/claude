#!/usr/bin/env node
'use strict';

// The one commit of a fix run (fix-agent step 6 point 3): its message, and whether it is a new
// commit or goes INTO the one an earlier run left.
//
// A pull request gets `/doh:fixPr` once per review round, and every run used to add a commit of
// its own with the same message: two `feat(DPXN-12090): CR` in a row on 2026-12-17/18, two more
// pull requests the same week. The brief said "one commit for the whole run" and forbade
// `--amend`, so the count was one per run, not one per pull request. This folds a run's changes
// into the fix commit the branch already ends in - the hook runs on it like on any commit - and
// says when that rewrote what origin has, so the push that follows takes a lease.
//
// The message was the agent's to build from a table (CR form, or `Fix` and the repaired checks in
// gate order): it is built here, from the two counts the agent already has.
//
// Usage: node fix-commit.cjs --vars=<checksDir>/brief-vars.json --fixed=<items verdicted fixed>
//          [--checks-fixed="<label>,<label>"]
//        (the brief's values, or each by its own flag: --root=<worktree> --base=origin/<base>
//         --remote=origin/<branch> --cr-message="<prefix>: CR" --prefix="<prefix>" --log=<file>)
// The files are staged by the caller, by path. Lines (FIXED IDENTIFIERS), the first decides:
//   COMMIT_CREATED <sha> <message>   a new commit
//   COMMIT_FOLDED <sha> <message>    the changes went into the branch's last fix commit; then
//     FOLDED_INTO <old sha>          the commit it replaced, and
//     LEASE <sha>                    only when origin had that commit (fix-land.cjs pushes with it)
//   FOLD_SKIPPED <reason>            after COMMIT_CREATED: an earlier fix commit could not take them
//   STAGED <n> <files>               last, after a commit: what this run put into it
//   COMMIT_REFUSED <log>             the project's hook refused; nothing was committed
//   STAGED_STRAY <files>             a local file is staged (a copied .env, node_modules): unstage it
//   NOTHING_STAGED                   no staged change
//   NOTHING_TO_NAME <reason>         nothing was fixed, so there is no commit to make

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GATE_ORDER = ['lint', 'typecheck', 'unit tests', 'build', 'static checks'];

function parseArgs(argv) {
  const args = { root: '', base: '', remote: '', crMessage: '', prefix: '', fixed: 0, checksFixed: [], log: '' };
  let vars = '';
  for (const arg of argv) {
    const m = arg.match(/^--([a-z-]+)=([\s\S]*)$/);
    if (!m) throw new Error(`Unknown argument ${arg}`);
    if (m[1] === 'vars') vars = m[2];
    else if (m[1] === 'root') args.root = m[2];
    else if (m[1] === 'base') args.base = m[2];
    else if (m[1] === 'remote') args.remote = m[2];
    else if (m[1] === 'cr-message') args.crMessage = m[2].trim();
    else if (m[1] === 'prefix') args.prefix = m[2].trim();
    else if (m[1] === 'fixed') args.fixed = Number(m[2]) || 0;
    else if (m[1] === 'checks-fixed') args.checksFixed = m[2].split(',').map((s) => s.trim()).filter(Boolean);
    else if (m[1] === 'log') args.log = m[2];
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (vars) {
    // The brief's own values (fixpr-launch.cjs): a pull request title with a quote or a `$` in it
    // never passes through the shell.
    const v = JSON.parse(fs.readFileSync(vars, 'utf8'));
    args.root = args.root || v.ROOT || '';
    args.base = args.base || (v.BASE ? `origin/${v.BASE}` : '');
    args.remote = args.remote || (v.BRANCH ? `origin/${v.BRANCH}` : '');
    args.crMessage = args.crMessage || v.COMMIT_MESSAGE || '';
    args.prefix = args.prefix || v.COMMIT_PREFIX || '';
    args.log = args.log || path.join(v.CHECKS_DIR || path.dirname(vars), 'commit.log');
  }
  if (!args.root) throw new Error('--root is required');
  if (!args.base || !args.crMessage || !args.prefix || !args.log) throw new Error('--base, --cr-message, --prefix and --log are required');
  return args;
}

function git(root, args) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return { ok: r.status === 0, out: String(r.stdout || '').trim(), text: `${r.stdout || ''}${r.stderr || ''}` };
}

// `Fix` and the labels are FIXED IDENTIFIERS, in gate order: a translated or reordered one splits
// the repository's history between runs.
function messageFor({ crMessage, prefix, fixed, checksFixed }) {
  if (fixed > 0) return crMessage;
  const labels = [...new Set(checksFixed)];
  if (!labels.length) return null;
  const rank = (l) => (GATE_ORDER.includes(l) ? GATE_ORDER.indexOf(l) : GATE_ORDER.length);
  return `${prefix}: Fix ${labels.sort((a, b) => rank(a) - rank(b)).join(', ')}`;
}

// A commit a fix run made: the CR form, or `Fix` followed by gate labels only - an author's own
// "<prefix>: Fix the login redirect" is not one.
function isFixCommit(subject, { crMessage, prefix }) {
  if (subject === crMessage) return true;
  const head = `${prefix}: Fix `;
  if (!subject.startsWith(head)) return false;
  const labels = subject.slice(head.length).split(',').map((s) => s.trim());
  return labels.length > 0 && labels.every((l) => GATE_ORDER.includes(l));
}

// A file added by this commit that is the machine's, not the pull request's: the `.env*` files
// worktree.cjs copies in, and anything of node_modules.
const strayFile = (file) => /(^|\/)node_modules\//.test(file)
  || (/^\.env(\..+)?$/.test(path.posix.basename(file)) && !/\.(example|sample|template|dist)$/.test(file));

function stagedFiles(root) {
  return git(root, ['diff', '--cached', '--name-status']).out.split(/\r?\n/).filter(Boolean).map((line) => {
    const parts = line.split('\t');
    return { status: parts[0], file: parts[parts.length - 1] };
  });
}

function commitFix(options) {
  const { root, base, remote, crMessage, log } = options;
  const staged = stagedFiles(root);
  if (!staged.length) return ['NOTHING_STAGED'];
  const stray = staged.filter((s) => s.status.startsWith('A') && strayFile(s.file));
  if (stray.length) return [`STAGED_STRAY ${stray.map((s) => s.file).join(', ')}`];
  const stagedLine = `STAGED ${staged.length} ${staged.slice(0, 15).map((s) => s.file).join(', ')}${staged.length > 15 ? `, … +${staged.length - 15}` : ''}`;
  const message = messageFor(options);
  if (!message) return ['NOTHING_TO_NAME nothing was fixed: no comment and no check - there is no commit to make'];
  const past = git(root, ['log', '--format=%H%x09%s', `${base}..HEAD`]);
  const commits = past.ok && past.out ? past.out.split('\n').map((l) => { const at = l.indexOf('\t'); return { sha: l.slice(0, at), subject: l.slice(at + 1) }; }) : [];
  const tip = commits[0] || null;
  const fold = !!tip && isFixCommit(tip.subject, options);
  // The name of the pair: CR once either round fixed a comment, else this run's.
  const final = fold && tip.subject === crMessage ? crMessage : message;
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const done = git(root, fold ? ['commit', '--amend', '-m', final] : ['commit', '-m', final]);
  fs.writeFileSync(log, done.text);
  if (!done.ok) return [`COMMIT_REFUSED ${log}`];
  const sha = git(root, ['rev-parse', 'HEAD']).out;
  if (fold) {
    const lines = [`COMMIT_FOLDED ${sha} ${final}`, `FOLDED_INTO ${tip.sha}`];
    // Origin had the commit that was replaced: the branch's history was rewritten on purpose.
    if (remote && git(root, ['merge-base', '--is-ancestor', tip.sha, remote]).ok) lines.push(`LEASE ${git(root, ['rev-parse', remote]).out}`);
    return [...lines, stagedLine];
  }
  const lines = [`COMMIT_CREATED ${sha} ${final}`];
  const at = commits.findIndex((c) => isFixCommit(c.subject, options));
  if (at > 0) {
    lines.push(`FOLD_SKIPPED the earlier ${commits[at].subject} (${commits[at].sha.slice(0, 8)}) has ${at} commit${at > 1 ? 's' : ''} on top of it - folding into it would rewrite them`);
  }
  return [...lines, stagedLine];
}

if (require.main === module) {
  let lines;
  try {
    lines = commitFix(parseArgs(process.argv.slice(2)));
  } catch (err) {
    lines = [`COMMIT_REFUSED ${(err && err.message) || err}`];
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  process.exitCode = /^COMMIT_(CREATED|FOLDED) /.test(lines[0]) ? 0 : 1;
}

module.exports = { parseArgs, messageFor, isFixCommit, commitFix, strayFile, GATE_ORDER };
