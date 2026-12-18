'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const checks = require('./checks.cjs');
const { tempDir } = require('../../codeReview/scripts/test-helpers.cjs');

// A project is just a package.json and a lockfile: nothing here ever installs
// or spawns a package manager. The subprocess seam below is what the command
// construction is proved against, so the suite stays offline and fast.
function makeProject(t, scripts, lockfile = 'package-lock.json') {
  const dir = fs.realpathSync(tempDir(t, 'fpc-checks-'));
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ name: 'x', scripts }, null, 2)}\n`);
  if (lockfile) fs.writeFileSync(path.join(dir, lockfile), '{}\n');
  return dir;
}

function outDirFor(t) {
  return path.join(fs.realpathSync(tempDir(t, 'fpc-logs-')), 'checks');
}

// Records every spawn and answers from a table keyed by step name. Anything the
// table does not mention passes with empty output.
function fakeRunner(byStep = {}) {
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    const step = options.step;
    const answer = byStep[step] || {};
    return {
      exitCode: answer.exitCode === undefined ? 0 : answer.exitCode,
      timedOut: Boolean(answer.timedOut),
      output: answer.output === undefined ? '' : answer.output,
    };
  };
  run.calls = calls;
  return run;
}

function stepNamed(result, step) {
  return result.steps.find((s) => s.step === step);
}

test('parseArgs takes the paths it needs and refuses anything it does not know', () => {
  const args = checks.parseArgs(['--root=/w/t', '--out-dir=/w/logs']);
  assert.strictEqual(args.root, '/w/t');
  assert.strictEqual(args.outDir, '/w/logs');
  assert.deepStrictEqual(args.only, []);
  assert.deepStrictEqual(checks.parseArgs(['--root=/a', '--out-dir=/b', '--only=lint,build']).only, ['lint', 'build']);
  assert.strictEqual(checks.parseArgs(['--root=/a', '--out-dir=/b', '--timeout-ms=5000']).timeoutMs, 5000);
  assert.throws(() => checks.parseArgs(['--root=/a', '--out-dir=/b', '--wach=false']), /Unknown argument/);
  assert.throws(() => checks.parseArgs(['--out-dir=/b']), /No root given/);
  assert.throws(() => checks.parseArgs(['--root=/a']), /No output directory given/);
  // An --only naming a step that does not exist is a typo that would otherwise
  // report a silently green gate, because nothing at all would run.
  assert.throws(() => checks.parseArgs(['--root=/a', '--out-dir=/b', '--only=lnt']), /Unknown step/);
});

test('the gate runs lint, typecheck, test and build, in that order', (t) => {
  const root = makeProject(t, {
    build: 'tsc -b', test: 'vitest', lint: 'eslint .', typecheck: 'tsc --noEmit',
  });
  const run = fakeRunner();
  const result = checks.runChecks({ root, outDir: outDirFor(t), run });
  assert.deepStrictEqual(result.steps.map((s) => s.step), ['lint', 'typecheck', 'test', 'build']);
  assert.deepStrictEqual(run.calls.map((c) => c.options.step), ['lint', 'typecheck', 'test', 'build']);
});

function commitAll(root, message) {
  const g = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (!fs.existsSync(path.join(root, '.git'))) {
    g('init', '-q');
    for (const [k, v] of [['user.email', 't@t.local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) g('config', k, v);
  }
  g('add', '-A');
  g('commit', '-q', '-m', message);
}

test('a green gate is reused for the same commit tree, and run again once the tree or the worktree changes', (t) => {
  const root = makeProject(t, { lint: 'eslint .', build: 'tsc -b' });
  commitAll(root, 'one');
  const run = fakeRunner();
  const first = checks.runChecks({ root, outDir: outDirFor(t), run, cache: true });
  // No test script: commit-worthy, never plain green - and as settled for one tree as green is.
  assert.strictEqual(first.gate, 'green-no-tests');
  assert.strictEqual(run.calls.length, 2);
  const second = checks.runChecks({ root, outDir: outDirFor(t), run, cache: true });
  assert.deepStrictEqual([second.gate, run.calls.length, Boolean(second.cached)], ['green-no-tests', 2, true]);
  assert.match(second.warnings.join(' '), /--cache=no/);
  fs.writeFileSync(path.join(root, 'a.txt'), 'x\n');
  const dirty = checks.runChecks({ root, outDir: outDirFor(t), run, cache: true });
  assert.deepStrictEqual([run.calls.length, Boolean(dirty.cached)], [4, false], 'an uncommitted change is never covered by a cached verdict');
  commitAll(root, 'two');
  checks.runChecks({ root, outDir: outDirFor(t), run, cache: true });
  assert.strictEqual(run.calls.length, 6, 'a new tree runs the gate');
  checks.runChecks({ root, outDir: outDirFor(t), run, cache: false });
  assert.strictEqual(run.calls.length, 8, 'cache off always runs');
});

test('a red gate and a partial pass are never reused', (t) => {
  const root = makeProject(t, { lint: 'eslint .', build: 'tsc -b' });
  commitAll(root, 'one');
  const red = fakeRunner({ build: { exitCode: 1, output: 'error TS1' } });
  checks.runChecks({ root, outDir: outDirFor(t), run: red, cache: true });
  checks.runChecks({ root, outDir: outDirFor(t), run: red, cache: true });
  assert.strictEqual(red.calls.length, 4);
  const run = fakeRunner();
  checks.runChecks({ root, outDir: outDirFor(t), run, cache: true, only: ['lint'] });
  checks.runChecks({ root, outDir: outDirFor(t), run, cache: true, only: ['lint'] });
  assert.strictEqual(run.calls.length, 2);
  assert.strictEqual(checks.parseArgs(['--root=/a', '--out-dir=/b']).cache, 'yes');
  assert.strictEqual(checks.parseArgs(['--root=/a', '--out-dir=/b', '--cache=no']).cache, 'no');
  assert.throws(() => checks.parseArgs(['--root=/a', '--out-dir=/b', '--cache=maybe']), /--cache/);
});

test('the labels are the fixed identifiers the commit message is built from', (t) => {
  const root = makeProject(t, { lint: 'eslint .', typecheck: 'tsc --noEmit', test: 'jest', build: 'vite build' });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner() });
  assert.deepStrictEqual(result.steps.map((s) => s.label), ['lint', 'typecheck', 'unit tests', 'build']);
});

test('typecheck falls back to the type-check spelling', (t) => {
  const root = makeProject(t, { 'type-check': 'tsc --noEmit' });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner() });
  const typecheck = stepNamed(result, 'typecheck');
  assert.strictEqual(typecheck.script, 'tsc --noEmit');
  assert.strictEqual(typecheck.status, 'passed');
  assert.match(typecheck.command, /type-check/);
});

test('a script the project does not have is skipped, never failed', (t) => {
  const root = makeProject(t, { lint: 'eslint .' });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner() });
  assert.strictEqual(stepNamed(result, 'lint').status, 'passed');
  for (const step of ['typecheck', 'test', 'build']) {
    assert.strictEqual(stepNamed(result, step).status, 'skipped', step);
    assert.match(stepNamed(result, step).reason, /has no .* script/);
  }
  // Nothing failed, and no unit test ran: the verdict says so instead of green.
  assert.strictEqual(result.gate, 'green-no-tests');
  assert.match(result.noTests, /no test:unit \(or test\) script/);
  assert.ok(result.warnings.some((w) => /No unit test ran/.test(w) && /checks\.json/.test(w)), result.warnings.join(' | '));
  assert.strictEqual(checks.exitCodeFor(result), 0);
});

test('a project with no package.json skips the whole gate rather than failing it', (t) => {
  const dir = fs.realpathSync(tempDir(t, 'fpc-bare-'));
  const run = fakeRunner();
  const result = checks.runChecks({ root: dir, outDir: outDirFor(t), run });
  assert.strictEqual(result.gate, 'skipped');
  assert.ok(result.steps.every((s) => s.status === 'skipped'));
  assert.strictEqual(run.calls.length, 0);
  assert.ok(result.warnings.some((w) => /no package\.json/i.test(w)), result.warnings.join(' | '));
});

test('a shell run still delivers every argument to the child', () => {
  // The gate spawns through a shell on Windows because npm, pnpm and yarn are .cmd
  // shims. With a shell the command LINE is what gets parsed, so the args travel joined
  // into it rather than as a separate array - Node deprecates the two together
  // (DEP0190). What must not change is that the child still receives them: a dropped
  // `--run` leaves a test runner watching, which is a hang, not a pass.
  const opts = { cwd: process.cwd(), env: process.env, timeoutMs: 30000 };
  const bare = checks.defaultRun('node', ['--version'], { ...opts, shell: false });
  assert.strictEqual(bare.exitCode, 0, bare.output);
  assert.match(bare.output.trim(), /^v\d+\./, 'without a shell the args array is spawned');

  const shelled = checks.defaultRun('node', ['--version'], { ...opts, shell: true });
  assert.strictEqual(shelled.exitCode, 0, shelled.output);
  assert.match(shelled.output.trim(), /^v\d+\./, 'with a shell the finished line is');

  // Two arguments, the second only reachable if the first was passed through.
  const flagged = checks.defaultRun('node', ['-p', '6*7'], { ...opts, shell: true });
  assert.strictEqual(flagged.exitCode, 0, flagged.output);
  assert.match(flagged.output, /42/, 'the flag and its value both reached the child');
});

test('a --only pass answers partial, never green - it never looked at the rest', (t) => {
  // The scenario the fixing agent is actually in: the full gate came back red on two
  // steps, it repaired one, and it re-runs just that one. Reporting green there sends it
  // straight to commit-and-push by its own decision table, with the unit suite still red.
  const scripts = { lint: 'eslint .', typecheck: 'tsc --noEmit', test: 'vitest', build: 'ng build' };
  const root = makeProject(t, scripts);
  const outDir = outDirFor(t);
  const red = checks.runChecks({ root, outDir, run: fakeRunner({ test: { exitCode: 1, output: '2 failing' }, build: { exitCode: 2, output: 'broke' } }) });
  assert.strictEqual(red.gate, 'red');

  const repaired = checks.runChecks({ root, outDir, only: ['build'], run: fakeRunner() });
  assert.strictEqual(repaired.gate, 'partial', 'nothing failed HERE is not the whole gate');
  assert.strictEqual(stepNamed(repaired, 'build').status, 'passed');
  assert.strictEqual(stepNamed(repaired, 'test').status, 'skipped');
  assert.strictEqual(checks.exitCodeFor(repaired), 0, 'nothing failed and the script ran, so it exits 0');

  // A --only pass whose step FAILS is still red: red outranks everything.
  const stillRed = checks.runChecks({ root, outDir, only: ['build'], run: fakeRunner({ build: { exitCode: 1, output: 'nope' } }) });
  assert.strictEqual(stillRed.gate, 'red');

  // --only naming every step IS a full pass, so it answers for the whole gate.
  const all = checks.runChecks({ root, outDir, only: ['lint', 'typecheck', 'test', 'build'], run: fakeRunner() });
  assert.strictEqual(all.gate, 'green', 'nothing was left unselected, so nothing is unanswered');
});

test('the gate is red when any step fails and green only when none does', (t) => {
  const scripts = { lint: 'eslint .', test: 'vitest' };
  const green = checks.runChecks({ root: makeProject(t, scripts), outDir: outDirFor(t), run: fakeRunner() });
  assert.strictEqual(green.gate, 'green');

  const red = checks.runChecks({
    root: makeProject(t, scripts),
    outDir: outDirFor(t),
    run: fakeRunner({ test: { exitCode: 1, output: '2 failing' } }),
  });
  assert.strictEqual(red.gate, 'red');
  assert.strictEqual(stepNamed(red, 'lint').status, 'passed');
  assert.strictEqual(stepNamed(red, 'test').status, 'failed');
  assert.strictEqual(stepNamed(red, 'test').exitCode, 1);
});

test('a red step does not stop the ones after it, so one pass sees every failure', (t) => {
  const root = makeProject(t, { lint: 'eslint .', test: 'vitest', build: 'vite build' });
  const run = fakeRunner({ lint: { exitCode: 1 } });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run });
  assert.deepStrictEqual(run.calls.map((c) => c.options.step), ['lint', 'test', 'build']);
  assert.strictEqual(stepNamed(result, 'build').status, 'passed');
});

test('a timeout is a failure, never a hang reported as a pass', (t) => {
  const root = makeProject(t, { test: 'vitest' });
  const result = checks.runChecks({
    root, outDir: outDirFor(t), run: fakeRunner({ test: { exitCode: null, timedOut: true } }),
  });
  const step = stepNamed(result, 'test');
  assert.strictEqual(step.status, 'failed');
  assert.strictEqual(step.timedOut, true);
  assert.match(step.reason, /timed out/i);
  assert.match(fs.readFileSync(step.errorsPath, 'utf8'), /^\(the command timed out after \d+ms/);
  // Not proven, not broken: its own verdict, and an exit code that is not green's.
  assert.strictEqual(result.gate, 'timeout');
  assert.strictEqual(checks.exitCodeFor(result), 1);
});

// A runner answering each call of one step from a list, in order; the last answer repeats.
function sequenceRunner(byStep) {
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    const list = byStep[options.step] || [{}];
    const answer = list[Math.min(calls.filter((c) => c.options.step === options.step).length - 1, list.length - 1)];
    return { exitCode: answer.exitCode === undefined ? 0 : answer.exitCode, timedOut: Boolean(answer.timedOut), output: answer.output || '', ...(answer.suspendedMs ? { suspendedMs: answer.suspendedMs } : {}) };
  };
  run.calls = calls;
  return run;
}

test('a step that times out is run once more with twice the limit before anything is reported', (t) => {
  const root = makeProject(t, { lint: 'eslint .', test: 'vitest', build: 'vite build' });
  const passes = sequenceRunner({ test: [{ exitCode: null, timedOut: true }, { exitCode: 0, output: 'Tests 3 passed' }] });
  const green = checks.runChecks({ root, outDir: outDirFor(t), run: passes, timeoutMs: 1000 });
  const testCalls = passes.calls.filter((c) => c.options.step === 'test');
  assert.deepStrictEqual(testCalls.map((c) => c.options.timeoutMs), [1000, 2000]);
  assert.strictEqual(green.gate, 'green');
  assert.match(stepNamed(green, 'test').rerun, /timed out after 1000ms; re-run once with 2000ms/);
  assert.match(green.warnings.join(' '), /unit tests step timed out after 1000ms; run once more with twice the time limit, it passed/);

  const twice = checks.runChecks({ root, outDir: outDirFor(t), run: sequenceRunner({ test: [{ exitCode: null, timedOut: true }] }), timeoutMs: 1000 });
  assert.strictEqual(twice.gate, 'timeout');
  assert.match(stepNamed(twice, 'test').reason, /^the command timed out after 1000ms, and its one re-run timed out after 2000ms$/);

  // A re-run that fails on the code is red like any failure, and a timeout beside a red step too.
  const code = checks.runChecks({ root, outDir: outDirFor(t), run: sequenceRunner({ test: [{ exitCode: null, timedOut: true }, { exitCode: 1, output: '1 failing' }] }), timeoutMs: 1000 });
  assert.strictEqual(code.gate, 'red');
  const mixed = checks.runChecks({ root, outDir: outDirFor(t), run: sequenceRunner({ lint: [{ exitCode: 1 }], test: [{ timedOut: true, exitCode: null }] }), timeoutMs: 1000 });
  assert.strictEqual(mixed.gate, 'red');
  // Nothing but a timeout is run twice.
  const red = sequenceRunner({ test: [{ exitCode: 1, output: '1 failing' }] });
  checks.runChecks({ root, outDir: outDirFor(t), run: red });
  assert.strictEqual(red.calls.filter((c) => c.options.step === 'test').length, 1);
});

test('a configured step that times out is run once more too, and a timeout verdict is never cached', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { build: { command: 'npx tsc -b' }, test: false } });
  commitAll(root, 'one');
  const run = sequenceRunner({ build: [{ exitCode: null, timedOut: true }] });
  const first = checks.runChecks({ root, outDir: outDirFor(t), run, cache: true, timeoutMs: 500 });
  assert.strictEqual(first.gate, 'timeout');
  assert.deepStrictEqual(run.calls.map((c) => c.options.timeoutMs), [500, 1000]);
  const second = checks.runChecks({ root, outDir: outDirFor(t), run, cache: true, timeoutMs: 500 });
  assert.strictEqual(second.cached, undefined, 'a timeout proves nothing about the tree');
  assert.strictEqual(run.calls.length, 4);
});

test('a typecheck that only timed out does not skip the tests and the build', (t) => {
  const root = makeProject(t, { typecheck: 'tsc --noEmit', test: 'vitest', build: 'vite build' });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run: sequenceRunner({ typecheck: [{ exitCode: null, timedOut: true }] }) });
  assert.deepStrictEqual(result.steps.map((s) => s.status), ['skipped', 'failed', 'passed', 'passed']);
  assert.strictEqual(result.gate, 'timeout');
});

test('a step the machine slept through is a timeout re-run once, and its reason says the machine slept', (t) => {
  const root = makeProject(t, { build: 'vite build' });
  // The wall clock: a 1,200 s limit, 2,800 s gone when the step comes back.
  let now = 0;
  const ticks = [0, 2800 * 1000, 2800 * 1000, 2800 * 1000 + 50];
  const clock = () => (ticks.length ? (now = ticks.shift()) : now);
  const run = sequenceRunner({ build: [{ exitCode: null, timedOut: true }, { exitCode: 0 }] });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run, timeoutMs: 1200 * 1000, clock });
  assert.strictEqual(stepNamed(result, 'build').status, 'passed');
  assert.deepStrictEqual(run.calls.map((c) => c.options.timeoutMs), [1200 * 1000, 2400 * 1000]);
  assert.match(stepNamed(result, 'build').rerun, /suspended \(asleep\)/);
  // The run measured the sleep itself, and the command failed after it: run once more.
  const slept = sequenceRunner({ build: [{ exitCode: 1, suspendedMs: 5 * 60 * 1000 }, { exitCode: null, timedOut: true }] });
  const twice = checks.runChecks({ root, outDir: outDirFor(t), run: slept, timeoutMs: 1000 });
  assert.strictEqual(slept.calls.length, 2);
  assert.strictEqual(twice.gate, 'timeout');
  assert.match(stepNamed(twice, 'build').reason, /^the command failed \(exit code 1\), and its one re-run timed out after 2000ms; the machine was suspended/);
  assert.strictEqual(checks.sleptThrough({ timedOut: true }, 1260 * 1000, 1200 * 1000), false, 'the kill and the reaper take a while');
  assert.strictEqual(checks.sleptThrough({ timedOut: true }, 1500 * 1000, 1200 * 1000), true);
});

test('an E2E run is never re-run by the gate', (t) => {
  const root = makeProject(t, {});
  const run = sequenceRunner({ e2e: [{ exitCode: null, timedOut: true }] });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run, only: ['e2e'], command: 'npx playwright test' });
  assert.strictEqual(run.calls.length, 1);
  assert.strictEqual(result.gate, 'timeout');
});

test('the test step carries the non-interactive flag its runner understands', (t) => {
  const cases = [
    ['vitest', ['--run']],
    ['vitest run --coverage', ['--run']],
    ['jest --coverage', ['--ci', '--watchAll=false', '--maxWorkers=2']],
    // A script that sets its own workers keeps them.
    ['jest --runInBand', ['--ci', '--watchAll=false']],
    ['jest --maxWorkers=2', ['--ci', '--watchAll=false']],
    ['ng test my-app', ['--watch=false']],
    ['karma start', ['--watch=false']],
    ['node --test', []],
  ];
  for (const [script, expected] of cases) {
    const run = fakeRunner();
    checks.runChecks({ root: makeProject(t, { test: script }), outDir: outDirFor(t), run });
    const call = run.calls.find((c) => c.options.step === 'test');
    const passed = call.args.slice(call.args.indexOf('--') + 1);
    assert.deepStrictEqual(expected.length ? passed : [], expected, script);
  }
});

test('only the test step gets watch flags; a lint script named like a runner does not', (t) => {
  const run = fakeRunner();
  checks.runChecks({ root: makeProject(t, { lint: 'vitest-eslint-plugin-check' }), outDir: outDirFor(t), run });
  const call = run.calls.find((c) => c.options.step === 'lint');
  assert.ok(!call.args.includes('--'), call.args.join(' '));
});

test('the command is built from the lockfile the project committed', (t) => {
  for (const [lockfile, manager] of [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['package-lock.json', 'npm']]) {
    const run = fakeRunner();
    const result = checks.runChecks({ root: makeProject(t, { lint: 'eslint .' }, lockfile), outDir: outDirFor(t), run });
    assert.strictEqual(result.packageManager, manager);
    assert.strictEqual(run.calls[0].command, manager);
    assert.deepStrictEqual(run.calls[0].args.slice(0, 2), ['run', 'lint']);
  }
  // No lockfile at all: npm is the fallback, because a script still has to be
  // runnable and refusing here would report a skipped gate for a working project.
  const run = fakeRunner();
  const result = checks.runChecks({ root: makeProject(t, { lint: 'eslint .' }, null), outDir: outDirFor(t), run });
  assert.strictEqual(result.packageManager, 'npm');
  assert.strictEqual(run.calls[0].command, 'npm');
});

test('every command runs in the worktree, non-interactively and without colour', (t) => {
  const root = makeProject(t, { lint: 'eslint .' });
  const run = fakeRunner();
  checks.runChecks({ root, outDir: outDirFor(t), run });
  const { options } = run.calls[0];
  assert.strictEqual(options.cwd, root);
  assert.strictEqual(options.env.CI, '1');
  assert.strictEqual(options.env.FORCE_COLOR, '0');
  assert.ok(options.timeoutMs > 0);
});

test('--only re-runs one step and leaves the others alone', (t) => {
  const root = makeProject(t, { lint: 'eslint .', test: 'vitest', build: 'vite build' });
  const outDir = outDirFor(t);
  checks.runChecks({ root, outDir, run: fakeRunner({ lint: { exitCode: 1, output: 'old lint output' } }) });

  const run = fakeRunner();
  const result = checks.runChecks({ root, outDir, only: ['lint'], run });
  assert.deepStrictEqual(run.calls.map((c) => c.options.step), ['lint']);
  assert.strictEqual(stepNamed(result, 'lint').status, 'passed');
  assert.strictEqual(stepNamed(result, 'test').status, 'skipped');
  assert.match(stepNamed(result, 'test').reason, /--only/);
  // The logs of the steps this run did not touch survive, because they are still
  // the current output of those steps.
  assert.ok(fs.existsSync(path.join(outDir, 'build.log')));
});

test('a full run clears the logs of a previous one instead of leaving stale output behind', (t) => {
  const outDir = outDirFor(t);
  checks.runChecks({ root: makeProject(t, { build: 'vite build' }), outDir, run: fakeRunner({ build: { output: 'stale' } }) });
  assert.ok(fs.existsSync(path.join(outDir, 'build.log')));

  checks.runChecks({ root: makeProject(t, { lint: 'eslint .' }), outDir, run: fakeRunner() });
  assert.ok(!fs.existsSync(path.join(outDir, 'build.log')));
  assert.ok(fs.existsSync(path.join(outDir, 'lint.log')));
});

test('each step writes its output to its own log, and the step points at it', (t) => {
  const root = makeProject(t, { lint: 'eslint .', test: 'vitest' });
  const outDir = outDirFor(t);
  const result = checks.runChecks({
    root, outDir, run: fakeRunner({ test: { exitCode: 1, output: 'FAIL src/a.spec.ts' } }),
  });
  const step = stepNamed(result, 'test');
  assert.strictEqual(step.logPath, path.join(outDir, 'test.log'));
  assert.match(fs.readFileSync(step.logPath, 'utf8'), /FAIL src\/a\.spec\.ts/);
  assert.strictEqual(step.truncated, false);
  // A passing step keeps its log too - for the user, who may want to see it. The
  // agent gets nothing to read there: a pass is its exit code.
  assert.ok(fs.existsSync(stepNamed(result, 'lint').logPath));
  assert.strictEqual(stepNamed(result, 'lint').errorsPath, null);
});

test('parseArgs takes one step\'s own command line, and only with that step named', () => {
  const args = checks.parseArgs(['--root=/a', '--out-dir=/b', '--only=test', '--command=npx vitest run src/a.spec.ts']);
  assert.strictEqual(args.command, 'npx vitest run src/a.spec.ts');
  assert.strictEqual(checks.parseArgs(['--root=/a', '--out-dir=/b']).command, null);
  // A line with no step would have no label, no log and no verdict of its own.
  assert.throws(() => checks.parseArgs(['--root=/a', '--out-dir=/b', '--command=go test ./...']), /--only/);
  assert.throws(() => checks.parseArgs(['--root=/a', '--out-dir=/b', '--only=test,build', '--command=go test ./...']), /--only/);
  assert.throws(() => checks.parseArgs(['--root=/a', '--out-dir=/b', '--only=test', '--command= ']), /empty/);
});

test('the unit-test step prefers test:unit, because test may run the e2e suite as well', (t) => {
  const root = makeProject(t, { test: 'npm run test:unit && playwright test', 'test:unit': 'vitest' });
  const run = fakeRunner();
  const result = checks.runChecks({ root, outDir: outDirFor(t), run });
  assert.strictEqual(stepNamed(result, 'test').script, 'vitest');
  assert.deepStrictEqual(run.calls.find((c) => c.options.step === 'test').args, ['run', 'test:unit', '--', '--run']);
});

const jestOutput = [
  '> x@1.0.0 test',
  '> jest',
  '',
  'PASS src/ok.spec.ts',
  '  ✓ handles an error gracefully (3 ms)',
  'FAIL src/foo.spec.ts',
  '  ● Foo › adds',
  '',
  '    expect(received).toBe(expected) // Object.is equality',
  '',
  '    Expected: 3',
  '    Received: 4',
  '',
  '      at Object.<anonymous> (src/foo.spec.ts:4:21)',
  '      at Promise.then.completed (node_modules/jest-circus/build/utils.js:298:28)',
  '',
  'Tests:       1 failed, 1 passed, 2 total',
  'npm error Lifecycle script `test` failed with error:',
  'npm error code 1',
].join('\n');

test('a failed step gets an excerpt of its failure lines alone, and the step points at it', (t) => {
  const root = makeProject(t, { lint: 'eslint .', test: 'jest' });
  const outDir = outDirFor(t);
  const result = checks.runChecks({ root, outDir, run: fakeRunner({ test: { exitCode: 1, output: jestOutput } }) });
  const step = stepNamed(result, 'test');
  assert.strictEqual(step.errorsPath, path.join(outDir, 'test.errors.log'));
  const excerpt = fs.readFileSync(step.errorsPath, 'utf8');
  // The head of the excerpt rides in the result: the first failures without opening the file.
  assert.ok(step.errorsHead && excerpt.startsWith(step.errorsHead.split('\n… (')[0]), 'errorsHead opens the excerpt');
  for (const kept of ['FAIL src/foo.spec.ts', '● Foo › adds', 'Received: 4', 'src/foo.spec.ts:4:21', 'Tests:       1 failed']) {
    assert.ok(excerpt.includes(kept), `${kept} is missing from:\n${excerpt}`);
  }
  // A passing test, the package manager's epilogue and a frame inside a dependency
  // are output, not failure.
  for (const dropped of ['PASS', 'handles an error', 'npm error', 'jest-circus', '> jest']) {
    assert.ok(!excerpt.includes(dropped), `${dropped} leaked into:\n${excerpt}`);
  }
  assert.strictEqual(stepNamed(result, 'lint').errorsPath, null);
  assert.ok(!fs.existsSync(path.join(outDir, 'lint.errors.log')));
});

test('a step that turns green drops the excerpt a red pass left, while a step not re-run keeps its own', (t) => {
  const root = makeProject(t, { lint: 'eslint .', test: 'vitest' });
  const outDir = outDirFor(t);
  checks.runChecks({
    root, outDir, run: fakeRunner({ lint: { exitCode: 1, output: 'x.js\n  1:1  error  bad  rule' }, test: { exitCode: 1, output: 'FAIL src/a.spec.ts' } }),
  });
  const result = checks.runChecks({ root, outDir, only: ['test'], run: fakeRunner() });
  assert.strictEqual(stepNamed(result, 'test').errorsPath, null);
  assert.ok(!fs.existsSync(path.join(outDir, 'test.errors.log')));
  // lint was not run again, so the excerpt of its last run is still the current one.
  assert.strictEqual(stepNamed(result, 'lint').errorsPath, path.join(outDir, 'lint.errors.log'));
});

test('a failed step that printed nothing says so rather than leaving an empty excerpt', (t) => {
  const root = makeProject(t, { build: 'vite build' });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner({ build: { exitCode: 1, output: '' } }) });
  assert.match(fs.readFileSync(stepNamed(result, 'build').errorsPath, 'utf8'), /printed nothing/);
});

// Asserts what an excerpt keeps and what it drops, printing it when either fails.
function assertExcerpt(output, kept, dropped) {
  const excerpt = checks.extractErrors(output);
  for (const text of kept) assert.ok(excerpt.includes(text), `${text} is missing from:\n${excerpt}`);
  for (const text of dropped) assert.ok(!excerpt.includes(text), `${text} leaked into:\n${excerpt}`);
  return excerpt;
}

test('the ESLint excerpt keeps the errors under their file and leaves a warnings-only file out', () => {
  assertExcerpt([
    '',
    '/w/src/a.js',
    "  1:10  error    'foo' is defined but never used  no-unused-vars",
    '  2:5   warning  Unexpected console statement      no-console',
    '',
    '/w/src/b.js',
    '  4:1  warning  Unexpected console statement  no-console',
    '',
    '✖ 3 problems (1 error, 2 warnings)',
  ].join('\n'), ['/w/src/a.js', "'foo' is defined but never used", '✖ 3 problems'], ['/w/src/b.js', 'Unexpected console']);
});

test('a Jest verbose ✕ line is kept however far down its file it sits', () => {
  const suites = [];
  for (let n = 1; n <= 24; n += 1) suites.push(`  suite ${n}`, `    ✓ passes ${n} (1 ms)`);
  assertExcerpt([
    'FAIL src/b.test.js',
    ...suites,
    '  suite 25',
    '    ✕ waits between tries (5 ms)',
    '',
    'Tests:       1 failed, 24 passed, 25 total',
  ].join('\n'), ['suite 25', '✕ waits between tries', 'Tests:'], ['passes 3']);
});

test('ESLint failing on --max-warnings makes the warnings the errors', () => {
  assertExcerpt([
    '/w/src/a.js',
    '  2:5  warning  Unexpected console statement  no-console',
    '',
    '✖ 1 problem (0 errors, 1 warning)',
    '',
    'ESLint found too many warnings (maximum: 0).',
  ].join('\n'), ['/w/src/a.js', 'Unexpected console statement', 'too many warnings'], []);
});

test('the esbuild excerpt keeps the location and the code frame under an error', () => {
  assertExcerpt([
    'Application bundle generation failed. [1.234 seconds]',
    '',
    "✘ [ERROR] TS2322: Type 'string' is not assignable to type 'number'. [plugin angular-compiler]",
    '',
    '    src/app/foo.component.ts:10:4:',
    "      10 │     this.x = 'a';",
    '         ╵     ~~~~~~',
    '',
  ].join('\n'), ['✘ [ERROR] TS2322', 'src/app/foo.component.ts:10:4:', "this.x = 'a';"], []);
});

test('the Karma excerpt keeps the failure and its own frame, and one state of the progress counter', () => {
  const karma = [
    'Chrome Headless 120.0.0.0 (Windows 10): Executed 11 of 41 SUCCESS (0.4 secs / 0.3 secs)',
    'Chrome Headless 120.0.0.0 (Windows 10) FooComponent should create FAILED',
    "\tTypeError: Cannot read properties of undefined (reading 'x')",
    '\t    at UserContext.apply (src/app/foo.component.spec.ts:20:5)',
    '\t    at _ZoneDelegate.invoke (node_modules/zone.js/fesm2015/zone.js:368:26)',
    '\t    at <Jasmine>',
    'Chrome Headless 120.0.0.0 (Windows 10): Executed 12 of 41 (1 FAILED) (0.5 secs / 0.4 secs)',
    'Chrome Headless 120.0.0.0 (Windows 10): Executed 13 of 41 (1 FAILED) (0.5 secs / 0.4 secs)',
    'Chrome Headless 120.0.0.0 (Windows 10): Executed 41 of 41 (1 FAILED) (1.2 secs / 1.1 secs)',
    'TOTAL: 1 FAILED, 40 SUCCESS',
  ].join('\n');
  assertExcerpt(karma,
    ['should create FAILED', 'TypeError: Cannot read properties', 'foo.component.spec.ts:20:5', 'Executed 41 of 41', 'TOTAL: 1 FAILED'],
    ['zone.js', '<Jasmine>', 'Executed 11 of 41', 'Executed 12 of 41', 'Executed 13 of 41']);
});

test('the Vitest excerpt reaches the location printed a paragraph below the message', () => {
  assertExcerpt([
    ' ✓ src/ok.spec.ts (3 tests) 4ms',
    ' ❯ src/foo.spec.ts (2 tests | 1 failed) 6ms',
    '   ✓ Foo > handles an error 1ms',
    '   × Foo > adds 3ms',
    '     → expected 4 to be 3 // Object.is equality',
    '',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  src/foo.spec.ts > Foo > adds',
    'AssertionError: expected 4 to be 3 // Object.is equality',
    '',
    '- Expected',
    '+ Received',
    '',
    '- 3',
    '+ 4',
    '',
    ' ❯ src/foo.spec.ts:11:15',
    "      9|   it('adds', () => {",
    '     10|     const result = add(2, 2);',
    '     11|     expect(result).toBe(3);',
    '       |               ^',
    '     12|   });',
    '',
    '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
    '',
    ' Test Files  1 failed | 1 passed (2)',
    '      Tests  1 failed | 4 passed (5)',
  ].join('\n'),
  ['× Foo > adds', '→ expected 4 to be 3', 'AssertionError', '+ 4', 'src/foo.spec.ts:11:15', 'expect(result).toBe(3);', 'Tests  1 failed'],
  ['src/ok.spec.ts', 'handles an error']);
});

test('what the console printed is not a failure, even when it says error', () => {
  assertExcerpt([
    'PASS src/a.spec.ts',
    '  ● Console',
    '',
    '    console.error',
    '      Error: connection failed',
    '',
    '      at log (src/a.ts:3:11)',
    '',
    'FAIL src/b.spec.ts',
    '  ● Console',
    '',
    '    console.warn',
    '      deprecated: failed to parse',
    '',
    '  ● B › works',
    '',
    '    TypeError: x is not a function',
    '',
    '      at Object.<anonymous> (src/b.spec.ts:5:3)',
  ].join('\n'),
  ['FAIL src/b.spec.ts', '● B › works', 'TypeError: x is not a function', 'src/b.spec.ts:5:3'],
  ['connection failed', 'deprecated', 'console.', 'src/a.ts']);
});

test('the package manager\'s lines stay in when they are the only failure there is', () => {
  assertExcerpt([
    'npm error Missing script: "test:unit"',
    'npm error',
    'npm error To see a list of scripts, run:',
    'npm error   npm run',
  ].join('\n'), ['Missing script: "test:unit"'], []);
});

test('output with no failure line in it is read through its tail, where every runner summarises', () => {
  const excerpt = checks.extractErrors(Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n'));
  assert.strictEqual(excerpt.split('\n').length, 40);
  assert.match(excerpt, /line 99$/);
  assert.doesNotMatch(excerpt, /line 59\b/);
});

test('a flood of errors is cut to the first ones and the count, and says so', () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `src/f${i}.ts(1,1): error TS2304: Cannot find name 'x${i}'.`);
  const excerpt = checks.extractErrors([...lines, '', 'Found 1000 errors in 1000 files.'].join('\n')).split('\n');
  assert.strictEqual(excerpt.length, 200);
  assert.match(excerpt[0], /src\/f0\.ts/);
  assert.ok(excerpt.some((line) => /more lines cut here/.test(line)));
  assert.strictEqual(excerpt[excerpt.length - 1], 'Found 1000 errors in 1000 files.');
});

test('the excerpt is what a terminal would have shown: no colour codes, a redrawn line in its last state', () => {
  const excerpt = assertExcerpt(
    '\u001b[31mFAIL\u001b[39m src/a.spec.ts\nExecuted 1 of 3\rExecuted 2 of 3\rExecuted 3 of 3 (1 FAILED)\r\nTOTAL: 1 FAILED',
    ['FAIL src/a.spec.ts', 'Executed 3 of 3 (1 FAILED)', 'TOTAL: 1 FAILED'], ['\u001b', 'Executed 1 of 3', 'Executed 2 of 3']);
  assert.ok(!excerpt.includes('\r'));
});

test('--command runs the caller\'s line as the one step, even where there is no package.json', (t) => {
  const dir = fs.realpathSync(tempDir(t, 'fpc-cmd-'));
  const outDir = outDirFor(t);
  const run = fakeRunner({ test: { exitCode: 1, output: '--- FAIL: TestAdd (0.00s)\n    math_test.go:9: expected 3, got 4\nFAIL' } });
  const result = checks.runChecks({ root: dir, outDir, only: ['test'], command: 'go test ./...', run });
  assert.strictEqual(run.calls.length, 1);
  assert.strictEqual(run.calls[0].command, 'go test ./...');
  assert.deepStrictEqual(run.calls[0].args, []);
  assert.strictEqual(run.calls[0].options.shell, true);
  const step = stepNamed(result, 'test');
  assert.strictEqual(step.command, 'go test ./...');
  assert.strictEqual(step.status, 'failed');
  assert.match(fs.readFileSync(step.errorsPath, 'utf8'), /math_test\.go:9: expected 3, got 4/);
  assert.strictEqual(result.gate, 'red');
  assert.deepStrictEqual(result.errors, []);
  assert.deepStrictEqual(result.warnings, []);
});

test('a --command line still gets the flag that stops its runner watching, unless it carries one', (t) => {
  const root = makeProject(t, { test: 'ng test', 'test:jest': 'jest' });
  const cases = [
    ['npx ng test --include=src/app/foo.spec.ts', 'npx ng test --include=src/app/foo.spec.ts --watch=false'],
    ['npx vitest run src/a.spec.ts --run', 'npx vitest run src/a.spec.ts --run'],
    ['npx jest src/foo.spec.ts', 'npx jest src/foo.spec.ts --ci --watchAll=false --maxWorkers=2'],
    ['npx ng test --watch=false', 'npx ng test --watch=false'],
    // A package.json script names its runner in the script, not in the line.
    ['npm test -- --include=src/app/foo.spec.ts', 'npm test -- --include=src/app/foo.spec.ts --watch=false'],
    ['npm run test:jest', 'npm run test:jest -- --ci --watchAll=false --maxWorkers=2'],
    ['go test ./...', 'go test ./...'],
  ];
  for (const [line, expected] of cases) {
    const run = fakeRunner();
    checks.runChecks({ root, outDir: outDirFor(t), only: ['test'], command: line, run });
    assert.strictEqual(run.calls[0].command, expected, line);
  }
});

test('the CLI runs a --command line for real and hands back its failures alone', (t) => {
  const dir = fs.realpathSync(tempDir(t, 'fpc-cli-cmd-'));
  const outDir = outDirFor(t);
  fs.writeFileSync(path.join(dir, 'suite.js'), [
    'console.log("PASS src/ok.spec.ts");',
    'console.log("FAIL src/foo.spec.ts");',
    'console.log("  \\u25cf Foo \\u203a adds");',
    'console.log("    Received: 4");',
    'process.exit(1);',
  ].join('\n'));
  let status = 0;
  let stdout = '';
  try {
    stdout = execFileSync(process.execPath, [
      path.join(__dirname, 'checks.cjs'), `--root=${dir}`, `--out-dir=${outDir}`, '--only=test', '--command=node suite.js',
    ], { encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    status = err.status;
    stdout = String(err.stdout || '');
  }
  assert.strictEqual(status, 1);
  const step = stepNamed(JSON.parse(stdout), 'test');
  assert.strictEqual(step.status, 'failed');
  assert.strictEqual(step.exitCode, 1);
  const excerpt = fs.readFileSync(step.errorsPath, 'utf8');
  assert.match(excerpt, /● Foo › adds/);
  assert.match(excerpt, /Received: 4/);
  assert.doesNotMatch(excerpt, /PASS/);
});

test('a huge log keeps its tail, where the failure summary is, and says it was cut', (t) => {
  const root = makeProject(t, { test: 'vitest' });
  const outDir = outDirFor(t);
  const output = `${'x'.repeat(400 * 1024)}\nTests: 3 failed\n`;
  const result = checks.runChecks({ root, outDir, run: fakeRunner({ test: { exitCode: 1, output } }) });
  const step = stepNamed(result, 'test');
  assert.strictEqual(step.truncated, true);
  const written = fs.readFileSync(step.logPath, 'utf8');
  assert.ok(written.length < output.length);
  assert.match(written, /Tests: 3 failed/);
  assert.match(written.split('\n')[0], /truncated/i);
});

test('exitCodeFor separates a red gate from a script that could not run at all', () => {
  assert.strictEqual(checks.exitCodeFor({ gate: 'green', errors: [] }), 0);
  assert.strictEqual(checks.exitCodeFor({ gate: 'skipped', errors: [] }), 0);
  assert.strictEqual(checks.exitCodeFor({ gate: 'red', errors: [] }), 1);
  assert.strictEqual(checks.exitCodeFor({ gate: 'skipped', errors: ['unreadable root'] }), 2);
});

test('an unreadable root is an error of the script, not a red gate', (t) => {
  const missing = path.join(fs.realpathSync(tempDir(t, 'fpc-gone-')), 'not-here');
  const result = checks.runChecks({ root: missing, outDir: outDirFor(t), run: fakeRunner() });
  assert.ok(result.errors.length > 0);
  assert.strictEqual(checks.exitCodeFor(result), 2);
});

test('a malformed package.json is an error, not a silently skipped gate', (t) => {
  const dir = fs.realpathSync(tempDir(t, 'fpc-bad-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{ "scripts": { "lint": }\n');
  const result = checks.runChecks({ root: dir, outDir: outDirFor(t), run: fakeRunner() });
  assert.ok(result.errors.some((e) => /package\.json/.test(e)), result.errors.join(' | '));
  assert.strictEqual(checks.exitCodeFor(result), 2);
});

test('the CLI prints one JSON object and exits on the gate, not on the last command', (t) => {
  const dir = fs.realpathSync(tempDir(t, 'fpc-cli-'));
  const outDir = outDirFor(t);
  const out = execFileSync(process.execPath, [
    path.join(__dirname, 'checks.cjs'), `--root=${dir}`, `--out-dir=${outDir}`,
  ], { encoding: 'utf8' });
  const parsed = JSON.parse(out);
  assert.strictEqual(parsed.gate, 'skipped');
  assert.strictEqual(parsed.root, dir);

  // A bad argument must not look like a green gate to the agent reading $?.
  const bad = { status: 0 };
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'checks.cjs'), '--nope'], { encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    bad.status = err.status;
    bad.stdout = String(err.stdout || '');
  }
  assert.strictEqual(bad.status, 2);
  assert.ok(JSON.parse(bad.stdout).errors.length > 0);
});

test('the real runner reports the exit code of the command it spawned', (t) => {
  const dir = fs.realpathSync(tempDir(t, 'fpc-real-'));
  const outDir = outDirFor(t);
  fs.mkdirSync(outDir, { recursive: true });
  const ok = checks.defaultRun(process.execPath, ['-e', 'console.log("hello"); process.exit(0)'], {
    cwd: dir, env: process.env, timeoutMs: 30000, step: 'lint',
  });
  assert.strictEqual(ok.exitCode, 0);
  assert.strictEqual(ok.timedOut, false);
  assert.match(ok.output, /hello/);

  const bad = checks.defaultRun(process.execPath, ['-e', 'console.error("boom"); process.exit(3)'], {
    cwd: dir, env: process.env, timeoutMs: 30000, step: 'test',
  });
  assert.strictEqual(bad.exitCode, 3);
  assert.match(bad.output, /boom/);
});

test('reapTree refuses to act under a pid that is still alive', (t) => {
  // The reaper walks the parent chain from the pid spawnSync handed back, which by
  // then is dead. If something LIVE holds that pid, Windows has reused it and the
  // children under it belong to a stranger. An orphan left running is bad; killing
  // somebody else process is worse, so the answer there is to do nothing at all.
  // This guard is the whole safety of the feature, which is why it is tested first.
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { windowsHide: true });
  t.after(() => child.kill());
  assert.deepStrictEqual(checks.reapTree(process.pid), [], 'a live pid is refused');
  assert.strictEqual(child.exitCode, null, 'and nothing under it was touched');
  assert.deepStrictEqual(checks.reapTree(0), [], 'a pid that cannot exist reaps nothing');
});

test('a timed-out command does not leave its runner running', { skip: process.platform !== 'win32' }, (t) => {
  // This suite spawns no package manager on purpose - offline and fast. This one test
  // spawns a real process anyway, because a reaper proved against a stub is worth
  // nothing: the whole defect was that spawnSync reports a kill it did not perform.
  // What it costs is about two seconds, and what it buys is the only evidence there is.
  const dir = fs.realpathSync(tempDir(t, 'fpc-reap-'));
  const marker = path.join(dir, 'alive.txt');
  fs.writeFileSync(path.join(dir, 'runner.js'),
    `require("fs").writeFileSync(${JSON.stringify(marker)}, String(process.pid));`
    + 'setTimeout(() => {}, 60000);');

  const outcome = checks.defaultRun(`node "${path.join(dir, 'runner.js')}"`, [],
    { cwd: dir, env: process.env, timeoutMs: 2000, shell: true });
  assert.ok(outcome.timedOut, 'the command was cut off by the timeout');

  const pid = Number(fs.readFileSync(marker, 'utf8').trim());
  assert.ok(Number.isFinite(pid), 'the runner reported its pid');
  assert.ok(outcome.orphans.includes(pid), `reaped ${JSON.stringify(outcome.orphans)}, runner was ${pid}`);

  // Get-Process exits non-zero when the id is gone, so the throw IS the answer here.
  let alive;
  try {
    alive = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id`],
      { encoding: 'utf8' }).trim();
  } catch {
    alive = '';
  }
  assert.notStrictEqual(alive, String(pid), 'the runner is gone, not merely reported as gone');
});


