'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { parseArgs, verifyParts, partsFolder } = require('./verify-parts.cjs');

// A project whose gate is its package.json scripts, and a split task on it: part 1 adds a.js,
// part 2 adds b.js that needs a.js, part 3 breaks the build.
function splitRepo(t, { lint = true, texts = ['module.exports = 1;\n', 'require("./a.js");\n', '// BROKEN\n'] } = {}) {
  const holder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verify-parts-')));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = path.join(holder, 'repo');
  fs.mkdirSync(root);
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t.local');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
  // `build` fails when a file says BROKEN, `lint` when one says LINT; the scripts see the tree
  // they run in, which is the point: each part is judged by its own files.
  const probe = (word) => `node -e "const fs=require('fs');process.exit(fs.readdirSync('.').some(f=>f.endsWith('.js')&&fs.readFileSync(f,'utf8').includes('${word}'))?1:0)"`;
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x', scripts: { ...(lint ? { lint: probe('LINT') } : {}), build: probe('BROKEN') } }));
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const part = (n, file, text) => {
    git('checkout', '-q', '-b', `feat-part-${n}`);
    fs.writeFileSync(path.join(root, file), text);
    git('add', '.');
    git('commit', '-q', '-m', `feat (part ${n}/3)`);
  };
  part(1, 'a.js', texts[0]);
  part(2, 'b.js', texts[1]);
  part(3, 'c.js', texts[2]);
  const taskDir = path.join(holder, 'session', 'tasks', 't1');
  fs.mkdirSync(taskDir, { recursive: true });
  return { root, git, taskDir, holder, args: { root, project: root, base: 'main', branch: 'feat', parts: 3, taskDir, only: ['lint', 'typecheck', 'test', 'build'], part: 0, quick: false } };
}

// No dependency tree to provide in these repositories.
const bare = { checkout: ({ dir, commit }, git) => {
  fs.rmSync(dir, { recursive: true, force: true });
  const add = git(['worktree', 'add', '--detach', dir, commit]);
  return add.status === 0 ? null : add.out;
} };

test('every part is checked out by itself and run through the gate: the broken one is named, with its excerpt', (t) => {
  const { args, git, taskDir, root } = splitRepo(t);
  const out = verifyParts(args, bare);
  assert.strictEqual(out.lines[0], 'PART 1 GREEN');
  assert.strictEqual(out.lines[1], 'PART 2 GREEN');
  assert.match(out.lines[2], /^PART 3 RED build=.*\/checks\/part-3\/build\.errors\.log$/);
  assert.strictEqual(out.lines[3], 'PARTS_RED 3');
  assert.strictEqual(out.verdict, 'PARTS_RED');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(taskDir, 'results', 'parts.json'), 'utf8')).verdict, 'PARTS_RED');
  // Nothing is left behind: no worktree, and the task's own checkout untouched on its branch.
  assert.strictEqual(git('worktree', 'list').trim().split('\n').length, 1);
  assert.ok(!fs.existsSync(path.join(path.dirname(root), partsFolder, 't1-part-3')));
  assert.strictEqual(git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'feat-part-3');
  assert.strictEqual(git('status', '--porcelain').trim(), '');
});

test('a part verified green is not run again until its tree or its parent moves', (t) => {
  const { args, git, root } = splitRepo(t);
  verifyParts(args, bare);
  const ran = [];
  const counting = { ...bare, checks: (o) => { ran.push(path.basename(o.outDir)); return { errors: [], steps: [{ step: 'build', status: 'passed' }] }; } };
  const again = verifyParts(args, counting);
  assert.deepStrictEqual(again.lines, ['PART 1 GREEN verified before', 'PART 2 GREEN verified before', 'PART 3 GREEN', 'PARTS_GREEN']);
  assert.deepStrictEqual(ran, ['part-3'], 'only the part that was red');
  // A fix folded into part 2 moves part 2 and, through its parent, part 3 - never part 1.
  git('checkout', '-q', 'feat-part-2');
  fs.writeFileSync(path.join(root, 'b.js'), 'require("./a.js"); // fixed\n');
  git('commit', '-q', '-am', 'feat (part 2/3)');
  git('checkout', '-q', 'feat-part-3');
  git('rebase', '-q', 'feat-part-2');
  ran.length = 0;
  assert.deepStrictEqual(verifyParts(args, counting).lines.slice(0, 3), ['PART 1 GREEN verified before', 'PART 2 GREEN', 'PART 3 GREEN']);
  assert.deepStrictEqual(ran, ['part-2', 'part-3']);
});

