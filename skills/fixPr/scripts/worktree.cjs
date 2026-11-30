#!/usr/bin/env node
'use strict';

// The isolated checkout each branch is fixed in, created and torn down here so
// the user's own working tree is never touched by a run.
//
// The refusals below are the point of this file. A worktree that quietly starts
// from a stale local branch produces a commit built on code the reviewer never
// saw and a push that either fails or overwrites someone else's work - so every
// state that cannot end in a clean fast-forward push is refused by name, with
// the command that fixes it, instead of being forced through.

const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { sanitizeBranchName, countOf } = require('../../codeReview/scripts/review-context.cjs');
const { unlinkLinks } = require('../../implementNewFeature/scripts/remove-worktree.cjs');

const bootstrapTimeoutMs = 10 * 60 * 1000;

const depsModes = ['auto', 'install', 'link'];

function parseArgs(argv) {
  const args = { action: 'add', branch: '', project: process.cwd(), worktree: '', bootstrap: true, deps: 'auto', resume: false, base: '' };
  const unknown = [];
  for (const arg of argv) {
    if (arg === '--no-bootstrap') {
      args.bootstrap = false;
      continue;
    }
    const m = arg.match(/^--([a-z-]+)=(.*)$/);
    // This script removes directories, so a mistyped flag must stop it rather
    // than fall back to a default: a dropped `--worktree=` on a remove would
    // otherwise aim the removal at whatever the default formula computes.
    if (!m) { unknown.push(arg); continue; }
    if (m[1] === 'action') args.action = m[2];
    else if (m[1] === 'branch') args.branch = m[2];
    else if (m[1] === 'project') args.project = m[2];
    else if (m[1] === 'worktree') args.worktree = m[2];
    else if (m[1] === 'deps') args.deps = m[2];
    else if (m[1] === 'resume' && ['yes', 'no'].includes(m[2])) args.resume = m[2] === 'yes';
    else if (m[1] === 'base') args.base = m[2].trim();
    else unknown.push(arg);
  }
  if (unknown.length > 0) {
    throw new Error(`Unknown argument(s): ${unknown.join(', ')} (expected --action, --branch, --project, --worktree, --deps, --resume=yes|no, --base, --no-bootstrap).`);
  }
  if (!['add', 'remove'].includes(args.action)) {
    throw new Error(`Unknown --action=${args.action} (expected add|remove).`);
  }
  if (!depsModes.includes(args.deps)) {
    throw new Error(`Unknown --deps=${args.deps} (expected ${depsModes.join('|')}).`);
  }
  if (!args.branch && args.action === 'add') throw new Error('No branch given (expected --branch=<name>).');
  // A remove with neither of them has nothing to aim at: the default formula
  // would compute `fixpr-` from an empty branch name and then report that path
  // as "nothing to remove", which reads as a successful cleanup of a worktree
  // that is in fact still sitting on disk.
  if (!args.branch && !args.worktree && args.action === 'remove') {
    throw new Error('No branch or worktree given (expected --branch=<name> or --worktree=<path>).');
  }
  return args;
}

