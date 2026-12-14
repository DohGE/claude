#!/usr/bin/env node
'use strict';

// "Create pull request" for a split task, as one script: the fix-ups folded into their parts,
// every part proven green on its own, every part branch pushed, and one pull request per part -
// part 1 into the base, part n into part n-1, so each shows only its own diff.
//
// It was four calls and a shell loop the orchestrator wrote by hand from two reference files, and
// nothing in it checked a part by itself: five pull requests were opened on a stack whose only
// tested tree was the last part's. Now a part that does not pass the project's lint, typecheck,
// unit tests and build stops the flow before anything is pushed (verify-parts.cjs).
//
// Usage: node finish-split-pr.cjs --root=<the task's worktree> --project=<main checkout> --task-dir=<SESSION>/tasks/<id>
//          --branch=<the form's branch> --base=<base branch> --parts=<N> --message=<commit message>
// Each part's description is <task-dir>/pr-body-<n>.md (pr-body.md when a part has none).
// A part whose line of the form's split names its own branch or commit message (task-info.cjs
// partNames, read from the run's pipeline-state.json; <task-dir>/part-names.json - one
// {"branch","message"} or null per part - replaces what was read) is PUBLISHED under them: the
// same tree, committed again with that message on the published part before it, pushed to that
// branch, its pull request titled after it. The working branches `<branch>-part-<n>` and their
// "(part n/N)" subjects stay as they are - the fix-ups find their part by them.
// Prints as it goes, stopping at the first failure (FIXED IDENTIFIERS):
//   split-fixups.cjs's line: FIXUPS_APPLIED {…} | NOTHING_STAGED | FIXUPS_KEPT <reason>
//   after FIXUPS_KEPT, finish-pr.cjs's lines for the amend of the last part: PRECOMMIT_FAILED <errorsPath> |
//     PRECOMMIT_TIMEOUT <errorsPath> (timed out twice: not proven, not broken) |
//     COMMITTED <sha> | COMMIT_REFUSED <log> + CHANGES_KEPT / CHANGES_RESTORED / CHANGES_LOST <snapshot>
//   verify-parts.cjs's lines: PART <n> GREEN | RED … | BLOCKED … (a step that timed out is BLOCKED) |
//     PARTS_NO_LINT <reason>, then PARTS_GREEN | PARTS_RED <n,…> | PARTS_BLOCKED <reason>
//   NAMED <n> <branch> <subject> per part published under a name of its own
//   PUSHED <branch> per part | PUSH_FAILED <branch> <reason>
//   PR_CREATED <url> | PR_EXISTS <url> | PR_FAILED <reason>, one per part, in order
// Exit 0 when every part has its pull request.

const fs = require('node:fs');
const path = require('node:path');

const { splitFixups } = require('./split-fixups.cjs');
const { verifyParts } = require('./verify-parts.cjs');
const { finishPr, pushBranches, gitIn, firstLine } = require('./finish-pr.cjs');
const { createPr } = require('./create-pr.cjs');
const { splitParts, partNames } = require('./task-info.cjs');

// The names the user gave the parts, one entry per part ({} for a part with none); null when no
// part has one. The override file first, else the form's split text as the server last saved it.
function readNames(options) {
  const clean = (list) => {
    if (!Array.isArray(list) || list.length !== options.parts) return null;
    const names = list.map((n) => ({
      ...(n && typeof n.branch === 'string' && n.branch.trim() ? { branch: n.branch.trim() } : {}),
      ...(n && typeof n.message === 'string' && n.message.trim() ? { message: n.message.trim() } : {}),
    }));
    return names.some((n) => n.branch || n.message) ? names : null;
  };
  try {
    return clean(JSON.parse(fs.readFileSync(path.join(options.taskDir, 'part-names.json'), 'utf8')));
  } catch {}
  try {
    const state = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(path.resolve(options.taskDir))), 'pipeline-state.json'), 'utf8'));
    const task = (state.tasks || []).find((t) => t && t.id === path.basename(path.resolve(options.taskDir)));
    return clean(partNames(splitParts(task && task.step1 && task.step1.taskSplit)));
  } catch {
    return null;
  }
}

