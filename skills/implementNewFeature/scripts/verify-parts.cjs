#!/usr/bin/env node
'use strict';

// The gate of a split task, part by part: every part branch must pass the project's own lint,
// typecheck, unit tests and build ON ITS OWN, because every part is a pull request of its own and
// CI runs on each.
//
// The parts are built one after another, so part n is green when it is committed. What breaks
// one later is a fix: the reviews and validation fix on top of the LAST part, and split-fixups.cjs
// folds each fix into the part that wrote the lines it touches - a fix in part 2's file that
// calls a helper part 4 adds leaves parts 2 and 3 unable to compile, while the whole feature,
// which is all the pipeline ever built, stays green. This checks what the pipeline never did:
// each part's tree, checked out by itself in a throwaway worktree, through the same gate
// (fixPr's checks.cjs: `.claude/doh/checks.json` when the project has one, scoped to the files
// THAT part changed; its package.json scripts otherwise).
//
// Usage: node verify-parts.cjs --root=<the task's worktree> --project=<main checkout> --base=<base branch>
//          --branch=<the form's branch> --parts=<N> --task-dir=<SESSION>/tasks/<id>
//          [--only=lint,typecheck,test,build | --quick] [--part=<n>]
// A part whose tree was verified green before (the same tree on the same parent) is not run
// again, so the call before "Create pull request" costs nothing when nothing moved since.
//
// `--quick`: only what catches a part that cannot compile - the typecheck when the gate has one,
// else the build. Run after every fix-ups call that moved a part (steps 6, 5 and 9): the fix-ups
// of step 6 broke parts 1 and 2 on 2026-11-26, and the full check at the end of step 9 found it
// the next evening. A part the full check proved green counts for it too.
//
// Lint: the gate's `lint` step when the project has one. Without it, the project's own lint-staged
// over exactly the files the part changed (`--diff=<parent>...<part>`, in the throwaway checkout,
// where a formatter's rewrite is thrown away with it), reported as the part's `lint`. The parts are
// built with `git commit-tree`, so no hook ever ran on them: a forbidden import and a member order
// surfaced only when a hand-made commit ran the real hook on the last day (2026-11-30). No lint at
// all is said once (`PARTS_NO_LINT <reason>`).
//
// Green means the unit tests RAN. A part whose test command exits 0 on "No tests found" is
// BLOCKED, not green: three parts went to their pull requests that way and CI failed a unit test
// of part 2 (2026-11-30). The checkouts sat under `.doh-parts`, and jest matches its test files
// with globs that skip a folder whose name starts with a dot - so the folder has no dot now, and
// a suite that runs nothing is never read as a pass again, whatever the cause.
// A step that timed out (the gate has already run it a second time) is the machine, not the
// code: BLOCKED, never RED, so no fix agent is sent after it.
// Prints, per part and then once (FIXED IDENTIFIERS), and writes results/parts.json
// (results/parts-quick.json for --quick):
//   PART <n> GREEN [verified before] | PART <n> RED <step>=<errorsPath>[, …] | PART <n> BLOCKED <reason>
//   PART <n> BLOCKED <step> timed out: <reason> (log <path>)[; …]
//   PARTS_NO_LINT <reason>                                                (at most once)
//   PARTS_GREEN | PARTS_RED <n>[,<n>…] | PARTS_BLOCKED <reason>          exit 0 | 1 | 3

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { runChecks, gateSteps, precommitCommandFor } = require('../../fixPr/scripts/checks.cjs');
const { provideDependencies, copyEnvFiles, copyLocalFiles, copyDohConfig, removeTree } = require('../../fixPr/scripts/worktree.cjs');
const { unlinkLinks } = require('./remove-worktree.cjs');

const STEPS = gateSteps.map((s) => s.step);
const partsFolder = 'doh-parts';

