'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const launch = require('./fixpr-launch.cjs');
const { tempDir } = require('../../codeReview/scripts/test-helpers.cjs');

function runFile(t, over = {}) {
  const dir = fs.realpathSync(tempDir(t, 'fpc-launch-'));
  const target = (n, extra = {}) => ({
    branch: `part-${n}`,
    pr: { number: 100 + n, title: `feat(X): part ${n}`, url: `https://gh/p/${100 + n}`, base: n === 1 ? 'master' : `part-${n - 1}` },
    commitMessage: 'feat(X): CR',
    commitPrefix: 'feat(X)',
    commentsPath: path.join(dir, `part-${n}.json`),
    reportPath: path.join(dir, `part-${n}.md`),
    promptPath: path.join(dir, `part-${n}-fix-pr-agent-prompt.md`),
    checksDir: path.join(dir, `part-${n}-checks`),
    landing: n === 1 ? 'keep-base' : 'hold',
    local: true,
    counts: { candidates: 30, findings: 30 },
    stack: { parent: n === 1 ? null : `part-${n - 1}`, allAbove: n === 1 ? ['part-2'] : [] },
    ...extra,
  });
  const run = {
    project: dir,
    stacks: [['part-1', 'part-2']],
    targets: [target(1, { restore: [{ path: 'src/mock.ts', from: 'part-2' }] }), target(2)],
    ...over,
  };
  const file = path.join(dir, 'run.json');
  fs.writeFileSync(file, JSON.stringify(run));
  return { dir, file, run };
}

// 2026-11-16: the orchestrator assembled 22 --set flags per part by hand, and wrote its own helper
// script to stop paying 1.5k characters a call for them.
test('launch makes the worktree and renders the brief and its step files from the run file', (t) => {
  const { dir, file } = runFile(t);
  const calls = [];
  const out = launch.launch({ run: file, branch: 'part-1', push: 'yes', language: 'Polish' }, {
    run: (script, args) => {
      calls.push([path.basename(script), ...args]);
      return { worktree: path.join(dir, 'wt-1'), installed: true, rulebook: null, visual: { command: 'npx ng serve --port {port}', url: 'http://localhost:{port}/#' }, warnings: ['w1'], errors: [] };
    },
  });
  assert.deepStrictEqual(out.errors, []);
  assert.deepStrictEqual(calls[0].slice(0, 2), ['worktree.cjs', '--action=add']);
  assert.strictEqual(out.worktree, path.join(dir, 'wt-1'));
  assert.strictEqual(out.linked, false, 'an install, not a link: its reason is among the warnings');
  const brief = fs.readFileSync(out.promptPath, 'utf8');
  for (const piece of ['part-1', '#101', 'Polish', 'src/mock.ts', '--priority=0', out.visualBrief, out.landBrief]) assert.ok(brief.includes(piece), piece);
  assert.ok(!/\{\{[A-Z_]+\}\}/.test(brief), 'no placeholder left');
  for (const extra of [out.visualBrief, out.landBrief]) assert.ok(!/\{\{[A-Z_]+\}\}/.test(fs.readFileSync(extra, 'utf8')), extra);
  const vars = JSON.parse(fs.readFileSync(out.varsPath, 'utf8'));
  assert.strictEqual(vars.VISUAL, JSON.stringify({ command: 'npx ng serve --port {port}', url: 'http://localhost:{port}/#' }));
  assert.deepStrictEqual(out.warnings, ['w1']);
});

test('a held part above the bottom gets its place in the slot queue, and a refused worktree renders nothing', (t) => {
  const { dir, file } = runFile(t);
  const ok = launch.launch({ run: file, branch: 'part-2' }, { run: () => ({ worktree: path.join(dir, 'wt-2'), installed: true, dependencies: { manager: 'npm', linked: true, error: null }, errors: [] }) });
  assert.ok(fs.readFileSync(ok.promptPath, 'utf8').includes('--priority=1'));
  assert.strictEqual(ok.linked, true);
  const refused = launch.launch({ run: file, branch: 'part-2' }, { run: () => ({ errors: ['part-2 has diverged from origin/part-2'] }) });
  assert.deepStrictEqual(refused.errors, ['part-2 has diverged from origin/part-2']);
  assert.strictEqual(refused.promptPath, undefined);
  assert.throws(() => launch.parseArgs(['--run=r', '--branch=b', '--pusj=no']), /Unknown argument/);
  assert.throws(() => launch.launch({ run: file, branch: 'nope' }, { run: () => ({}) }), /not a target/);
});