function git(project, gitArgs, options = {}) {
  return execFileSync('git', ['-C', project, ...gitArgs], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim();
}

function tryGit(project, gitArgs, options = {}) {
  try {
    return git(project, gitArgs, options);
  } catch {
    return null;
  }
}

// `<parent of project>/<project name>-worktrees/fixpr-<slug>`, the same shape
// implementNewFeature uses - worktrees sit NEXT TO the repository, never inside
// it, so nothing a run creates can ever be picked up as a project file, staged
// by a `git add -A`, or walked by a test runner.
function worktreesDirFor(project) {
  const root = path.resolve(project);
  return path.join(path.dirname(root), `${path.basename(root)}-worktrees`);
}

function worktreePathFor(project, branch) {
  return path.join(worktreesDirFor(project), `fixpr-${sanitizeBranchName(branch)}`);
}

// The parent is tidied away only when it is the one this skill invents. With an
// explicit `--worktree=<path>` the parent belongs to the caller - an empty
// directory of theirs is still theirs, and removing it is not part of taking a
// worktree down.
function removeOwnParent(project, worktree) {
  const parent = path.dirname(path.resolve(worktree));
  if (parent !== worktreesDirFor(project)) return;
  try {
    fs.rmdirSync(parent);
  } catch {
    // another branch still has a worktree here
  }
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Which worktree, if any, already holds this branch. `git worktree list
// --porcelain` prints a `worktree <path>` line followed by the `branch
// refs/heads/<name>` it has checked out, and the main checkout is one of them -
// which is exactly the case a user hits by running the skill on the branch they
// are standing on.
// git prints POSIX separators on every platform, so the answer is resolved back
// to a native path: a caller comparing it with one of ours would otherwise never
// match on Windows and read "held by nobody" off a branch that is held.
function worktreeHolding(project, branch) {
  const out = tryGit(project, ['worktree', 'list', '--porcelain']);
  if (!out) return null;
  let current = null;
  for (const line of out.split(/\r?\n/)) {
    const at = line.match(/^worktree (.*)$/);
    if (at) { current = at[1].trim(); continue; }
    const on = line.match(/^branch refs\/heads\/(.*)$/);
    if (on && on[1].trim() === branch) return current ? path.resolve(current) : null;
  }
  return null;
}

function refExists(project, ref) {
  return tryGit(project, ['rev-parse', '--verify', '--quiet', ref]) !== null;
}

// A branch the user has checked out is fixed on a branch of the run's own, made from origin and
// pushed to origin/<branch> (`HEAD:refs/heads/<branch>`). On 2026-11-06 part-4 of a stack fell
// out of the run because the user's terminal stood on it, and its comments waited for a second
// run. Only the user's own unpushed commits still stop it: they would be left behind.
const ownBranchPrefix = 'doh-fixpr/';
const ownBranchFor = (branch) => `${ownBranchPrefix}${branch}`;

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// rmdir of a folder a process still has open (a shell or test runner started in it, Windows)
// fails for a few seconds after that process is gone. Three folders of 2026-11-06 stayed for
// want of a second try, and each one blocked the next run of its branch.
function removeEmptyDir(dir, { delays = [500, 1000, 2000, 4000, 8000], wait = sleepMs, rmdir = fs.rmdirSync } = {}) {
  for (const delay of [0, ...delays]) {
    if (delay) wait(delay);
    try {
      rmdir(dir);
      return true;
    } catch {
      // still held
    }
  }
  return false;
}

function registeredWorktrees(project) {
  const out = tryGit(project, ['worktree', 'list', '--porcelain']) || '';
  return out.split(/\r?\n/).map((l) => l.match(/^worktree (.*)$/)).filter(Boolean).map((m) => path.resolve(m[1].trim()));
}

// Whether a folder in the way of a new worktree is litter of an earlier run: not a worktree git
// knows, no `.git`, no link (a linked node_modules is the main checkout's), and every file in it
// either ignored (build output, a copied .env) or identical to the branch's own. Such a folder
// holds nothing a person wrote, so it goes; anything else is named and left alone.
function leftoverVerdict(project, dir, refs, { limit = 20000 } = {}) {
  const here = path.resolve(dir);
  if (registeredWorktrees(project).some((w) => w.toLowerCase() === here.toLowerCase())) return { removable: false, reason: 'it is a worktree git still has registered' };
  const files = [];
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) throw Object.assign(new Error('link'), { verdict: `it holds a link, ${path.relative(here, full)} - remove that with rmdir, never recursively` });
      if (entry.name === '.git') throw Object.assign(new Error('git'), { verdict: 'it holds a .git' });
      if (st.isDirectory()) walk(full);
      else files.push(path.relative(here, full).replace(/\\/g, '/'));
      if (files.length > limit) throw Object.assign(new Error('many'), { verdict: `it holds more than ${limit} files` });
    }
  };
  try {
    walk(here);
  } catch (err) {
    return { removable: false, reason: err.verdict || `it cannot be read (${err.message})` };
  }
  if (files.length === 0) return { removable: true, reason: 'empty' };
  const gitDir = tryGit(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!gitDir) return { removable: false, reason: 'the repository could not be read' };
  const inTree = (args, input) => {
    const res = require('node:child_process').spawnSync('git', ['--git-dir', gitDir, '--work-tree', here, ...args], { cwd: here, input, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return res.status === 0 || (args[0] === 'check-ignore' && res.status === 1) ? String(res.stdout || '') : null;
  };
  // Ignore rules from the main checkout: the leftover may have lost its own .gitignore files.
  const ignoredOut = require('node:child_process').spawnSync('git', ['-C', project, 'check-ignore', '--no-index', '--stdin'], { input: files.join('\n'), encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const ignored = new Set(String(ignoredOut.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  const own = files.filter((f) => !ignored.has(f));
  if (own.length === 0) return { removable: true, reason: 'only ignored files' };
  const hashes = (inTree(['hash-object', '--stdin-paths'], own.join('\n')) || '').split(/\r?\n/).map((l) => l.trim());
  const blobsOf = refs.map((ref) => {
    const map = new Map();
    for (const line of (tryGit(project, ['ls-tree', '-r', ref]) || '').split(/\r?\n/)) {
      const m = line.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/);
      if (m) map.set(m[2], m[1]);
    }
    return map;
  });
  const foreign = own.filter((f, i) => !hashes[i] || !blobsOf.some((map) => map.get(f) === hashes[i]));
  if (foreign.length > 0) return { removable: false, reason: `it holds ${foreign.length} file(s) the branch does not have as they are, e.g. ${foreign.slice(0, 3).join(', ')}` };
  return { removable: true, reason: `only ${own.length} file(s) of the branch itself and ignored files` };
}

// Where the branch stands against its remote, which decides whether a fix can
// end in a plain `git push`:
// - `remote-only`  - nothing local yet; the worktree is created from origin.
// - `in-sync`      - identical; nothing to reconcile.
// - `behind`       - the worktree fast-forwards onto origin before any fixing.
// - `ahead`        - local commits not pushed yet; they ride along, push works.
// - `diverged`     - both moved; no push can succeed without a decision this
//                    script has no business making, so the branch is refused.
// - `local-only`   - no remote branch at all; the push would need `-u`, and a
//                    pull request always has a remote branch, so this means the
//                    branch was never the one the PR was opened from.
function branchState(project, branch) {
  const local = refExists(project, `refs/heads/${branch}`);
  const remote = refExists(project, `refs/remotes/origin/${branch}`);
  if (!local && !remote) return { state: 'missing' };
  if (!local) return { state: 'remote-only' };
  if (!remote) return { state: 'local-only' };
  // Through `countOf`, never `Number()`: `tryGit` answers null on a failed call and
  // `Number(null)` is 0, so a rev-list that never ran would report the branch as
  // in-sync with origin and the run would fix on top of code the reviewer never saw.
  const ahead = countOf(tryGit(project, ['rev-list', '--count', `origin/${branch}..${branch}`]));
  const behind = countOf(tryGit(project, ['rev-list', '--count', `${branch}..origin/${branch}`]));
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return { state: 'unknown' };
  if (ahead === 0 && behind === 0) return { state: 'in-sync', ahead, behind };
  if (ahead === 0) return { state: 'behind', ahead, behind };
  if (behind === 0) return { state: 'ahead', ahead, behind };
  return { state: 'diverged', ahead, behind };
}

// The local commits origin/<branch> lacks, sorted by whether they are work that exists nowhere else.
// On 2026-11-24 and 2026-11-27 a branch was refused for "22 unpushed commits": the local branch, in
// a task's worktree, was a stale copy from before a rebase - 21 commits already in the base through
// squash-merged pull requests, and the old version of its own commit. The user finally wrote "porzuć
// commity i napraw pull request". A commit is
//   contained - reachable from origin/<base>, or the same patch (`git cherry`, patch-id) is in
//               origin/<base> or origin/<branch>;
//   rewritten - only with `rewritten: true` (a diverged branch, whose origin was rewritten): a commit
//               of origin/<branch>, or a squash `<subject> (#N)` of origin/<base>, has its subject and
//               was made no earlier - the pre-rebase copy of it. A newer local commit under an older
//               subject (a stopped run's rebased, unpushed CR) stays real;
//   real      - anything else, named in the refusal.
// A merge commit is no work of its own when every parent it adds is contained or rewritten.
// `base` defaults to origin/HEAD. null when git cannot say.
function classifyAhead(project, branch, base, { rewritten = false } = {}) {
  const local = `refs/heads/${branch}`;
  const remote = `refs/remotes/origin/${branch}`;
  const baseRef = [base ? `refs/remotes/origin/${base}` : null, 'refs/remotes/origin/HEAD'].find((r) => r && refExists(project, r)) || null;
  const listed = tryGit(project, ['log', '--topo-order', '--reverse', '--format=%H%x09%ct%x09%P%x09%s', local, `^${remote}`]);
  if (listed === null) return null;
  const commits = listed.split(/\r?\n/).filter(Boolean).map((line) => {
    const [sha, time, parents, ...subject] = line.split('\t');
    return { sha, time: Number(time), parents: parents ? parents.split(' ') : [], subject: subject.join('\t') };
  });
  const outsideBase = new Set(baseRef ? (tryGit(project, ['rev-list', local, `^${remote}`, `^${baseRef}`]) || '').split(/\r?\n/).filter(Boolean) : commits.map((c) => c.sha));
  const samePatch = new Set();
  for (const upstream of [remote, baseRef].filter(Boolean)) {
    for (const line of (tryGit(project, ['cherry', upstream, local]) || '').split(/\r?\n/)) {
      const m = line.match(/^-\s+([0-9a-f]+)/);
      if (m) samePatch.add(m[1]);
    }
  }
  // Subjects origin holds again, each with the newest time it was made: a squash keeps the pull
  // request's title with " (#N)" appended.
  const again = new Map();
  if (rewritten) {
    const sources = [[remote, local], ...(baseRef ? [[baseRef, local]] : [])];
    for (const [ref, other] of sources) {
      const fork = tryGit(project, ['merge-base', ref, other]);
      const log = tryGit(project, ['log', '--first-parent', '-n', '3000', '--format=%ct%x09%s', fork ? `${fork}..${ref}` : ref]) || '';
      for (const line of log.split(/\r?\n/).filter(Boolean)) {
        const [time, ...rest] = line.split('\t');
        const subject = rest.join('\t').replace(/\s+\(#\d+\)$/, '').trim();
        again.set(subject, Math.max(again.get(subject) || 0, Number(time)));
      }
    }
  }
  const verdict = new Map();
  const out = { total: commits.length, contained: [], rewritten: [], real: [] };
  for (const c of commits) {
    let kind = 'real';
    if (!outsideBase.has(c.sha) || samePatch.has(c.sha)) kind = 'contained';
    else if (c.parents.length > 1) kind = c.parents.every((p) => !verdict.has(p) || verdict.get(p) !== 'real') ? 'contained' : 'real';
    else if (rewritten && again.has(c.subject.trim()) && again.get(c.subject.trim()) >= c.time) kind = 'rewritten';
    verdict.set(c.sha, kind);
    out[kind].push({ sha: c.sha, subject: c.subject });
  }
  return out;
}

const namedCommits = (list, max = 5) => `${list.slice(0, max).map((c) => `${c.sha.slice(0, 9)} ${c.subject}`).join('; ')}${list.length > max ? `; +${list.length - max} more` : ''}`;

// Which package manager the project is pinned to, decided by the lockfile it
// committed. `null` means there is no lockfile at all: nothing to install from,
// and a caller that only needs to RUN a script (checks.cjs) supplies its own
// fallback rather than having one guessed here.
function detectPackageManager(root) {
  const has = (name) => fs.existsSync(path.join(root, name));
  if (has('pnpm-lock.yaml')) return 'pnpm';
  if (has('yarn.lock')) return 'yarn';
  if (has('package-lock.json')) return 'npm';
  return null;
}

const installCommands = {
  pnpm: ['install', '--frozen-lockfile'],
  yarn: ['install', '--immutable'],
  npm: ['ci'],
};

// Why the HEAD of a failed install and not its tail: every package manager prints its
// diagnosis first and its usage help last. `npm ci` on a lockfile out of sync names the
// missing package in its third line and then forty lines of flag documentation, so the
// last five lines handed the reader "aliases: clean-install, ic, install-clean" as the
// reason their gate cannot run. The prefix-only lines every manager emits between
// paragraphs carry nothing, so dropping them keeps the five that travel real ones.
//
// Warnings are dropped while there is an error line to show: a slow `npm ci` writes dozens of
// `npm warn deprecated …` lines before its real error, and a failure of 2026-11-18 was reported by
// five deprecation notices and nothing else. A run killed by the timeout says so first - its
// output never got to an error line at all.
const warnLine = /^(npm|pnpm|yarn)?\s*(warn(ing)?|WARN)\b/i;
const errorLine = /^(npm\s+(error|ERR!)|ERR_PNPM_|\s*error\b|YN\d+:.*error)/i;

function installFailure(err) {
  const text = String((err && err.stderr) || (err && err.message) || err);
  const lines = text.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^(npm|pnpm|yarn)?\s*(error|warn|ERR!)?\s*$/i.test(line));
  const errors = lines.filter((line) => errorLine.test(line));
  const chosen = errors.length > 0 ? errors : lines.filter((line) => !warnLine.test(line));
  const head = (chosen.length > 0 ? chosen : lines).slice(0, 5).join(' ').trim();
  if (err && err.timedOut) {
    const minutes = Math.round((err.timeoutMs || bootstrapTimeoutMs) / 60000);
    return `the install did not finish within ${minutes} min and was stopped with every process it started${errors.length > 0 ? `; its first errors: ${head}` : ''}`;
  }
  return head;
}

// The runner that bounds an install: a child Node process starts the command, and on the
// deadline kills its WHOLE process tree. `execFileSync`'s own timeout kills only the process it
// started - on Windows the `cmd.exe` around the package manager's `.cmd` shim - and npm, orphaned,
// went on writing into node_modules: the retry that followed (`npm ci`) met it there with
// `ENOTEMPTY: rmdir node_modules\@…` (2026-11-18). `taskkill /T` (Windows) and a process group
// (elsewhere) reach every process the install started.
const boundedRunner = `
const o = JSON.parse(process.argv[1]);
const { spawn, spawnSync } = require('node:child_process');
const cap = 4 * 1024 * 1024;
const keep = (s, d) => (s.length + d.length > cap ? s : s + d);
let out = '';
let err = '';
let timedOut = false;
const child = spawn(o.cmd, o.args, { cwd: o.cwd, shell: o.shell, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
child.stdout.on('data', (d) => { out = keep(out, String(d)); });
child.stderr.on('data', (d) => { err = keep(err, String(d)); });
const timer = setTimeout(() => {
  timedOut = true;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}, o.timeoutMs);
child.on('error', (e) => { clearTimeout(timer); process.stdout.write(JSON.stringify({ status: null, error: e.message, stdout: out, stderr: err, timedOut })); });
child.on('close', (code) => { clearTimeout(timer); process.stdout.write(JSON.stringify({ status: code, stdout: out, stderr: err, timedOut })); });
`;

// The environment is inherited, never sent along: the options travel on a command line, which
// Windows caps at 32k characters.
function runBounded(cmd, args, { cwd, timeoutMs = bootstrapTimeoutMs, shell = false } = {}) {
  const res = spawnSync(process.execPath, ['-e', boundedRunner, JSON.stringify({ cmd, args, cwd, timeoutMs, shell })], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs + 60000,
  });
  try {
    return JSON.parse(String(res.stdout || '').trim());
  } catch {
    return { status: null, error: String(res.stderr || (res.error && res.error.message) || 'the install runner failed').trim(), stdout: '', stderr: '', timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT') };
  }
}

// A worktree is created from HEAD of the branch, so it carries neither
// `node_modules` nor the gitignored local config the project needs - and the
// gate before the commit runs the project's own lint, tests and build.
// Without this the gate would fail on every branch for want of a dependency
// tree, which reads as "the fixes broke the build".
//
// Never through a link: `npm ci` empties the node_modules it finds entry by entry, and through a
// junction those entries are the main checkout's - measured on npm 10 (Windows), the main
// checkout's node_modules was left empty and the link replaced by a folder of the worktree's own.
// A link found here is unlinked (the link alone) before the install starts.
// HUSKY=0 is not set: it would also skip writing the hook helpers a commit in this worktree runs,
// so what an install rewrites in tracked files is put back afterwards instead (add).
function installDependencies(root, { timeoutMs = bootstrapTimeoutMs, runner = runBounded } = {}) {
  const manager = detectPackageManager(root);
  if (!manager) return { manager: null, error: null };
  const cleared = clearDependencyFolder(path.join(root, 'node_modules'), { linksOnly: true });
  if (cleared.error) return { manager, error: cleared.error };
  // A shell is needed on Windows, where every package manager is a `.cmd` shim - and
  // with one, the finished command line is the documented form: Node deprecates
  // concatenating a separate args array into it without escaping (DEP0190). Joining is
  // lossless here because both halves are literals of this file: the manager name and
  // its entry in `installCommands`, neither of which holds a space.
  const useShell = process.platform === 'win32';
  const argv = installCommands[manager];
  const res = runner(useShell ? [manager, ...argv].join(' ') : manager, useShell ? [] : argv, { cwd: root, timeoutMs, shell: useShell });
  if (res.status === 0 && !res.timedOut) return { manager, error: null };
  const error = installFailure({ stderr: `${res.stderr || ''}\n${res.error || ''}\n${res.status !== 0 && !res.stderr ? res.stdout || '' : ''}`, timedOut: res.timedOut, timeoutMs });
  // What a stopped install leaves is half a tree: the next install meets it with ENOTEMPTY, the
  // gate with missing modules. It goes, so the worktree reads as "no dependencies" - the truth.
  if (res.timedOut) clearDependencyFolder(path.join(root, 'node_modules'));
  return { manager, error: error || `${manager} ${argv.join(' ')} exited with ${res.status}`, ...(res.timedOut ? { timedOut: true } : {}) };
}

const lockfileOf = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock' };

const sameText = (a, b) => {
  try {
    return fs.readFileSync(a, 'utf8').replace(/\r\n/g, '\n') === fs.readFileSync(b, 'utf8').replace(/\r\n/g, '\n');
  } catch {
    return false;
  }
};

const unlinkOne = (p) => {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p);
  }
};

const lstatOf = (p) => {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
};

// A folder deleted without ever following a link inside it: every link and junction under it is
// unlinked first (unlinkLinks, the link alone), then the rest goes. `fs.rmSync` itself does not
// follow a junction on the Node versions measured (22, Windows), and `rmdir /s` does not either
// - but `rm -rf <link>/` and npm do, and a folder that still held a junction to the main
// checkout's node_modules is exactly what an earlier version of this delete would have walked.
function removeTree(dir) {
  const st = lstatOf(dir);
  if (!st) return;
  if (st.isSymbolicLink()) {
    unlinkOne(dir);
    return;
  }
  if (st.isDirectory()) unlinkLinks(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

// A worktree's `node_modules` that is in the way: a link (a stale or dangling one, or one an
// earlier run left), a half-written folder of a stopped install, or a stray file. Removed without
// following any link. `linksOnly` leaves a real folder alone - what an install about to run in it
// reuses. `{ removed, error }`.
function clearDependencyFolder(target, { linksOnly = false } = {}) {
  const st = lstatOf(target);
  if (!st) return { removed: null, error: null };
  try {
    if (st.isSymbolicLink()) {
      unlinkOne(target);
      return { removed: 'link', error: null };
    }
    if (linksOnly) return { removed: null, error: null };
    removeTree(target);
    return { removed: st.isDirectory() ? 'folder' : 'file', error: null };
  } catch (err) {
    return { removed: null, error: `${target} could not be cleared (${(err && err.message) || err}); remove it by hand - a link with rmdir, never a recursive delete` };
  }
}

const sameFolder = (a, b) => {
  try {
    const k = (p) => fs.realpathSync.native(p);
    return process.platform === 'win32' ? k(a).toLowerCase() === k(b).toLowerCase() : k(a) === k(b);
  } catch {
    return false;
  }
};

// The main checkout's `node_modules`, linked in (a junction on Windows) instead of installed
// again: five worktrees installed one after another took about twenty minutes before the first
// fixing agent could start (2026-11-03). Only for a lockfile identical to the checkout's, so the
// tree is the one this branch asks for, and only when git ignores the link - a `node_modules/`
// pattern matches no link, and the link would then be one `git add` away from a commit.
// The link is the danger `remove` unlinks first: git's recursive delete walks into a junction.
// Whether the main checkout's `node_modules` holds what its package.json declares. On
// 2026-11-05 it held two folders of ~1000 (@babel, @nx - emptied the day before): five worktrees
// linked it, five agents found the gate dead one after another, each spent turns on why, and
// two ran `npm ci` against an unreachable registry. Answered before the link, it stops the run
// with one sentence the user can act on.
function dependencyHealth(project) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'));
  } catch {
    return { ok: true, missing: [], declared: 0 };
  }
  const names = [...new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})])];
  const missing = names.filter((name) => !fs.existsSync(path.join(project, 'node_modules', name, 'package.json')));
  return { ok: missing.length === 0, missing, declared: names.length };
}