test('e2e runs only as a --command step: its own verdict and errors, never part of the gate', (t) => {
  const root = makeProject(t, { lint: 'eslint .', test: 'jest' });
  assert.throws(() => checks.parseArgs(['--root=r', '--out-dir=o', '--only=e2e']), /Unknown step in --only: e2e/, 'without a command line');
  const args = checks.parseArgs(['--root=r', '--out-dir=o', '--only=e2e', '--command=node cli.js test', '--env=NODE_PATH=/x/node_modules', '--env=E2E_TEST_DIR=/s/e2e']);
  assert.deepStrictEqual(args.env, { NODE_PATH: '/x/node_modules', E2E_TEST_DIR: '/s/e2e' });
  const run = fakeRunner({ e2e: { exitCode: 1, output: '  ✓  1 ok\n  ✘  2 [chromium] › a.spec.ts:9:1 › adds item\n\n    Error: expected "x"\n' } });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run, only: ['e2e'], command: 'node cli.js test', env: args.env });
  assert.deepStrictEqual(result.steps.map((s) => [s.step, s.label, s.status]), [['e2e', 'e2e', 'failed']]);
  assert.strictEqual(result.gate, 'red');
  assert.strictEqual(run.calls[0].options.env.NODE_PATH, '/x/node_modules');
  const errors = fs.readFileSync(result.steps[0].errorsPath, 'utf8');
  assert.match(errors, /adds item/);
  assert.doesNotMatch(errors, /✓/, 'a passing test never reaches the agent');
  const green = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner(), only: ['e2e'], command: 'node cli.js test' });
  assert.strictEqual(green.gate, 'green');
  const gate = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner() });
  assert.ok(!gate.steps.some((s) => s.step === 'e2e'), 'a full gate pass never runs e2e');
});