// 2026-11-17..30: a pull request with no open comments got an agent only to run the gate - 194
// minutes ending in error, 61 minutes committing nothing.
test('a target with nothing to fix and CI green on its head gets no agent; red or unknown CI keeps it', (t) => {
  const { dir, file } = runFile(t);
  fs.writeFileSync(file, JSON.stringify({
    project: dir,
    stacks: [],
    targets: ['a', 'b', 'c'].map((b) => ({
      branch: b, pr: { number: 7, title: 't', url: 'u', base: 'master' }, commitMessage: 'feat(X): CR', commitPrefix: 'feat(X)',
      commentsPath: path.join(dir, `${b}.json`), reportPath: path.join(dir, `${b}.md`), promptPath: path.join(dir, `${b}-prompt.md`),
      checksDir: path.join(dir, `${b}-checks`), landing: b === 'c' ? 'hold' : 'rebase', counts: { candidates: 0 }, stack: { parent: b === 'c' ? 'a' : null, allAbove: [] },
    })),
  }));
  const states = { a: 'success', b: 'failure', c: 'success' };
  const calls = [];
  const run = (script, args) => {
    calls.push([path.basename(script), ...args]);
    if (path.basename(script) === 'ci-status.cjs') {
      const b = args.find((x) => x.startsWith('--branches=')).slice(11);
      return { branches: [{ branch: b, sha: `sha-${b}`, state: states[b] }], warnings: [], errors: [] };
    }
    return { worktree: path.join(dir, 'wt'), installed: true, errors: [] };
  };
  const a = launch.launch({ run: file, branch: 'a' }, { run });
  assert.deepStrictEqual(a.skipped, { reason: 'no-comments-ci-green', sha: 'sha-a' });
  assert.strictEqual(a.promptPath, undefined, 'no brief, no agent');
  assert.ok(!calls.some((c) => c[0] === 'worktree.cjs'), 'no worktree for a target that lands on its own');
  const result = JSON.parse(fs.readFileSync(a.resultPath, 'utf8'));
  assert.deepStrictEqual([result.type, result.committed, result.verdicts, result.skipped.sha], ['result', false, [], 'sha-a']);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).targets[0].launch.skipped, { reason: 'no-comments-ci-green', sha: 'sha-a' });
  const b = launch.launch({ run: file, branch: 'b' }, { run });
  assert.strictEqual(b.skipped, undefined);
  assert.strictEqual(b.ci, 'failure');
  assert.ok(b.promptPath, 'a red CI gets its agent');
  calls.length = 0;
  const c = launch.launch({ run: file, branch: 'c' }, { run });
  assert.ok(c.skipped && c.worktree, 'a held part keeps its worktree for its landing');
  assert.ok(calls.some((x) => x[0] === 'worktree.cjs' && x.includes('--base=master')));
  assert.strictEqual(c.promptPath, undefined);
  calls.length = 0;
  launch.launch({ run: file, branch: 'a', resume: 'yes' }, { run });
  assert.ok(!calls.some((x) => x[0] === 'ci-status.cjs'), 'a resumed launch takes its worktree as it is');
});

// 2026-11-18: the orchestrator died; what each launch was given (push, language) and made was in
// no file, and its registered worktrees refused every add.
test('a launch keeps what it was given and made in the run file, and --resume takes the stopped run\'s worktree', (t) => {
  const { dir, file } = runFile(t);
  const calls = [];
  const out = launch.launch({ run: file, branch: 'part-1', push: 'no', language: 'Polish', resume: 'yes' }, {
    run: (script, args) => {
      calls.push(args);
      return { worktree: path.join(dir, 'wt-1'), installed: true, reused: true, localBranch: 'doh-fixpr/part-1', heldBy: dir, warnings: [], errors: [] };
    },
  });
  assert.deepStrictEqual(out.errors, []);
  assert.ok(calls[0].includes('--resume=yes'));
  assert.strictEqual(out.reused, true);
  const kept = JSON.parse(fs.readFileSync(file, 'utf8')).targets.find((x) => x.branch === 'part-1').launch;
  assert.deepStrictEqual([kept.push, kept.language, kept.worktree, kept.localBranch, kept.reused, kept.errors], ['no', 'Polish', path.join(dir, 'wt-1'), 'doh-fixpr/part-1', true, []]);
  launch.launch({ run: file, branch: 'part-2' }, { run: () => ({ errors: ['refused'] }) });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).targets.find((x) => x.branch === 'part-2').launch.errors, ['refused']);
  assert.throws(() => launch.parseArgs(['--run=r', '--branch=b', '--resume=maybe']), /--resume takes yes or no/);
});

test('--safe-only is yes or no, defaults to no, and is one of the placeholders the briefs get', () => {
  const launcher = require('./fixpr-launch.cjs');
  assert.strictEqual(launcher.parseArgs(['--run=r.json', '--branch=a']).safeOnly, 'no');
  assert.strictEqual(launcher.parseArgs(['--run=r.json', '--branch=a', '--safe-only=yes']).safeOnly, 'yes');
  assert.throws(() => launcher.parseArgs(['--run=r.json', '--branch=a', '--safe-only=maybe']), /--safe-only takes yes or no/);
  assert.ok(launcher.briefNames.includes('SAFE_ONLY'));
});

