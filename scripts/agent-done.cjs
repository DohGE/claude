#!/usr/bin/env node
'use strict';

// SubagentStop hook (hooks/hooks.json, the last of its list): every sub-agent that ends leaves its
// final message in a file named after its agent id, so whoever spawned it can WAIT for it without
// ending its turn - `wait-part.cjs --agent=<agentId>` (the id is in the Agent tool's answer).
//
// Until 0.39 a step agent that had dispatched helpers had two ways to wait, both paid for: end its
// turn (the orchestrator above it is woken with "waiting on background work" - a whole-context turn
// for nothing, 40 "message came first" cancellations in one month) or poll a file the helper may
// never write. The helper's own end is the one signal that is always there.
//
// Nothing is written for the main conversation (no agent id) or for a stop that fixPr's agent-stop
// hook sends back (the agent gets one more turn, and its real end is recorded then). Records older
// than two days are swept on the next write. A hook never breaks a session: any failure is silent.
//
// Usage (a waiter): node agent-done.cjs --path=<agentId>   prints the record's path.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const defaultDir = path.join(os.tmpdir(), 'doh-agents');
const keepMs = 2 * 24 * 3600 * 1000;

const safe = (id) => String(id).replace(/[^\w-]/g, '_');

function donePathOf(id, dir = defaultDir) {
  return path.join(dir, `${safe(id)}.done.json`);
}

function sweep(dir, now) {
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (now - fs.statSync(file).mtimeMs > keepMs) fs.rmSync(file, { force: true });
    }
  } catch {
    // nothing to sweep
  }
}

function refusedByFixPr(input) {
  try {
    return Boolean(require('../skills/fixPr/scripts/agent-stop.cjs').decide(input));
  } catch {
    return false;
  }
}

function record(input, { dir = defaultDir, now = Date.now, refused = refusedByFixPr } = {}) {
  if (!input || !input.agent_id || refused(input)) return null;
  const file = donePathOf(input.agent_id, dir);
  fs.mkdirSync(dir, { recursive: true });
  sweep(dir, now());
  const message = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '';
  fs.writeFileSync(file, JSON.stringify({ agent: String(input.agent_id), at: new Date(now()).toISOString(), message }));
  return file;
}

function main() {
  const asked = process.argv.slice(2).map((arg) => arg.match(/^--(path)=(.+)$/)).find(Boolean);
  if (asked && asked[1] === 'path') {
    process.stdout.write(`${donePathOf(asked[2])}\n`);
    return;
  }
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    try {
      record(JSON.parse(raw || '{}'));
    } catch {
      // never break a session
    }
    process.exit(0);
  });
}

module.exports = { record, donePathOf, defaultDir };

if (require.main === module) main();