test('a Jest of 29 or later also recycles a worker that holds more than 1 GB', (t) => {
  const root = makeProject(t, { test: 'jest' });
  fs.mkdirSync(path.join(root, 'node_modules', 'jest'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'jest', 'package.json'), JSON.stringify({ version: '29.7.0' }));
  assert.strictEqual(checks.jestMajorOf(root), 29);
  const run = fakeRunner();
  checks.runChecks({ root, outDir: outDirFor(t), run });
  const call = run.calls.find((c) => c.options.step === 'test');
  assert.deepStrictEqual(call.args.slice(call.args.indexOf('--') + 1),
    ['--ci', '--watchAll=false', '--maxWorkers=2', '--workerIdleMemoryLimit=1GB']);
  // A Jest too old for the flag would refuse to start with it.
  assert.deepStrictEqual(checks.extraArgsFor('test', 'jest', 27), ['--ci', '--watchAll=false', '--maxWorkers=2']);
});

test('--auth-file hands the login to the command as env vars and never prints it', (t) => {
  const root = makeProject(t, {});
  const authFile = path.join(fs.realpathSync(tempDir(t, 'fpc-auth-')), 'auth.json');
  fs.writeFileSync(authFile, JSON.stringify({ login: 'admin@example.com', password: 's3cret!' }));
  assert.strictEqual(checks.parseArgs(['--root=/a', '--out-dir=/b', `--auth-file=${authFile}`]).authFile, authFile);
  const run = fakeRunner();
  const result = checks.runChecks({ root, outDir: outDirFor(t), only: ['e2e'], command: 'node e2e.js', authFile, run });
  assert.strictEqual(run.calls[0].options.env.E2E_LOGIN, 'admin@example.com');
  assert.strictEqual(run.calls[0].options.env.E2E_PASSWORD, 's3cret!');
  assert.ok(!JSON.stringify(result).includes('s3cret!'), 'the result never carries the password');
  fs.writeFileSync(authFile, '{"login":"admin","password":"s3cret!"');
  const broken = checks.runChecks({ root, outDir: outDirFor(t), only: ['e2e'], command: 'node e2e.js', authFile, run: fakeRunner() });
  assert.match(broken.errors[0], /not readable JSON/);
  assert.ok(!JSON.stringify(broken).includes('s3cret!'), 'not even when the file is broken');
});

