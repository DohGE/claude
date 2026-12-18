'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { parseArgs, messageFor, isFixCommit, commitFix } = require('./fix-commit.cjs');

const git = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// A repository with an origin, a base branch and a pull request branch one commit past it.
function repo(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fix-commit-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const origin = path.join(base, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const root = path.join(base, 'work');
  execFileSync('git', ['clone', '-q', origin, root], { stdio: 'ignore' });
  for (const [k, v] of [['user.email', 'test@test.local'], ['user.name', 'Test'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(root, ['config', k, v]);
  const write = (name, text) => { fs.writeFileSync(path.join(root, name), text); git(root, ['add', name]); };
  write('a.txt', 'a\n');
  git(root, ['commit', '-q', '-m', 'init']);
  git(root, ['push', '-q', 'origin', 'HEAD:master']);
  git(root, ['checkout', '-q', '-b', 'feature/x']);
  write('b.txt', 'feature\n');
  git(root, ['commit', '-q', '-m', 'feat(X-1): The feature']);
  git(root, ['push', '-q', 'origin', 'feature/x']);
  git(root, ['fetch', '-q', 'origin']);
  const options = (extra = {}) => ({ root, base: 'origin/master', remote: 'origin/feature/x', crMessage: 'feat(X-1): CR', prefix: 'feat(X-1)',
    fixed: 1, checksFixed: [], log: path.join(base, 'commit.log'), ...extra });
  return { root, write, options, subjects: () => git(root, ['log', '--format=%s', 'origin/master..HEAD']).split('\n') };
}

test('the message is the CR form once a comment was fixed, else the checks that were repaired, in gate order', () => {
  const names = { crMessage: 'feat(X-1): CR', prefix: 'feat(X-1)' };
  assert.strictEqual(messageFor({ ...names, fixed: 2, checksFixed: ['lint'] }), 'feat(X-1): CR');
  assert.strictEqual(messageFor({ ...names, fixed: 0, checksFixed: ['build', 'unit tests', 'lint'] }), 'feat(X-1): Fix lint, unit tests, build');
  assert.strictEqual(messageFor({ ...names, fixed: 0, checksFixed: ['static checks', 'typecheck'] }), 'feat(X-1): Fix typecheck, static checks');
  assert.strictEqual(messageFor({ ...names, fixed: 0, checksFixed: [] }), null);
  assert.strictEqual(isFixCommit('feat(X-1): CR', names), true);
  assert.strictEqual(isFixCommit('feat(X-1): Fix lint, build', names), true);
  assert.strictEqual(isFixCommit('feat(X-1): Fix the login redirect', names), false, 'a commit of the author\'s');
  assert.strictEqual(isFixCommit('feat(X-1): The feature', names), false);
});

test('the first fix run of a pull request adds one commit', (t) => {
  const r = repo(t);
  r.write('b.txt', 'feature, reviewed\n');
  const lines = commitFix(r.options());
  assert.match(lines[0], /^COMMIT_CREATED [0-9a-f]{40} feat\(X-1\): CR$/);
  assert.deepStrictEqual(r.subjects(), ['feat(X-1): CR', 'feat(X-1): The feature']);
});

test('a later run folds its changes into the CR commit the branch already has: one CR, not one per run', (t) => {
  const r = repo(t);
  r.write('b.txt', 'feature, reviewed\n');
  commitFix(r.options());
  git(r.root, ['push', '-q', 'origin', 'feature/x']);
  git(r.root, ['fetch', '-q', 'origin']);
  const pushed = git(r.root, ['rev-parse', 'HEAD']);
  // 2026-12-17 and 12-18: two runs of one pull request left `feat(DPXN-12090): CR` twice.
  r.write('c.txt', 'second round\n');
  const lines = commitFix(r.options());
  const head = git(r.root, ['rev-parse', 'HEAD']);
  assert.deepStrictEqual(lines, [`COMMIT_FOLDED ${head} feat(X-1): CR`, `FOLDED_INTO ${pushed}`, `LEASE ${pushed}`, 'STAGED 1 c.txt']);
  assert.deepStrictEqual(r.subjects(), ['feat(X-1): CR', 'feat(X-1): The feature']);
  assert.deepStrictEqual(git(r.root, ['show', '--name-only', '--format=', 'HEAD']).split('\n').sort(), ['b.txt', 'c.txt'], 'both rounds in the one commit');
  assert.strictEqual(git(r.root, ['log', '-1', '--format=%b', 'HEAD']), '', 'still one line, no body');
});

test('a run that only repaired checks folds into the CR commit and keeps its name; a CR run renames a Fix commit', (t) => {
  const r = repo(t);
  r.write('b.txt', 'one\n');
  commitFix(r.options());
  r.write('b.txt', 'two\n');
  assert.match(commitFix(r.options({ fixed: 0, checksFixed: ['lint'] }))[0], /^COMMIT_FOLDED \S+ feat\(X-1\): CR$/);
  const other = repo(t);
  other.write('b.txt', 'one\n');
  assert.match(commitFix(other.options({ fixed: 0, checksFixed: ['lint'] }))[0], /^COMMIT_CREATED \S+ feat\(X-1\): Fix lint$/);
  other.write('b.txt', 'two\n');
  const lines = commitFix(other.options({ fixed: 3 }));
  assert.match(lines[0], /^COMMIT_FOLDED \S+ feat\(X-1\): CR$/);
  // The Fix commit was never pushed: folding it rewrote nothing the remote has.
  assert.ok(!lines.some((l) => l.startsWith('LEASE ')), lines.join(' | '));
  assert.deepStrictEqual(other.subjects(), ['feat(X-1): CR', 'feat(X-1): The feature']);
});

test('a CR commit under somebody\'s later commit is left alone: the run adds its own on top and says why', (t) => {
  const r = repo(t);
  r.write('b.txt', 'one\n');
  commitFix(r.options());
  r.write('d.txt', 'the author went on\n');
  git(r.root, ['commit', '-q', '-m', 'feat(X-1): More of the feature']);
  r.write('b.txt', 'two\n');
  const lines = commitFix(r.options());
  assert.match(lines[0], /^COMMIT_CREATED \S+ feat\(X-1\): CR$/);
  assert.match(lines[1], /^FOLD_SKIPPED the earlier feat\(X-1\): CR \([0-9a-f]{7,}\) has 1 commit on top of it/);
  assert.strictEqual(r.subjects().length, 4);
});

test('nothing staged, nothing fixed and a hook that refuses each say so, and change nothing', (t) => {
  const r = repo(t);
  assert.deepStrictEqual(commitFix(r.options()), ['NOTHING_STAGED']);
  r.write('b.txt', 'one\n');
  assert.deepStrictEqual(commitFix(r.options({ fixed: 0, checksFixed: [] })), ['NOTHING_TO_NAME nothing was fixed: no comment and no check - there is no commit to make']);
  const hook = path.join(r.root, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\necho "lint-staged: 1 problem"\nexit 1\n');
  fs.chmodSync(hook, 0o755);
  const before = git(r.root, ['rev-parse', 'HEAD']);
  const lines = commitFix(r.options());
  assert.deepStrictEqual(lines, [`COMMIT_REFUSED ${r.options().log}`]);
  assert.match(fs.readFileSync(r.options().log, 'utf8'), /lint-staged: 1 problem/);
  assert.strictEqual(git(r.root, ['rev-parse', 'HEAD']), before);
});

test('a copied .env or a file of node_modules that got staged stops the commit; the brief\'s values come from its vars file', (t) => {
  const r = repo(t);
  r.write('b.txt', 'one\n');
  r.write('.env.local', 'TOKEN=1\n');
  assert.deepStrictEqual(commitFix(r.options()), ['STAGED_STRAY .env.local']);
  git(r.root, ['rm', '-q', '--cached', '.env.local']);
  r.write('.env.example', 'TOKEN=\n');
  const vars = path.join(path.dirname(r.root), 'brief-vars.json');
  fs.writeFileSync(vars, JSON.stringify({ ROOT: r.root, BASE: 'master', BRANCH: 'feature/x', COMMIT_MESSAGE: 'feat(X-1): CR', COMMIT_PREFIX: 'feat(X-1)', CHECKS_DIR: path.dirname(r.root) }));
  const args = parseArgs([`--vars=${vars}`, '--fixed=1']);
  assert.deepStrictEqual(args, { root: r.root, base: 'origin/master', remote: 'origin/feature/x', crMessage: 'feat(X-1): CR', prefix: 'feat(X-1)', fixed: 1, checksFixed: [],
    log: path.join(path.dirname(r.root), 'commit.log') });
  const lines = commitFix(args);
  assert.match(lines[0], /^COMMIT_CREATED /);
  assert.strictEqual(lines[lines.length - 1], 'STAGED 2 .env.example, b.txt');
});

test('parseArgs takes the brief\'s values and refuses what it does not know', () => {
  const args = parseArgs(['--root=/w', '--base=origin/master', '--remote=origin/x', '--cr-message=feat(X): CR', '--prefix=feat(X)', '--fixed=2',
    '--checks-fixed=lint, unit tests', '--log=/c/commit.log']);
  assert.deepStrictEqual(args, { root: '/w', base: 'origin/master', remote: 'origin/x', crMessage: 'feat(X): CR', prefix: 'feat(X)', fixed: 2,
    checksFixed: ['lint', 'unit tests'], log: '/c/commit.log' });
  assert.throws(() => parseArgs(['--root=/w', '--amend']), /Unknown argument --amend/);
  assert.throws(() => parseArgs(['--root=/w']), /--base, --cr-message, --prefix and --log are required/);
});
