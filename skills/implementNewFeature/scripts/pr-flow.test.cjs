'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const flow = require('./pr-flow.cjs');

function taskDirOf(t, request, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-flow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (request) fs.writeFileSync(path.join(dir, 'pr-request.json'), JSON.stringify(request));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

const request = (extra = {}) => ({ requestedAt: '2026-12-18T14:15:07.000Z', taskId: 't1', branch: 'DPXN-1', base: 'master',
  root: '/w/DPXN-1-t1', project: '/p', commitMessage: 'feat(DPXN-1): Hosts', finalStatus: 'Completed', taskSplit: '', splitBranch: 'DPXN-1', ...extra });

test('an unsplit task is finish-pr.cjs with the description the summary left', (t) => {
  const dir = taskDirOf(t, request(), { 'pr-body.md': 'Adds hosts.' });
  const { script, args } = flow.commandOf(request(), { taskDir: dir });
  assert.strictEqual(path.basename(script), 'finish-pr.cjs');
  assert.deepStrictEqual(args, ['--root=/w/DPXN-1-t1', `--task-dir=${dir}`, '--branch=DPXN-1', '--base=master',
    '--message=feat(DPXN-1): Hosts', `--body-file=${path.join(dir, 'pr-body.md')}`]);
});

test('no description on disk, no base and no message: the flow still has all it needs', (t) => {
  const dir = taskDirOf(t, null);
  const { args } = flow.commandOf(request({ base: null, commitMessage: '' }), { taskDir: dir, mainBranch: () => 'origin/main' });
  assert.ok(args.includes('--base=origin/main'));
  assert.ok(args.includes('--message=DPXN-1'));
  assert.ok(!args.some((a) => a.startsWith('--body-file')));
});

test('a split task is finish-split-pr.cjs, one pull request per line of the split', (t) => {
  const dir = taskDirOf(t, null);
  const split = request({ branch: 'DPXN-1-part-2', taskSplit: '1. the store\n2. the list' });
  const { script, args } = flow.commandOf(split, { taskDir: dir });
  assert.strictEqual(path.basename(script), 'finish-split-pr.cjs');
  assert.deepStrictEqual(args, ['--root=/w/DPXN-1-t1', '--project=/p', `--task-dir=${dir}`, '--branch=DPXN-1', '--base=master',
    '--parts=2', '--message=feat(DPXN-1): Hosts']);
});

test('the lines of a flow that opened its pull request become a created record', () => {
  assert.deepStrictEqual(flow.outcomeOf(['COMMITTED 4646cf295b3a', 'PUSHED DPXN-1', 'PR_CREATED https://github.com/o/r/pull/7']),
    { status: 'created', url: 'https://github.com/o/r/pull/7', urls: ['https://github.com/o/r/pull/7'], commit: '4646cf295b3a' });
  assert.deepStrictEqual(flow.outcomeOf(['NOTHING_TO_COMMIT', 'PUSHED DPXN-1', 'PR_EXISTS https://github.com/o/r/pull/7']),
    { status: 'exists', url: 'https://github.com/o/r/pull/7', urls: ['https://github.com/o/r/pull/7'] });
  const parts = flow.outcomeOf(['PARTS_GREEN', 'PUSHED a', 'PUSHED b', 'PR_EXISTS https://x/1', 'PR_CREATED https://x/2']);
  assert.strictEqual(parts.status, 'created');
  assert.deepStrictEqual(parts.urls, ['https://x/1', 'https://x/2']);
});

test('a red pre-commit gate is a failure that quotes the first decisive line of its log', (t) => {
  const dir = taskDirOf(t, null, { 'checks/precommit.errors.txt': '\n> lint-staged\n\n  12:3  error  Unexpected any  @typescript-eslint/no-explicit-any\n' });
  const errors = path.join(dir, 'checks', 'precommit.errors.txt');
  const out = flow.outcomeOf([`PRECOMMIT_FAILED ${errors}`]);
  assert.strictEqual(out.status, 'failed');
  assert.match(out.reason, /^pre-commit: 12:3 {2}error {2}Unexpected any/);
  assert.match(flow.outcomeOf([`PRECOMMIT_TIMEOUT ${errors}`]).reason, /timed out twice.*Try again/);
});

test('every other refusal names itself, a lost change set with the way to bring it back', (t) => {
  const dir = taskDirOf(t, null, { 'logs/commit.log': 'husky - pre-commit hook exited with code 1\n', 'p2.errors.txt': 'TS2345: Argument of type\n' });
  const lost = flow.outcomeOf([`COMMIT_REFUSED ${path.join(dir, 'logs', 'commit.log')}`, 'CHANGES_LOST abc123'], { root: '/w/x' });
  assert.match(lost.reason, /commit refused: husky - pre-commit hook exited with code 1/);
  assert.match(lost.reason, /git -C "\/w\/x" stash apply --index abc123/);
  assert.strictEqual(flow.outcomeOf(['COMMITTED abc', 'PUSH_FAILED DPXN-1 remote: Permission denied']).reason, 'PUSH_FAILED DPXN-1 remote: Permission denied');
  const red = flow.outcomeOf([`PART 2 RED typecheck=${path.join(dir, 'p2.errors.txt')}`, 'PARTS_RED 2']);
  assert.strictEqual(red.reason, 'part 2 does not pass typecheck on its own: TS2345: Argument of type');
  assert.match(flow.outcomeOf([]).reason, /ended without a pull request/);
  assert.match(flow.outcomeOf(['PR_CREATED https://x/1', 'PR_FAILED HTTP 422']).reason, /PR_FAILED HTTP 422/);
});

test('the flow runs the script, removes the worktree after a pull request and leaves its result', (t) => {
  const dir = taskDirOf(t, request(), { 'pr-body.md': 'Adds hosts.' });
  const said = [];
  const cleaned = [];
  const result = flow.runFlow({ taskDir: dir }, {
    say: (l) => said.push(l),
    run: (script, args) => { assert.strictEqual(path.basename(script), 'finish-pr.cjs'); assert.ok(args.length); return ['COMMITTED abc', 'PUSHED DPXN-1', 'PR_CREATED https://x/7']; },
    cleanup: (o) => { cleaned.push(o); return 'WORKTREE_REMOVED /w/DPXN-1-t1'; },
  });
  assert.strictEqual(result.status, 'created');
  assert.strictEqual(result.worktree, 'removed');
  assert.strictEqual(result.requestedAt, '2026-12-18T14:15:07.000Z');
  assert.deepStrictEqual(cleaned, [{ taskDir: dir, project: '/p', root: '/w/DPXN-1-t1' }]);
  assert.ok(!fs.existsSync(path.join(dir, 'pr-request.json')), 'the ask is answered');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'pr-result.json'), 'utf8')), result);
  assert.match(said.at(-1), /^PR_RESULT \{"status":"created"/);
  assert.ok(said.includes('WORKTREE_REMOVED /w/DPXN-1-t1'));
});