test('the gate of a part sees the files that part changed, and one part can be asked for alone', (t) => {
  const { args } = splitRepo(t);
  const seen = [];
  const out = verifyParts({ ...args, part: 2, only: ['lint'] }, { ...bare,
    checks: (o) => { seen.push({ files: o.changedFiles, only: o.only, root: path.basename(o.root) }); return { errors: [], steps: [{ step: 'lint', status: 'passed' }] }; } });
  assert.deepStrictEqual(seen, [{ files: ['b.js'], only: ['lint'], root: 't1-part-2' }]);
  assert.deepStrictEqual(out.lines, ['PART 2 GREEN', 'PARTS_GREEN']);
});

test('a part that cannot be verified is BLOCKED, never green: a missing branch, a checkout that fails, a gate that cannot be read', (t) => {
  const { args } = splitRepo(t);
  assert.deepStrictEqual(verifyParts({ ...args, parts: 4 }, bare).lines, ['PARTS_BLOCKED no branch feat-part-4']);
  const noDeps = verifyParts({ ...args, part: 1 }, { ...bare, checkout: () => 'its dependencies could not be provided: npm ci exited 1' });
  assert.deepStrictEqual(noDeps.lines, ['PART 1 BLOCKED its dependencies could not be provided: npm ci exited 1', 'PARTS_BLOCKED part 1 could not be verified']);
  const badGate = verifyParts({ ...args, part: 1 }, { ...bare, checks: () => ({ errors: ['.claude/doh/checks.json: Unknown gate step "tests".'], steps: [] }) });
  assert.match(badGate.lines[0], /^PART 1 BLOCKED .*Unknown gate step/);
  assert.strictEqual(badGate.verdict, 'PARTS_BLOCKED');
});

test('parseArgs needs the stack and takes only gate steps', () => {
  const ok = parseArgs(['--root=/w', '--base=master', '--branch=feat', '--parts=5', '--task-dir=/s/tasks/t1']);
  assert.deepStrictEqual([ok.project, ok.only, ok.part], ['/w', ['lint', 'typecheck', 'test', 'build'], 0]);
  assert.throws(() => parseArgs(['--root=/w', '--base=master', '--branch=feat', '--task-dir=/s']), /--parts/);
  assert.throws(() => parseArgs(['--root=/w', '--base=master', '--branch=feat', '--parts=2', '--task-dir=/s', '--part=3']), /--part is 1\.\.2/);
  assert.throws(() => parseArgs(['--root=/w', '--base=master', '--branch=feat', '--parts=2', '--task-dir=/s', '--only=e2e']), /--only takes lint, typecheck, test, build \(not e2e\)/);
});

// 2026-11-30: three parts were called green on "No tests found, exiting with code 0" - their
// checkouts sat under .doh-parts, where jest matches no test file - and CI failed part 2.
test('a part whose unit tests ran no test is BLOCKED, never green, and is not remembered as verified', (t) => {
  const { args, taskDir } = splitRepo(t);
  const quiet = { step: 'test', status: 'passed', noTests: true, vacuous: 'suite', logPath: path.join(taskDir, 'checks', 'part-2', 'test.log'),
    reason: 'the test command ran no test ("No tests found, exiting with code 0")' };
  const roots = [];
  const checks = (o) => { roots.push(o.root); return { errors: [], steps: [path.basename(o.root) === 't1-part-2' ? quiet : { step: 'test', status: 'passed' }, { step: 'build', status: 'passed' }] }; };
  const out = verifyParts(args, { ...bare, checks });
  assert.strictEqual(out.lines[0], 'PART 1 GREEN');
  assert.match(out.lines[1], /^PART 2 BLOCKED its unit tests ran no test: the test command ran no test \("No tests found, exiting with code 0"\) \(log .*\/checks\/part-2\/test\.log\)$/);
  assert.deepStrictEqual(out.lines.slice(2), ['PART 3 GREEN', 'PARTS_BLOCKED part 2 could not be verified']);
  assert.strictEqual(out.verdict, 'PARTS_BLOCKED');
  // No folder of a part's checkout starts with a dot: below one, jest and vitest find no test file.
  for (const root of roots) assert.ok(!path.relative(path.dirname(args.root), root).split(/[\\/]/).some((segment) => /^\.[^.]/.test(segment)), root);
  // Asked again, part 2 runs again; the two green ones do not.
  roots.length = 0;
  assert.deepStrictEqual(verifyParts(args, { ...bare, checks }).lines.slice(0, 3).map((l) => l.replace(/ its unit.*$/, '')), ['PART 1 GREEN verified before', 'PART 2 BLOCKED', 'PART 3 GREEN verified before']);
  assert.deepStrictEqual(roots.map((r) => path.basename(r)), ['t1-part-2']);
});