// The install command a main checkout's node_modules is repaired with, for the messages below.
const repairCommand = (manager) => `${manager || 'npm'} ${(manager || 'npm') === 'npm' ? 'ci' : 'install'}`;

// The main checkout's node_modules as every check of it reads it - preflight.cjs before a run
// (checkDeps), linkDependencies before a link (`mainBroken`), remove around a worktree's removal
// (`mainModulesLost`) - so the three never disagree on what "broken" means. `state`: `ok`,
// `missing` (no folder: nothing to link, and an install next to a link emptied it on 2026-11-18)
// or `incomplete` (declared packages absent). `entries`: what the folder holds, null when gone.
function mainModulesHealth(project, manager = detectPackageManager(project) || 'npm') {
  const command = repairCommand(manager);
  const entries = entriesOf(path.join(project, 'node_modules'));
  if (entries === null) {
    return { ok: false, state: 'missing', entries, missing: [], declared: 0, command, reason: 'the main checkout has no node_modules' };
  }
  const health = dependencyHealth(project);
  if (!health.ok) {
    return {
      ok: false, state: 'incomplete', entries, missing: health.missing, declared: health.declared, command,
      reason: `the main checkout's node_modules misses ${health.missing.length} of ${health.declared} declared packages (${health.missing.slice(0, 3).join(', ')}${health.missing.length > 3 ? ', …' : ''})`,
    };
  }
  return { ok: true, state: 'ok', entries, missing: [], declared: health.declared, command, reason: null };
}

