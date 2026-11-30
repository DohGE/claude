'use strict';

// The event loop's listener. The orchestrator starts it with `run_in_background` and ends
// its turn; the script long-polls `/api/answer` for up to 50 minutes and exits as soon as
// something arrives, which is what wakes the orchestrator again. An empty 290 s poll used
// to cost a whole turn - the full conversation re-read to learn "nothing yet" - while the
// user was reading a plan or typing credentials.
//
// Every task has an orchestrator of its own, and its waiter listens for that task alone. The
// poll names the session it runs in (CLAUDE_CODE_SESSION_ID), which is how the server tells
// the task's orchestrator from a second one: the first session to poll a task holds it for as
// long as it is alive.
//
// Output, one line each (FIXED IDENTIFIERS - the orchestrator matches them), and the exit code
// that comes with it:
//   0  ANSWER <json>                   one per answer; every answer already queued is drained with it
//   3  WAIT_TIMEOUT                    nothing arrived within the window
//   4  WAITER_RUNNING <pid>            a drain while this session's waiter for the task still listens
//   4  WAITER_SUPERSEDED               a newer waiter of this session took the task over
//   5  ORCHESTRATOR_RUNNING <session>  another session orchestrates this task; leave it to that one
//   6  SERVER_GONE                     the server has not answered for two minutes: the run is over
//   7  TASK_GONE                       the server has no such task
// The task notification carries the exit code, so a 3 or a 4 needs no Read of the output at all:
// on a run with a night in it, the wake-ups that only said WAIT_TIMEOUT were a quarter of the
// orchestrator's tokens, a third of each one spent reading that one line.
//
// The newest waiter owns the task. Its first poll takes the task over (`takeover=1`), the server
// ends the older waiter's parked poll and refuses its next one (`superseded`), and that waiter
// leaves with WAITER_SUPERSEDED. A waiter that held the lock used to turn every later one away
// instead, so one nobody read - started with its output thrown away - took the user's answer to
// a question and kept the orchestrator deaf for its whole window. Hence also the refusal below
// to start at all when the output goes nowhere.
//
// `--minutes` is the window: 50 by default, while work runs and a waiter that ends is a turn
// that keeps the prompt cache warm. `--minutes 0` waits with NO deadline - the one waiter armed
// while the task waits only for the user (a question, a gate, a failure, the summary): every
// renewal after the cache had expired rewrote the whole conversation, 17 renewals of 162-173k
// cache-write tokens over one weekend, and a "Create pull request" pressed after the summary's
// last renewal sat unanswered until the user typed in the terminal (2026-11-30). Its lock is
// renewed every poll, so it stays fresh for as long as the waiter lives. A short window
// (`--minutes 0.1`) is the foreground drain of whatever is already queued.
//
// SERVER_GONE only after the server stayed silent for about two minutes: a failed poll is retried
// with backoff, with a cheap request in between to see whether the server is back. One failed
// poll used to end the listening for good - a run stalled 23 hours on it (2026-11-24), and twice a
// `curl` right after showed the server alive.
//
// Usage: node wait-answer.cjs --port <port> --task <taskId> [--minutes 50 | 0] [--session <id>]

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const tty = require('node:tty');

const EXIT_CODES = { ANSWER: 0, WAIT_TIMEOUT: 3, WAITER_RUNNING: 4, WAITER_SUPERSEDED: 4, ORCHESTRATOR_RUNNING: 5,
  SERVER_GONE: 6, TASK_GONE: 7 };

const pollSeconds = 290;
// After an answer, how long one more poll waits for the next: a user who sends a line and then
// presses a gate a second later is one wake-up of the orchestrator, not two - and every wake-up
// re-reads its whole conversation.
const settleSeconds = 2;
// How long the server may stay silent before it counts as gone, and the pauses between the
// checks of whether it is back.
const goneAfterMs = 2 * 60 * 1000;
const backoffMs = [2000, 4000, 8000, 15000, 30000];