function parseArgs(argv) {
  const args = { root: '', project: '', base: '', branch: '', parts: 0, taskDir: '', only: [...STEPS], part: 0, quick: false };
  let only = false;
  for (const arg of argv) {
    if (arg === '--quick') { args.quick = true; continue; }
    if (arg.startsWith('--only=')) only = true;
    const m = arg.match(/^--([a-z-]+)=(.*)$/);
    if (!m) throw new Error(`Unknown argument ${arg}`);
    if (m[1] === 'root') args.root = m[2];
    else if (m[1] === 'project') args.project = m[2];
    else if (m[1] === 'base') args.base = m[2].trim();
    else if (m[1] === 'branch') args.branch = m[2].trim();
    else if (m[1] === 'parts') args.parts = Number(m[2]);
    else if (m[1] === 'task-dir') args.taskDir = m[2];
    else if (m[1] === 'only') args.only = m[2].split(',').map((s) => s.trim()).filter(Boolean);
    else if (m[1] === 'part') args.part = Number(m[2]);
    else throw new Error(`Unknown argument ${arg}`);
  }
  for (const key of ['root', 'base', 'branch', 'taskDir']) if (!args[key]) throw new Error(`--${key === 'taskDir' ? 'task-dir' : key} is required`);
  if (!(Number.isInteger(args.parts) && args.parts >= 1)) throw new Error('--parts=<N> is required');
  if (args.part && !(Number.isInteger(args.part) && args.part >= 1 && args.part <= args.parts)) throw new Error(`--part is 1..${args.parts}`);
  const unknown = args.only.filter((s) => !STEPS.includes(s));
  if (unknown.length || !args.only.length) throw new Error(`--only takes ${STEPS.join(', ')}${unknown.length ? ` (not ${unknown.join(', ')})` : ''}`);
  if (args.quick && only) throw new Error('--quick picks its own step (typecheck, else build): leave --only out');
  if (!args.project) args.project = args.root;
  return args;
}

const gitIn = (root) => (args) => {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return { status: r.status, stdout: String(r.stdout || '').trim(), out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
};
const slash = (p) => String(p || '').replace(/\\/g, '/');
const first = (text) => (String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] || '').slice(0, 300);

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
};

// A part's tree checked out by itself, with what a checkout lacks: the dependencies (linked from
// the main checkout when the lockfile is the same one, installed otherwise) and the gitignored
// local config. Detached, so the part's branch stays free for split-fixups to move.
function checkoutPart({ root, project, dir, commit }, git) {
  // An earlier run's folder may still hold its node_modules link: unlinked first, never walked.
  removeTree(dir);
  git(['worktree', 'prune']);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const add = git(['worktree', 'add', '--detach', dir, commit]);
  if (add.status !== 0) return `the part could not be checked out: ${first(add.out)}`;
  copyEnvFiles(project, dir);
  copyLocalFiles(project, dir);
  copyDohConfig(project, dir);
  const deps = provideDependencies(project, dir);
  return deps.error ? `its dependencies could not be provided: ${first(deps.error)}` : null;
}

// The links go first: `git worktree remove --force` follows a node_modules junction and deletes
// the main checkout's dependencies through it.
function removePart(dir, git) {
  try {
    unlinkLinks(dir);
  } catch { /* nothing linked */ }
  git(['worktree', 'remove', '--force', dir]);
  removeTree(dir);
  git(['worktree', 'prune']);
}

// The gate's lint step did not run because the project has none - not because it was turned off,
// or because the part changed no file its `files` matches.
const noLintStep = (step) => !!step && step.status === 'skipped' && /^(?:not configured in |the project has no lint script)/.test(step.reason || '');

// lint-staged learned `--diff` in 13.2: an older one would refuse the option and read as red lint.
function lintStagedVersion(dir) {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', 'lint-staged', 'package.json'), 'utf8')).version || '');
  } catch {
    return '';
  }
}