function entriesOf(dir) {
  try {
    return fs.readdirSync(dir).length;
  } catch {
    return null;
  }
}

function linkDependencies(project, root, manager, isIgnored = (dir) => tryGit(dir, ['check-ignore', '-q', 'node_modules']) !== null) {
  const lock = lockfileOf[manager];
  const source = path.join(project, 'node_modules');
  const target = path.join(root, 'node_modules');
  // The checkout itself is no worktree: its node_modules is the source, and clearing "what is in the
  // way" below would delete it.
  if (sameFolder(root, project)) return { linked: false, reason: 'the worktree is the main checkout itself' };
  const main = mainModulesHealth(project, manager);
  // A main checkout with no node_modules at all is broken too, whatever the lockfiles say: on
  // 2026-11-18 it was emptied by an install that ran next to (or through) a worktree's link to it,
  // so the one thing never to do then is an install inside a worktree. The user runs the install in
  // their checkout once; every worktree then links it.
  if (main.state === 'missing') {
    return { linked: false, mainBroken: true, reason: `${main.reason}: run \`${main.command}\` in ${project} first - never inside a worktree, whose install would sit next to a link to it` };
  }
  if (!lock || !sameText(path.join(project, lock), path.join(root, lock))) return { linked: false, reason: 'its lockfile differs from the main checkout' };
  if (!main.ok) {
    return { linked: false, mainBroken: true, reason: `${main.reason}: run \`${main.command}\` in ${project} first - never inside a worktree, whose node_modules is a link to it` };
  }
  // What is already there. A link to the main checkout's folder is the result this call wants (a
  // second launch of the same worktree). Anything else - a dangling or foreign link, the half
  // tree of a stopped install, an earlier run's folder - used to send the worktree to a ten-minute
  // install with `the worktree already has a node_modules` as the silent reason (2026-11-18, one
  // part of seven). The lockfile is the main checkout's and that checkout is healthy, so its
  // tree is the right one: the stale one is cleared (links unlinked, never followed) and linked.
  let replaced = null;
  const existing = lstatOf(target);
  if (existing && existing.isSymbolicLink() && sameFolder(target, source)) {
    if (!isIgnored(root)) return { linked: false, reason: 'git does not ignore a linked node_modules here' };
    return { linked: true, reason: null, reused: true };
  }
  if (existing) {
    const cleared = clearDependencyFolder(target);
    if (cleared.error) return { linked: false, reason: cleared.error };
    replaced = cleared.removed;
  }
  const makeLink = () => fs.symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    makeLink();
  } catch (err) {
    // Made by another process in the meantime: the same link is fine, anything else is cleared once.
    if (lstatOf(target) && sameFolder(target, source)) {
      // fall through to the ignore check
    } else {
      const again = clearDependencyFolder(target);
      try {
        if (again.error) throw err;
        makeLink();
      } catch (err2) {
        return { linked: false, reason: `the link could not be made (${(err2 && err2.message) || err2})` };
      }
    }
  }
  if (!isIgnored(root)) {
    unlinkOne(target);
    return { linked: false, reason: 'git does not ignore a linked node_modules here' };
  }
  return { linked: true, reason: null, ...(replaced ? { replaced } : {}) };
}

// `mode`: `auto` links when it can and installs otherwise, `install` always installs, `link`
// links or reports why it could not.
function provideDependencies(project, root, { mode = 'auto', install = installDependencies, isIgnored } = {}) {
  const manager = detectPackageManager(root);
  if (!manager) return { manager: null, linked: false, error: null };
  if (mode !== 'install') {
    const link = linkDependencies(project, root, manager, isIgnored);
    if (link.linked) return { manager, linked: true, error: null, ...(link.replaced ? { replaced: link.replaced } : {}) };
    // A broken main checkout is the user's to repair, once, before the run - not five installs
    // in five worktrees against a registry that may not even answer.
    if (link.mainBroken) return { manager, linked: false, mainBroken: true, error: link.reason };
    if (mode === 'link') return { manager, linked: false, error: `node_modules could not be linked: ${link.reason}` };
    // Why it installs, kept: the install that ran instead of a link on 2026-11-18 left no trace of
    // the reason, and nobody could tell afterwards which of five it was.
    return { ...install(root), linked: false, linkRefused: link.reason };
  }
  return { ...install(root), linked: false };
}

// The project's doh config lives in its gitignored `.claude/doh/`, so a worktree checked out
// from HEAD has none of it: no rulebook for the fixing agent and its self-review (the run of
// 2026-11-03 reviewed without the project's naming rules), no gate config for checks.cjs.
// Copied only where git ignores it in the worktree - a tracked `.claude/doh/` is checked out
// already, and a copy there would be an untracked file `remove` then refuses over.
const dohConfigEntries = ['local', 'instructions', 'checks.json'];