test('a change that reaches no test through a files-scoped command stays green; a verdict kept by an older version is not reused', (t) => {
  const { args, taskDir } = splitRepo(t);
  const scoped = { errors: [], steps: [{ step: 'test', status: 'passed', noTests: true, vacuous: 'scoped', reason: 'the test command ran no test ("No tests found")' }] };
  assert.deepStrictEqual(verifyParts({ ...args, part: 1 }, { ...bare, checks: () => scoped }).lines, ['PART 1 GREEN', 'PARTS_GREEN']);
  // The cache of a version that read an empty test run as a pass: keys without the version mark.
  const cacheFile = path.join(taskDir, 'checks', 'parts-verified.json');
  const kept = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  fs.writeFileSync(cacheFile, JSON.stringify(Object.fromEntries(Object.entries(kept).flatMap(([key, value]) => [[key.replace(/^v3:/, ''), value], [key.replace(/^v3:/, 'v2:'), value]]))));
  let ran = 0;
  const again = verifyParts({ ...args, part: 1 }, { ...bare, checks: () => { ran += 1; return { errors: [], steps: [{ step: 'build', status: 'passed' }] }; } });
  assert.deepStrictEqual([again.lines[0], ran], ['PART 1 GREEN', 1]);
});

// 2026-11-30: the gate had no lint step, the parts are built without hooks, and a forbidden import
// surfaced only when a hand-made commit ran the real hook. A stand-in for lint-staged that fails on
// a file saying LINT among the files of `--diff`, and logs which files it was given.
function fakeLintStaged(holder) {
  const log = path.join(holder, 'lint-staged.log');
  const file = path.join(holder, 'lint-staged.cjs');
  fs.writeFileSync(file, [
    "const { execFileSync } = require('child_process');",
    "const fs = require('fs');",
    "const diff = process.argv.find((a) => a.startsWith('--diff=')).slice('--diff='.length);",
    "const files = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', diff], { encoding: 'utf8' }).split(/\\r?\\n/).filter(Boolean);",
    `fs.appendFileSync(${JSON.stringify(log)}, files.join(',') + '\\n');`,
    "const bad = files.filter((f) => fs.readFileSync(f, 'utf8').includes('LINT'));",
    "for (const f of files) fs.writeFileSync(f, fs.readFileSync(f, 'utf8') + '// formatted\\n');",
    "if (bad.length) { console.error(bad.map((f) => `error ${f}: forbidden import`).join('\\n')); process.exit(1); }",
  ].join('\n'));
  return { log, line: `node "${file.replace(/\\/g, '/')}" --no-stash --concurrent false` };
}

test('a gate without a lint step lints each part through lint-staged over the files that part changed', (t) => {
  const { args, holder, git } = splitRepo(t, { lint: false, texts: ['module.exports = 1;\n', 'require("./a.js"); // LINT\n', '// BROKEN\n'] });
  const fake = fakeLintStaged(holder);
  const out = verifyParts(args, { ...bare, precommitCommand: () => fake.line, lintStagedVersion: () => '17.0.8' });
  assert.strictEqual(out.lines[0], 'PART 1 GREEN');
  assert.match(out.lines[1], /^PART 2 RED lint=.*\/checks\/part-2\/precommit\.errors\.log$/);
  assert.match(fs.readFileSync(out.lines[1].split('=')[1], 'utf8'), /error b\.js: forbidden import/);
  assert.match(out.lines[2], /^PART 3 RED build=/);
  assert.strictEqual(out.lines[3], 'PARTS_RED 2,3');
  // Each part's own files, and nothing of the formatter's rewrite reaches the task's checkout.
  assert.deepStrictEqual(fs.readFileSync(fake.log, 'utf8').trim().split(/\r?\n/), ['a.js', 'b.js', 'c.js']);
  assert.strictEqual(git('status', '--porcelain').trim(), '');
  assert.strictEqual(git('worktree', 'list').trim().split('\n').length, 1);
});

test('no lint at all is said once, not per part; an old lint-staged without --diff is no lint either', (t) => {
  const { args } = splitRepo(t, { lint: false });
  const ok = (o) => ({ errors: [], steps: [{ step: 'lint', status: 'skipped', reason: 'the project has no lint script' }, { step: 'build', status: 'passed' }] });
  const none = verifyParts(args, { ...bare, checks: ok, precommitCommand: () => 'git hook run pre-commit' });
  assert.deepStrictEqual(none.lines, ['PARTS_NO_LINT the project configures no lint step in its gate and has no lint-staged config: no part was linted',
    'PART 1 GREEN', 'PART 2 GREEN', 'PART 3 GREEN', 'PARTS_GREEN']);
  fs.rmSync(path.join(args.taskDir, 'checks', 'parts-verified.json'));
  const old =verifyParts({ ...args, part: 1, quick: false }, { ...bare, checks: ok, precommitCommand: () => 'npx --no-install lint-staged --no-stash', lintStagedVersion: () => '12.5.0' });
  assert.match(old.lines[0], /^PARTS_NO_LINT its lint-staged \(12\.5\.0\) has no --diff/);
  // A lint step the project turned off stays off.
  const off = verifyParts({ ...args, part: 2 }, { ...bare, precommitCommand: () => { throw new Error('not asked'); },
    checks: () => ({ errors: [], steps: [{ step: 'lint', status: 'skipped', reason: 'turned off in .claude/doh/checks.json' }] }) });
  assert.deepStrictEqual(off.lines, ['PART 2 GREEN', 'PARTS_GREEN']);
});