test('a worktree git would not remove stays, and the result says why', (t) => {
  const dir = taskDirOf(t, request());
  const result = flow.runFlow({ taskDir: dir }, { say: () => {}, run: () => ['PR_EXISTS https://x/7'],
    cleanup: () => 'WORKTREE_KEPT git refused: the folder is in use' });
  assert.strictEqual(result.worktree, 'kept: git refused: the folder is in use');
});

test('a flow that failed removes nothing', (t) => {
  const dir = taskDirOf(t, request());
  const result = flow.runFlow({ taskDir: dir }, { say: () => {}, run: () => ['PUSH_FAILED DPXN-1 rejected'],
    cleanup: () => assert.fail('the worktree holds the only copy of the work') });
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.worktree, undefined);
});

test('without a request there is nothing to run', (t) => {
  const dir = taskDirOf(t, null);
  const result = flow.runFlow({ taskDir: dir }, { say: () => {}, run: () => assert.fail('no request') });
  assert.strictEqual(result.status, 'failed');
  assert.match(result.reason, /no pr-request\.json/);
});

test('start leaves no stale result behind and records the process in the request', (t) => {
  const dir = taskDirOf(t, request(), { 'pr-result.json': '{"status":"failed"}' });
  const calls = [];
  const started = flow.start({ taskDir: dir, spawnImpl: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { pid: 4242, unref() {} }; } });
  assert.strictEqual(started.pid, 4242);
  assert.ok(!fs.existsSync(path.join(dir, 'pr-result.json')));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'pr-request.json'), 'utf8')).pid, 4242);
  assert.strictEqual(path.basename(calls[0].args[0]), 'pr-flow.cjs');
  assert.strictEqual(calls[0].args[1], `--task-dir=${dir}`);
  assert.strictEqual(calls[0].opts.detached, true);
});

test('settle: the result when there is one, nothing while the flow runs, a retryable failure when it died', (t) => {
  const running = taskDirOf(t, request({ pid: 77 }));
  assert.strictEqual(flow.settle(running, { alive: () => true }), null);
  const dead = flow.settle(running, { alive: () => false });
  assert.strictEqual(dead.status, 'failed');
  assert.match(dead.reason, /interrupted.*Try again/);
  const done = taskDirOf(t, null, { 'pr-result.json': '{"status":"created","url":"https://x/7","requestedAt":"a"}' });
  assert.strictEqual(flow.settle(done, { alive: () => false }).status, 'created');
  const stale = taskDirOf(t, request({ pid: 77 }), { 'pr-result.json': '{"status":"failed","requestedAt":"an older press"}' });
  assert.strictEqual(flow.settle(stale, { alive: () => true }), null, 'a result of an earlier press is not this one\'s');
});