function copyMissing(from, to, rel) {
  let st;
  try {
    st = fs.statSync(from);
  } catch {
    return [];
  }
  if (st.isDirectory()) {
    return fs.readdirSync(from).flatMap((name) => copyMissing(path.join(from, name), path.join(to, name), `${rel}/${name}`));
  }
  if (fs.existsSync(to)) return [];
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    return [rel];
  } catch {
    return [];
  }
}

function copyDohConfig(project, root, isIgnored = (rel) => tryGit(root, ['check-ignore', '-q', rel]) !== null) {
  return dohConfigEntries.flatMap((entry) => {
    const rel = `.claude/doh/${entry}`;
    return isIgnored(rel) ? copyMissing(path.join(project, rel), path.join(root, rel), rel) : [];
  });
}

// The self-review writes its report into the worktree (`.claude/doh/codeReview/runs/`), which
// git ignores and `git worktree remove` deletes with the rest: the summary of 2026-11-03
// pointed at five reports that were gone. They move next to the run's other artifacts first.
function keepReports(project, worktree, branch) {
  const from = path.join(worktree, '.claude', 'doh', 'codeReview', 'runs');
  if (!isDirectory(from) || !isDirectory(path.join(project, '.claude'))) return { dir: null, reports: [] };
  const dir = path.join(project, '.claude', 'doh', sanitizeBranchName(branch), 'codeReview', 'runs');
  fs.cpSync(from, dir, { recursive: true, force: false, errorOnExist: false });
  const reports = [];
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const p = path.join(at, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/^raport\.(md|html)$/.test(entry.name)) reports.push(p);
    }
  };
  walk(dir);
  return { dir, reports: reports.sort() };
}

// Folders that never hold a hand-written `.env` and are the ones big enough to
// make a full recursive walk cost real time.
const notWalked = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage',
  '.angular', '.next', '.nuxt', '.cache', '.turbo', '.idea', '.vscode',
]);

// Every `.env*` file of the project, at the same path relative to the root. They
// are gitignored, so a fresh worktree has none of them, and the one nested in a
// workspace package is the one whose absence looks like an application bug
// rather than a missing file.
function copyEnvFiles(project, root, dir = '') {
  const from = path.join(project, dir);
  let entries;
  try {
    entries = fs.readdirSync(from, { withFileTypes: true });
  } catch {
    return [];
  }
  const copied = [];
  for (const entry of entries) {
    const rel = dir ? path.join(dir, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (notWalked.has(entry.name) || entry.name.startsWith('.claude')) continue;
      copied.push(...copyEnvFiles(project, root, rel));
      continue;
    }
    if (!entry.name.startsWith('.env')) continue;
    const target = path.join(root, rel);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(project, rel), target);
      copied.push(rel);
    } catch {
      // best-effort: a file that cannot be copied is reported by its absence
    }
  }
  return copied;
}

// The other local-only config a checkout keeps out of git and an app will not start without:
// `*.local.*` files such as `proxy.dpx.local.js` or `environment.local.ts`. Only what git
// IGNORES and does not track is copied - a tracked file of that name is in the worktree already,
// and copying the checkout's edited copy over it would carry uncommitted work across.
// Measured on a dpx worktree: without its `proxy.dpx.local.js` the dev server never came up,
// and two E2E runs failed with 32 times ERR_CONNECTION_REFUSED before anyone looked at a file.
const isLocalConfig = (name) => /(^|\.)local\.[A-Za-z0-9]+$/.test(name) && !name.startsWith('.env');

function copyLocalFiles(project, root, list = () => tryGit(project, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'])) {
  const copied = [];
  for (const rel of String(list() || '').split('\n').map((line) => line.trim()).filter(Boolean)) {
    // `--directory` collapses an ignored folder (node_modules/, dist/) into one entry.
    if (rel.endsWith('/') || !isLocalConfig(path.basename(rel))) continue;
    const parts = rel.split('/');
    if (parts.some((part) => notWalked.has(part) || part.startsWith('.claude'))) continue;
    const target = path.join(root, rel);
    if (fs.existsSync(target)) continue;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(project, rel), target);
      copied.push(rel);
    } catch {
      // best-effort, like the `.env*` copy: a file that cannot be copied is reported by its absence
    }
  }
  return copied;
}