test('a step that timed out is BLOCKED, not RED - unless another step failed on the code', (t) => {
  const { args, taskDir } = splitRepo(t);
  const log = path.join(taskDir, 'checks', 'part-1', 'test.log');
  const slow = { step: 'test', status: 'failed', timedOut: true, reason: 'the command timed out after 2400000ms', logPath: log };
  const out = verifyParts({ ...args, part: 1 }, { ...bare, checks: () => ({ errors: [], steps: [slow, { step: 'build', status: 'passed' }] }) });
  assert.match(out.lines[0], /^PART 1 BLOCKED test timed out: the command timed out after 2400000ms \(log .*\/checks\/part-1\/test\.log\)$/);
  assert.deepStrictEqual([out.lines[1], out.verdict], ['PARTS_BLOCKED part 1 could not be verified (a step timed out)', 'PARTS_BLOCKED']);
  const mixed = verifyParts({ ...args, part: 1 }, { ...bare, checks: () => ({ errors: [], steps: [slow, { step: 'build', status: 'failed', errorsPath: '/x/build.errors.log' }] }) });
  assert.deepStrictEqual(mixed.lines, ['PART 1 RED build=/x/build.errors.log', 'PARTS_RED 1']);
});

// 2026-11-26: the fix-ups of step 6 broke parts 1 and 2; the check at the end of step 9 found it
// the next evening.
test('--quick runs the typecheck when the gate has one, else the build, and trusts a full green', (t) => {
  const { args, git, root } = splitRepo(t);
  const asked = [];
  const typed = (o) => { asked.push(o.only.join(',')); return { errors: [], steps: [{ step: o.only[0], status: 'passed' }] }; };
  assert.deepStrictEqual(verifyParts({ ...args, quick: true, part: 1 }, { ...bare, checks: typed }).lines, ['PART 1 GREEN', 'PARTS_GREEN']);
  assert.deepStrictEqual(asked, ['typecheck']);
  asked.length = 0;
  const untyped = (o) => { asked.push(o.only.join(',')); return { errors: [], steps: [o.only[0] === 'typecheck' ? { step: 'typecheck', status: 'skipped', reason: 'the project has no typecheck script' } : { step: 'build', status: 'passed' }] }; };
  verifyParts({ ...args, quick: true, part: 2 }, { ...bare, checks: untyped });
  assert.deepStrictEqual(asked, ['typecheck', 'build']);
  // Verified quick before: not again. Part 3, green in a full check, is not built for --quick.
  asked.length = 0;
  verifyParts({ ...args, part: 3 }, { ...bare, checks: () => ({ errors: [], steps: [{ step: 'build', status: 'passed' }] }) });
  assert.deepStrictEqual(verifyParts({ ...args, quick: true }, { ...bare, checks: untyped }).lines,
    ['PART 1 GREEN verified before', 'PART 2 GREEN verified before', 'PART 3 GREEN verified before', 'PARTS_GREEN']);
  assert.deepStrictEqual(asked, []);
  // A fix folded into part 1 moves every part after it: only what moved is built again.
  git('checkout', '-q', 'feat-part-1');
  fs.writeFileSync(path.join(root, 'a.js'), 'module.exports = 2;\n');
  git('commit', '-q', '-am', 'feat (part 1/3)');
  for (const n of [2, 3]) { git('checkout', '-q', `feat-part-${n}`); git('rebase', '-q', `feat-part-${n - 1}`); }
  const red = verifyParts({ ...args, quick: true }, bare);
  assert.deepStrictEqual(red.lines.map((l) => l.replace(/=.*$/, '')), ['PART 1 GREEN', 'PART 2 GREEN', 'PART 3 RED build', 'PARTS_RED 3']);
  assert.ok(fs.existsSync(path.join(args.taskDir, 'results', 'parts-quick.json')));
  assert.throws(() => parseArgs(['--root=/w', '--base=m', '--branch=f', '--parts=2', '--task-dir=/s', '--quick', '--only=lint']), /--quick picks its own step/);
});