function getJson(port, urlPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          resolve({ ...JSON.parse(body), status: res.statusCode });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('poll timed out')));
    req.on('error', reject);
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Where the lines of a waiter go: a file (`run_in_background`), a pipe or a terminal reach
// somebody; a null device - `&>/dev/null &`, `> NUL` - or a closed stdout does not.
function outputDiscarded(fd = 1) {
  let stat;
  try {
    stat = fs.fstatSync(fd);
  } catch {
    return true;
  }
  return stat.isCharacterDevice() && !tty.isatty(fd);
}

// One waiter per task: two would split its answers between them, and the orchestrator would
// act on whichever woke it first. A lock older than its holder's window is stale whatever its
// pid says - the pid may have been reused. A live holder of the same session is replaced by a
// waiter with a window (`takeover`) - the server then retires the holder's poll - and only a
// drain steps aside for it; another session's holder is that session's task either way.
// A waiter with no deadline writes the window of one poll and renews `startedAt` before every
// poll (writeLock): a reader - this file, pipeline-hooks.cjs - then needs no rule of its own for it.
function writeLock(lockPath, windowMs, session) {
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now(), windowMs,
    session: session || null }));
}

function acquireLock(lockPath, windowMs, session, takeover) {
  try {
    const held = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const heldFor = Number.isFinite(held.windowMs) ? held.windowMs : windowMs;
    const otherSession = held.session && session && held.session !== session;
    if (held.pid !== process.pid && isAlive(held.pid) && Date.now() - held.startedAt < heldFor + 60000
      && (otherSession || !takeover)) {
      return held;
    }
  } catch {}
  writeLock(lockPath, windowMs, session);
  return null;
}

function releaseLock(lockPath) {
  try {
    if (JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid === process.pid) fs.unlinkSync(lockPath);
  } catch {}
}

