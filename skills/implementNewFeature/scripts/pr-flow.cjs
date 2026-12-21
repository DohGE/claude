#!/usr/bin/env node
'use strict';

// "Create pull request", from the press of the button to the removed worktree, as ONE process the
// stepper server starts (server.cjs) - no session has to be listening.
//
// Until 0.39 the button only left an answer for the task's orchestrator, which then ran
// finish-pr.cjs. A press with no session behind it did nothing: a run resumed at its summary got
// no session (resume-run.cjs skipped a task that had one), the ask sat in the server's memory and
// went with the next restart, and `pr.status: requested` then refused every later press - one
// task sat on "Creating the pull request" from 2026-12-17 on, and a press on 12-18 was lost to a
// restart six seconds later. Every step of the flow is a script already, so it runs as a process
// of its own: started detached, it outlives the server, and it leaves what happened in the task's
// folder - `pr-result.json` - for whichever server is up when it ends.
//
// A pull request is the end of its task: its processes are stopped and its worktree removed right
// after (remove-worktree.cjs - never with --force, every link unlinked first). The branch and its
// commits stay. A worktree git would not let go of is kept and named, and the shutdown tries again.
//
// Usage: node pr-flow.cjs --task-dir=<SESSION>/tasks/<id> [--port=<stepper port>]
// Reads <task-dir>/pr-request.json (the server wrote it when the button was pressed).
// Prints the lines of finish-pr.cjs / finish-split-pr.cjs, after a pull request
// `WORKTREE_REMOVED <root>` or `WORKTREE_KEPT <reason>`, and last `PR_RESULT <json>` -
// { status: created | exists | failed, url, urls, commit, reason, worktree } - which it also writes
// to <task-dir>/pr-result.json. With --port it posts that record to the stepper as the task's `pr`.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { splitParts } = require('./task-info.cjs');
const { removeWorktree } = require('./remove-worktree.cjs');
const { PR_DONE } = require('./run-status.cjs');

const REQUEST_FILE = 'pr-request.json';
const RESULT_FILE = 'pr-result.json';
const BODY_FILE = 'pr-body.md';
const LOG_FILE = path.join('logs', 'pr-flow.log');
const REFUSALS = /^(PRECOMMIT_FAILED|PRECOMMIT_TIMEOUT|COMMIT_REFUSED|PUSH_FAILED|PR_FAILED|PARTS_RED|PARTS_BLOCKED)\b\s*(.*)$/;