// The pull request's branch from origin, never waiting on a prompt nobody can answer; the first
// line git wrote is the reason a failure carries.
function fetchBranch(project, branch) {
  try {
    git(project, ['fetch', 'origin', branch, '--quiet'], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return { ok: true, reason: '' };
  } catch (err) {
    const text = String((err && (err.stderr || err.message)) || '');
    return { ok: false, reason: text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '' };
  }
}

// What an install rewrites in tracked files. husky's `prepare` (`husky install`) writes
// `.husky/_/husky.sh` and `.husky/.gitignore`; a repository that tracks them and checks out with
// CRLF (core.autocrlf) finds both "modified" after every install - same content, other line
// endings. On 2026-11-18 that left every worktree of a seven-part stack dirty: restack warned
// "holds uncommitted changes" for each part, `remove` refused each worktree, and a cascade then
// stopped at "already exists and is kept". Generic, not husky's alone: any tracked file an
// install step changed in a worktree nobody has worked in yet is put back right after the step.
//
// Why put back, and not the alternatives: HUSKY=0 covers husky only and also skips the hook
// helpers a commit there runs; skip-worktree hides every later change of the file - an agent's
// real edit included - from status and from the commit. A checkout of the files the step changed
// touches nothing else, and the step's own result is recorded (path and content hash, in the
// worktree's private git dir, which `git worktree remove` deletes) so a later reinstall can be
// told apart from an edit.
const artefactRecordName = 'doh-install-artefacts.json';
// Paths no person edits in a worktree: husky's generated helpers.
const knownArtefact = (rel) => /^\.husky\/(_\/.+|\.gitignore)$/.test(rel);

// The tracked changes of a worktree as `{ xy, path }` (porcelain v1, NUL-separated: no quoting),
// or null when git cannot say.
function trackedChanges(root, { untracked = false } = {}) {
  const res = spawnSync('git', ['-C', root, 'status', '--porcelain=v1', '-z', `--untracked-files=${untracked ? 'all' : 'no'}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) return null;
  const parts = String(res.stdout || '').split('\0');
  const out = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    out.push({ xy, path: entry.slice(3) });
    if (xy[0] === 'R' || xy[0] === 'C') i += 1;
  }
  return out;
}

const fileHash = (file) => {
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
};

const recordPathOf = (root) => {
  const gitDir = tryGit(root, ['rev-parse', '--absolute-git-dir']);
  return gitDir ? path.join(gitDir, artefactRecordName) : null;
};

function readArtefactRecord(root) {
  const file = recordPathOf(root);
  try {
    return file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  } catch {
    return {};
  }
}

// The main checkout of a worktree: the folder its shared `.git` sits in.
function mainCheckoutOf(root) {
  const common = tryGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return common && path.basename(common) === '.git' ? path.dirname(common) : null;
}

// Tracked files changed by the step that just ran (`before`: what was changed already) put back,
// with what the step made of them recorded. Only an unstaged modification (` M`): an install
// stages nothing, and a staged change is someone's work.
function restoreInstallArtefacts(root, before) {
  const fresh = (trackedChanges(root) || []).filter((c) => c.xy === ' M' && !before.has(c.path)).map((c) => c.path);
  if (fresh.length === 0) return [];
  const file = recordPathOf(root);
  const record = readArtefactRecord(root);
  for (const rel of fresh) record[rel] = fileHash(path.join(root, rel));
  try {
    if (file) fs.writeFileSync(file, `${JSON.stringify(record, null, 1)}\n`, 'utf8');
  } catch {
    // without the record a later reinstall's copy is still recognised for the known paths
  }
  if (tryGit(root, ['checkout', '--', ...fresh]) === null) return [];
  return fresh;
}

// The tracked changes of a worktree that are an install's and nothing else's: a file whose content
// is byte for byte what an install of this worktree made of it (the record), or a known
// install-artefact path whose change git cannot see in its content (line endings only) or which
// equals the main checkout's copy - the same install, run there.
function installArtefacts(root, project) {
  const changes = (trackedChanges(root) || []).filter((c) => c.xy === ' M');
  if (changes.length === 0) return [];
  const record = readArtefactRecord(root);
  const main = project || mainCheckoutOf(root);
  const known = changes.filter((c) => knownArtefact(c.path)).map((c) => c.path);
  const contentChanged = new Set();
  if (known.length > 0) {
    const res = spawnSync('git', ['-C', root, 'diff', '--name-only', '-z', '--', ...known], { encoding: 'utf8', windowsHide: true });
    if (res.status !== 0) known.forEach((p) => contentChanged.add(p));
    else String(res.stdout || '').split('\0').filter(Boolean).forEach((p) => contentChanged.add(p));
  }
  return changes.filter((c) => {
    const hash = fileHash(path.join(root, c.path));
    if (hash && record[c.path] === hash) return true;
    if (!knownArtefact(c.path)) return false;
    if (!contentChanged.has(c.path)) return true;
    return Boolean(main) && path.resolve(main) !== path.resolve(root) && hash !== null && fileHash(path.join(main, c.path)) === hash;
  }).map((c) => c.path);
}

// The worktree's changes that are someone's work: everything but install artefacts. Untracked
// files count when asked for. Null when git cannot read the worktree.
function ownChanges(root, { project, untracked = false } = {}) {
  const changes = trackedChanges(root, { untracked });
  if (changes === null) return null;
  const artefacts = new Set(installArtefacts(root, project));
  return changes.filter((c) => !artefacts.has(c.path)).map((c) => c.path);
}

// Install artefacts discarded, but only when they are ALL the worktree holds (untracked files
// included): a worktree with real work stays exactly as it was for whoever inspects it.
function discardInstallArtefacts(root, project) {
  const all = trackedChanges(root, { untracked: true });
  if (!all || all.length === 0) return [];
  const artefacts = new Set(installArtefacts(root, project));
  if (!all.every((c) => artefacts.has(c.path))) return [];
  const list = [...artefacts];
  return tryGit(root, ['checkout', '--', ...list]) === null ? [] : list;
}

// Concurrent launches (Step 3 runs them in the background) write one repository: a fetch updates
// shared refs, `worktree add -b` writes the upstream into the shared config, and git fails a second
// writer at once ("could not lock config file") rather than waiting. The short git part of `add`
// therefore runs one launch at a time; the slow dependency step after it does not. A lock older
// than `staleMs` is a crashed run's, and a wait past `waitMs` goes on unlocked - git's own locks
// still refuse a real collision by name.
function withRepoLock(project, fn, { waitMs = 120000, staleMs = 300000, wait = sleepMs } = {}) {
  const common = tryGit(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common) return fn();
  const lock = path.join(common, 'doh-worktree.lock');
  const start = Date.now();
  let held = false;
  while (!held) {
    try {
      fs.mkdirSync(lock);
      held = true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') break;
      const st = lstatOf(lock);
      if (st && Date.now() - st.mtimeMs > staleMs) {
        try { fs.rmdirSync(lock); } catch { /* taken over by another run */ }
        continue;
      }
      if (Date.now() - start > waitMs) break;
      wait(250);
    }
  }
  try {
    return fn();
  } finally {
    if (held) {
      try { fs.rmdirSync(lock); } catch { /* already gone */ }
    }
  }
}

// What the brief says about a worktree: its rulebook (or that there is none, so no agent spends
// its calls looking) and how the app is started for a look at a fix (`checks.json` "visual":
// command, url, backend, authFile) - the fix agent's visual check; null when the project
// describes none.
function describeWorktree(worktree, result) {
  const rules = path.join(worktree, '.claude', 'doh', 'instructions');
  result.rulebook = isDirectory(rules) ? rules : null;
  try {
    const checks = JSON.parse(fs.readFileSync(path.join(worktree, '.claude', 'doh', 'checks.json'), 'utf8'));
    result.visual = checks && checks.visual && typeof checks.visual.command === 'string' ? checks.visual : null;
  } catch {
    result.visual = null;
  }
}

function add(options) {
  const project = path.resolve(options.project || process.cwd());
  const result = withRepoLock(project, () => checkoutWorktree(options, project), options.lock);
  if (!result.created || result.errors.length > 0) return result;
  return bootstrapWorktree(options, project, result);
}

// The git half of `add`: the checks, the worktree and its fast-forward, under the repository lock.
// The rest - copies and dependencies - runs in `bootstrapWorktree` once the lock is released.
function checkoutWorktree(options, project) {
  // The git seam. It exists for the one failure this function has to clean up
  // after - a fast-forward that does not take - which no arrangement of a real
  // repository produces: a branch that is strictly behind always fast-forwards.
  // Everything outside `add` runs the real command.
  const run = options.git || tryGit;
  const branch = options.branch;
  // `installed` answers the one question the gate depends on: does this worktree
  // have a dependency tree it can run lint/test/build against? Every early
  // return below leaves it false, which is the truth for a worktree that was
  // never created.
  const result = { action: 'add', branch, project, worktree: null, created: false, installed: false, warnings: [], errors: [] };

  if (run(project, ['rev-parse', '--git-dir']) === null) {
    result.errors.push(`Not a git repository: ${project}`);
    return result;
  }
  // The pull request's branch as GitHub has it is the only correct starting
  // point, and a repository that has not fetched in a week does not have it.
  // preflight.cjs has proven origin reachable before the run, so a failure here is rare - and its
  // reason travels with it: on 2026-11-18 the bare "Could not fetch" came seven times while the
  // cause (a credential store git could not use from this process) stayed hidden until the push.
  const fetched = options.git ? { ok: run(project, ['fetch', 'origin', branch, '--quiet']) !== null, reason: '' } : fetchBranch(project, branch);
  if (!fetched.ok) {
    result.warnings.push(`Could not fetch origin/${branch}${fetched.reason ? ` (${fetched.reason})` : ''}; working from the refs already in the repository - preflight.cjs names the fix.`);
  }

  // --resume=yes (fixpr-resume.cjs): a run whose orchestrator died goes on where it stopped. The
  // worktree it made, still registered for this branch or the run's own branch of it, is taken as
  // it is - uncommitted work and all - instead of the refusal "a worktree git still has registered".
  // On 2026-11-18 the orchestrator re-created one by hand after a crash.
  const resume = Boolean(options.resume);
  if (resume) {
    const at = path.resolve(options.worktree || worktreePathFor(project, branch));
    const same = (p) => Boolean(p) && path.resolve(p).toLowerCase() === at.toLowerCase();
    const holder = [branch, ownBranchFor(branch)].find((b) => same(worktreeHolding(project, b)));
    if (holder && isDirectory(at)) {
      result.worktree = at;
      result.reused = true;
      if (holder !== branch) {
        result.localBranch = holder;
        const user = worktreeHolding(project, branch);
        if (user) result.heldBy = user;
      }
      result.warnings.push(`Took ${at}, the worktree of the stopped run, as it is.`);
      describeWorktree(at, result);
      result.installed = isDirectory(path.join(at, 'node_modules'));
      // Its node_modules as the stopped run left it: the main checkout's link (fixpr-launch's
      // `linked`), or a folder of its own.
      const deps = lstatOf(path.join(at, 'node_modules'));
      result.dependencies = { manager: null, linked: Boolean(deps && deps.isSymbolicLink()), reused: true, error: null };
      // A link to a main checkout whose node_modules went in the meantime (the stopped run's
      // removals) is as broken as at a first launch: stop, never install here.
      const main = result.dependencies.linked ? mainModulesHealth(project) : null;
      if (main && !main.ok) {
        result.mainBroken = true;
        result.warnings.push(`No dependencies for the gate: ${main.reason}: run \`${main.command}\` in ${project} first - never inside a worktree, whose node_modules is a link to it.`);
      }
      return result;
    }
  }

  const held = worktreeHolding(project, branch);
  const { state, ahead, behind } = branchState(project, branch);
  let own = null;
  // The run's own branch of a branch the user has checked out, holding the commit a stopped run
  // made and never pushed: checked out again as it is (--resume=yes only).
  let ownKept = false;
  // Local commits origin lacks, on a branch held elsewhere or diverged from origin: a stale copy
  // whose every commit is already on origin (classifyAhead) is left as it is, and the run works
  // from origin/<branch> on a branch of its own. Real work refuses the branch, by name.
  let staleCopy = null;
  if ((held && (state === 'ahead' || state === 'diverged')) || (!held && state === 'diverged' && !resume)) {
    const sorted = classifyAhead(project, branch, options.base, { rewritten: state === 'diverged' });
    const real = sorted ? sorted.real : [];
    if (!sorted || real.length > 0) {
      const named = sorted ? ` - ${real.length} of them exist nowhere else: ${namedCommits(real)}` : '';
      result.errors.push(held
        ? `Branch ${branch} is checked out in ${held} and holds ${ahead} commit(s) origin/${branch} does not have${named}. Push them (or drop them) first: a fix made beside them would leave them behind.`
        : `Branch ${branch} and origin/${branch} have diverged (${ahead} local, ${behind} remote commit(s))${named}. Reconcile them yourself - rebasing or merging on your behalf is not this skill's call.`);
      return result;
    }
    staleCopy = sorted;
  }
  if (held || staleCopy) {
    // Two working copies of one branch diverge silently, so the run's copy is a branch of its own.
    if (state === 'in-sync' || state === 'behind' || staleCopy) {
      own = ownBranchFor(branch);
      if (worktreeHolding(project, own)) {
        result.errors.push(`${own} is checked out in ${worktreeHolding(project, own)}: another run of ${branch} is still going, or its worktree was left behind. Remove that worktree first.`);
        return result;
      }
      if (refExists(project, `refs/heads/${own}`)) {
        const unpushed = tryGit(project, ['merge-base', '--is-ancestor', own, `origin/${branch}`]) === null;
        if (unpushed && resume) {
          ownKept = true;
          result.warnings.push(`${own} holds the stopped run's commit(s) origin/${branch} does not have; checked out as it is.`);
        } else if (unpushed) {
          result.errors.push(`${own} holds commits origin/${branch} does not have - an earlier run that could not push. Inspect it, then delete it (git branch -D ${own}).`);
          return result;
        } else tryGit(project, ['branch', '-D', own]);
      }
      result.localBranch = own;
      if (held) {
        result.heldBy = held;
        if (!staleCopy) result.warnings.push(`Branch ${branch} is checked out in ${held}; the fixes are made on ${own} (from origin/${branch}) and pushed to origin/${branch}. Your checkout's ${branch} then lags origin: git pull --rebase there once the run is done.`);
      }
      if (staleCopy) {
        result.staleCopy = { contained: staleCopy.contained.length, rewritten: staleCopy.rewritten.length };
        result.warnings.push(`The local ${branch}${held ? ` checked out in ${held}` : ''} is a stale copy: its ${ahead} commit(s) origin/${branch} lacks are all on origin already (${staleCopy.contained.length} in ${options.base ? `origin/${options.base}` : 'the base'} or origin/${branch}, ${staleCopy.rewritten.length} older version(s) of commits origin holds again). It is left as it is; the fixes are made on ${own} from origin/${branch} and pushed there. Drop the copy once nothing in it is wanted: ${held ? `git -C "${held}" reset --hard origin/${branch}` : `git branch -f ${branch} origin/${branch}`}.`);
      }
    }
  }

  if (state === 'missing') {
    result.errors.push(`Branch ${branch} exists neither locally nor on origin.`);
    return result;
  }
  if (state === 'local-only') {
    result.errors.push(`Branch ${branch} has no origin/${branch}, so its fixes could never be pushed to the pull request. Push the branch first.`);
    return result;
  }
  // A stopped run's commit rebased and never pushed: origin no longer matches it, and the landing
  // pushes it with the lease pinned to where origin stood when the run began.
  if (staleCopy) {
    // worked from origin on the run's own branch, above
  } else if (state === 'diverged' && resume) {
    result.warnings.push(`${branch} and origin/${branch} have diverged (${ahead} local, ${behind} remote commit(s)): the stopped run's local branch is checked out as it is; only its landing pushes it, with the lease.`);
  } else if (state === 'diverged') {
    result.errors.push(`Branch ${branch} and origin/${branch} have diverged (${ahead} local, ${behind} remote commit(s)). Reconcile them yourself - rebasing or merging on your behalf is not this skill's call.`);
    return result;
  }
  if (state === 'unknown') {
    result.errors.push(`Could not compare ${branch} with origin/${branch}.`);
    return result;
  }

  const worktree = path.resolve(options.worktree || worktreePathFor(project, branch));
  result.worktree = worktree;
  if (isDirectory(worktree)) {
    const refs = [`origin/${branch}`, `refs/heads/${branch}`, `refs/heads/${ownBranchFor(branch)}`].filter((r) => refExists(project, r));
    const verdict = leftoverVerdict(project, worktree, refs);
    if (!verdict.removable) {
      result.errors.push(`${worktree} already exists and is kept: ${verdict.reason}. Inspect it, then remove it (git worktree remove, or by hand) before starting a new run for this branch.`);
      return result;
    }
    try {
      // The verdict refused any folder holding a link; removeTree unlinks before it deletes all
      // the same, so a link made since cannot lead the delete out of the folder.
      removeTree(worktree);
    } catch (err) {
      result.errors.push(`${worktree} is a leftover of an earlier run (${verdict.reason}) but could not be removed: ${err.message}. A process may still hold it - close it, or remove the folder by hand.`);
      return result;
    }
    result.warnings.push(`Removed the leftover ${worktree} of an earlier run (${verdict.reason}).`);
  }

  try {
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
  } catch {
    // worktree add reports the real failure below
  }
  // `remote-only` has no local branch to check out, so one is created tracking
  // origin. Every other state already has the branch, and `worktree add <path>
  // <branch>` moves it into the new checkout.
  const addArgs = own
    ? (ownKept ? ['worktree', 'add', worktree, own] : ['worktree', 'add', worktree, '-b', own, `origin/${branch}`])
    : state === 'remote-only'
      ? ['worktree', 'add', worktree, '-b', branch, `origin/${branch}`]
      : ['worktree', 'add', worktree, branch];
  if (run(project, addArgs) === null) {
    result.errors.push(`git worktree add failed for ${branch} at ${worktree}.`);
    return result;
  }
  result.created = true;

  if (state === 'behind' && !own) {
    if (run(worktree, ['merge', '--ff-only', `origin/${branch}`]) === null) {
      result.errors.push(`${branch} is ${behind} commit(s) behind origin and could not be fast-forwarded.`);
      // Take the checkout back down. Nothing has been written into it yet - the
      // env files and the dependency install both come later - so git removes it
      // without a --force. Leaving it would turn one failed run into a branch
      // that can never be started again: the next run finds the directory and
      // refuses with "already exists", for a state the user never created.
      if (run(project, ['worktree', 'remove', worktree]) === null) {
        result.warnings.push(`The worktree at ${worktree} could not be removed after that failure; remove it with git worktree remove before the next run.`);
      } else {
        result.created = false;
        removeOwnParent(project, worktree);
      }
      return result;
    }
    result.warnings.push(`Fast-forwarded ${branch} onto origin/${branch} (${behind} commit(s)).`);
  }
  if (state === 'ahead' && !own) {
    result.warnings.push(`${branch} carries ${ahead} commit(s) that origin does not have; they will be pushed along with the fixes.`);
  }
  return result;
}

