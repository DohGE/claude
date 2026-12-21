#!/usr/bin/env node
'use strict';

// Waits for report parts to land on disk, for at most a few minutes, and says which of the
// two happened. The conversation that dispatched window walkers (SKILL.md Step 3, Windows)
// waits here instead of ending its turn: a sub-agent of the pipeline that ends its turn while
// its walker runs wakes the orchestrator above it with a "waiting on background work" notice -
// a whole-context turn for nothing - and a turn that sits idle past the prompt cache's lifetime
// pays for its context again when it resumes. A slice is kept under the cache's five minutes,
// and under the 180 s after which the harness moves a foreground command to the background: a
// 230 s slice left about twenty waiters running behind one run's agents (2026-11-16).
//
// The default slice is 150 s: at 170 s a waiter that started a few seconds into a busy machine's
// call crossed the 180 s limit and was moved to the background anyway (2026-12, three runs).
//
// Usage: node wait-part.cjs --path=<part file> [--path=<part file> ...] [--agent=<agentId> ...]
//        [--seconds=150] [--nonempty] [--all] [--contains=<text>]
// Prints one line per path, a FIXED IDENTIFIER: `PART_READY <path>` or `PART_PENDING <path>`.
// `--agent=<agentId>` waits for a sub-agent's END instead of a file it writes: the path is the
// record the SubagentStop hook leaves (scripts/agent-done.cjs) - JSON whose `message` is the
// agent's final message. Read it once it is `PART_READY`.
// With several paths - the last parts of the windows walked side by side - it returns as soon
// as one of them is ready, so the next window can take that walker's place.
// `--all` returns only when every path is ready (the result files of every group, the gate and
// the self-review of one branch), and `--contains=<text>` counts a file as ready once it holds
// that text (a background command's output that ends with a known line: `Tests:`, `"gate"`).
// Agents of one month wrote 143 wait loops of their own for these two (`w.sh`, `waitw.cjs`,
// `for i in $(seq ...)` over `tail`), each a script to author and a shell rule to trip on.
// The implementNewFeature agents wait the same way for any file a background command writes at
// its end - a `checks.cjs` result redirected to a file - and `--nonempty` then waits for its first
// byte, because a shell redirect creates the file the moment the command starts.

const fs = require('node:fs');

const pollMs = 2000;
const maxSeconds = 175;
const defaultSeconds = 150;

function parseArgs(argv) {
  const args = { paths: [], seconds: defaultSeconds, nonempty: false, all: false, contains: '' };
  for (const arg of argv) {
    if (arg === '--nonempty') { args.nonempty = true; continue; }
    if (arg === '--all') { args.all = true; continue; }
    const m = arg.match(/^--(path|agent|seconds|contains)=(.*)$/s);
    if (!m) throw new Error(`Unknown argument ${arg} (expected --path=<part file> [--path=...] [--agent=<agentId>] [--seconds=<n>] [--nonempty] [--all] [--contains=<text>])`);
    if (m[1] === 'path') args.paths.push(m[2]);
    else if (m[1] === 'agent') args.paths.push(m[2] ? require('../../../scripts/agent-done.cjs').donePathOf(m[2]) : '');
    else if (m[1] === 'contains') args.contains = m[2];
    else if (m[1] === 'seconds') args.seconds = Math.min(Math.max(Number(m[2]) || 0, 0), maxSeconds);
  }
  if (args.paths.length === 0 || args.paths.some((p) => !p)) throw new Error('--path=<part file> is required');
  // The single-path callers read `path`.
  args.path = args.paths[0];
  return args;
}

const hasBytes = (file) => {
  try {
    return fs.statSync(file).size > 0;
  } catch {
    return false;
  }
};

// The tail of a growing output file is where its last line lands: only that much is read.
const tailBytes = 65536;
const holds = (text) => (file) => {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, tailBytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8').includes(text);
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
};

// `path` (one file) or `paths` (several); resolves to the lines to print, joined by newlines.
function waitPart({ path: file, paths, seconds, nonempty = false, all = false, contains = '' },
  { exists = contains ? holds(contains) : nonempty ? hasBytes : fs.existsSync, now = Date.now, sleep } = {}) {
  const files = paths && paths.length ? paths : [file];
  const until = now() + seconds * 1000;
  const pause = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const lines = () => files.map((f) => `${exists(f) ? 'PART_READY' : 'PART_PENDING'} ${f}`).join('\n');
  const done = () => (all ? files.every((f) => exists(f)) : files.some((f) => exists(f)));
  return (async () => {
    for (;;) {
      if (done() || now() >= until) return lines();
      await pause(Math.min(pollMs, Math.max(until - now(), 0)));
    }
  })();
}

if (require.main === module) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
  waitPart(args).then((line) => process.stdout.write(`${line}\n`));
}

module.exports = { parseArgs, waitPart, maxSeconds, defaultSeconds };