test('precommit runs lint-staged without its backup stash, else the hook itself, else nothing', (t) => {
  const withConfig = makeProject(t, {});
  const pkg = JSON.parse(fs.readFileSync(path.join(withConfig, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(withConfig, 'package.json'), JSON.stringify({ ...pkg, 'lint-staged': { '*.ts': 'eslint --fix' } }));
  assert.strictEqual(checks.precommitCommandFor(withConfig), 'npx --no-install lint-staged --no-stash --concurrent false');
  const run = fakeRunner({ precommit: { exitCode: 1, output: '✖ eslint --fix:\nsrc/a.ts\n  4:1  error  restricted import' } });
  const result = checks.runChecks({ root: withConfig, outDir: outDirFor(t), only: ['precommit'], run });
  assert.strictEqual(run.calls[0].command, 'npx --no-install lint-staged --no-stash --concurrent false');
  assert.strictEqual(stepNamed(result, 'precommit').status, 'failed');
  assert.strictEqual(result.gate, 'red');

  const bare = makeProject(t, {});
  const hookDir = path.join(bare, 'hooks');
  fs.mkdirSync(hookDir);
  fs.writeFileSync(path.join(hookDir, 'pre-commit'), '#!/bin/sh\nexit 0\n');
  const git = () => ({ status: 0, stdout: 'hooks/pre-commit\n' });
  assert.strictEqual(checks.precommitCommandFor(bare, git), 'git hook run pre-commit');
  const none = checks.runChecks({ root: makeProject(t, {}), outDir: outDirFor(t), only: ['precommit'],
    precommitCommand: () => null, run: fakeRunner() });
  assert.strictEqual(stepNamed(none, 'precommit').status, 'skipped');
  assert.deepStrictEqual(checks.parseArgs(['--root=/a', '--out-dir=/b', '--only=precommit']).only, ['precommit']);
});

const coldStart = '✖ eslint_d --fix --config projects/dpx/eslint.config.mjs "a.ts":\neslint_d: Failed to start daemon – Error: Timed out waiting for config\n[FAILED] prettier --write [SIGKILL]\nhusky - pre-commit hook exited with code 1 (error)\n';

test('the pre-commit hook\'s lint daemon failing to start is retried once, after a restart', (t) => {
  const root = makeProject(t, {});
  const restarts = [];
  const restartLintDaemon = (at) => { restarts.push(at); return true; };
  const run = sequenceRunner({ precommit: [{ exitCode: 1, output: coldStart }, { exitCode: 0 }] });
  const ok = checks.runChecks({ root, outDir: outDirFor(t), only: ['precommit'], precommitCommand: () => 'npx lint-staged', restartLintDaemon, run });
  assert.deepStrictEqual([run.calls.length, restarts, stepNamed(ok, 'precommit').status], [2, [root], 'passed']);
  assert.match(ok.warnings.join(' '), /eslint_d daemon failed to start; restarted, the hook ran once more/);

  const down = checks.runChecks({ root, outDir: outDirFor(t), only: ['precommit'], precommitCommand: () => 'npx lint-staged', restartLintDaemon,
    run: sequenceRunner({ precommit: [{ exitCode: 1, output: coldStart }] }) });
  const step = stepNamed(down, 'precommit');
  // What it is, never a lint error of the code: the timeout verdict, and the daemon named.
  assert.deepStrictEqual([step.status, step.timedOut, step.lintDaemon, down.gate], ['failed', true, true, 'timeout']);
  assert.match(step.reason, /eslint_d's daemon did not start in time .* no lint error of the code/);
  assert.match(fs.readFileSync(step.errorsPath, 'utf8'), /^\(eslint_d's daemon did not start in time/);

  // Any other failure of the hook runs once.
  const lint = sequenceRunner({ precommit: [{ exitCode: 1, output: 'src/a.ts\n  4:1  error  restricted import' }] });
  const red = checks.runChecks({ root, outDir: outDirFor(t), only: ['precommit'], precommitCommand: () => 'npx lint-staged', restartLintDaemon, run: lint });
  assert.deepStrictEqual([lint.calls.length, red.gate], [1, 'red']);
  // Fixed on the first retry, then failing on the code: red.
  const thenCode = checks.runChecks({ root, outDir: outDirFor(t), only: ['precommit'], precommitCommand: () => 'npx lint-staged', restartLintDaemon,
    run: sequenceRunner({ precommit: [{ exitCode: 1, output: coldStart }, { exitCode: 1, output: 'src/a.ts\n  4:1  error  x' }] }) });
  assert.strictEqual(thenCode.gate, 'red');
});

test('restartLintDaemon runs the project\'s eslint_d restart, and does nothing without one', (t) => {
  const root = makeProject(t, {});
  const run = fakeRunner();
  assert.strictEqual(checks.restartLintDaemon(root, { run }), false);
  assert.strictEqual(run.calls.length, 0);
  fs.mkdirSync(path.join(root, 'node_modules', 'eslint_d', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'eslint_d', 'package.json'), JSON.stringify({ bin: { eslint_d: 'bin/eslint_d.js' } }));
  assert.strictEqual(checks.restartLintDaemon(root, { run }), true);
  assert.deepStrictEqual([run.calls[0].command, run.calls[0].args, run.calls[0].options.cwd], [process.execPath, [path.join(root, 'node_modules', 'eslint_d', 'bin', 'eslint_d.js'), 'restart'], root]);
  assert.ok(!checks.lintDaemonColdStart.test('eslint_d: Failed to start daemon – Error: spawn EPERM'), 'only the config wait');
});

// The project's own gate, when its package.json scripts are not it: dpx has `test:dpx` and a
// `build` of three apps, so the gate of 2026-11-03 ran three builds per pass and no test at all.
function configure(root, config) {
  fs.mkdirSync(path.join(root, '.claude', 'doh'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'doh', 'checks.json'), JSON.stringify(config));
}

test('a checks.json gate runs its own commands on the changed files its patterns pick', (t) => {
  const root = makeProject(t, { build: 'ng build a && ng build b', test: 'ng test' });
  configure(root, {
    steps: {
      lint: { command: 'npx ng lint app --lint-file-patterns {files}', files: '\\.(ts|html)$' },
      test: [
        { command: 'npx jest --config app/jest.config.ts --findRelatedTests {files}', files: '^app/.*\\.ts$' },
        { command: 'npx jest --config lib/jest.config.ts --findRelatedTests {files}', files: '^lib/.*\\.ts$' },
      ],
      build: false,
    },
  });
  const run = fakeRunner();
  const result = checks.runChecks({ root, outDir: outDirFor(t), run, changedFiles: ['app/a.ts', 'app/b.html', 'README.md'] });
  assert.deepStrictEqual(result.steps.map((s) => [s.step, s.status]), [['lint', 'passed'], ['typecheck', 'skipped'], ['test', 'passed'], ['build', 'skipped']]);
  assert.deepStrictEqual(run.calls.map((c) => c.options.step), ['lint', 'test']);
  assert.strictEqual(run.calls[0].command, 'npx ng lint app --lint-file-patterns app/a.ts app/b.html');
  assert.match(run.calls[1].command, /^npx jest --config app\/jest\.config\.ts --findRelatedTests app\/a\.ts --ci --watchAll=false/);
  assert.match(stepNamed(result, 'typecheck').reason, /not configured in .*checks\.json/);
  assert.match(stepNamed(result, 'build').reason, /turned off in .*checks\.json/);
  assert.ok(result.gateSource.endsWith('checks.json'));
  assert.strictEqual(result.gate, 'green');
});

test('a configured step with no changed file it covers is skipped, and one without the list cannot run', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { test: { command: 'npx jest --findRelatedTests {files}', files: '\\.ts$' }, build: { command: 'npx ng build app', files: '^app/' } } });
  const run = fakeRunner();
  const none = checks.runChecks({ root, outDir: outDirFor(t), run, changedFiles: ['docs/x.md'] });
  assert.match(stepNamed(none, 'test').reason, /no changed file matches/);
  assert.strictEqual(stepNamed(none, 'build').status, 'skipped');
  assert.strictEqual(none.gate, 'skipped');
  const unknown = checks.runChecks({ root, outDir: outDirFor(t), run });
  assert.match(stepNamed(unknown, 'test').reason, /--changed-since/);
  assert.strictEqual(stepNamed(unknown, 'build').status, 'passed', 'a command without {files} runs when the changed files are unknown');
});

test('a misspelled gate step in checks.json stops the gate instead of leaving a step out', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { tests: { command: 'npx jest' } } });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner(), changedFiles: [] });
  assert.match(result.errors.join(' '), /Unknown gate step "tests"/);
  assert.strictEqual(checks.exitCodeFor(result), 2);
});

