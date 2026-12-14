#!/usr/bin/env node
'use strict';

// One fixPr target made ready for its fix agent: its worktree (worktree.cjs) and its brief, with
// the brief's step files, rendered from the run file (pr-comments.cjs) - one call per branch.
//
// On 2026-11-16 the orchestrator built 22 `--set=` flags per part by hand from the collector's JSON
// and worktree.cjs's answer, about 1.5k characters a call, and wrote itself a helper script to stop
// paying for them. Every value is already in the run file or in worktree.cjs's answer; this script
// joins them, so the orchestrator spawns the agent on a path and copies no value.
//
// The brief is fix-agent.md; what the agent needs only at one step lives in its own file, read at
// that step: fix-visual-agent.md (the look at the running app) and fix-land-agent.md (rebase and
// push). Every value goes to <checksDir>/brief-vars.json as well, which split-work.cjs renders the
// workers' briefs from.
//
// What the launch was given and made (`launch`: push, language, worktree, the branch it is worked
// on, errors) is kept on the target in the run file: a run whose orchestrator died is resumed from
// it (fixpr-resume.cjs), and --resume=yes there takes the worktree the stopped run left as it is.
//
// Usage: node fixpr-launch.cjs --run=<fixpr-run-*.json> --branch=<branch> [--push=yes|no] [--language=<name>] [--resume=yes|no] [--safe-only=yes|no]
// Prints one JSON object: { branch, worktree, promptPath, visualBrief, landBrief, varsPath, installed,
// linked, heldBy, localBranch, mainBroken, reused, skipped, resultPath, ci, warnings, errors }.
// `skipped` ({ reason: "no-comments-ci-green", sha }): nothing to fix and CI green on the head - no
// brief, no agent; `resultPath` holds the result an agent would have left (a held part still gets
// its worktree). `ci`: CI's state on the head of a target with nothing to fix that was not green.
//
// SKILL.md Step 3 runs it in the background, one call per target, so a slow launch (an install of
// several minutes, bounded by worktree.cjs) never holds back the launches of the parts above it; the
// git part of worktree.cjs takes a repository lock, the dependency step runs side by side.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { updateRunFile } = require('./run-file.cjs');

const skillDir = path.resolve(__dirname, '..');
const references = path.join(skillDir, 'references');
// The placeholders this script fills (render-agent-prompt.test.cjs reads them as fixPr's contract).
const briefNames = ['ROOT', 'BRANCH', 'BASE', 'PR_NUMBER', 'PR_URL', 'COMMENTS', 'REPORT', 'CHECKS_DIR', 'COMMIT_MESSAGE', 'COMMIT_PREFIX', 'PROJECT', 'SKILL_DIR', 'PUSH', 'INSTALLED', 'LANGUAGE', 'LANDING', 'RULEBOOK', 'ABOVE', 'LOCAL', 'TASK', 'MEDIA', 'VISUAL', 'PRIORITY', 'RESTORE', 'WORKERS', 'VISUAL_BRIEF', 'LAND_BRIEF', 'SAFE_ONLY'];
// A part with this many items or more splits them among workers (split-work.cjs).
const workersFrom = 12;

function parseArgs(argv) {
  const args = { run: '', branch: '', push: 'yes', language: 'English', resume: 'no', safeOnly: 'no' };
  const unknown = [];
  for (const arg of argv) {
    const m = arg.match(/^--([a-z-]+)=(.*)$/);
    if (!m) { unknown.push(arg); continue; }
    if (m[1] === 'run') args.run = m[2];
    else if (m[1] === 'branch') args.branch = m[2];
    else if (m[1] === 'push') args.push = m[2];
    else if (m[1] === 'language') args.language = m[2];
    else if (m[1] === 'safe-only') args.safeOnly = m[2];
    else if (m[1] === 'resume') args.resume = m[2];
    else unknown.push(arg);
  }
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(', ')} (expected --run, --branch, --push, --language, --resume, --safe-only).`);
  if (!args.run || !args.branch) throw new Error('--run and --branch are required.');
  if (!['yes', 'no'].includes(args.push)) throw new Error('--push takes yes or no.');
  if (!['yes', 'no'].includes(args.safeOnly)) throw new Error('--safe-only takes yes or no.');
  if (!['yes', 'no'].includes(args.resume)) throw new Error('--resume takes yes or no.');
  return args;
}

// A plugin script, run as the documented CLI, its JSON answer parsed.
function runScript(script, args) {
  const res = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const last = String(res.stdout || '').trim().split(/\r?\n/).pop() || '';
  try {
    return JSON.parse(last);
  } catch {
    return { errors: [`${path.basename(script)} printed no JSON: ${String(res.stderr || res.stdout || '').trim().split(/\r?\n/)[0] || `exit ${res.status}`}`] };
  }
}

// `restore` (stack-preflight.cjs) as the commands that bring the files back, one per source part.
function restoreCommands(root, restore) {
  if (!Array.isArray(restore) || restore.length === 0) return 'none';
  const byFrom = new Map();
  for (const r of restore) {
    if (!byFrom.has(r.from)) byFrom.set(r.from, []);
    byFrom.get(r.from).push(r.path);
  }
  return [...byFrom.entries()].map(([from, paths]) => `- \`git -C "${root}" checkout origin/${from} -- ${paths.join(' ')}\``).join('\n');
}