// `windowMs`: Infinity waits with no deadline; 0 asks once without waiting and takes nothing over.
async function waitAnswer({ port, task, session = process.env.CLAUDE_CODE_SESSION_ID, windowMs, pollS = pollSeconds,
  settleS = settleSeconds, lockDir = os.tmpdir(), waiterId = String(process.pid), goneMs = goneAfterMs,
  backoff = backoffMs, request = getJson, write = (line) => process.stdout.write(`${line}\n`) }) {
  const lockPath = path.join(lockDir, `doh-answer-waiter-${port}-${task}.json`);
  const takeover = windowMs > 0;
  const endless = windowMs === Infinity;
  const lockWindow = endless ? pollS * 1000 : windowMs;
  const holder = acquireLock(lockPath, lockWindow, session, takeover);
  if (holder) {
    // Another session's waiter is that session's claim on the task, made before the server
    // could be asked.
    if (holder.session && session && holder.session !== session) {
      write(`ORCHESTRATOR_RUNNING ${holder.session}`);
      return 'ORCHESTRATOR_RUNNING';
    }
    write(`WAITER_RUNNING ${holder.pid}`);
    return 'WAITER_RUNNING';
  }
  // Only the first poll the server answers takes the task over: a later one of this waiter - the
  // next slice, a settle poll - must not retire a waiter that started after it. A drain names no
  // waiter: it owns nothing, so it is never retired either, and the lock above already kept it off
  // a live one.
  let first = takeover;
  const query = (waitS) => `/api/answer?taskId=${encodeURIComponent(task)}`
    + (session ? `&session=${encodeURIComponent(session)}` : '') + (waitS ? `&wait=${waitS}` : '')
    + (takeover ? `&waiter=${encodeURIComponent(waiterId)}` : '') + (first ? '&takeover=1' : '');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // After a failed poll: whether the server answers again before it has been silent for `goneMs`.
  // Any HTTP answer to a request that takes nothing off the queue counts as back.
  const back = async (since) => {
    for (let i = 0; Date.now() - since < goneMs; i++) {
      await sleep(Math.max(0, Math.min(backoff[Math.min(i, backoff.length - 1)], goneMs - (Date.now() - since))));
      try {
        await request(port, `/api/orchestrator?taskId=${encodeURIComponent(task)}`, 5000);
        return true;
      } catch { /* still silent */ }
    }
    return false;
  };
  // The server's no to the poll itself, as opposed to an empty one.
  const refused = (reply) => {
    if (reply.status === 409) {
      write(`ORCHESTRATOR_RUNNING ${reply.session || ''}`.trim());
      return 'ORCHESTRATOR_RUNNING';
    }
    if (reply.status === 400) {
      write('TASK_GONE');
      return 'TASK_GONE';
    }
    return null;
  };
  try {
    const deadline = Date.now() + windowMs;
    let silentSince = 0;
    do {
      if (endless) writeLock(lockPath, lockWindow, session);
      const waitS = windowMs > 0 ? Math.max(1, Math.min(pollS, Math.ceil((deadline - Date.now()) / 1000))) : 0;
      let reply;
      try {
        reply = await request(port, query(waitS), (waitS + 30) * 1000);
      } catch {
        silentSince = silentSince || Date.now();
        if (await back(silentSince)) continue;
        write('SERVER_GONE');
        return 'SERVER_GONE';
      }
      silentSince = 0;
      first = false;
      const no = refused(reply);
      if (no) return no;
      if (reply.superseded) {
        write('WAITER_SUPERSEDED');
        return 'WAITER_SUPERSEDED';
      }
      if (!reply.answer) continue;
      write(`ANSWER ${JSON.stringify(reply.answer)}`);
      // Whatever else is already queued goes out in the same wake-up, and so does what arrives
      // within `settleS` of the last one: the first empty poll of that length ends the wake-up.
      // A waiter with no window at all (`windowMs` 0) only takes what is there.
      const settleFor = windowMs > 0 ? settleS : 0;
      for (let settle = 0; ;) {
        let next;
        try {
          next = await request(port, query(settle), (settle + 30) * 1000);
        } catch {
          break;
        }
        if (next.superseded) break;
        if (!next.answer) {
          if (settle || !settleFor) break;
          settle = settleFor;
          continue;
        }
        write(`ANSWER ${JSON.stringify(next.answer)}`);
        settle = 0;
      }
      return 'ANSWER';
    } while (Date.now() < deadline);
    write('WAIT_TIMEOUT');
    return 'WAIT_TIMEOUT';
  } finally {
    releaseLock(lockPath);
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  let port = 0;
  let minutes = 50;
  let task = '';
  let session;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port') port = Number(argv[++i]);
    else if (arg === '--minutes') minutes = Number(argv[++i]);
    else if (arg === '--task') task = String(argv[++i] || '');
    else if (arg === '--session') session = argv[++i];
  }
  // The task names the lock file, so only what a task id is made of gets that far.
  if (!port || !/^[A-Za-z0-9_-]+$/.test(task) || !(minutes >= 0)) {
    process.stderr.write('usage: node wait-answer.cjs --port <port> --task <taskId> [--minutes 50 | 0 (no deadline)] [--session <id>]\n');
    process.exitCode = 2;
  } else if (outputDiscarded()) {
    // It would still take the answers off the server, and nobody would ever read them.
    process.stderr.write('wait-answer: stdout goes nowhere - start it with run_in_background instead '
      + '(never `&`, `> /dev/null`, nohup or Start-Process); nothing was taken from the server\n');
    process.exitCode = 2;
  } else {
    waitAnswer({ port, task, session, windowMs: minutes === 0 ? Infinity : minutes * 60000 }).then((result) => {
      process.exitCode = EXIT_CODES[result] ?? 0;
    });
  }
}

module.exports = { waitAnswer, outputDiscarded, EXIT_CODES, getJson };