test('package.json "doh.checks" configures the gate when there is no checks.json', (t) => {
  const root = fs.realpathSync(tempDir(t, 'fpc-checks-pkg-'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'x' }, doh: { checks: { steps: { typecheck: { command: 'npx tsc --noEmit' } } } } }));
  const run = fakeRunner();
  const result = checks.runChecks({ root, outDir: outDirFor(t), run, changedFiles: [] });
  assert.deepStrictEqual(run.calls.map((c) => c.command), ['npx tsc --noEmit']);
  assert.strictEqual(result.gateSource, 'package.json#doh.checks');
});

// `.claude/` is gitignored on most projects, so a worktree checked out before the config was
// written - or by a caller that copies nothing - has no checks.json of its own.
test('a worktree without a checks.json reads the one of the main checkout', (t) => {
  const main = fs.realpathSync(tempDir(t, 'fpc-main-'));
  const git = (...args) => execFileSync('git', ['-C', main, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t.local');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(main, '.gitignore'), '.claude/\n');
  fs.writeFileSync(path.join(main, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'x' } }));
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const tree = path.join(fs.realpathSync(tempDir(t, 'fpc-trees-')), 'wt');
  git('worktree', 'add', '-q', '-b', 'feat', tree);
  t.after(() => { try { git('worktree', 'remove', '--force', tree); } catch { /* the temp dir goes anyway */ } });
  configure(main, { steps: { test: { command: 'npx jest --ci' }, build: false } });

  const gate = checks.gateConfigOf(tree, {});
  assert.ok(gate && !gate.error, 'the main checkout\'s config is found');
  // Compared as the file system spells them: a temp dir may come back in its 8.3 form.
  const real = (p) => fs.realpathSync.native(p);
  assert.strictEqual(real(gate.source), real(path.join(main, '.claude', 'doh', 'checks.json')));
  const run = fakeRunner();
  const result = checks.runChecks({ root: tree, outDir: outDirFor(t), run, changedFiles: [] });
  assert.strictEqual(run.calls.length, 1);
  assert.match(run.calls[0].command, /^npx jest --ci/, 'the gate runs the command of the main checkout');
  assert.strictEqual(real(result.gateSource), real(path.join(main, '.claude', 'doh', 'checks.json')));
  // The worktree's own copy still wins, and the main checkout itself is not asked twice.
  configure(tree, { steps: { test: { command: 'npx vitest run' } } });
  assert.strictEqual(real(checks.gateConfigOf(tree, {}).source), real(path.join(tree, '.claude', 'doh', 'checks.json')));
  fs.rmSync(path.join(main, '.claude'), { recursive: true });
  assert.strictEqual(checks.gateConfigOf(main, {}), null);
});

// cmd.exe refuses a line past 8,191 characters, and the 66 paths of one pull request reach it.
test('expandFiles cuts a long file list into command lines under the limit and quotes what needs it', () => {
  const lines = checks.expandFiles('run {files} --flag', ['a.ts', 'b c.ts', 'd.ts', 'e.ts'], 26);
  assert.deepStrictEqual(lines, ['run a.ts "b c.ts" --flag', 'run d.ts e.ts --flag']);
  assert.ok(lines.every((line) => line.length <= 26));
});