// A stack of seven cost seven background calls and seven notification turns for launches that
// link node_modules and end in seconds (2026-12).
test('--all starts every target\'s launch side by side and answers in targets order; a slow one stays pending for --collect', async (t) => {
  const { file, run } = runFile(t);
  const spawned = [];
  const answers = { 'part-1': null, 'part-2': { branch: 'part-2', worktree: '/wt-2', promptPath: '/p2.md', warnings: [], errors: [] } };
  const spawnImpl = (cmd, args, options) => {
    const branch = args.find((a) => a.startsWith('--branch=')).slice(9);
    spawned.push({ branch, args });
    if (answers[branch]) fs.writeSync(options.stdio[1], `${JSON.stringify(answers[branch])}\n`);
    return { pid: branch === 'part-1' ? 4242 : 4343, unref() {} };
  };
  const options = { ...launch.parseArgs([`--run=${file}`, '--all=yes', '--language=Polish', '--push=no']), wait: 0 };
  const lines = await launch.launchAll(options, { spawnImpl, alive: (pid) => pid === 4242 });
  assert.deepStrictEqual(spawned.map((s) => s.branch), ['part-1', 'part-2']);
  assert.ok(spawned[0].args.includes('--language=Polish') && spawned[0].args.includes('--push=no'));
  const pending = path.join(run.targets[0].checksDir, 'launch.json');
  assert.deepStrictEqual(lines, [`LAUNCH_PENDING part-1 ${pending}`, `LAUNCHED ${JSON.stringify(answers['part-2'])}`]);
  // The install ended: --collect reads the answer, and starts nothing.
  fs.writeFileSync(pending, `${JSON.stringify({ branch: 'part-1', worktree: '/wt-1', warnings: ['node_modules was installed, not linked'], errors: [] })}\n`);
  const collected = await launch.launchAll({ ...launch.parseArgs([`--run=${file}`, '--collect=yes']), wait: 0 }, { spawnImpl: () => { throw new Error('collect starts nothing'); }, alive: () => false });
  assert.match(collected[0], /^LAUNCHED \{"branch":"part-1"/);
  assert.match(collected[1], /^LAUNCHED \{"branch":"part-2"/);
});

test('a launch that died without an answer is an error of its target, not a wait without end', async (t) => {
  const { file, run } = runFile(t);
  const lines = await launch.launchAll({ ...launch.parseArgs([`--run=${file}`, '--all=yes']), wait: 0 }, { spawnImpl: () => ({ pid: 5151, unref() {} }), alive: () => false });
  const answer = JSON.parse(lines[0].replace(/^LAUNCHED /, ''));
  assert.strictEqual(answer.branch, 'part-1');
  assert.match(answer.errors[0], /ended without an answer - see .*launch\.log/);
  assert.ok(fs.existsSync(path.join(run.targets[0].checksDir, 'launch.log')));
  assert.throws(() => launch.parseArgs(['--run=r.json']), /--run and --branch are required/);
  assert.strictEqual(launch.parseArgs(['--run=r.json', '--collect=yes', '--wait=900']).wait, 170, 'never past the tool\'s foreground limit');
});

// 2026-11-16: an agent installed Playwright in the middle of its run; the orchestrator was then
// told to start the install itself, once, on the first `visual` answer.
test('the first launch of a run with a visual target starts the Playwright setup, once', (t) => {
  const { dir, file } = runFile(t);
  const started = [];
  const visualSetup = (runPath) => launch.startVisualSetup(runPath, { spawnImpl: (cmd, args) => { started.push(path.basename(args[0])); return { unref() {} }; } });
  const run = () => ({ worktree: path.join(dir, 'wt'), installed: true, visual: { command: 'npx ng serve', url: 'http://localhost:{port}' }, warnings: [], errors: [] });
  const first = launch.launch({ run: file, branch: 'part-1' }, { run, visualSetup });
  const second = launch.launch({ run: file, branch: 'part-2' }, { run, visualSetup });
  assert.deepStrictEqual(started, ['ensure-playwright.cjs']);
  assert.strictEqual(first.visualSetup, path.join(dir, 'ensure-playwright.log'));
  assert.strictEqual(second.visualSetup, undefined);
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).visualSetup.at);
});

// Step 1 of the brief had every agent run `git log origin/<branch>..HEAD` to learn whether a
// stopped agent left a commit; the launch knows.
test('the commits a worktree already holds reach the brief, and only then its section', (t) => {
  const { dir, file } = runFile(t);
  const run = () => ({ worktree: path.join(dir, 'wt'), installed: true, warnings: [], errors: [] });
  const gitCalls = [];
  const withPrior = launch.launch({ run: file, branch: 'part-1' }, { run, git: (root, args) => { gitCalls.push(args.join(' ')); return { ok: true, out: 'abc1234 feat(X): CR' }; } });
  assert.deepStrictEqual(gitCalls, ['log --reverse --format=%h %s origin/part-1..HEAD']);
  const brief = fs.readFileSync(withPrior.promptPath, 'utf8');
  assert.ok(brief.includes('- abc1234 feat(X): CR'), 'the commit is named');
  assert.ok(brief.includes('A worktree that already holds a commit'));
  const without = launch.launch({ run: file, branch: 'part-2' }, { run, git: () => ({ ok: true, out: '' }) });
  assert.ok(!fs.readFileSync(without.promptPath, 'utf8').includes('A worktree that already holds a commit'));
  assert.strictEqual(launch.priorCommits('/nowhere', 'x', () => ({ ok: false, out: '' })), 'none');
});