// The parts as they are published: `{ branch, sha, title }` each, or `{ error }`. A part with a
// message of its own is committed again (the same tree) and so is every part above it; a part
// nothing renames keeps its commit.
function namedParts(options, names, git, partBranch, title) {
  const ask = (args) => { const r = git(args); return r.status === 0 ? String(r.stdout || '').trim() : ''; };
  const out = [];
  const taken = new Set([options.base]);
  let parentOld = '';
  let parentNew = '';
  for (let n = 1; n <= options.parts; n++) {
    const name = names[n - 1];
    const branch = name.branch || partBranch(n);
    if (name.branch && git(['check-ref-format', '--branch', name.branch]).status !== 0) return { error: `part ${n}: ${name.branch} is no branch name` };
    if (taken.has(branch)) return { error: `part ${n}: the branch ${branch} is named twice (or is the base)` };
    taken.add(branch);
    const old = ask(['rev-parse', '--verify', '--quiet', `refs/heads/${partBranch(n)}^{commit}`]);
    if (!old) return { error: `part ${n}: no branch ${partBranch(n)}` };
    let sha = old;
    if (name.message || parentNew !== parentOld) {
      const under = ask(['rev-parse', '--verify', '--quiet', `${old}^`]);
      if (!under || (n > 1 && under !== parentOld)) return { error: `part ${n}: ${partBranch(n)} is not one commit on part ${n - 1} - its name cannot be applied` };
      const tree = ask(['rev-parse', '--verify', '--quiet', `${old}^{tree}`]);
      const message = name.message || ask(['log', '-1', '--format=%B', old]);
      sha = tree && message ? ask(['commit-tree', tree, '-p', n === 1 ? under : parentNew, '-m', message]) : '';
      if (!sha) return { error: `part ${n}: could not commit ${partBranch(n)} again under its name` };
    }
    out.push({ n, branch, sha, old, named: Boolean(name.branch || name.message), title: name.message ? firstLine(name.message) : `${title} (part ${n}/${options.parts})` });
    parentOld = old;
    parentNew = sha;
  }
  return { parts: out };
}

// A published part goes to its branch by commit, with a lease on what origin holds: nothing, or
// what this flow put there before. A branch of that name with other work is never overwritten.
// Asked of every part before the first push, so a stack is published whole or not at all.
// `leaseOf` answers what origin holds on the part's branch ('' for nothing), or null when it is
// not this flow's to replace.
function leaseOf(git, part, working, say) {
  if (!part.named && part.sha === part.old) return '';
  const ref = `refs/heads/${part.branch}`;
  const listed = git(['ls-remote', 'origin', ref]);
  const remote = listed.status === 0 ? (String(listed.stdout || '').trim().split(/\s+/)[0] || '') : '';
  if (remote && remote !== part.sha) {
    git(['fetch', '--quiet', 'origin', ref]);
    const subject = String(git(['log', '-1', '--format=%s', remote]).stdout || '').trim();
    if (subject !== part.title && subject !== working) {
      say(`PUSH_FAILED ${part.branch} holds other work on origin ("${subject || remote}") - name the part's branch differently (part-names.json)`);
      return null;
    }
  }
  return remote;
}

function pushNamed(git, part, remote, say) {
  if (!part.named && part.sha === part.old) return pushBranches(git, [part.branch], true, say);
  const ref = `refs/heads/${part.branch}`;
  const push = git(['push', `--force-with-lease=${ref}:${remote}`, 'origin', `${part.sha}:${ref}`]);
  if (push.status !== 0) {
    say(`PUSH_FAILED ${part.branch} ${firstLine(push.out.split('\n').filter((l) => /error|rejected|fatal|denied/i.test(l)).join('\n') || push.out)}`);
    return false;
  }
  say(`PUSHED ${part.branch}`);
  return true;
}

function parseArgs(argv) {
  const args = { root: '', project: '', taskDir: '', branch: '', base: '', parts: 0, message: '' };
  for (const arg of argv) {
    const m = arg.match(/^--([a-z-]+)=([\s\S]*)$/);
    if (!m) throw new Error(`Unknown argument ${arg}`);
    if (m[1] === 'root') args.root = m[2];
    else if (m[1] === 'project') args.project = m[2];
    else if (m[1] === 'task-dir') args.taskDir = m[2];
    else if (m[1] === 'branch') args.branch = m[2].trim();
    else if (m[1] === 'base') args.base = m[2].trim();
    else if (m[1] === 'parts') args.parts = Number(m[2]);
    else if (m[1] === 'message') args.message = m[2];
    else throw new Error(`Unknown argument ${arg}`);
  }
  for (const key of ['root', 'taskDir', 'branch', 'base']) if (!args[key]) throw new Error(`--${key === 'taskDir' ? 'task-dir' : key} is required`);
  if (!(Number.isInteger(args.parts) && args.parts >= 2)) throw new Error('--parts=<N> is required (a split task has at least two)');
  if (!args.message.trim()) throw new Error('--message is required: every pull request is titled after it');
  if (!args.project) args.project = args.root;
  return args;
}