function parseArgs(argv) {
  const args = { taskDir: '', port: 0 };
  for (const arg of argv) {
    const m = arg.match(/^--(task-dir|port)=(.+)$/);
    if (!m) throw new Error(`Unknown argument ${arg} (expected --task-dir=<SESSION>/tasks/<id> [--port=<n>])`);
    if (m[1] === 'task-dir') args.taskDir = m[2];
    else if (m[1] === 'port') args.port = Number(m[2]) || 0;
  }
  if (!args.taskDir.trim()) throw new Error('--task-dir is required');
  return args;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// The repository's main branch, as step 4 picks a base when the form named none.
function mainBranchOf(dir) {
  const r = spawnSync('git', ['-C', dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { encoding: 'utf8', windowsHide: true });
  return (r.status === 0 && String(r.stdout || '').trim()) || 'master';
}

// The one call the flow is, for the task the request describes.
function commandOf(request, { taskDir, scriptsDir = __dirname, mainBranch = mainBranchOf } = {}) {
  const root = request.root || '';
  const base = request.base || mainBranch(request.project || root);
  const message = String(request.commitMessage || '').trim() || request.branch;
  const parts = splitParts(request.taskSplit).length;
  if (parts) {
    const branch = request.splitBranch || String(request.branch || '').replace(/-part-\d+$/, '');
    return { script: path.join(scriptsDir, 'finish-split-pr.cjs'),
      args: [`--root=${root}`, `--project=${request.project || ''}`, `--task-dir=${taskDir}`, `--branch=${branch}`, `--base=${base}`,
        `--parts=${parts}`, `--message=${message}`] };
  }
  const body = path.join(taskDir, BODY_FILE);
  return { script: path.join(scriptsDir, 'finish-pr.cjs'),
    args: [`--root=${root}`, `--task-dir=${taskDir}`, `--branch=${request.branch}`, `--base=${base}`, `--message=${message}`,
      ...(fs.existsSync(body) ? [`--body-file=${body}`] : [])] };
}

// The first line of a log that says what went wrong: one naming an error, else the first one.
function decisive(file) {
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return `see ${file}`;
  }
  return (lines.find((l) => /\berror\b|✖|\bfailed\b|\bFAIL\b|TS\d{4}/.test(l)) || lines[0] || `see ${file}`).slice(0, 300);
}

// The scripts' lines as the task's `pr` record. What an orchestrator used to read off them by hand.
function outcomeOf(lines, { root = '' } = {}) {
  const urls = lines.map((l) => /^PR_(?:CREATED|EXISTS) (\S+)/.exec(l)).filter(Boolean).map((m) => m[1]);
  const commit = (lines.map((l) => /^COMMITTED (\S+)/.exec(l)).filter(Boolean).at(-1) || [])[1];
  const refusal = lines.map((l) => REFUSALS.exec(l)).find(Boolean);
  if (!refusal && urls.length) {
    return { status: lines.some((l) => l.startsWith('PR_CREATED')) ? 'created' : 'exists', url: urls[0], urls, ...(commit ? { commit } : {}) };
  }
  const failed = (reason) => ({ status: 'failed', reason });
  if (!refusal) return failed(`the flow ended without a pull request${lines.length ? `: ${lines.at(-1)}` : ' and without a line of output'}`);
  const [line, kind, rest] = refusal;
  if (kind === 'PRECOMMIT_FAILED') return failed(`pre-commit: ${decisive(rest)}`);
  if (kind === 'PRECOMMIT_TIMEOUT') {
    return failed(`the pre-commit gate timed out twice - not proven, not broken, nothing was committed: press "Try again" (${decisive(rest)})`);
  }
  if (kind === 'COMMIT_REFUSED') {
    const lost = lines.map((l) => /^CHANGES_LOST (\S+)/.exec(l)).find(Boolean);
    return failed(`commit refused: ${decisive(rest)}${lost ? ` - the staged work is in a snapshot: git -C "${root}" stash apply --index ${lost[1]}` : ''}`);
  }
  if (kind === 'PARTS_RED') {
    const part = lines.map((l) => /^PART (\d+) RED ([\w-]+)=(.+)$/.exec(l)).find(Boolean);
    return failed(part ? `part ${part[1]} does not pass ${part[2]} on its own: ${decisive(part[3])}` : line);
  }
  return failed(line);
}

function runScript(script, args, say) {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const lines = String(r.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (r.error) lines.push(`PR_FAILED ${path.basename(script)} did not run (${r.error.message})`);
  for (const line of lines) say(line);
  return lines;
}

// The task is over: nothing of it keeps a port or a folder.
function cleanup({ taskDir, project, root }) {
  try {
    spawnSync(process.execPath, [path.join(__dirname, 'task-processes.cjs'), 'cleanup', `--task-dir=${taskDir}`],
      { encoding: 'utf8', timeout: 120000, windowsHide: true });
  } catch { /* a process that would not stop keeps its folder: git refuses, and says so */ }
  try {
    return removeWorktree({ project, root });
  } catch (err) {
    return `WORKTREE_KEPT ${(err && err.message) || err}`;
  }
}

function runFlow({ taskDir }, seams = {}) {
  const say = seams.say || ((line) => process.stdout.write(`${line}\n`));
  const request = readJson(path.join(taskDir, REQUEST_FILE));
  let outcome;
  if (!request) {
    outcome = { status: 'failed', reason: `no ${REQUEST_FILE} in ${taskDir}: "Create pull request" was not pressed for this task` };
  } else {
    const { script, args } = commandOf(request, { taskDir, mainBranch: seams.mainBranch });
    outcome = outcomeOf((seams.run || runScript)(script, args, say), { root: request.root || '' });
    if (PR_DONE.includes(outcome.status) && request.root && request.project) {
      const line = (seams.cleanup || cleanup)({ taskDir, project: request.project, root: request.root });
      say(line);
      outcome.worktree = line.startsWith('WORKTREE_REMOVED') ? 'removed' : line.replace(/^WORKTREE_KEPT\s*/, 'kept: ');
    }
  }
  const result = { ...outcome, requestedAt: (request && request.requestedAt) || null, finishedAt: new Date().toISOString() };
  writeJson(path.join(taskDir, RESULT_FILE), result);
  try { fs.rmSync(path.join(taskDir, REQUEST_FILE), { force: true }); } catch { /* the next press writes it again */ }
  say(`PR_RESULT ${JSON.stringify(result)}`);
  return result;
}

// Started by the server: detached and writing to a file, so it ends its work whatever becomes of
// the process that started it. A result of an earlier press is removed first - it is not this one's.
function start({ taskDir, spawnImpl = spawn }) {
  try { fs.rmSync(path.join(taskDir, RESULT_FILE), { force: true }); } catch { /* settle() compares the press */ }
  const log = path.join(taskDir, LOG_FILE);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const fd = fs.openSync(log, 'w');
  let child;
  try {
    child = spawnImpl(process.execPath, [__filename, `--task-dir=${taskDir}`], { detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
  } finally {
    fs.closeSync(fd);
  }
  if (child && typeof child.unref === 'function') child.unref();
  const pid = child && Number.isInteger(child.pid) ? child.pid : null;
  const request = readJson(path.join(taskDir, REQUEST_FILE));
  if (request && pid) writeJson(path.join(taskDir, REQUEST_FILE), { ...request, pid });
  return { pid, log };
}

// What became of a flow: its result once it left one, null while its process still runs, else a
// failure that frees the button - never a `requested` that stays for good.
function settle(taskDir, { alive = isAlive } = {}) {
  const request = readJson(path.join(taskDir, REQUEST_FILE));
  const result = readJson(path.join(taskDir, RESULT_FILE));
  if (result && result.status && (!request || result.requestedAt === request.requestedAt)) return result;
  if (request && Number.isInteger(request.pid) && alive(request.pid)) return null;
  return { status: 'failed', reason: 'the pull request flow was interrupted before it finished (the server or the machine stopped) - press "Try again"' };
}

// The `pr` body POST /api/state takes.
const recordOf = (result) => Object.fromEntries(['status', 'url', 'urls', 'commit', 'reason', 'worktree']
  .filter((k) => result[k] !== undefined && result[k] !== null).map((k) => [k, result[k]]));

function post(port, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/api/state', method: 'POST', timeout: 5000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end(data);
  });
}

if (require.main === module) {
  (async () => {
    let result;
    try {
      const args = parseArgs(process.argv.slice(2));
      const taskDir = path.resolve(args.taskDir);
      result = runFlow({ taskDir });
      if (args.port) await post(args.port, { taskId: path.basename(taskDir), pr: recordOf(result) });
    } catch (err) {
      result = { status: 'failed', reason: String((err && err.message) || err) };
      process.stdout.write(`PR_RESULT ${JSON.stringify(result)}\n`);
    }
    process.exitCode = PR_DONE.includes(result.status) ? 0 : 1;
  })();
}

module.exports = { parseArgs, commandOf, outcomeOf, runFlow, start, settle, recordOf, cleanup, decisive, REQUEST_FILE, RESULT_FILE, BODY_FILE, LOG_FILE };