test('changedFilesOf lists what the branch and the tree changed since a ref, deletions left out', (t) => {
  const dir = fs.realpathSync(tempDir(t, 'fpc-changed-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t.local');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
  for (const f of ['keep.ts', 'gone.ts', 'edit.ts']) fs.writeFileSync(path.join(dir, f), f);
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  git('switch', '-q', '-c', 'feat');
  fs.writeFileSync(path.join(dir, 'committed.ts'), 'x');
  fs.rmSync(path.join(dir, 'gone.ts'));
  git('add', '-A');
  git('commit', '-q', '-m', 'feat');
  fs.writeFileSync(path.join(dir, 'edit.ts'), 'edited');
  fs.writeFileSync(path.join(dir, 'new.ts'), 'untracked');
  assert.deepStrictEqual(checks.changedFilesOf(dir, 'main'), ['committed.ts', 'edit.ts', 'new.ts']);
  assert.strictEqual(checks.changedFilesOf(dir, 'no-such-ref'), null);
});

// Five agents ran five three-app builds at once, and a grep over en.json took two minutes.
test('acquireSlot waits for a free slot and takes over one whose owner is gone', (t) => {
  const dir = fs.realpathSync(tempDir(t, 'fpc-slots-'));
  const first = checks.acquireSlot(1, { dir });
  let slept = 0;
  const second = checks.acquireSlot(1, { dir, sleep: () => { slept += 1; first.release(); } });
  assert.strictEqual(slept, 1);
  second.release();
  fs.mkdirSync(path.join(dir, 'slot-0'));
  fs.writeFileSync(path.join(dir, 'slot-0', 'owner.json'), JSON.stringify({ pid: 999999, at: Date.now() }));
  const third = checks.acquireSlot(1, { dir, alive: () => false, sleep: () => { throw new Error('must not wait'); } });
  third.release();
  assert.strictEqual(checks.acquireSlot(0, { dir }).waitedMs, 0, 'no limit, no slot');
});

// A free slot says nothing about memory: three Angular builds on two free slots and 700 MB left
// is how a step "times out" and a machine goes to swap (2026-12, gates of 434/803/597 s side by side).
test('a second heavy step waits for memory while another one runs, and never when it would run alone', (t) => {
  const dir = fs.realpathSync(tempDir(t, 'fpc-slots-mem-'));
  // Alone on the machine: low memory holds nothing back.
  const first = checks.acquireSlot(2, { dir, minFreeMb: 1024, freeMem: () => 100 * 1048576, sleep: () => { throw new Error('must not wait'); } });
  const mb = [300, 500, 4096];
  let sleeps = 0;
  const second = checks.acquireSlot(2, { dir, minFreeMb: 1024, freeMem: () => (mb[sleeps] || 4096) * 1048576, sleep: () => { sleeps += 1; } });
  assert.strictEqual(sleeps, 2, 'waited until memory came back');
  second.release();
  // Memory that never comes back holds a step for a while, not for ever.
  let clock = 1000;
  const third = checks.acquireSlot(2, { dir, minFreeMb: 1024, freeMem: () => 1, now: () => clock, sleep: () => { clock += 60 * 1000; }, memWaitMs: 5 * 60 * 1000 });
  assert.strictEqual(third.waitedMs, 5 * 60 * 1000);
  third.release();
  const off = checks.acquireSlot(2, { dir, freeMem: () => 1, sleep: () => { throw new Error('must not wait'); } });
  off.release();
  first.release();
});

// Three passes of one fix agent ran lint, the typecheck and the build three times over a tree in
// which only a spec had changed between them (gates of 434, 803 and 597 s, 2026-12).
test('a configured step that passed on this very tree with this very command is not run again', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { lint: { command: 'npx eslint .' }, typecheck: { command: 'npx tsc --noEmit' }, test: { command: 'npx jest' }, build: { command: 'npx ng build' } } });
  commitAll(root, 'one');
  // An agent's pass runs on uncommitted work: the key is the worktree as it stands, not HEAD.
  fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
  const red = fakeRunner({ test: { exitCode: 1, output: 'FAIL a.spec.ts' } });
  const first = checks.runChecks({ root, outDir: outDirFor(t), run: red, cache: true, changedFiles: ['a.ts'] });
  assert.deepStrictEqual(red.calls.map((c) => c.options.step), ['lint', 'typecheck', 'test', 'build']);
  assert.strictEqual(first.gate, 'red');
  const green = fakeRunner();
  const second = checks.runChecks({ root, outDir: outDirFor(t), run: green, cache: true, changedFiles: ['a.ts'] });
  assert.deepStrictEqual(green.calls.map((c) => c.options.step), ['test'], 'only the step that was red runs again');
  assert.deepStrictEqual(second.steps.map((s) => [s.step, s.status, Boolean(s.cached)]), [['lint', 'passed', true], ['typecheck', 'passed', true], ['test', 'passed', false], ['build', 'passed', true]]);
  assert.match(stepNamed(second, 'build').reason, /passed on this same tree .*--cache=no/);
  assert.strictEqual(stepNamed(second, 'build').command, 'npx ng build');
  assert.strictEqual(second.gate, 'green');
  fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 2;\n');
  const changed = fakeRunner();
  checks.runChecks({ root, outDir: outDirFor(t), run: changed, cache: true, changedFiles: ['a.ts'] });
  assert.strictEqual(changed.calls.length, 4, 'another tree: every step runs');
  const off = fakeRunner();
  checks.runChecks({ root, outDir: outDirFor(t), run: off, cache: false, changedFiles: ['a.ts'] });
  assert.strictEqual(off.calls.length, 4, '--cache=no runs every step');
});

test('a step is kept only when the tree it ran on is the tree still there, and a test step that ran no test is never kept', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { lint: { command: 'npx eslint .' }, test: { command: 'npx jest' }, typecheck: false, build: false } });
  commitAll(root, 'one');
  // The agent edits while the gate runs: what lint read is no tree anybody can name.
  const editing = (command, args, options) => {
    if (options.step === 'lint') fs.writeFileSync(path.join(root, 'late.ts'), `// ${Date.now()}\n`);
    return { exitCode: 0, timedOut: false, output: options.step === 'test' ? 'No tests found, exiting with code 0' : '' };
  };
  checks.runChecks({ root, outDir: outDirFor(t), run: editing, cache: true, changedFiles: ['a.ts'] });
  const again = fakeRunner({ test: { output: 'Tests: 3 passed, 3 total' } });
  checks.runChecks({ root, outDir: outDirFor(t), run: again, cache: true, changedFiles: ['a.ts'] });
  assert.deepStrictEqual(again.calls.map((c) => c.options.step), ['lint', 'test']);
});

test('the result file is written whole, so a waiting agent never reads half of it', (t) => {
  const file = path.join(fs.realpathSync(tempDir(t, 'fpc-result-')), 'gate-1.json');
  checks.writeResultFile(file, { gate: 'green', steps: [] });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { gate: 'green', steps: [] });
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['gate-1.json']);
  const args = checks.parseArgs(['--root=/a', '--out-dir=/b', '--changed-since=origin/main', '--result-file=/b/gate-1.json', '--slots=3']);
  assert.deepStrictEqual([args.changedSince, args.resultFile, args.slots], ['origin/main', '/b/gate-1.json', 3]);
});

// A base the worktree never fetched would list no changed file, and every configured step would
// come back skipped - a gate that answers "nothing to run" for a pull request it never looked at.
test('a --changed-since the repository cannot resolve stops a configured gate', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { test: { command: 'npx jest --findRelatedTests {files}' } } });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner(), changedSince: 'origin/nope' });
  assert.match(result.errors.join(' '), /origin\/nope/);
  assert.strictEqual(checks.exitCodeFor(result), 2);
});

// 2026-11-16: part-4's typecheck failed after 43 s and jest still ran for 943 s, holding a slot
// three other agents' gates waited six minutes for. The tests and the build compile the same code.
test('a red typecheck skips the tests and the build, unless --keep-going asks for every step', (t) => {
  const root = makeProject(t, { lint: 'eslint .', typecheck: 'tsc --noEmit', test: 'vitest', build: 'vite build' });
  const run = fakeRunner({ typecheck: { exitCode: 2, output: 'src/a.ts(1,1): error TS2307' } });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run });
  assert.deepStrictEqual(run.calls.map((c) => c.options.step), ['lint', 'typecheck']);
  for (const step of ['test', 'build']) {
    assert.strictEqual(stepNamed(result, step).status, 'skipped');
    assert.match(stepNamed(result, step).reason, /typecheck is red/);
  }
  assert.strictEqual(result.gate, 'red');
  const every = fakeRunner({ typecheck: { exitCode: 2 } });
  checks.runChecks({ root, outDir: outDirFor(t), run: every, keepGoing: true });
  assert.deepStrictEqual(every.calls.map((c) => c.options.step), ['lint', 'typecheck', 'test', 'build']);
  assert.strictEqual(checks.parseArgs(['--root=/a', '--out-dir=/b', '--keep-going=yes']).keepGoing, true);
});

test('a red typecheck of a checks.json gate skips its configured tests and build too', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { typecheck: { command: 'npx tsc --noEmit' }, test: { command: 'npx jest --findRelatedTests {files}' }, build: { command: 'npx ng build app' } } });
  const run = fakeRunner({ typecheck: { exitCode: 1 } });
  const result = checks.runChecks({ root, outDir: outDirFor(t), run, changedFiles: ['app/a.ts'] });
  assert.deepStrictEqual(run.calls.map((c) => c.options.step), ['typecheck']);
  assert.match(stepNamed(result, 'test').reason, /typecheck is red/);
});

function gitProject(t, files) {
  const dir = fs.realpathSync(tempDir(t, 'fpc-near-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t.local');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  return dir;
}

// A pass in the middle of a fix needs the specs of what it touched, not every suite that imports a
// shared mock: part-4's related tests took 494 s on a green tree (2026-11-16).
test('nearSpecsOf picks the changed specs, the specs named after a changed file and the specs importing it', (t) => {
  const root = gitProject(t, {
    'app/x/a.service.ts': 'export const a = 1;\n',
    'app/x/tests/a.service.spec.ts': "import { a } from '../a.service';\n",
    'app/x/tests/a.service.extra.spec.ts': "import { a } from '../a.service';\n",
    'app/y/b.component.ts': "import { a } from '../x/a.service';\n",
    'app/y/b.component.spec.ts': "import { a } from '../x/a.service';\n",
    'app/z/c.spec.ts': "import { c } from './c';\n",
    'app/q/d.spec.ts': 'it("d", () => {});\n',
    'app/m/model.ts': 'export type M = 1;\n',
  });
  const near = checks.nearSpecsOf(root, ['app/x/a.service.ts', 'app/q/d.spec.ts', 'app/m/model.ts']);
  assert.deepStrictEqual(near, ['app/q/d.spec.ts', 'app/x/tests/a.service.extra.spec.ts', 'app/x/tests/a.service.spec.ts', 'app/y/b.component.spec.ts']);
});

test('--tests=near hands the test step the specs near the change, and skips it when there are none', (t) => {
  const root = gitProject(t, {
    'app/x/a.service.ts': 'export const a = 1;\n',
    'app/x/a.service.spec.ts': "import { a } from './a.service';\n",
    'app/m/model.ts': 'export type M = 1;\n',
  });
  configure(root, { steps: { test: { command: 'npx jest --findRelatedTests {files}', files: '^app/.+\\.ts$' } } });
  const run = fakeRunner();
  const near = checks.runChecks({ root, outDir: outDirFor(t), run, changedFiles: ['app/x/a.service.ts'], tests: 'near' });
  assert.match(run.calls[0].command, /--findRelatedTests app\/x\/a\.service\.spec\.ts( |$)/);
  assert.strictEqual(stepNamed(near, 'test').status, 'passed');
  assert.strictEqual(near.gate, 'partial', 'a pass over part of the tests is no verdict on the gate');
  const none = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner(), changedFiles: ['app/m/model.ts'], tests: 'near' });
  assert.strictEqual(stepNamed(none, 'test').status, 'skipped');
  assert.match(stepNamed(none, 'test').reason, /no spec near the changed files/);
  assert.strictEqual(checks.parseArgs(['--root=/a', '--out-dir=/b', '--tests=near']).tests, 'near');
  assert.throws(() => checks.parseArgs(['--root=/a', '--out-dir=/b', '--tests=some']), /--tests takes/);
});

// The bottom part of a stack holds every landing above it: its gate goes first.
test('acquireSlot lets a waiter with a lower priority number take a freed slot first', (t) => {
  const dir = fs.realpathSync(tempDir(t, 'fpc-prio-'));
  const held = checks.acquireSlot(1, { dir });
  const queue = path.join(dir, 'queue');
  fs.mkdirSync(queue, { recursive: true });
  const other = 424242;
  const ticket = path.join(queue, checks.ticketName(0, Date.now() - 1000, other));
  fs.writeFileSync(ticket, '');
  let sleeps = 0;
  const low = checks.acquireSlot(1, {
    dir,
    priority: 5,
    alive: (pid) => pid === process.pid || pid === other,
    sleep: () => {
      sleeps += 1;
      if (sleeps === 1) held.release();
      else if (sleeps === 2) fs.rmSync(ticket);
      else throw new Error('waited past the higher-priority waiter');
    },
  });
  assert.strictEqual(sleeps, 2, 'the freed slot went to the priority-0 waiter first');
  low.release();
  assert.deepStrictEqual(fs.readdirSync(queue), [], 'its own ticket left the queue');
  assert.strictEqual(checks.parseArgs(['--root=/a', '--out-dir=/b', '--priority=2']).priority, 2);
});