function finishSplitPr(options, seams = {}) {
  const lines = [];
  const say = (line) => { lines.push(line); if (seams.onLine) seams.onLine(line); };
  const git = seams.git || gitIn(options.root);
  const partBranch = (n) => `${options.branch}-part-${n}`;
  const stack = { root: options.root, base: options.base, branch: options.branch, parts: options.parts };

  // 1. Whatever the last step left staged goes into the part that wrote the lines it changes.
  const fixups = (seams.splitFixups || splitFixups)(stack);
  say(fixups);
  if (fixups.startsWith('FIXUPS_KEPT')) {
    // What could not be placed stays staged on the last part: it is amended into it, through the
    // project's own pre-commit gate.
    const amend = (seams.finishPr || finishPr)({ root: options.root, taskDir: options.taskDir, branch: partBranch(options.parts),
      base: options.base, message: '', amend: true, push: [], pr: false }, { onLine: say });
    if (!amend.ok) return { lines, ok: false };
  }

  // 2. Every part on its own: lint, typecheck, unit tests, build.
  const verified = (seams.verifyParts || verifyParts)({ ...stack, project: options.project, taskDir: options.taskDir,
    only: ['lint', 'typecheck', 'test', 'build'], part: 0 });
  for (const line of verified.lines) say(line);
  if (verified.verdict !== 'PARTS_GREEN') return { lines, ok: false };

  const title = firstLine(options.message) || options.branch;
  const names = seams.names !== undefined ? seams.names : readNames(options);
  if (names) {
    // 3-4, for a task whose parts the user named: each part published under its name.
    const published = namedParts(options, names, git, partBranch, title);
    if (published.error) {
      say(`PR_FAILED ${published.error}`);
      return { lines, ok: false };
    }
    for (const part of published.parts) if (part.named) say(`NAMED ${part.n} ${part.branch} ${part.title}`);
    const leases = [];
    for (const part of published.parts) {
      const lease = leaseOf(git, part, `${title} (part ${part.n}/${options.parts})`, say);
      if (lease === null) return { lines, ok: false };
      leases.push(lease);
    }
    for (const part of published.parts) {
      if (!pushNamed(git, part, leases[part.n - 1], say)) return { lines, ok: false };
    }
    let all = true;
    for (const part of published.parts) {
      const own = path.join(options.taskDir, `pr-body-${part.n}.md`);
      const shared = path.join(options.taskDir, 'pr-body.md');
      const line = (seams.createPr || createPr)({ root: options.root, head: part.branch, base: part.n === 1 ? options.base : published.parts[part.n - 2].branch,
        title: part.title, bodyFile: fs.existsSync(own) ? own : fs.existsSync(shared) ? shared : '' });
      say(line);
      if (line.startsWith('PR_FAILED')) all = false;
    }
    return { lines, ok: all };
  }

  // 3. The parts were rebuilt by the fix-ups, so they go with a lease.
  const branches = Array.from({ length: options.parts }, (_, i) => partBranch(i + 1));
  if (!pushBranches(git, branches, true, say)) return { lines, ok: false };

  // 4. One pull request per part, each on the part before it.
  let ok = true;
  for (let n = 1; n <= options.parts; n++) {
    const own = path.join(options.taskDir, `pr-body-${n}.md`);
    const shared = path.join(options.taskDir, 'pr-body.md');
    const bodyFile = fs.existsSync(own) ? own : fs.existsSync(shared) ? shared : '';
    const line = (seams.createPr || createPr)({ root: options.root, head: partBranch(n), base: n === 1 ? options.base : partBranch(n - 1),
      title: `${title} (part ${n}/${options.parts})`, bodyFile });
    say(line);
    if (line.startsWith('PR_FAILED')) ok = false;
  }
  return { lines, ok };
}

if (require.main === module) {
  let result;
  try {
    result = finishSplitPr(parseArgs(process.argv.slice(2)), { onLine: (line) => process.stdout.write(`${line}\n`) });
  } catch (err) {
    process.stdout.write(`PR_FAILED ${(err && err.message) || err}\n`);
    result = { ok: false };
  }
  process.exitCode = result.ok ? 0 : 1;
}

module.exports = { parseArgs, finishSplitPr, readNames };
