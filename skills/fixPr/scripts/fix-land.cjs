#!/usr/bin/env node
'use strict';

// The fix agent's landing (fix-agent step 6 point 4), one call per phase.
//
// The land brief had the agent keep the remote sha by hand, fetch the base, test whether the
// branch holds it, rebase, abort on a conflict, reset to ORIG_HEAD after a red gate and choose
// between a plain push and a lease - eight git calls in the right order, with one value carried
// across all of them. This is that order: the agent runs a phase and acts on its one line.
//
// The lease is not a flag any more: a push that is no fast-forward of `origin/<branch>` - after a
// rebase, or after fix-commit.cjs folded the run's changes into a commit origin had - takes a lease
// on what the worktree last saw there; every other push is plain. Never a bare force.
//
// Usage: node fix-land.cjs --vars=<checksDir>/brief-vars.json --phase=rebase|undo|push
// Lines (FIXED IDENTIFIERS), one a call:
//   --phase=rebase  LAND_HELD | KEPT_BASE | REBASE_NOT_NEEDED | REBASED <old head> <new head>
//                   | REBASE_CONFLICT <files> | REBASE_SKIPPED <reason>
//   --phase=undo    REBASE_UNDONE <head> | NOTHING_TO_UNDO
//   --phase=push    PUSHED <commit> [lease <sha>] | PUSH_SKIPPED <reason> | PUSH_REJECTED <git's line>
//                   | PUSH_FAILED <git's line>
// After REBASED the gate runs once more (the agent's); red or timed out → --phase=undo, then push.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PHASES = ['rebase', 'undo', 'push'];
const STATE_FILE = 'land.json';

function parseArgs(argv) {
  const args = { vars: '', phase: '' };
  for (const arg of argv) {
    const m = arg.match(/^--([a-z-]+)=([\s\S]*)$/);
    if (!m) throw new Error(`Unknown argument ${arg}`);
    if (m[1] === 'vars') args.vars = m[2];
    else if (m[1] === 'phase') args.phase = m[2];
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (!args.vars) throw new Error('--vars is required');
  if (!PHASES.includes(args.phase)) throw new Error('--phase takes rebase, undo or push');
  return args;
}

function git(root, args) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return { ok: r.status === 0, status: r.status, out: String(r.stdout || '').trim(), err: String(r.stderr || r.error || '').trim() };
}

const firstLine = (text) => String(text || '').split(/\r?\n/).find((l) => l.trim()) || '';

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function rebase({ root, base, landing }, stateFile) {
  if (landing === 'hold') return ['LAND_HELD'];
  const fetched = git(root, ['fetch', 'origin', base]);
  if (!fetched.ok) return [`REBASE_SKIPPED could not fetch origin/${base}: ${firstLine(fetched.err)}`];
  if (landing === 'keep-base') {
    // Other open pull requests are built on this branch: it moves only when it no longer merges.
    const merges = git(root, ['merge-tree', '--write-tree', '--quiet', `origin/${base}`, 'HEAD']);
    if (merges.status === 0) return ['KEPT_BASE'];
    if (merges.status !== 1) return [`REBASE_SKIPPED git merge-tree could not say whether it merges into origin/${base} (exit ${merges.status})`];
  }
  if (git(root, ['merge-base', '--is-ancestor', `origin/${base}`, 'HEAD']).ok) return ['REBASE_NOT_NEEDED'];
  const before = git(root, ['rev-parse', 'HEAD']).out;
  const moved = git(root, ['rebase', `origin/${base}`]);
  if (!moved.ok) {
    const files = git(root, ['diff', '--name-only', '--diff-filter=U']).out.split(/\r?\n/).filter(Boolean);
    git(root, ['rebase', '--abort']);
    // Never resolved here: it is a merge of other people's work, not a review comment.
    if (files.length) return [`REBASE_CONFLICT ${files.join(', ')}`];
    return [`REBASE_SKIPPED git rebase origin/${base} failed: ${firstLine(moved.err) || firstLine(moved.out)}`];
  }
  const after = git(root, ['rev-parse', 'HEAD']).out;
  fs.writeFileSync(stateFile, `${JSON.stringify({ rebasedFrom: before, rebasedTo: after }, null, 1)}\n`);
  return [`REBASED ${before} ${after}`];
}

function undo({ root }, stateFile) {
  const state = readState(stateFile);
  // Back to the commit the rebase started from - by its sha, not ORIG_HEAD, which any later git
  // call may have moved - and only while the worktree still stands where the rebase left it.
  if (!state.rebasedFrom || git(root, ['rev-parse', 'HEAD']).out !== state.rebasedTo) return ['NOTHING_TO_UNDO'];
  const back = git(root, ['reset', '--hard', state.rebasedFrom]);
  if (!back.ok) return [`NOTHING_TO_UNDO git reset failed: ${firstLine(back.err)}`];
  fs.rmSync(stateFile, { force: true });
  return [`REBASE_UNDONE ${state.rebasedFrom}`];
}

function push({ root, branch, landing, pushes }, deps) {
  if (landing === 'hold') return ['PUSH_SKIPPED held: the orchestrator lands this part'];
  if (!pushes) return ['PUSH_SKIPPED --no-push'];
  const remote = git(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]).out;
  const lease = remote && !git(root, ['merge-base', '--is-ancestor', remote, 'HEAD']).ok ? remote : null;
  const res = require('./restack.cjs').push({ worktree: root, branch, lease }, { pushRetry: deps.pushRetry });
  if (res.pushed) return [`PUSHED ${res.commit}${lease ? ` lease ${lease}` : ''}`];
  return [`${res.rejected ? 'PUSH_REJECTED' : 'PUSH_FAILED'} ${res.errors[0] || 'push failed'}`];
}

function landPhase(args, deps = {}) {
  const vars = JSON.parse(fs.readFileSync(args.vars, 'utf8'));
  const options = { root: vars.ROOT, branch: vars.BRANCH, base: vars.BASE, landing: vars.LANDING || 'rebase', pushes: vars.PUSH !== 'no' };
  if (!options.root || !options.branch || !options.base) throw new Error(`${args.vars} names no ROOT, BRANCH or BASE`);
  const stateFile = path.join(vars.CHECKS_DIR || path.dirname(args.vars), STATE_FILE);
  if (args.phase === 'rebase') return rebase(options, stateFile);
  if (args.phase === 'undo') return undo(options, stateFile);
  return push(options, deps);
}

if (require.main === module) {
  let lines;
  try {
    lines = landPhase(parseArgs(process.argv.slice(2)));
  } catch (err) {
    lines = [`LAND_REFUSED ${(err && err.message) || err}`];
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  process.exitCode = /^(LAND_REFUSED|PUSH_REJECTED|PUSH_FAILED|REBASE_CONFLICT)/.test(lines[0]) ? 1 : 0;
}

module.exports = { parseArgs, landPhase, PHASES, STATE_FILE };