test('a ticket whose owner is gone does not hold the queue', (t) => {
  const dir = fs.realpathSync(tempDir(t, 'fpc-prio-dead-'));
  const queue = path.join(dir, 'queue');
  fs.mkdirSync(queue, { recursive: true });
  fs.writeFileSync(path.join(queue, checks.ticketName(0, Date.now(), 999999)), '');
  const slot = checks.acquireSlot(1, { dir, priority: 9, alive: (pid) => pid === process.pid, sleep: () => { throw new Error('must not wait'); } });
  slot.release();
  assert.deepStrictEqual(fs.readdirSync(queue), []);
});

// Lint waited 365-471 s for a slot behind long jest runs on 2026-11-16, for a 4-30 s step.
test('lint takes no slot unless its checks.json entry asks for one', (t) => {
  const root = makeProject(t, {});
  configure(root, { maxParallel: 1, steps: { lint: { command: 'npx eslint {files}' }, typecheck: { command: 'npx tsc --noEmit', slot: true } } });
  const slotsDir = fs.realpathSync(tempDir(t, 'fpc-lint-slot-'));
  const held = checks.acquireSlot(1, { dir: slotsDir });
  const refuse = () => { throw new Error('waited for a slot'); };
  const result = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner(), changedFiles: ['a.ts'], slots: 1, slotsDir, slotSleep: refuse, only: ['lint'] });
  assert.strictEqual(stepNamed(result, 'lint').status, 'passed');
  assert.throws(() => checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner(), changedFiles: ['a.ts'], slots: 1, slotsDir, slotSleep: refuse, only: ['typecheck'] }), /waited for a slot/);
  held.release();
});

// --- Tests without a gate config, single specs, CI ------------------------------------------------

const q = (text) => (process.platform === 'win32' ? `"${text}"` : `'${text}'`);

// An Angular workspace like the one of 2026-11-18: per-project test scripts, no `test` script, an
// app and a library on the jest builder, and an e2e project that is never a unit test.
function makeAngularWorkspace(t, { scripts, withCli = false } = {}) {
  const root = makeProject(t, scripts || { build: 'ng build app', 'test:app': 'ng test app', 'test:shared': 'ng test shared', 'test:e2e': 'cypress run' });
  fs.writeFileSync(path.join(root, 'angular.json'), `// the CLI reads this file as JSONC
{
  "projects": {
    "app": { "root": "projects/app", "projectType": "application", "architect": { "test": { "builder": "@angular-builders/jest:run" } } },
    "shared": { "root": "projects/shared", "projectType": "library", "architect": { "test": { "builder": "@angular-builders/jest:run" } } },
    "legacy": { "root": "projects/legacy", "projectType": "application", "architect": { "test": { "builder": "@angular-devkit/build-angular:karma" } } },
    "app-e2e": { "root": "projects/app-e2e", "architect": { "test": { "builder": "@cypress/schematic:cypress" } } }
  }
}
`);
  if (withCli) {
    fs.mkdirSync(path.join(root, 'node_modules', '@angular', 'cli', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', '@angular', 'cli', 'bin', 'ng.js'), '');
  }
  return root;
}

test('without a test script the gate runs the per-project tests of angular.json, through their scripts', (t) => {
  const root = makeAngularWorkspace(t);
  const run = fakeRunner();
  const result = checks.runChecks({ root, outDir: outDirFor(t), run });
  const tests = run.calls.filter((c) => c.options.step === 'test').map((c) => c.command);
  assert.strictEqual(tests.length, 3, tests.join(' | '));
  assert.match(tests[0], /^npm run test:app -- --watch=false$/);
  assert.match(tests[1], /^npm run test:shared -- --watch=false$/);
  // No script runs `legacy`: the local CLI does.
  assert.match(tests[2], /^npx --no-install ng test legacy --watch=false$/);
  assert.ok(!tests.some((c) => /e2e|cypress/.test(c)), 'an e2e target is never a unit test');
  assert.strictEqual(result.gate, 'green');
  assert.match(result.testSource, /angular\.json/);
  assert.strictEqual(result.noTests, undefined);
});

test('a detected project runs only when the change touches it or a library it imports', (t) => {
  const root = makeAngularWorkspace(t);
  const testsFor = (changedFiles) => {
    const run = fakeRunner();
    const result = checks.runChecks({ root, outDir: outDirFor(t), run, changedFiles });
    return { result, commands: run.calls.filter((c) => c.options.step === 'test').map((c) => c.command.replace(/( --)? --watch=false$/, '')) };
  };
  assert.deepStrictEqual(testsFor(['projects/app/src/a.ts']).commands, ['npm run test:app']);
  assert.deepStrictEqual(testsFor(['projects/shared/src/b.ts']).commands, ['npm run test:app', 'npm run test:shared', 'npx --no-install ng test legacy'], 'a library change reaches every app');
  assert.strictEqual(testsFor(['tsconfig.json']).commands.length, 3, 'a workspace-wide file reaches every project');
  const docs = testsFor(['docs/readme.md']);
  assert.deepStrictEqual(docs.commands, []);
  assert.match(stepNamed(docs.result, 'test').reason, /no changed file belongs to angular\.json project app/);
  assert.strictEqual(docs.result.gate, 'green', 'tests exist and the change reaches none: nothing is missing');
});

test('a near pass runs the jest-builder specs through the local CLI with an escaped path pattern', (t) => {
  const root = makeAngularWorkspace(t, { withCli: true });
  const source = 'projects/app/src/data-access/+state/items.effects.ts';
  const spec = 'projects/app/src/data-access/+state/tests/items.effects.spec.ts';
  for (const file of [source, spec]) {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), file === spec ? "import { x } from '../items.effects';\n" : 'export const x = 1;\n');
  }
  commitAll(root, 'one');
  const run = fakeRunner();
  const result = checks.runChecks({ root, outDir: outDirFor(t), run, changedFiles: [source], tests: 'near' });
  const tests = run.calls.filter((c) => c.options.step === 'test').map((c) => c.command);
  assert.deepStrictEqual(tests, [`node node_modules/@angular/cli/bin/ng.js test app --test-path-pattern=${q('projects/app/src/data-access/\\+state/tests/items\\.effects\\.spec\\.ts')} --watch=false`]);
  assert.strictEqual(result.gate, 'partial');
});

test('--specs runs the given specs alone, each through its own project', (t) => {
  const root = makeAngularWorkspace(t);
  const run = fakeRunner();
  const args = checks.parseArgs([`--root=${root}`, '--out-dir=/x', '--specs=projects/app/src/a.spec.ts,projects/legacy/src/b (1).spec.ts']);
  assert.deepStrictEqual(args.only, ['test']);
  const result = checks.runChecks({ root, outDir: outDirFor(t), run, specs: args.specs, only: args.only });
  assert.deepStrictEqual(run.calls.map((c) => c.command), [
    `npx --no-install ng test app --test-path-pattern=${q('projects/app/src/a\\.spec\\.ts')} --watch=false`,
    // karma takes --include, relative to the project's root
    `npx --no-install ng test legacy --include=${q('src/b (1).spec.ts')} --watch=false`,
  ]);
  assert.strictEqual(result.gate, 'partial', 'a few specs are no verdict on the gate');
  assert.throws(() => checks.parseArgs(['--root=/a', '--out-dir=/b', '--specs=a.spec.ts', '--only=lint']), /--specs runs the test step only/);
  assert.throws(() => checks.parseArgs(['--root=/a', '--out-dir=/b', '--specs=a.spec.ts', '--only=test', '--command=x']), /exclude each other/);
});

test('specRegex escapes what a regular expression would read', () => {
  assert.strictEqual(checks.specRegex(['a/+state/b(1).spec.ts']), 'a/\\+state/b\\(1\\)\\.spec\\.ts');
  assert.strictEqual(checks.specRegex(['x.ts', 'y.ts']), '(x\\.ts|y\\.ts)');
  assert.strictEqual(checks.specRegex(['a\\b.ts']), 'a/b\\.ts', 'a Windows path is matched with forward slashes');
  assert.ok(new RegExp(checks.specRegex(['a/+state/b.spec.ts'])).test('/repo/a/+state/b.spec.ts'));
  assert.deepStrictEqual(checks.relatedLines('jest {pattern}', ['a$&b.spec.ts']), [`jest ${q('a\\$&b\\.spec\\.ts')}`], 'a $ in a path is no replacement pattern');
  const lines = checks.relatedLines('jest {pattern}', Array.from({ length: 400 }, (_, i) => `projects/app/src/feature-${i}/a-long-file-name-${i}.spec.ts`));
  assert.ok(lines.length > 1 && lines.every((l) => l.length < 8000), 'a long list runs as several commands');
});

test('a checks.json test entry runs its related command over single specs', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { test: [
    { command: 'npx jest --config a/jest.config.ts', files: '^a/', related: 'npx jest --config a/jest.config.ts --testPathPattern {pattern}' },
    // No `related`: one is derived from the jest call.
    { command: 'npx jest --config b/jest.config.ts', files: '^b/' },
    // Nothing to derive it from: never run for single specs, and the step says why.
    { command: 'npx nx test c', files: '^c/' },
  ] } });
  const run = fakeRunner();
  const result = checks.runChecks({ root, outDir: outDirFor(t), run, specs: ['a/+x.spec.ts', 'b/y.spec.ts', 'c/z.spec.ts'], only: ['test'] });
  assert.deepStrictEqual(run.calls.map((c) => c.command.split(' --ci')[0]), [
    `npx jest --config a/jest.config.ts --testPathPattern ${q('a/\\+x\\.spec\\.ts')}`,
    `npx jest --config b/jest.config.ts ${q('b/y\\.spec\\.ts')}`,
  ]);
  assert.match(stepNamed(result, 'test').command, /testPathPattern/);
  const bad = makeProject(t, {});
  configure(bad, { steps: { test: { command: 'npx jest', related: 'npx jest one.spec.ts' }, lint: { command: 'x', related: 'y {specs}' } } });
  const refused = checks.runChecks({ root: bad, outDir: outDirFor(t), run: fakeRunner() });
  assert.match(refused.errors.join(' '), /"related" needs a command string holding \{pattern\} or \{specs\}/);
  assert.match(refused.errors.join(' '), /"related" belongs to the test step only/);
});

// dpx's checks.json named `npm run test:dpx` and no `related`: every near pass ran the whole suite.
test('a configured test entry without related runs its near specs through a derived command', (t) => {
  const root = makeAngularWorkspace(t, { withCli: true });
  configure(root, { steps: { test: { command: 'npm run test:app', files: '^projects/app/' } } });
  const source = 'projects/app/src/items.service.ts';
  const spec = 'projects/app/src/items.service.spec.ts';
  fs.mkdirSync(path.join(root, 'projects', 'app', 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, source), 'export const x = 1;\n');
  fs.writeFileSync(path.join(root, spec), "import { x } from './items.service';\n");
  commitAll(root, 'one');
  const run = fakeRunner();
  const near = checks.runChecks({ root, outDir: outDirFor(t), run, changedFiles: [source], tests: 'near' });
  assert.deepStrictEqual(run.calls.map((c) => c.command), [`node node_modules/@angular/cli/bin/ng.js test app --test-path-pattern=${q('projects/app/src/items\\.service\\.spec\\.ts')} --watch=false`]);
  assert.strictEqual(near.gate, 'partial');
  const full = fakeRunner();
  checks.runChecks({ root, outDir: outDirFor(t), run: full, changedFiles: [source] });
  assert.deepStrictEqual(full.calls.map((c) => c.command), ['npm run test:app -- --watch=false'], 'the full pass runs the entry\'s own command');

  configure(root, { steps: { test: { command: 'npx nx test app', files: '^projects/app/' } } });
  const none = fakeRunner();
  const unscoped = checks.runChecks({ root, outDir: outDirFor(t), run: none, changedFiles: [source], tests: 'near' });
  assert.strictEqual(none.calls.length, 0, 'never the whole suite in a near pass');
  const step = stepNamed(unscoped, 'test');
  assert.strictEqual(step.status, 'skipped');
  assert.strictEqual(step.unscoped, true);
  assert.match(step.reason, /`npx nx test app` has no "related" command and none can be derived from it: --tests=near ran none of its specs/);
  assert.strictEqual(unscoped.gate, 'partial');
});