function bootstrapWorktree(options, project, result) {
  const { worktree } = result;
  result.envFiles = copyEnvFiles(project, worktree);
  result.dohConfig = copyDohConfig(project, worktree);
  describeWorktree(worktree, result);
  if (options.bootstrap === false) {
    result.dependencies = { manager: null, error: null, skipped: true };
    return result;
  }
  // Whatever is changed now is the copies' (a tracked `.env.example`): only what changes during the
  // dependency step is put back after it.
  const before = new Set((trackedChanges(worktree) || []).map((c) => c.path));
  const deps = (options.provide || provideDependencies)(project, worktree, { mode: options.deps || 'auto' });
  result.dependencies = deps;
  const restored = restoreInstallArtefacts(worktree, before);
  if (restored.length > 0) result.restoredArtefacts = restored;
  if (deps.linkRefused) result.warnings.push(`node_modules was installed, not linked from the main checkout: ${deps.linkRefused}.`);
  if (deps.replaced) result.warnings.push(`A stale node_modules ${deps.replaced} in the worktree was cleared (links unlinked, never followed) and the main checkout's linked in its place.`);
  result.installed = Boolean(deps.manager) && !deps.error;
  if (deps.mainBroken) {
    result.mainBroken = true;
    result.warnings.push(`No dependencies for the gate: ${deps.error}.`);
  } else if (deps.error) {
    // Not fatal: the fixing itself needs no dependency tree, only the
    // verification gate does. It reports its own failure, and saying so here is
    // what keeps that failure from reading as "the fixes broke the build".
    result.warnings.push(`${deps.manager} install failed in the worktree, so lint/test/build will not run: ${deps.error}`);
  } else if (!deps.manager && fs.existsSync(path.join(worktree, 'package.json'))) {
    // A package.json with no lockfile next to it: nothing could be installed, so
    // the worktree has no node_modules and the gate would fail on a missing
    // dependency rather than on the code. Saying so is what turns a silent
    // "gate skipped" in the summary into something the user can act on.
    result.warnings.push('No lockfile in the worktree, so no dependencies were installed and lint/test/build will not run. Commit a lockfile to have the gate run.');
  }
  return result;
}

