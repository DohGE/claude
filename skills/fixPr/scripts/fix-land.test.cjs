'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { parseArgs, landPhase } = require('./fix-land.cjs');

const git = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// origin with master and a pull request branch; `work` is the fix worktree, `other` somebody else.
function repo(t, vars = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fix-land-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const origin = path.join(base, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const clone = (name) => {
    const dir = path.join(base, name);
    execFileSync('git', ['clone', '-q', origin, dir], { stdio: 'ignore' });
    for (const [k, v] of [['user.email', 'test@test.local'], ['user.name', 'Test'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(dir, ['config', k, v]);
    return dir;
  };
  const commit = (dir, name, text, message) => { fs.writeFileSync(path.join(dir, name), text); git(dir, ['add', name]); git(dir, ['commit', '-q', '-m', message]); };
  const root = clone('work');
  commit(root, 'a.txt', 'a\n', 'init');
  git(root, ['push', '-q', 'origin', 'HEAD:master']);
  git(root, ['checkout', '-q', '-b', 'feature/x']);
  commit(root, 'b.txt', 'feature\n', 'feat(X-1): The feature');
  git(root, ['push', '-q', 'origin', 'feature/x']);
  git(root, ['fetch', '-q', 'origin']);
  const other = clone('other');
  const checksDir = path.join(base, 'checks');
  fs.mkdirSync(checksDir);
  const varsPath = path.join(checksDir, 'brief-vars.json');
  fs.writeFileSync(varsPath, JSON.stringify({ ROOT: root, BRANCH: 'feature/x', BASE: 'master', LANDING: 'rebase', PUSH: 'yes', CHECKS_DIR: checksDir, ...vars }));
  const land = (phase) => landPhase({ vars: varsPath, phase }, { pushRetry: { delays: [] } });
  return { root, other, commit, land, checksDir, remote: (ref) => git(origin, ['rev-parse', ref]) };
}

test('a branch that holds its whole base is not rebased, and its new commit goes up with a plain push', (t) => {
  const r = repo(t);
  r.commit(r.root, 'b.txt', 'reviewed\n', 'feat(X-1): CR');
  assert.deepStrictEqual(r.land('rebase'), ['REBASE_NOT_NEEDED']);
  const head = git(r.root, ['rev-parse', 'HEAD']);
  assert.deepStrictEqual(r.land('push'), [`PUSHED ${head}`]);
  assert.strictEqual(r.remote('feature/x'), head);
});

test('a base that moved is rebased onto; the push then takes a lease on what origin held', (t) => {
  const r = repo(t);
  const start = git(r.root, ['rev-parse', 'origin/feature/x']);
  r.commit(r.other, 'm.txt', 'master moved\n', 'chore: master moved');
  git(r.other, ['push', '-q', 'origin', 'HEAD:master']);
  r.commit(r.root, 'b.txt', 'reviewed\n', 'feat(X-1): CR');
  const before = git(r.root, ['rev-parse', 'HEAD']);
  const lines = r.land('rebase');
  const head = git(r.root, ['rev-parse', 'HEAD']);
  assert.deepStrictEqual(lines, [`REBASED ${before} ${head}`]);
  assert.ok(fs.existsSync(path.join(r.root, 'm.txt')), 'the base came under the change');
  assert.deepStrictEqual(r.land('push'), [`PUSHED ${head} lease ${start}`]);
  assert.strictEqual(r.remote('feature/x'), head);
});

test('a rebase whose gate went red is undone to the very commit it started from', (t) => {
  const r = repo(t);
  r.commit(r.other, 'm.txt', 'master moved\n', 'chore: master moved');
  git(r.other, ['push', '-q', 'origin', 'HEAD:master']);
  r.commit(r.root, 'b.txt', 'reviewed\n', 'feat(X-1): CR');
  const before = git(r.root, ['rev-parse', 'HEAD']);
  assert.match(r.land('rebase')[0], /^REBASED /);
  assert.deepStrictEqual(r.land('undo'), [`REBASE_UNDONE ${before}`]);
  assert.strictEqual(git(r.root, ['rev-parse', 'HEAD']), before);
  assert.deepStrictEqual(r.land('undo'), ['NOTHING_TO_UNDO'], 'a second undo has nothing to go back to');
  assert.deepStrictEqual(r.land('push'), [`PUSHED ${before}`], 'un-rebased: a plain push');
});

test('a conflict leaves the commit exactly as it was and names the files', (t) => {
  const r = repo(t);
  r.commit(r.other, 'b.txt', 'master wrote the same file\n', 'chore: clash');
  git(r.other, ['push', '-q', 'origin', 'HEAD:master']);
  r.commit(r.root, 'b.txt', 'reviewed\n', 'feat(X-1): CR');
  const before = git(r.root, ['rev-parse', 'HEAD']);
  assert.deepStrictEqual(r.land('rebase'), ['REBASE_CONFLICT b.txt']);
  assert.strictEqual(git(r.root, ['rev-parse', 'HEAD']), before);
  assert.strictEqual(git(r.root, ['status', '--porcelain']), '', 'no rebase left open');
});

test('keep-base rebases only when the branch no longer merges into its base', (t) => {
  const r = repo(t, { LANDING: 'keep-base' });
  r.commit(r.other, 'm.txt', 'master moved\n', 'chore: master moved');
  git(r.other, ['push', '-q', 'origin', 'HEAD:master']);
  r.commit(r.root, 'b.txt', 'reviewed\n', 'feat(X-1): CR');
  assert.deepStrictEqual(r.land('rebase'), ['KEPT_BASE']);
  assert.ok(!fs.existsSync(path.join(r.root, 'm.txt')), 'nothing was moved');
});

test('a commit folded into one origin already had is pushed with a lease; a held part and --no-push push nothing', (t) => {
  const r = repo(t);
  r.commit(r.root, 'b.txt', 'reviewed\n', 'feat(X-1): CR');
  git(r.root, ['push', '-q', 'origin', 'feature/x']);
  git(r.root, ['fetch', '-q', 'origin']);
  const pushed = git(r.root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(r.root, 'b.txt'), 'second round\n');
  git(r.root, ['commit', '-q', '-a', '--amend', '-m', 'feat(X-1): CR']);
  const head = git(r.root, ['rev-parse', 'HEAD']);
  assert.deepStrictEqual(r.land('rebase'), ['REBASE_NOT_NEEDED']);
  assert.deepStrictEqual(r.land('push'), [`PUSHED ${head} lease ${pushed}`]);
  const held = repo(t, { LANDING: 'hold' });
  assert.deepStrictEqual(held.land('rebase'), ['LAND_HELD']);
  assert.deepStrictEqual(held.land('push'), ['PUSH_SKIPPED held: the orchestrator lands this part']);
  const local = repo(t, { PUSH: 'no' });
  assert.deepStrictEqual(local.land('push'), ['PUSH_SKIPPED --no-push']);
});

test('a push origin refuses because the branch moved meanwhile is reported, never forced', (t) => {
  const r = repo(t);
  git(r.other, ['checkout', '-q', 'feature/x']);
  r.commit(r.other, 'z.txt', 'somebody pushed\n', 'feat(X-1): Meanwhile');
  git(r.other, ['push', '-q', 'origin', 'feature/x']);
  r.commit(r.root, 'b.txt', 'reviewed\n', 'feat(X-1): CR');
  const lines = r.land('push');
  assert.match(lines[0], /^PUSH_REJECTED /);
  assert.notStrictEqual(r.remote('feature/x'), git(r.root, ['rev-parse', 'HEAD']));
});

test('parseArgs needs the vars file and a known phase', () => {
  assert.deepStrictEqual(parseArgs(['--vars=/c/brief-vars.json', '--phase=push']), { vars: '/c/brief-vars.json', phase: 'push' });
  assert.throws(() => parseArgs(['--vars=/c/v.json', '--phase=force']), /--phase takes rebase, undo or push/);
  assert.throws(() => parseArgs(['--phase=push']), /--vars is required/);
  assert.throws(() => parseArgs(['--vars=/c/v.json', '--phase=push', '--force']), /Unknown argument --force/);
});
