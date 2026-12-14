'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseArgs, state } = require('./worktree-state.cjs');
const { tempDir } = require('../../codeReview/scripts/test-helpers.cjs');

function repo(t) {
  const root = tempDir(t, 'worktree-state-');
  const git = (...args) => {
    const res = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stderr);
  };
  git('init', '--quiet', '--initial-branch=main');
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\n');
  git('add', 'a.ts');
  git('commit', '--quiet', '-m', 'first');
  git('branch', 'base');
  fs.writeFileSync(path.join(root, 'b.ts'), 'two\n');
  git('add', 'b.ts');
  git('commit', '--quiet', '-m', 'second');
  return { root, git };
}

test('a worktree is named by its branch, its commits past the base and what is staged, changed and untracked', (t) => {
  const { root, git } = repo(t);
  assert.deepStrictEqual({ ...state({ root, base: 'base' }), head: '' }, {
    branch: 'main', head: '', upstream: 'base', ahead: 1, behind: 0, commits: state({ root, base: 'base' }).commits,
    staged: [], changed: [], untracked: [], shortstat: '', clean: true,
  });
  assert.match(state({ root, base: 'base' }).commits[0], /^[0-9a-f]+ second$/);
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\nmore\n');
  fs.writeFileSync(path.join(root, 'c.ts'), 'three\n');
  git('add', 'c.ts');
  fs.writeFileSync(path.join(root, 'd.ts'), 'four\n');
  const s = state({ root, base: 'base' });
  assert.deepStrictEqual([s.staged, s.changed, s.untracked, s.clean], [['A c.ts'], ['M a.ts'], ['d.ts'], false]);
  assert.match(s.shortstat, /2 files changed/);
});

test('no upstream leaves the counts at zero; a long list is cut; a folder that is no worktree is an error', (t) => {
  const { root } = repo(t);
  const bare = state({ root });
  assert.deepStrictEqual([bare.upstream, bare.ahead, bare.commits], [null, 0, []]);
  for (const name of ['x1', 'x2', 'x3']) fs.writeFileSync(path.join(root, name), '');
  assert.deepStrictEqual(state({ root, max: 2 }).untracked, ['x1', 'x2', '… +1 more']);
  assert.match(state({ root: tempDir(t, 'no-repo-') }).errors[0], /is no git worktree/);
  assert.throws(() => parseArgs([]), /--root/);
  assert.throws(() => parseArgs(['--root=a', '--max=0']), /--max/);
});