// The launch kept on its target, read again right before the write and under the run file's lock
// (run-file.cjs): the launches of a run run side by side in the background, and the other scripts
// write the same file.
function recordLaunch(runFile, branch, out, options) {
  try {
    updateRunFile(runFile, (data) => {
      const t = (data.targets || []).find((x) => x.branch === branch);
      if (!t) return;
      t.launch = {
      at: new Date().toISOString(), push: options.push || 'yes', language: options.language || 'English', worktree: out.worktree || null,
      ...(options.safeOnly === 'yes' ? { safeOnly: 'yes' } : {}),
      ...(out.localBranch ? { localBranch: out.localBranch } : {}), ...(out.heldBy ? { heldBy: out.heldBy } : {}), ...(out.reused ? { reused: true } : {}),
      ...(out.skipped ? { skipped: out.skipped } : {}),
      // The reason travels with it: fixpr-summary.cjs puts it first, for the user to repair.
      ...(out.mainBroken ? { mainBroken: out.warnings.find((w) => /^No dependencies for the gate/.test(w)) || true } : {}), errors: out.errors,
      };
    });
  } catch (err) {
    out.warnings.push(`Could not keep the launch of ${branch} in ${runFile}: ${(err && err.message) || err}`);
  }
}

function launch(options, deps = {}) {
  const out = launchTarget(options, deps);
  recordLaunch(options.run, options.branch, out, options);
  return out;
}

// Nothing open against the pull request: no comment, no `--task`, no `--local` finding, no file
// the stack's split left out (`restore`). Only its gate is left to prove.
const nothingToFix = (target) => {
  const counts = target.counts || {};
  return (counts.candidates || 0) === 0 && !counts.task && !(target.restore || []).length;
};

// The result of an agent that never ran, for a target with nothing to fix whose CI is green on the
// head: fixpr-after.cjs, the landing of a held part and the summary read it like any other.
function skippedResult(target, sha) {
  return {
    type: 'result', committed: false, pushed: false, held: target.landing === 'hold', commit: null, commitMessage: null, priorCommits: [], rebased: false,
    reviewReport: null, reviewFindingsFixed: 0, reviewFindingsLeft: 0, fixed: 0, rejected: 0, answered: 0, fixedThreadIds: [], fixedVia: {}, fixedFindingIds: [],
    verdicts: [], uiUnverified: [], stackImpact: [], lessons: [], visualChecks: [], checksFixed: [], gate: null, verification: [],
    skipped: { reason: 'no-comments-ci-green', sha }, summary: `No open comments and CI green on ${sha}: no agent was started.`,
  };
}