// The project's own pre-commit lint over the files `parent..commit` changed, as one command line,
// or { why } when the project has none that can be pointed at those files.
function lintStagedLine(dir, parent, commit, { precommitCommand = precommitCommandFor, lintStagedVersion: version = lintStagedVersion } = {}) {
  const line = precommitCommand(dir);
  if (!line || !/\blint-staged\b/.test(line)) {
    return { why: 'the project configures no lint step in its gate and has no lint-staged config' };
  }
  const [major, minor] = version(dir).split('.').map(Number);
  if (!(major > 13 || (major === 13 && minor >= 2))) {
    return { why: `its lint-staged (${version(dir) || 'not installed'}) has no --diff to lint a part's files: add a "lint" step to .claude/doh/checks.json` };
  }
  return { line: `${line} --diff=${parent}...${commit}` };
}

function verifyParts(args, seams = {}) {
  const git = seams.git || gitIn(args.root);
  const checks = seams.checks || runChecks;
  const checkout = seams.checkout || checkoutPart;
  const remove = seams.remove || removePart;
  const lines = [];
  let noLint = '';
  const finish = (verdict) => {
    lines.push(verdict);
    const result = { verdict: verdict.split(' ')[0], lines, at: new Date().toISOString() };
    try {
      fs.mkdirSync(path.join(args.taskDir, 'results'), { recursive: true });
      fs.writeFileSync(path.join(args.taskDir, 'results', args.quick ? 'parts-quick.json' : 'parts.json'), `${JSON.stringify(result, null, 2)}\n`);
    } catch { /* stdout is the record then */ }
    return result;
  };
  // One part's gate: the steps asked for, the lint of its own files when the gate has no lint step.
  const gateOf = ({ dir, outDir, files, parent, commit }) => {
    const run = (only, extra = {}) => checks({ root: dir, outDir, only, changedFiles: files, ...extra });
    if (args.quick) {
      const typecheck = run(['typecheck']);
      const step = (typecheck.steps || []).find((s) => s.step === 'typecheck');
      return (typecheck.errors || []).length || (step && step.status !== 'skipped') ? typecheck : run(['build']);
    }
    const result = run(args.only);
    const at = (result.steps || []).findIndex((s) => s.step === 'lint');
    if (!args.only.includes('lint') || (result.errors || []).length || !noLintStep(result.steps[at])) return result;
    const own = lintStagedLine(dir, parent, commit, seams);
    if (own.why) {
      noLint = noLint || own.why;
      return result;
    }
    const linted = checks({ root: dir, outDir, only: ['precommit'], command: own.line });
    const step = (linted.steps || []).find((s) => s.step === 'precommit');
    if ((linted.errors || []).length || !step) return { ...result, errors: [...(result.errors || []), ...(linted.errors || []), ...(step ? [] : ['lint-staged did not run'])] };
    result.steps[at] = { ...step, step: 'lint', via: 'lint-staged' };
    return result;
  };

  const tips = [];
  for (let n = 1; n <= args.parts; n++) {
    const sha = git(['rev-parse', '--verify', '--quiet', `refs/heads/${args.branch}-part-${n}^{commit}`]);
    if (sha.status !== 0 || !sha.stdout) return finish(`PARTS_BLOCKED no branch ${args.branch}-part-${n}`);
    tips.push(sha.stdout);
  }
  const start = git(['merge-base', args.base, tips[0]]).stdout;
  if (!start) return finish(`PARTS_BLOCKED ${args.branch}-part-1 does not start from ${args.base}`);

  const cacheFile = path.join(args.taskDir, 'checks', 'parts-verified.json');
  const cache = readJson(cacheFile);
  const red = [];
  const blocked = [];
  const timedOut = [];
  for (let n = 1; n <= args.parts; n++) {
    if (args.part && args.part !== n) continue;
    const commit = tips[n - 1];
    const parent = n === 1 ? start : tips[n - 2];
    // `v3`: a verdict kept before the gate knew a test run that ran nothing (v1), or before a part
    // without a lint step was linted through lint-staged (v2), is not trusted.
    const trees = `v3:${git(['rev-parse', `${commit}^{tree}`]).stdout}:${git(['rev-parse', `${parent}^{tree}`]).stdout}`;
    const key = `${trees}:${args.quick ? 'quick' : args.only.join(',')}`;
    if (cache[key] === 'green' || (args.quick && cache[`${trees}:${STEPS.join(',')}`] === 'green')) {
      lines.push(`PART ${n} GREEN verified before`);
      continue;
    }
    const files = git(['diff', '--name-only', '--diff-filter=d', parent, commit]).stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    // Beside the task's worktree, on the same drive, and short: long paths break tools on Windows.
    // No leading dot in the folder's name: below one, jest and vitest find no test file.
    const dir = path.join(path.dirname(path.resolve(args.root)), partsFolder, `${path.basename(path.resolve(args.taskDir))}-part-${n}`);
    let why = null;
    let result = null;
    try {
      why = checkout({ root: args.root, project: args.project, dir, commit }, git);
      if (!why) result = gateOf({ dir, outDir: path.join(args.taskDir, 'checks', `part-${n}`), files, parent, commit });
    } catch (err) {
      why = first((err && err.message) || err);
    } finally {
      remove(dir, git);
    }
    if (noLint && !lines.some((l) => l.startsWith('PARTS_NO_LINT '))) lines.push(`PARTS_NO_LINT ${noLint}: no part was linted`);
    if (!why && (result.errors || []).length) why = first(result.errors[0]);
    // The whole suite ran and ran nothing: the part is not proven, and CI will run what this did not.
    const silent = why ? null : (result.steps || []).find((s) => s.step === 'test' && s.status === 'passed' && s.vacuous === 'suite');
    if (silent) why = `its unit tests ran no test: ${silent.reason || 'the test command ran no test'} (log ${slash(silent.logPath || 'not kept')})`;
    const failed = why ? [] : (result.steps || []).filter((s) => s.status === 'failed');
    const broken = failed.filter((s) => !s.timedOut && !s.lintDaemon);
    // Timed out twice (the gate re-runs a step once), or a lint daemon that did not start twice:
    // nothing is known about the code.
    if (!why && !broken.length && failed.length) {
      why = failed.map((s) => `${s.step} timed out: ${s.reason || 'no reason given'} (log ${slash(s.logPath || 'not kept')})`).join('; ');
      timedOut.push(n);
    }
    if (why) {
      blocked.push(n);
      lines.push(`PART ${n} BLOCKED ${why}`);
      continue;
    }
    if (broken.length) {
      red.push(n);
      lines.push(`PART ${n} RED ${broken.map((s) => `${s.step}=${slash(s.errorsPath || s.logPath || 'no excerpt')}`).join(', ')}`);
      continue;
    }
    lines.push(`PART ${n} GREEN`);
    cache[key] = 'green';
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
    } catch { /* the next call verifies it again */ }
  }
  if (red.length) return finish(`PARTS_RED ${red.join(',')}`);
  if (blocked.length) return finish(`PARTS_BLOCKED part ${blocked.join(',')} could not be verified${timedOut.length === blocked.length ? ' (a step timed out)' : ''}`);
  return finish('PARTS_GREEN');
}

if (require.main === module) {
  let result;
  try {
    result = verifyParts(parseArgs(process.argv.slice(2)));
  } catch (err) {
    result = { verdict: 'PARTS_BLOCKED', lines: [`PARTS_BLOCKED ${(err && err.message) || err}`] };
  }
  process.stdout.write(`${result.lines.join('\n')}\n`);
  process.exitCode = result.verdict === 'PARTS_GREEN' ? 0 : result.verdict === 'PARTS_RED' ? 1 : 3;
}

module.exports = { parseArgs, verifyParts, checkoutPart, removePart, partsFolder, lintStagedLine };