function remove(options) {
  const project = path.resolve(options.project || process.cwd());
  const worktree = path.resolve(options.worktree || worktreePathFor(project, options.branch));
  const result = { action: 'remove', branch: options.branch || null, project, worktree, removed: false, warnings: [], errors: [] };
  if (!isDirectory(worktree)) {
    result.warnings.push(`${worktree} does not exist; nothing to remove.`);
    return result;
  }
  // No `--force`, ever. git refuses a worktree holding modified or untracked
  // files, and that refusal is the last guard against deleting work the
  // verification gate stopped from being committed. Asked first, so a refused
  // worktree keeps its linked node_modules for whoever inspects it.
  const refused = `git worktree remove refused ${worktree} - it still holds modified or untracked files. Inspect it, then remove it yourself once nothing there is worth keeping.`;
  // What an install rewrote (husky's helpers, see installArtefacts) is no one's work: when it is
  // ALL the worktree holds, it is put back, and the worktree goes without --force. Anything else
  // and the tree is left exactly as it is, for the refusal below.
  const discarded = discardInstallArtefacts(worktree, project);
  if (discarded.length > 0) result.discardedArtefacts = discarded;
  const status = tryGit(worktree, ['status', '--porcelain']);
  if (status === null || status.trim()) {
    result.errors.push(refused);
    return result;
  }
  const kept = keepReports(project, worktree, options.branch || path.basename(worktree));
  result.keptReportsDir = kept.dir;
  result.keptReports = kept.reports;
  // Read by the same health check as preflight.cjs and the link (mainModulesHealth).
  const before = mainModulesHealth(project).entries;
  // The main checkout's node_modules is watched across everything below: on 2026-11-19 it was
  // gone at the end of a run whose worktrees, linked to it, had been removed several times, and
  // nothing said when. Whether this remove took it or not, the next one would link nothing and
  // every later worktree would install. `entriesOf` alone missed it: a folder that is gone
  // answers null, and null was read as "nothing to compare".
  const finish = () => {
    const health = mainModulesHealth(project);
    const after = health.entries;
    if (before !== null && after === null) {
      result.mainModulesLost = true;
      result.errors.push(`The main checkout's node_modules disappeared while removing ${worktree}; run \`${health.command}\` there (${project}) before the next run.`);
    } else if (before !== null && after !== null && after < before) {
      result.mainModulesLost = true;
      result.errors.push(`The main checkout's node_modules went from ${before} to ${after} entries while ${worktree} was removed. Run \`${health.command}\` in ${project} before the next run.`);
    }
    return result;
  };
  result.unlinked = unlinkLinks(worktree).map((p) => path.relative(worktree, p));
  // Still a link after the unlink → git would walk into the main checkout's folder. Stop.
  const leftLink = ['node_modules'].map((n) => path.join(worktree, n)).find((p) => {
    try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
  });
  if (leftLink) {
    result.errors.push(`${leftLink} is still a link after unlinking; nothing was removed, so the folder it points at is safe. Remove the link by hand (rmdir, never a recursive delete), then run remove again.`);
    return finish();
  }
  let gitError = '';
  try {
    git(project, ['worktree', 'remove', worktree]);
  } catch (err) {
    gitError = String((err && err.stderr) || (err && err.message) || '').trim().split(/\r?\n/).filter(Boolean).pop() || 'git worktree remove failed';
  }
  if (gitError) {
    // git deletes file by file and stops at the first it cannot (a file another process holds
    // open, Windows). The tree is then half gone and the status above was clean: say what git
    // said and what is left, not "it holds modified files" (2026-11-05: two such refusals left
    // folders emptied while the message claimed uncommitted work).
    const left = entriesOf(worktree);
    if (left === null || left === 0) {
      tryGit(project, ['worktree', 'prune']);
      const gone = left === null || removeEmptyDir(worktree, options.rmdirRetry);
      result.warnings.push(gone
        ? `git worktree remove reported "${gitError}", but the worktree folder was ${left === null ? 'gone' : 'empty'}; pruned and removed it.`
        : `git worktree remove reported "${gitError}"; the worktree is pruned, but its empty folder ${worktree} is still held by a process (a shell or test runner started in it). The next add of this branch removes it.`);
    } else {
      result.errors.push(`git worktree remove stopped at "${gitError}" with ${left} entries left in ${worktree}; nothing uncommitted was there (status was clean). A process may hold a file open - close it (editor, test watcher, terminal in that folder), then run remove again.`);
      return finish();
    }
  }
  result.removed = true;
  finish();
  // The run's own branch of a branch the user had checked out (add): gone once origin holds it.
  const own = options.branch ? ownBranchFor(options.branch) : null;
  if (own && refExists(project, `refs/heads/${own}`) && !worktreeHolding(project, own)) {
    if (tryGit(project, ['merge-base', '--is-ancestor', own, `origin/${options.branch}`]) !== null) tryGit(project, ['branch', '-D', own]);
    else result.warnings.push(`Kept ${own}: it holds commits origin/${options.branch} does not have (a push that did not go through).`);
  }
  // The skill's own parent only ever holds its worktrees, so an empty one is
  // litter; rmdir fails harmlessly while another run still has one.
  removeOwnParent(project, worktree);
  return result;
}

function main() {
  let result;
  try {
    const args = parseArgs(process.argv.slice(2));
    result = args.action === 'add' ? add(args) : remove(args);
  } catch (err) {
    result = { errors: [String((err && err.message) || err)], warnings: [] };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.errors && result.errors.length ? 1 : 0);
}

module.exports = {
  parseArgs, worktreePathFor, worktreesDirFor, worktreeHolding, branchState, refExists,
  detectPackageManager, installDependencies, installFailure, copyEnvFiles, copyLocalFiles, isLocalConfig,
  linkDependencies, provideDependencies, copyDohConfig, keepReports, dependencyHealth, mainModulesHealth,
  add, remove, git, tryGit, removeEmptyDir, leftoverVerdict, ownBranchFor, classifyAhead,
  runBounded, removeTree, clearDependencyFolder, withRepoLock,
  trackedChanges, installArtefacts, restoreInstallArtefacts, discardInstallArtefacts, ownChanges, knownArtefact,
};

if (require.main === module) main();