function launchTarget(options, deps = {}) {
  const run = deps.run || runScript;
  const runData = JSON.parse(fs.readFileSync(options.run, 'utf8'));
  const target = (runData.targets || []).find((t) => t.branch === options.branch);
  if (!target) throw new Error(`${options.branch} is not a target of ${options.run}.`);
  const project = runData.project || path.dirname(options.run);
  const out = { branch: target.branch, warnings: [], errors: [] };
  // A pull request with nothing to fix got an agent only to run the gate: one ran 194 minutes and
  // ended in error, another 61 minutes and committed nothing (2026-11-17..30). CI on its head, one
  // look: green → no agent. Red, still running or silent → the agent, as before. A held part still
  // gets its worktree: its landing moves it there once the part below has landed.
  if (options.resume !== 'yes' && nothingToFix(target)) {
    const ci = run(path.join(__dirname, 'ci-status.cjs'), [`--project=${project}`, `--branches=${target.branch}`, '--timeout-min=0', '--logs=no']) || {};
    const head = (ci.branches || [])[0];
    if (head && head.state === 'success' && head.sha) {
      fs.writeFileSync(`${target.reportPath}.result.json`, `${JSON.stringify(skippedResult(target, head.sha), null, 1)}\n`, 'utf8');
      out.skipped = { reason: 'no-comments-ci-green', sha: head.sha };
      out.resultPath = `${target.reportPath}.result.json`;
      if (target.landing !== 'hold') return out;
    } else out.ci = head ? head.state : 'unknown';
  }
  const added = run(path.join(__dirname, 'worktree.cjs'), ['--action=add', `--branch=${target.branch}`, `--project=${project}`, ...(options.resume === 'yes' ? ['--resume=yes'] : []), ...(target.pr && target.pr.base ? [`--base=${target.pr.base}`] : [])]) || {};
  out.warnings.push(...(added.warnings || []));
  for (const key of ['heldBy', 'localBranch', 'mainBroken', 'reused']) if (added[key]) out[key] = added[key];
  if ((added.errors || []).length > 0 || !added.worktree) {
    out.errors.push(...((added.errors || []).length ? added.errors : ['worktree.cjs made no worktree']));
    return out;
  }
  out.worktree = added.worktree;
  out.installed = Boolean(added.installed);
  // The main checkout's node_modules linked in (no install ran); false names an install, whose
  // reason is among the warnings.
  out.linked = Boolean(added.dependencies && added.dependencies.linked);
  out.visual = Boolean(added.visual);
  if (added.mainBroken || out.skipped) return out;
  const stack = (runData.stacks || []).find((s) => s.includes(target.branch));
  const counts = target.counts || {};
  const promptPath = target.promptPath;
  const stem = promptPath.replace(/\.md$/i, '');
  const values = {
    ROOT: added.worktree,
    BRANCH: target.branch,
    BASE: target.pr.base,
    PR_NUMBER: String(target.pr.number),
    PR_URL: target.pr.url,
    COMMENTS: target.commentsPath,
    REPORT: target.reportPath,
    CHECKS_DIR: target.checksDir,
    COMMIT_MESSAGE: target.commitMessage,
    COMMIT_PREFIX: target.commitPrefix,
    PROJECT: project,
    SKILL_DIR: skillDir,
    PUSH: options.push || 'yes',
    INSTALLED: added.installed ? 'yes' : 'no',
    LANGUAGE: options.language || 'English',
    LANDING: target.landing || 'rebase',
    RULEBOOK: added.rulebook || 'none',
    ABOVE: ((target.stack && target.stack.allAbove) || []).join(', ') || 'none',
    LOCAL: target.local ? 'yes' : 'no',
    TASK: counts.task ? 'yes' : 'no',
    MEDIA: counts.media > 0 ? 'yes' : 'no',
    VISUAL: added.visual ? JSON.stringify(added.visual) : 'none',
    // Lower goes first in the machine's slot queue: the bottom of a stack holds every landing.
    PRIORITY: String(stack ? Math.max(0, stack.indexOf(target.branch)) : 0),
    RESTORE: restoreCommands(added.worktree, target.restore),
    WORKERS: (counts.candidates || 0) >= workersFrom ? 'yes' : 'no',
    VISUAL_BRIEF: `${stem}-visual.md`,
    LAND_BRIEF: `${stem}-land.md`,
    // `--safe-only`: only the fixes that cannot change what the code does (fix-agent.md).
    SAFE_ONLY: options.safeOnly === 'yes' ? 'yes' : 'no',
  };
  fs.mkdirSync(target.checksDir, { recursive: true });
  const varsPath = path.join(target.checksDir, 'brief-vars.json');
  fs.writeFileSync(varsPath, `${JSON.stringify(values, null, 1)}\n`, 'utf8');
  const rap = require('../../../scripts/render-agent-prompt.cjs');
  for (const [template, file] of [['fix-agent.md', promptPath], ['fix-visual-agent.md', values.VISUAL_BRIEF], ['fix-land-agent.md', values.LAND_BRIEF]]) {
    const rendered = rap.renderFile({ template: path.join(references, template), out: file, values });
    if (rendered.errors.length) out.errors.push(...rendered.errors.map((e) => `${template}: ${e}`));
  }
  if (out.errors.length) return out;
  Object.assign(out, { promptPath, visualBrief: values.VISUAL_BRIEF, landBrief: values.LAND_BRIEF, varsPath });
  return out;
}

function main() {
  let result;
  try {
    result = launch(parseArgs(process.argv.slice(2)));
  } catch (err) {
    result = { warnings: [], errors: [String((err && err.message) || err)] };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.errors.length ? 1 : 0);
}

module.exports = { parseArgs, launch, briefNames, restoreCommands, runScript };

if (require.main === module) main();
