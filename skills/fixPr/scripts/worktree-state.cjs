#!/usr/bin/env node
'use strict';

// Where a worktree stands, in one call: its branch and commit, the commits it has that its
// upstream (or `--base`) lacks, and what is staged, changed and untracked.
//
// The agents of one month ran 900 git calls, 240 of them the same three in a row - `status`, `log`
// and `diff --stat` of their worktree, each a turn or a line of a compound command the shell guard
// had to read (2026-11-12..12-11). This is those three, and short.
//
// Usage: node worktree-state.cjs --root=<worktree> [--base=<ref>] [--max=<paths per list, default 40>]
// Output (JSON, one line): `branch`, `head`, `upstream` (the ref the commits are counted against,
// null when there is none), `ahead`, `behind`, `commits[]` (newest first, at most 10, `<sha> <subject>`),
// `staged[]`, `changed[]`, `untracked[]` (`<status> <path>`; a list cut at `--max` ends with
// `… +N more`), `shortstat` (of the working tree against HEAD) and `clean`. `errors[]` and exit 1
// when the folder is no git worktree.

const { spawnSync } = require('node:child_process');

function parseArgs(argv) {
  const args = { root: '', base: '', max: 40 };
  for (const arg of argv) {
    const m = arg.match(/^--([a-z-]+)=(.*)$/) || [];
    if (m[1] === 'root') args.root = m[2];
    else if (m[1] === 'base') args.base = m[2];
    else if (m[1] === 'max') args.max = Number(m[2]);
    else throw new Error(`Unknown argument ${arg} (expected --root=<worktree>, [--base=<ref>], [--max=<n>])`);
  }
  if (!args.root) throw new Error('--root=<worktree> is required');
  if (!Number.isInteger(args.max) || args.max < 1) throw new Error('--max takes a positive whole number');
  return args;
}

function git(root, args) {
  const res = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  return { ok: res.status === 0, out: String(res.stdout || '').replace(/\s+$/, ''), err: String(res.stderr || '').trim() };
}

const cut = (list, max) => (list.length > max ? [...list.slice(0, max), `… +${list.length - max} more`] : list);

function state({ root, base = '', max = 40 }, run = git) {
  const head = run(root, ['rev-parse', '--short', 'HEAD']);
  if (!head.ok) return { errors: [`${root} is no git worktree with a commit: ${head.err.split('\n')[0] || 'git rev-parse failed'}`] };
  const branch = run(root, ['rev-parse', '--abbrev-ref', 'HEAD']).out;
  const tracked = run(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  const upstream = base || (tracked.ok ? tracked.out : '');
  const out = { branch: branch === 'HEAD' ? null : branch, head: head.out, upstream: upstream || null, ahead: 0, behind: 0, commits: [] };
  if (upstream) {
    const counts = run(root, ['rev-list', '--left-right', '--count', `${upstream}...HEAD`]);
    if (counts.ok) {
      const [behind, ahead] = counts.out.split(/\s+/).map(Number);
      out.ahead = ahead || 0;
      out.behind = behind || 0;
      const log = run(root, ['log', '--oneline', '-n', '10', `${upstream}..HEAD`]);
      out.commits = log.ok && log.out ? log.out.split('\n') : [];
    } else {
      out.upstream = null;
    }
  }
  const staged = [];
  const changed = [];
  const untracked = [];
  for (const line of run(root, ['status', '--porcelain']).out.split('\n').filter(Boolean)) {
    const [x, y] = [line[0], line[1]];
    const file = line.slice(3);
    if (x === '?' && y === '?') untracked.push(file);
    else {
      if (x !== ' ') staged.push(`${x} ${file}`);
      if (y !== ' ') changed.push(`${y} ${file}`);
    }
  }
  out.staged = cut(staged, max);
  out.changed = cut(changed, max);
  out.untracked = cut(untracked, max);
  out.shortstat = run(root, ['diff', '--shortstat', 'HEAD']).out.trim();
  out.clean = staged.length + changed.length + untracked.length === 0;
  return out;
}

if (require.main === module) {
  let out;
  try {
    out = state(parseArgs(process.argv.slice(2)));
  } catch (err) {
    out = { errors: [(err && err.message) || String(err)] };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(out.errors ? 1 : 0));
}

module.exports = { parseArgs, state };