test('derivedRelated reads a related command off a script, ng test or a jest or vitest call', (t) => {
  const root = makeAngularWorkspace(t, { withCli: true });
  const scripts = { 'test:c': 'jest --config c/jest.config.ts', 'test:v': 'vitest run', 'test:app': 'ng test app', 'test:nx': 'nx test x', 'test:two': 'jest a && jest b' };
  const d = (command) => checks.derivedRelated(root, command, scripts);
  assert.strictEqual(d('npm run test:c'), 'npm run test:c -- {pattern}');
  assert.strictEqual(d('pnpm run test:v'), 'pnpm run test:v -- {specs}');
  assert.strictEqual(d('npm run test:app'), 'node node_modules/@angular/cli/bin/ng.js test app --test-path-pattern={pattern}');
  assert.strictEqual(d('npx ng test shared'), 'npx ng test shared --test-path-pattern={pattern}');
  assert.strictEqual(typeof d('npx ng test legacy'), 'function', 'karma takes --include per spec');
  assert.strictEqual(d('npx jest --config x/jest.config.ts'), 'npx jest --config x/jest.config.ts {pattern}');
  assert.strictEqual(d('node node_modules/jest/bin/jest.js -c x.js'), 'node node_modules/jest/bin/jest.js -c x.js {pattern}');
  assert.strictEqual(d('npx vitest run'), 'npx vitest run {specs}');
  for (const command of ['npm run test:nx', 'npm run test:two', 'npm run test:missing', 'npx ng test nowhere', 'npx jest --findRelatedTests {files}', 'npm run test:c && echo', 'make test']) {
    assert.strictEqual(d(command), null, command);
  }
});

test('a test:<folder> script runs for its folder; a test script nobody can place is named, never guessed', (t) => {
  const root = makeProject(t, { build: 'tsc -b', 'test:api': 'jest -c api/jest.config.js', 'test:ci': 'jest --ci --coverage' });
  fs.mkdirSync(path.join(root, 'packages', 'api'), { recursive: true });
  const run = fakeRunner();
  const result = checks.runChecks({ root, outDir: outDirFor(t), run, changedFiles: ['packages/api/src/a.ts'] });
  assert.deepStrictEqual(run.calls.filter((c) => c.options.step === 'test').map((c) => c.command.split(' -- ')[0]), ['npm run test:api']);
  assert.strictEqual(result.gate, 'green');
  const single = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner(), specs: ['packages/api/src/a+b.spec.ts'], only: ['test'] });
  assert.strictEqual(stepNamed(single, 'test').status, 'passed');
  assert.ok(stepNamed(single, 'test').command.startsWith(`npm run test:api -- ${q('packages/api/src/a\\+b\\.spec\\.ts')}`), stepNamed(single, 'test').command);

  const lone = makeProject(t, { build: 'tsc -b', 'test:ci': 'jest --ci --coverage', test: 'echo "Error: no test specified" && exit 1' });
  const none = checks.runChecks({ root: lone, outDir: outDirFor(t), run: fakeRunner() });
  assert.strictEqual(none.gate, 'green-no-tests');
  assert.match(stepNamed(none, 'test').reason, /test scripts it cannot place: test:ci/);
  assert.strictEqual(stepNamed(none, 'test').noTests, true);
});

test('a checks.json without a test step says green-no-tests; one that turns it off says green', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { build: { command: 'npx tsc -b' } } });
  assert.strictEqual(checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner() }).gate, 'green-no-tests');
  configure(root, { steps: { build: { command: 'npx tsc -b' }, test: false } });
  assert.strictEqual(checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner() }).gate, 'green', 'a step the project turned off is its decision');
});

test('ciTestGap warns when CI runs a test command the gate does not', (t) => {
  const root = makeProject(t, { build: 'ng build app', 'test:app': 'ng test app' });
  fs.writeFileSync(path.join(root, 'Jenkinsfile'), "stage('Test') {\n  // npm run test:old\n  sh \"npm run test:${PROJECT}\"\n}\n");
  const gap = checks.ciTestGap(root);
  assert.ok(gap, 'no angular.json: test:app has no folder, so the gate runs no test');
  assert.match(gap.warning, /Jenkinsfile: `sh "npm run test:\$\{PROJECT\}"`/);
  assert.match(gap.warning, /the gate runs no unit test/);
  assert.match(gap.warning, /\.claude\/doh\/checks\.json/);
  fs.mkdirSync(path.join(root, 'app'));
  assert.strictEqual(checks.ciTestGap(root), null, 'the gate runs test:app now');

  const wf = makeProject(t, { test: 'jest', 'test:integration': 'jest -c int.config.js' });
  fs.mkdirSync(path.join(wf, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(wf, '.github', 'workflows', 'ci.yml'), 'jobs:\n  t:\n    steps:\n      - run: npm test\n      - run: npm run test:integration\n');
  const missing = checks.ciTestGap(wf);
  assert.deepStrictEqual(missing.missing.map((m) => m.script), ['test:integration']);
  assert.deepStrictEqual(missing.ciFiles, ['.github/workflows/ci.yml']);
  assert.strictEqual(checks.ciTestGap(makeProject(t, { test: 'jest' })), null, 'no CI file, nothing to compare');
});

// The opt-in static checks (codeReview static-gate.cjs): a step of its own, never on by default.
test('the static checks step runs only when checks.json opts in, and a red one hands its hit lines over', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { lint: { command: 'npx eslint .' } } });
  const off = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner(), changedFiles: [] });
  assert.ok(!off.steps.some((s) => s.step === 'static'), 'no opt-in, no static step');

  configure(root, { steps: { lint: { command: 'npx eslint .' }, static: { base: 'origin/develop' } } });
  const hit = 'src/a.ts:12  no-restricted-syntax - bare subscribe() in a store  [signal-store#6]\nstatic checks: 1 violation(s)';
  const run = fakeRunner({ static: { exitCode: 1, output: `${hit}\n` } });
  const outDir = outDirFor(t);
  const red = checks.runChecks({ root, outDir, run, changedFiles: [] });
  const step = stepNamed(red, 'static');
  assert.strictEqual(step.label, 'static checks');
  assert.strictEqual(step.status, 'failed');
  assert.strictEqual(red.gate, 'red');
  assert.strictEqual(fs.readFileSync(step.errorsPath, 'utf8').trim(), hit);
  const call = run.calls.find((c) => c.options.step === 'static');
  assert.strictEqual(call.command, process.execPath);
  assert.deepStrictEqual(call.args, [checks.staticGateScript, `--project=${root}`, '--base=origin/develop']);
  assert.strictEqual(call.options.shell, false);

  const green = checks.runChecks({ root, outDir, run: fakeRunner(), changedFiles: [], changedSince: 'origin/main' });
  assert.strictEqual(stepNamed(green, 'static').status, 'passed');
  assert.strictEqual(green.gate, 'green-no-tests');
  assert.ok(fs.existsSync(checks.staticGateScript));
});

test('the static step takes --changed-since as its base, answers --only, and refuses a bad config', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { static: true } });
  const run = fakeRunner();
  checks.runChecks({ root, outDir: outDirFor(t), run, changedFiles: [], changedSince: 'origin/main' });
  assert.deepStrictEqual(run.calls.find((c) => c.options.step === 'static').args.slice(1), [`--project=${root}`, '--base=origin/main']);
  const only = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner(), only: ['static'] });
  assert.strictEqual(stepNamed(only, 'static').status, 'passed');
  assert.strictEqual(only.gate, 'partial');
  const other = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner(), only: ['lint'] });
  assert.match(stepNamed(other, 'static').reason, /not selected by --only/);
  assert.deepStrictEqual(checks.parseArgs(['--root=/a', '--out-dir=/b', '--only=static']).only, ['static']);
  configure(root, { steps: { static: 'yes' } });
  const bad = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner(), changedFiles: [] });
  assert.match(bad.errors.join(' '), /step "static" takes true, false/);
});

// Exit 0 and not one test run (2026-11-30): three parts of a split task were called green on
// "No tests found, exiting with code 0" while CI ran the suite on the same commits and failed.
test('a test command that runs no test is no green gate: green-no-tests, with the line the runner printed as the reason', (t) => {
  const root = makeProject(t, { build: 'ng build app' });
  configure(root, { steps: { test: { command: 'npm run test:app', files: '^app/' }, build: { command: 'npm run build' } } });
  const quiet = '\n> x@0.0.0 test:app\n> ng test app --watch=false\n\nNo tests found, exiting with code 0\n';
  const result = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner({ test: { output: quiet } }), changedFiles: ['app/a.ts'] });
  const step = stepNamed(result, 'test');
  assert.deepStrictEqual([step.status, step.noTests, step.vacuous], ['passed', true, 'suite']);
  assert.match(step.reason, /^the test command ran no test \("No tests found, exiting with code 0"\)/);
  assert.strictEqual(result.gate, 'green-no-tests');
  assert.match(result.warnings.join(' '), /A test command that runs no test proves nothing/);

  // The same words in the output of a suite that did run tests are no empty run.
  const ran = checks.runChecks({ root, outDir: outDirFor(t), changedFiles: ['app/a.ts'],
    run: fakeRunner({ test: { output: 'No tests found related to files changed since last commit.\nTests:       3 passed, 3 total\n' } }) });
  assert.deepStrictEqual([stepNamed(ran, 'test').vacuous, ran.gate], [undefined, 'green']);

  // A script gate (no checks.json) runs the whole suite too.
  const plain = makeProject(t, { test: 'vitest run', build: 'vite build' });
  const none = checks.runChecks({ root: plain, outDir: outDirFor(t), run: fakeRunner({ test: { output: 'No test files found, exiting with code 0\n' } }) });
  assert.deepStrictEqual([stepNamed(none, 'test').vacuous, none.gate], ['suite', 'green-no-tests']);

  // A red run is red, whatever it says about the tests it did not find.
  const red = checks.runChecks({ root: plain, outDir: outDirFor(t), run: fakeRunner({ test: { exitCode: 1, output: 'No tests found, exiting with code 1\n' } }) });
  assert.deepStrictEqual([stepNamed(red, 'test').status, stepNamed(red, 'test').vacuous, red.gate], ['failed', undefined, 'red']);
});

test('a command over the files of the change may reach no test: `scoped`, and only when no line ran any', (t) => {
  const root = makeProject(t, {});
  configure(root, { steps: { test: [
    { command: 'npx jest --config app/jest.config.ts --findRelatedTests {files}', files: '^app/.*\\.ts$' },
    { command: 'npx jest --config lib/jest.config.ts --findRelatedTests {files}', files: '^lib/.*\\.ts$' },
  ] } });
  const answers = ['No tests found, exiting with code 0\n', 'Tests:       2 passed, 2 total\n'];
  const mixed = (command, args, options) => ({ exitCode: 0, timedOut: false, output: options.step === 'test' ? answers.shift() : '' });
  const some = checks.runChecks({ root, outDir: outDirFor(t), run: mixed, changedFiles: ['app/a.ts', 'lib/b.ts'] });
  assert.deepStrictEqual([stepNamed(some, 'test').vacuous, some.gate], [undefined, 'green'], 'one project reached no test, the other ran its own');
  const all = checks.runChecks({ root, outDir: outDirFor(t), changedFiles: ['app/a.ts', 'lib/b.ts'],
    run: fakeRunner({ test: { output: 'No tests found, exiting with code 0\n' } }) });
  assert.deepStrictEqual([stepNamed(all, 'test').vacuous, all.gate], ['scoped', 'green-no-tests']);
});

test('ranNoTests reads the line each runner prints; dotFolderOf names the folder that hides test files', () => {
  assert.strictEqual(checks.ranNoTests('No tests found, exiting with code 0'), 'No tests found, exiting with code 0');
  assert.strictEqual(checks.ranNoTests('TOTAL: Executed 0 of 0 SUCCESS (0.002 secs / 0 secs)'), 'Executed 0 of 0 SUCCESS (0.002 secs / 0 secs)');
  assert.strictEqual(checks.ranNoTests('\n  0 passing (1ms)\n'), '0 passing (1ms)');
  assert.strictEqual(checks.ranNoTests('# tests 0\n# pass 0\n'), '# tests 0');
  assert.strictEqual(checks.ranNoTests('Executed 12 of 12 SUCCESS'), '');
  assert.strictEqual(checks.ranNoTests(' Test Files  2 passed (2)\n      Tests  10 passed (10)\n'), '');
  assert.strictEqual(checks.ranNoTests('  10 passing (2s)\n'), '');
  assert.strictEqual(checks.ranNoTests(''), '');
  assert.strictEqual(checks.dotFolderOf(path.join(path.sep, 'w', '.doh-parts', 't1-part-2')), '.doh-parts');
  assert.strictEqual(checks.dotFolderOf(path.join(path.sep, 'w', 'doh-parts', 't1-part-2')), '');
});

test('the reason of an empty run names the dot-folder the checkout sits under', (t) => {
  const holder = fs.realpathSync(tempDir(t, 'fpc-dot-'));
  const root = path.join(holder, '.parts', 'p1');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'jest' } }));
  const result = checks.runChecks({ root, outDir: outDirFor(t), run: fakeRunner({ test: { output: 'No tests found, exiting with code 0\n' } }) });
  assert.match(stepNamed(result, 'test').reason, /this checkout sits under "\.parts", and jest and vitest match no test file below a folder whose name starts with a dot/);
});
